'use strict';

/**
 * How the read guard (src/lib/read-guard.js) reads a shell line or a Codex
 * code-mode script: the files a command prints to the result, and what of
 * each — `[{ file, request, cwd }]`.
 *
 * A request is the reader's own part of the file — `whole`, `lines`, `tail`,
 * `chars`, `ranges`, `headBut`/`charsBut` (GNU `head -n -K` / `-c -K`) — plus
 * the `ops` of the stages it is piped through: `| head`, `| tail`,
 * `| Select-Object -First/-Last/-Skip/-Index`, `(Get-Content f)[a..b]` and a
 * `| sed -n 'A,Bp'` cut a range of what the reader printed (measured: the
 * dominant reading idiom of Codex on Windows), so they are judged by what
 * they let through. A real filter (`| grep x`, `| Where-Object`) or a redirect
 * leaves no read to judge.
 *
 * Measured on consumer transcripts and Codex rollouts; what is not read here
 * (a variable holding the path, `node -e`, `xargs`) passes, as before.
 */

const os = require('node:os');
const path = require('node:path');

/** `/c/dev/x` (Git Bash) → `C:/dev/x` on Windows; `~/x` → home. */
function nativePath(file) {
  let value = String(file || '').trim();
  if (value.startsWith('~/') || value === '~') value = path.join(os.homedir(), value.slice(1));
  if (process.platform === 'win32') {
    const msys = /^\/([a-zA-Z])(\/.*)?$/.exec(value);
    if (msys) value = `${msys[1].toUpperCase()}:${msys[2] || '/'}`;
  }
  return value;
}

/**
 * PowerShell (and cmd) take `\` as a directory separator on every OS — pwsh on
 * Linux and macOS too — while path.resolve does so only on Windows, so off
 * Windows `Get-Content .aioson\context\prd.md` named a file that does not
 * exist and was never judged. A POSIX shell keeps `\` as it lexed it.
 */
function dialectPath(file, posix) {
  if (posix || process.platform === 'win32') return file;
  return String(file).replace(/\\/g, '/');
}

// ─── Lexer ───────────────────────────────────────────────────────────────────

/** The index just past the `)` that closes the `(` at `open`, quotes respected; the end of the text when none does. */
function closingParen(text, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < text.length; i += 1) {
    const c = text[i];
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === '(') depth += 1;
    else if (c === ')') { depth -= 1; if (depth === 0) return i + 1; }
  }
  return text.length;
}

const PS_CONDITION = /\b(if|elseif|while|until|foreach|for|switch)\s*$/i;

/**
 * PowerShell groups, before lexing. `(gc f)` alone prints what is inside it;
 * `(gc f)[a..b]` prints a slice of it (→ `gc f | __index a b`); `(gc f).Length`,
 * `$x = (gc f)`, `if ((gc f) -match …)` and an argument print none of it.
 */
function powershellGroups(command) {
  let out = '';
  let i = 0;
  let quote = null;
  while (i < command.length) {
    const c = command[i];
    if (quote) { out += c; if (c === quote) quote = null; i += 1; continue; }
    if (c === "'" || c === '"') { quote = c; out += c; i += 1; continue; }
    if (c !== '(' || command[i - 1] === '$') { out += c; i += 1; continue; }
    const end = closingParen(command, i);
    const inner = command.slice(i + 1, end - 1);
    const before = out.replace(/[@\s]+$/, '');
    const after = command.slice(end);
    const statementStart = before === '' || /[;|{}&\n]$/.test(before);
    const index = /^\s*\[\s*(-?\d+)\s*(?:\.\.\s*(-?\d+)\s*)?\]/.exec(after);
    if (statementStart && !PS_CONDITION.test(before) && index) {
      out += ` ${powershellGroups(inner)} | __index ${index[1]} ${index[2] !== undefined ? index[2] : index[1]} `;
      i = end + index[0].length;
    } else if (statementStart && !PS_CONDITION.test(before) && !/^\s*[.[]/.test(after)) {
      out += ` ${powershellGroups(inner)} `;
      i = end;
    } else {
      // A condition, a member, an assignment or an argument: nothing inside reaches the result.
      out += ' __group ';
      i = end;
      if (/^\s*[.[]/.test(after)) { const tail = /^\s*(?:\.[\w]+|\[[^\]]*\])+/.exec(after); if (tail) i += tail[0].length; }
    }
  }
  return out;
}

/**
 * Words and operators of a shell line. Quotes group, a backslash escapes in
 * POSIX shells; `|`, `||`, `&&`, `;`, newlines and redirects are operators.
 * POSIX: `( … )` is a subshell (its `cd` ends with it), `$( … )` and
 * backticks stay inside their word. PowerShell: `{ … }` blocks (if, try,
 * foreach) are statements of their own.
 */
function lex(command, { posix = true } = {}) {
  const text = posix ? command : powershellGroups(command);
  const tokens = [];
  let word = '';
  let has = false;
  let quote = null;
  const push = () => { if (has) tokens.push({ word }); word = ''; has = false; };
  const op = (value) => { push(); tokens.push({ op: value }); };
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = null;
      // In POSIX double quotes a backslash escapes only $ ` " \ and a newline; `"C:\dev"` keeps its backslashes.
      else if (posix && c === '\\' && quote === '"' && /[$`"\\\n]/.test(text[i + 1] || '')) { i += 1; word += text[i]; }
      else word += c;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; has = true; continue; }
    if (posix && c === '\\' && i + 1 < text.length) {
      if (text[i + 1] === '\n') { i += 1; continue; }
      i += 1; word += text[i]; has = true; continue;
    }
    if (c === '$' && text[i + 1] === '(') {
      const end = closingParen(text, i + 1);
      word += text.slice(i, end); has = true; i = end - 1; continue;
    }
    if (posix && c === '`') {
      const end = text.indexOf('`', i + 1);
      const stop = end < 0 ? text.length : end + 1;
      word += text.slice(i, stop); has = true; i = stop - 1; continue;
    }
    if (posix && c === '(' && !has) { op('('); continue; }
    if (posix && c === ')') { op(')'); continue; }
    if (!posix && (c === '{' || c === '}')) { op(';'); continue; }
    // A POSIX `{ …; }` group: the braces are words of their own (`${x}` and `{}` stay inside theirs).
    if (posix && !has && ((c === '{' && /[\s]/.test(text[i + 1] || ' ')) || (c === '}' && /[\s;)]/.test(text[i + 1] || ' ')))) { op(';'); continue; }
    if (c === ' ' || c === '\t' || c === '\r') { push(); continue; }
    if (c === '\n' || c === ';') { op(';'); continue; }
    if (c === '|') { if (text[i + 1] === '|') { i += 1; op('||'); } else op('|'); continue; }
    if (c === '&') {
      if (text[i + 1] === '&') { i += 1; op('&&'); continue; }
      if (text[i + 1] === '>') { i += 1; if (text[i + 1] === '>') i += 1; op('>out'); continue; }
      op(';');
      continue;
    }
    if (c === '>' || c === '<') {
      // `2>` / `2>&1` / `2>$null` move stderr only; a bare `>`/`1>` takes stdout away from the result.
      const fd = has && /^\d$/.test(word) ? word : null;
      if (fd) { word = ''; has = false; }
      if (text[i + 1] === '>') i += 1;
      if (text[i + 1] === '&') { i += 1; while (/\d/.test(text[i + 1] || '')) i += 1; push(); continue; }
      if (c === '<') op('<');
      else op(fd && fd !== '1' ? '>err' : '>out');
      continue;
    }
    word += c;
    has = true;
  }
  push();
  return tokens;
}

/**
 * Statements (split at `;`, `&&`, `||`), each a pipeline of stages (split at
 * `|`), each a list of tokens; a POSIX subshell opens and closes a scope:
 * `[{ stages } | { open: true } | { close: true }]`.
 */
function statementsOf(tokens) {
  const out = [];
  let stages = [[]];
  const flush = () => {
    const kept = stages.filter((stage) => stage.length > 0);
    if (kept.length > 0) out.push({ stages: kept });
    stages = [[]];
  };
  for (const token of tokens) {
    if (token.op === ';' || token.op === '&&' || token.op === '||') flush();
    else if (token.op === '(' || token.op === ')') { flush(); out.push(token.op === '(' ? { open: true } : { close: true }); }
    else if (token.op === '|') stages.push([]);
    else stages[stages.length - 1].push(token);
  }
  flush();
  return out;
}

// ─── Readers ─────────────────────────────────────────────────────────────────

const PASS_THROUGH = new Set(['cat', 'nl', 'tee', 'less', 'more', 'out-string', 'out-host', 'write-output', 'write-host']);
// POSIX shells print a file whole with these (`type` there names a command, it reads nothing);
// in PowerShell `cat`, `type` and `gc` are Get-Content.
const POSIX_READERS = new Set(['cat', 'bat', 'less', 'more', 'nl']);
const POWERSHELL_READERS = new Set(['get-content', 'gc', 'cat', 'type']);
const CD = new Set(['cd', 'set-location', 'sl', 'pushd', 'push-location', 'chdir']);
// Patterns that match every line (`grep .`, `Select-String -Pattern '.*'`): the print is the file.
const MATCH_ALL = new Set(['', '.', '^', '$', '.*', '^.*', '.*$', '^.*$', '(?:)', '\\S*', '[\\s\\S]*']);

function commandName(word) {
  return String(word || '').split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');
}

function wordsOf(stage) {
  return stage.filter((token) => token.word !== undefined).map((token) => token.word);
}

function count(value) {
  const n = Number(String(value == null ? '' : value).replace(/^\+/, ''));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** A PowerShell parameter name resolved against `names` the way PowerShell does: exact, else a unique prefix. */
function psParam(flag, names) {
  const match = /^-([A-Za-z]+)(?::(.*))?$/.exec(flag);
  if (!match) return null;
  const typed = match[1].toLowerCase();
  const exact = names.find((name) => name.toLowerCase() === typed);
  const candidates = exact ? [exact] : names.filter((name) => name.toLowerCase().startsWith(typed));
  return candidates.length === 1 ? { name: candidates[0].toLowerCase(), inline: match[2] } : { name: null, inline: match[2] };
}

const GET_CONTENT_PARAMS = ['Path', 'LiteralPath', 'ReadCount', 'TotalCount', 'First', 'Head', 'Tail', 'Last', 'Filter', 'Include', 'Exclude', 'Force', 'Credential', 'Delimiter', 'Wait', 'Raw', 'Encoding', 'AsByteStream', 'Stream'];
const GET_CONTENT_SWITCHES = new Set(['force', 'wait', 'raw', 'asbytestream']);

function getContentReads(rest) {
  const files = [];
  let request = { type: 'whole' };
  for (let i = 0; i < rest.length; i += 1) {
    const word = rest[i];
    if (!/^-[A-Za-z]/.test(word)) { files.push(...word.split(',').filter(Boolean)); continue; }
    const param = psParam(word, GET_CONTENT_PARAMS);
    if (!param || !param.name) { if (param && param.inline === undefined) i += 0; continue; }
    if (GET_CONTENT_SWITCHES.has(param.name)) continue;
    const value = param.inline !== undefined ? param.inline : rest[i + 1];
    if (param.inline === undefined) i += 1;
    if (param.name === 'path' || param.name === 'literalpath') { if (value) files.push(...String(value).split(',').filter(Boolean)); }
    else if (['totalcount', 'head', 'first'].includes(param.name)) { const n = count(value); if (n != null) request = { type: 'lines', start: 1, end: n }; }
    else if (param.name === 'tail' || param.name === 'last') { const n = count(value); if (n != null) request = { type: 'tail', count: n }; }
  }
  return files.map((file) => ({ file, request }));
}

/** `head`/`tail` options: `{ lines, chars, from, but, files }` (`but`: GNU's "all but the last"). */
function headTailOptions(name, rest) {
  const out = { lines: 10, chars: null, from: null, but: false, files: [] };
  const take = (raw, isChars) => {
    const text = String(raw == null ? '' : raw);
    if (name === 'head' && text.startsWith('-')) out.but = true;
    if (name === 'tail' && text.startsWith('+') && !isChars) { out.from = count(text); return; }
    const n = count(text.replace(/^-/, ''));
    if (n == null) return;
    if (isChars) out.chars = n; else out.lines = n;
  };
  for (let i = 0; i < rest.length; i += 1) {
    const word = rest[i];
    let match;
    if (word === '-n' || word === '--lines') { take(rest[i + 1], false); i += 1; }
    else if (word === '-c' || word === '--bytes') { take(rest[i + 1], true); i += 1; }
    else if ((match = /^-n([+-]?\d+)$/.exec(word)) || (match = /^--lines=([+-]?\d+)$/.exec(word))) take(match[1], false);
    else if ((match = /^-c([+-]?\d+)$/.exec(word)) || (match = /^--bytes=([+-]?\d+)$/.exec(word))) take(match[1], true);
    else if ((match = /^-(\d+)$/.exec(word))) out.lines = Number(match[1]);
    else if (!/^-/.test(word)) out.files.push(word);
  }
  return out;
}

function headTailRequest(name, options) {
  if (options.chars != null) {
    if (name === 'head') return options.but ? { type: 'charsBut', count: options.chars } : { type: 'chars', count: options.chars };
    return { type: 'chars', count: options.chars };
  }
  if (name === 'head') return options.but ? { type: 'headBut', count: options.lines } : { type: 'lines', start: 1, end: options.lines };
  if (options.from != null) return { type: 'lines', start: Math.max(1, options.from), end: Number.MAX_SAFE_INTEGER };
  return { type: 'tail', count: options.lines };
}

/** `sed` print scripts: `{ ranges }`, `{ whole: true }` (prints every line) or null (any other script). */
function sedScript(rest) {
  let quiet = false;
  const scripts = [];
  const files = [];
  for (let i = 0; i < rest.length; i += 1) {
    const word = rest[i];
    if (word === '-n' || word === '--quiet' || word === '--silent') quiet = true;
    else if (word === '-e') { if (rest[i + 1] !== undefined) scripts.push(rest[i + 1]); i += 1; }
    else if (/^-i/.test(word) || word === '--in-place') return null;
    else if (/^-/.test(word)) { if (/n/.test(word.slice(1)) && /^-[a-zA-Z]+$/.test(word)) quiet = true; }
    else if (scripts.length === 0) scripts.push(word);
    else files.push(word);
  }
  if (scripts.length === 0) return null;
  const ranges = [];
  for (const script of scripts) {
    const parts = script.split(/[;\n]/).map((item) => item.trim()).filter(Boolean);
    if (parts.length === 0 && !quiet) return { whole: true, files };
    for (const part of parts) {
      if (part === 'p') { if (quiet) return { whole: true, files }; continue; }
      const match = /^(\d+)(?:,(\d+|\$))?p$/.exec(part);
      if (!match) return null;
      const start = Number(match[1]);
      ranges.push({ start, end: match[2] === undefined ? start : (match[2] === '$' ? Number.MAX_SAFE_INTEGER : Number(match[2])) });
    }
  }
  // Without -n, sed prints every line (and the p ranges twice).
  if (!quiet) return { whole: true, files };
  return ranges.length > 0 ? { ranges, files } : null;
}

const AWK_PRINT = /^\s*(?:1|\{\s*print\s*(?:\$0)?\s*;?\s*\})\s*$/;
const AWK_RANGE = /^\s*NR\s*(>=?|==)\s*(\d+)\s*(?:(?:&&|,)\s*NR\s*(<=?|==)\s*(\d+))?\s*(?:\{\s*print\s*(?:\$0)?\s*;?\s*\})?\s*$/;

/** `awk` programs that print every line (`1`, `{print}`) or a line range (`NR>=A && NR<=B`); anything else filters. */
function awkReads(rest) {
  const files = [];
  let program = null;
  for (let i = 0; i < rest.length; i += 1) {
    const word = rest[i];
    if (word === '-f' || word === '--file') return [];
    if (word === '-F' || word === '-v') { i += 1; continue; }
    if (/^-/.test(word) && program === null) continue;
    if (program === null) program = word;
    else if (!/^[A-Za-z_]\w*=/.test(word)) files.push(word);
  }
  if (program === null || files.length === 0) return [];
  if (AWK_PRINT.test(program)) return files.map((file) => ({ file, request: { type: 'whole' } }));
  const range = AWK_RANGE.exec(program);
  if (!range || range[1] === '==' && range[3] === undefined) return [];
  const start = range[1] === '>' ? Number(range[2]) + 1 : Number(range[2]);
  let end = Number.MAX_SAFE_INTEGER;
  if (range[4] !== undefined) end = range[3] === '<' ? Number(range[4]) - 1 : Number(range[4]);
  return files.map((file) => ({ file, request: { type: 'lines', start, end } }));
}

const GREP_VALUE = new Set(['-e', '-f', '-m', '-A', '-B', '-C', '--regexp', '--file', '--max-count', '--context', '--after-context', '--before-context', '-g', '--glob', '-t', '--type', '-T', '--type-not', '--include', '--exclude', '-d', '-D']);
const GREP_SILENT = /^-(?:[a-zA-Z]*[clLqvo][a-zA-Z]*)$|^--(?:count|files-with-matches|files-without-match|quiet|silent|invert-match|only-matching|files)$/;

/** `grep`/`rg` with a pattern that matches every line print the file; any other pattern filters. */
function grepReads(rest) {
  let pattern = null;
  const files = [];
  for (let i = 0; i < rest.length; i += 1) {
    const word = rest[i];
    if (word === '--') { files.push(...rest.slice(i + 1).filter(() => pattern !== null)); if (pattern === null && rest[i + 1] !== undefined) { pattern = rest[i + 1]; files.push(...rest.slice(i + 2)); } break; }
    if (GREP_SILENT.test(word)) return [];
    if (word === '-e' || word === '--regexp') { pattern = rest[i + 1] === undefined ? pattern : rest[i + 1]; i += 1; continue; }
    if (GREP_VALUE.has(word)) { i += 1; continue; }
    if (/^-/.test(word)) continue;
    if (pattern === null) pattern = word;
    else files.push(word);
  }
  if (pattern === null || !MATCH_ALL.has(pattern) || files.length === 0) return [];
  return files.map((file) => ({ file, request: { type: 'whole' } }));
}

const SELECT_STRING_PARAMS = ['Pattern', 'Path', 'LiteralPath', 'SimpleMatch', 'NotMatch', 'Quiet', 'List', 'Context', 'Encoding', 'CaseSensitive', 'AllMatches', 'Include', 'Exclude', 'Raw', 'NoEmphasis', 'Culture', 'InputObject'];

function selectStringReads(rest) {
  let pattern = null;
  const files = [];
  const positional = [];
  for (let i = 0; i < rest.length; i += 1) {
    const word = rest[i];
    if (!/^-[A-Za-z]/.test(word)) { positional.push(word); continue; }
    const param = psParam(word, SELECT_STRING_PARAMS);
    if (!param || !param.name) continue;
    if (['simplematch', 'notmatch', 'quiet', 'list'].includes(param.name)) return [];
    if (['casesensitive', 'allmatches', 'raw', 'noemphasis'].includes(param.name)) continue;
    const value = param.inline !== undefined ? param.inline : rest[i + 1];
    if (param.inline === undefined) i += 1;
    if (param.name === 'pattern') pattern = value;
    else if (param.name === 'path' || param.name === 'literalpath') files.push(...String(value || '').split(',').filter(Boolean));
  }
  if (pattern === null && positional.length > 0) pattern = positional.shift();
  files.push(...positional.flatMap((word) => word.split(',').filter(Boolean)));
  if (pattern === null || !MATCH_ALL.has(pattern) || files.length === 0) return [];
  return files.map((file) => ({ file, request: { type: 'whole' } }));
}

/** The files a stage prints to the result and what of each: `[{ file, request }]`. */
function stageReads(stage, posix = true) {
  const words = [];
  for (let i = 0; i < stage.length; i += 1) {
    const token = stage[i];
    if (token.op === '>out') return [];
    if (token.op === '>err') { i += 1; continue; }
    if (token.op === '<') { const next = stage[i + 1]; if (next && next.word !== undefined) words.push(next.word); i += 1; continue; }
    if (token.word !== undefined) words.push(token.word);
  }
  while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
  if (words.length === 0) return [];
  const name = commandName(words[0]);
  const rest = words.slice(1);
  if (!posix) {
    if (POWERSHELL_READERS.has(name)) return getContentReads(rest);
    if (name === 'select-string' || name === 'sls') return selectStringReads(rest);
    return [];
  }
  if (name === 'sed') { const sed = sedScript(rest); return sed ? sed.files.map((file) => ({ file, request: sed.whole ? { type: 'whole' } : { type: 'ranges', ranges: sed.ranges } })) : []; }
  if (name === 'head' || name === 'tail') { const options = headTailOptions(name, rest); return options.files.map((file) => ({ file, request: headTailRequest(name, options) })); }
  if (name === 'awk' || name === 'gawk' || name === 'mawk') return awkReads(rest);
  if (name === 'grep' || name === 'egrep' || name === 'fgrep' || name === 'rg') return grepReads(rest);
  if (!POSIX_READERS.has(name)) return [];
  return rest.filter((word) => word !== '-' && !/^-/.test(word)).map((file) => ({ file, request: { type: 'whole' } }));
}

const SELECT_OBJECT_PARAMS = ['First', 'Last', 'Skip', 'SkipLast', 'Index', 'Property', 'ExcludeProperty', 'ExpandProperty', 'Unique', 'Wait', 'CaseInsensitive', 'SkipIndex', 'InputObject'];

/** `Select-Object` as a range of what reaches it: the ops, or null when it reshapes or filters. */
function selectObjectOps(rest) {
  const values = {};
  for (let i = 0; i < rest.length; i += 1) {
    const param = psParam(rest[i], SELECT_OBJECT_PARAMS);
    if (!param || !param.name) return null;
    if (!['first', 'last', 'skip', 'skiplast', 'index'].includes(param.name)) return null;
    const value = param.inline !== undefined ? param.inline : rest[i + 1];
    if (param.inline === undefined) i += 1;
    if (param.name === 'index') {
      const list = String(value || '').split(',').map((item) => count(item));
      if (list.some((n) => n == null)) return null;
      values.index = list;
    } else {
      const n = count(value);
      if (n == null) return null;
      values[param.name] = n;
    }
  }
  if (values.index) return [{ op: 'ranges', ranges: values.index.map((n) => ({ start: n + 1, end: n + 1 })) }];
  const ops = [];
  if (values.last != null) {
    if (values.skip != null) ops.push({ op: 'skipLast', n: values.skip });
    if (values.skiplast != null) ops.push({ op: 'skipLast', n: values.skiplast });
    ops.push({ op: 'tail', n: values.last });
    return ops;
  }
  if (values.skip != null) ops.push({ op: 'skip', n: values.skip });
  if (values.skiplast != null) ops.push({ op: 'skipLast', n: values.skiplast });
  if (values.first != null) ops.push({ op: 'head', n: values.first });
  return ops;
}

/** What a stage after a reader does with the print: `{ ops }` (a range of it, [] passes it whole) or null (it filters). */
function stageOps(stage, posix) {
  const words = wordsOf(stage);
  const name = commandName(words[0]);
  const rest = words.slice(1);
  if (stage.some((token) => token.op === '>out')) return null;
  if (PASS_THROUGH.has(name)) return name === 'cat' && rest.some((word) => !/^-/.test(word)) ? null : { ops: [] };
  if (name === '__index') {
    const [a, b] = rest.map(Number);
    return { ops: [{ op: 'index', lo: Math.min(a, b), hi: Math.max(a, b) }] };
  }
  if (!posix && (name === 'select-object' || name === 'select')) { const ops = selectObjectOps(rest); return ops ? { ops } : null; }
  if (posix && (name === 'head' || name === 'tail')) {
    const options = headTailOptions(name, rest);
    if (options.files.length > 0) return null;
    if (options.chars != null) return { ops: [name === 'head' && options.but ? { op: 'capBut', n: options.chars } : { op: 'cap', n: options.chars }] };
    if (name === 'head') return { ops: [options.but ? { op: 'skipLast', n: options.lines } : { op: 'head', n: options.lines }] };
    return { ops: [options.from != null ? { op: 'skip', n: Math.max(0, options.from - 1) } : { op: 'tail', n: options.lines }] };
  }
  if (posix && name === 'sed') {
    const sed = sedScript(rest);
    if (!sed || sed.files.length > 0) return null;
    return { ops: sed.whole ? [] : [{ op: 'ranges', ranges: sed.ranges }] };
  }
  return null;
}

/**
 * The reads a shell command prints to the result. `cd` (and `pushd`,
 * `Set-Location`, `Push-Location`) moves the directory the next statements
 * resolve from; a POSIX subshell's `cd` ends with it.
 */
function shellReads(command, cwd, { posix = true } = {}) {
  const reads = [];
  const scopes = [];
  let dir = cwd || process.cwd();
  const where = (file) => dialectPath(file, posix);
  for (const item of statementsOf(lex(String(command || ''), { posix }))) {
    if (item.open) { scopes.push(dir); continue; }
    if (item.close) { if (scopes.length > 0) dir = scopes.pop(); continue; }
    const statement = item.stages;
    const first = wordsOf(statement[0]);
    if (statement.length === 1 && CD.has(commandName(first[0]))) {
      const target = first.slice(1).find((word) => !/^-/.test(word) && !/^\/[a-z]$/i.test(word));
      if (target) dir = path.resolve(dir, nativePath(where(target)));
      continue;
    }
    statement.forEach((stage, index) => {
      const found = stageReads(stage, posix);
      if (found.length === 0) return;
      const ops = [];
      for (const next of statement.slice(index + 1)) {
        const step = stageOps(next, posix);
        if (!step) return;
        ops.push(...step.ops);
      }
      for (const read of found) reads.push({ ...read, file: where(read.file), request: ops.length > 0 ? { ...read.request, ops } : read.request, cwd: dir });
    });
  }
  return reads;
}

/** A shell line of unknown dialect: read as POSIX and as PowerShell, each file once. */
function anyShellReads(command, cwd) {
  const seen = new Set();
  return [...shellReads(command, cwd, { posix: true }), ...shellReads(command, cwd, { posix: false })]
    .filter((read) => {
      const key = `${read.file}\u0000${JSON.stringify(read.request)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

// ─── Activations ─────────────────────────────────────────────────────────────

/**
 * The `context:brief` / `context:select --agent=<name>` a command runs — the
 * activation handshake every agent kernel performs — `[{ agent, dir }]`, the
 * directory the command names (or runs in). A brief without `--agent` names
 * no agent and is none.
 */
function activationsIn(command, cwd, { posix = true } = {}) {
  const found = [];
  let dir = cwd || process.cwd();
  for (const item of statementsOf(lex(String(command || ''), { posix }))) {
    if (!item.stages) continue;
    for (const stage of item.stages) {
      const words = wordsOf(stage);
      const first = commandName(words[0]);
      if (CD.has(first) && item.stages.length === 1) {
        const target = words.slice(1).find((word) => !/^-/.test(word));
        if (target) dir = path.resolve(dir, nativePath(dialectPath(target, posix)));
        continue;
      }
      const at = words.findIndex((word) => /^context[:-](brief|select)$/i.test(word));
      if (at < 0) continue;
      let agent = null;
      let target = null;
      for (let i = at + 1; i < words.length; i += 1) {
        const word = words[i];
        const inline = /^--(?:agent|a)=(.*)$/.exec(word);
        if (inline) { agent = inline[1]; continue; }
        if (word === '--agent') { agent = words[i + 1] || null; i += 1; continue; }
        if (/^--[\w-]+$/.test(word) && words[i + 1] !== undefined && !/^-/.test(words[i + 1])) { i += 1; continue; }
        if (!/^-/.test(word) && target === null) target = word;
      }
      if (agent && String(agent).trim()) found.push({ agent: String(agent).trim(), dir: path.resolve(dir, nativePath(dialectPath(target || '.', posix))) });
    }
  }
  return found;
}

module.exports = {
  nativePath,
  lex,
  shellReads,
  anyShellReads,
  activationsIn,
  commandName
};
