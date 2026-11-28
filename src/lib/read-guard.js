'use strict';

/**
 * The read guard — a pre-tool hook in every harness AIOSON installs into
 * (Claude Code, Codex, Antigravity, OpenCode; see Hosts below) that refuses a
 * whole read of a large data file under `.aioson/` and answers with the
 * file's outline, so the next read names the lines it needs.
 *
 * Measured before it existed (428 consumer sessions): 660 whole reads of
 * `.aioson/` files over 8k chars, ~3.5M tokens, 630 of them with no command
 * pointing at the part the agent needed; the brief's "read lines X-Y" was
 * followed whenever it was given. The guard makes that pointer impossible to
 * miss instead of asking the model to remember it.
 *
 * What it never refuses:
 *   - a read that returns at most 12k chars — a whole small file or a range;
 *   - the instructions an agent reads whole by contract — agents, rules,
 *     skills, docs, brains, genomes, tasks, templates, the top-level files —
 *     and the planning folder `.aioson/plans/` (the project's `plans/` is
 *     outside `.aioson/` and never seen);
 *   - binding context: project.context.md, dev-state.md, project-pulse.md and
 *     any file whose frontmatter says `load_tier: always`;
 *   - the artifact the active agent writes or reviews as a whole (the PRD for
 *     @product/@sheldon/@planner, the plan for @planner, the briefing for
 *     @briefing/@refiner/@product, the QA report for @qa);
 *   - anything outside `.aioson/`, any non-document file, any error.
 *
 * AIOSON_READ_GUARD=off turns it off; =advise injects the outline without
 * refusing. Always answers `{}` on doubt: a hook must never break a session.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RANGE_LIMIT, kindOf, splitLines, rangeChars, refusalText } = require('./read-tools');

const EXEMPT_TOP = new Set(['agents', 'my-agents', 'rules', 'skills', 'installed-skills', 'docs', 'brains', 'genomes', 'tasks', 'templates', 'plans']);
const DOCUMENT_EXT = new Set(['.md', '.markdown', '.mdx', '.html', '.htm', '.json', '.jsonl', '.txt', '.yaml', '.yml', '.csv', '.xml', '.log']);
const ALWAYS_WHOLE = new Set(['project.context.md', 'dev-state.md', 'project-pulse.md']);
const OWNED = [
  { pattern: /^context\/prd(?:-[^/]+)?\.md$/i, agents: ['product', 'sheldon', 'planner'] },
  { pattern: /^context\/implementation-plan(?:-[^/]+)?\.md$/i, agents: ['planner'] },
  { pattern: /^briefings\/[^/]+\/briefings\.md$/i, agents: ['briefing', 'refiner', 'product'] },
  { pattern: /^context\/qa-report(?:-[^/]+)?\.md$/i, agents: ['qa'] }
];
// Read's own default when only `offset` is given.
const READ_DEFAULT_LINES = 2000;
// Past this the file is refused without an outline (reading it to map it costs the hook too much).
const OUTLINE_MAX_BYTES = 8 * 1024 * 1024;
const OFF = new Set(['off', '0', 'false', 'no', 'disabled']);
const ADVISE = new Set(['advise', 'warn', 'advisory']);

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

/** The guarded target a path names, or null when the guard has nothing to say about it. */
function guardedTarget(file, cwd) {
  if (!file || typeof file !== 'string') return null;
  const abs = path.resolve(cwd || process.cwd(), nativePath(file));
  const normalized = abs.replace(/\\/g, '/');
  const at = normalized.toLowerCase().indexOf('/.aioson/');
  if (at < 0) return null;
  const inner = normalized.slice(at + '/.aioson/'.length);
  const parts = inner.split('/');
  if (parts.length < 2) return null;
  if (EXEMPT_TOP.has(parts[0].toLowerCase())) return null;
  if (!DOCUMENT_EXT.has(path.extname(inner).toLowerCase())) return null;
  if (ALWAYS_WHOLE.has(path.basename(inner).toLowerCase())) return null;
  return { abs, root: abs.slice(0, at), inner, rel: `.aioson/${inner}` };
}

/** Characters a request returns from `text`: whole, a line range, a head, a tail, or a char count. */
function returnedChars(text, request) {
  if (!request || request.type === 'whole') return text.length;
  const lines = splitLines(text);
  if (request.type === 'lines') return rangeChars(lines, request.start, request.end);
  if (request.type === 'tail') return rangeChars(lines, Math.max(1, lines.length - request.count + 1), lines.length);
  if (request.type === 'chars') return Math.min(text.length, request.count);
  return text.length;
}

function frontmatterSaysAlways(text) {
  if (!text.startsWith('---')) return false;
  const end = text.indexOf('\n---', 3);
  return end > 0 && /^load_tier:\s*always\s*$/m.test(text.slice(0, end));
}

// ─── Shell reads ─────────────────────────────────────────────────────────────

/**
 * Words and operators of a shell line. Quotes group, a backslash escapes in
 * POSIX shells; `|`, `||`, `&&`, `;`, newlines and redirects are operators.
 */
function lex(command, { posix = true } = {}) {
  const tokens = [];
  let word = '';
  let has = false;
  let quote = null;
  const push = () => { if (has) tokens.push({ word }); word = ''; has = false; };
  const op = (value) => { push(); tokens.push({ op: value }); };
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i];
    if (quote) {
      if (c === quote) quote = null;
      // In POSIX double quotes a backslash escapes only $ ` " \ and a newline; `"C:\dev"` keeps its backslashes.
      else if (posix && c === '\\' && quote === '"' && /[$`"\\\n]/.test(command[i + 1] || '')) { i += 1; word += command[i]; }
      else word += c;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; has = true; continue; }
    if (posix && c === '\\' && i + 1 < command.length) {
      if (command[i + 1] === '\n') { i += 1; continue; }
      i += 1; word += command[i]; has = true; continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') { push(); continue; }
    if (c === '\n' || c === ';') { op(';'); continue; }
    if (c === '|') { if (command[i + 1] === '|') { i += 1; op('||'); } else op('|'); continue; }
    if (c === '&') {
      if (command[i + 1] === '&') { i += 1; op('&&'); continue; }
      if (command[i + 1] === '>') { i += 1; if (command[i + 1] === '>') i += 1; op('>out'); continue; }
      op(';');
      continue;
    }
    if (c === '>' || c === '<') {
      // `2>` / `2>&1` / `2>$null` move stderr only; a bare `>`/`1>` takes stdout away from the result.
      const fd = has && /^\d$/.test(word) ? word : null;
      if (fd) { word = ''; has = false; }
      if (command[i + 1] === '>') i += 1;
      if (command[i + 1] === '&') { i += 1; while (/\d/.test(command[i + 1] || '')) i += 1; push(); continue; }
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

/** Statements (split at `;`, `&&`, `||`), each a pipeline of stages (split at `|`), each a list of tokens. */
function pipelines(tokens) {
  const statements = [[[]]];
  for (const token of tokens) {
    const statement = statements[statements.length - 1];
    if (token.op === ';' || token.op === '&&' || token.op === '||') statements.push([[]]);
    else if (token.op === '|') statement.push([]);
    else statement[statement.length - 1].push(token);
  }
  return statements.map((statement) => statement.filter((stage) => stage.length > 0)).filter((statement) => statement.length > 0);
}

const PASS_THROUGH = new Set(['cat', 'nl', 'tee', 'less', 'more', 'out-string', 'out-host', 'write-output', 'write-host']);
// POSIX shells print a file whole with these (`type` there names a command, it reads nothing);
// in PowerShell `cat`, `type` and `gc` are Get-Content.
const POSIX_READERS = new Set(['cat', 'bat', 'less', 'more', 'nl']);
const POWERSHELL_READERS = new Set(['get-content', 'gc', 'cat', 'type']);

function commandName(word) {
  return path.basename(String(word || '')).toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
}

function numberOf(value) {
  const n = Number(String(value || '').replace(/^[+-]/, ''));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** The files a stage prints to the result and what of each: `[{ file, request }]`. */
function stageReads(stage, posix = true) {
  const words = [];
  let stdoutAway = false;
  for (let i = 0; i < stage.length; i += 1) {
    const token = stage[i];
    if (token.op === '>out') { stdoutAway = true; i += 1; continue; }
    if (token.op === '>err') { i += 1; continue; }
    if (token.op === '<') { const next = stage[i + 1]; if (next && next.word !== undefined) words.push(next.word); i += 1; continue; }
    if (token.word !== undefined) words.push(token.word);
  }
  if (stdoutAway) return [];
  while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
  if (words.length === 0) return [];
  const name = commandName(words[0]);
  const rest = words.slice(1);
  if (!posix) return POWERSHELL_READERS.has(name) ? getContentReads(rest) : [];
  if (name === 'sed') return sedReads(rest);
  if (name === 'head' || name === 'tail') return headTailReads(name, rest);
  if (!POSIX_READERS.has(name)) return [];
  return rest.filter((word) => word !== '-' && !/^-/.test(word)).map((file) => ({ file, request: { type: 'whole' } }));
}

function getContentReads(rest) {
  const files = [];
  let request = { type: 'whole' };
  for (let i = 0; i < rest.length; i += 1) {
    const word = rest[i];
    const flag = /^-([A-Za-z]+)$/.exec(word);
    if (!flag) { files.push(word); continue; }
    const name = flag[1].toLowerCase();
    if (name === 'path' || name === 'literalpath') { if (rest[i + 1]) files.push(rest[i + 1]); i += 1; }
    else if (name === 'totalcount' || name === 'head' || name === 'first') { const n = numberOf(rest[i + 1]); if (n != null) request = { type: 'lines', start: 1, end: n }; i += 1; }
    else if (name === 'tail' || name === 'last') { const n = numberOf(rest[i + 1]); if (n != null) request = { type: 'tail', count: n }; i += 1; }
    else if (['encoding', 'readcount', 'delimiter', 'stream', 'filter', 'include', 'exclude'].includes(name)) i += 1;
  }
  return files.map((file) => ({ file, request }));
}

function headTailReads(name, rest) {
  let count = 10;
  let chars = null;
  let fromLine = null;
  const files = [];
  for (let i = 0; i < rest.length; i += 1) {
    const word = rest[i];
    let match;
    if (word === '-n' || word === '--lines') { const next = String(rest[i + 1] || ''); if (name === 'tail' && next.startsWith('+')) fromLine = numberOf(next); else count = numberOf(next) ?? count; i += 1; }
    else if ((match = /^-n\+?(\d+)$/.exec(word)) || (match = /^--lines=\+?(\d+)$/.exec(word))) { if (name === 'tail' && /\+/.test(word)) fromLine = Number(match[1]); else count = Number(match[1]); }
    else if ((match = /^-(\d+)$/.exec(word))) count = Number(match[1]);
    else if (word === '-c' || word === '--bytes') { chars = numberOf(rest[i + 1]); i += 1; }
    else if ((match = /^-c(\d+)$/.exec(word))) chars = Number(match[1]);
    else if (!/^-/.test(word)) files.push(word);
  }
  let request;
  if (chars != null) request = { type: 'chars', count: chars };
  else if (name === 'head') request = { type: 'lines', start: 1, end: count };
  else if (fromLine != null) request = { type: 'lines', start: fromLine, end: Number.MAX_SAFE_INTEGER };
  else request = { type: 'tail', count };
  return files.map((file) => ({ file, request }));
}

/** `sed -n 'A,Bp' file` (and `A,Bp;C,Dp`, `-e`): print ranges only; any other script is not judged. */
function sedReads(rest) {
  let quiet = false;
  const scripts = [];
  const files = [];
  for (let i = 0; i < rest.length; i += 1) {
    const word = rest[i];
    if (word === '-n' || word === '--quiet' || word === '--silent') quiet = true;
    else if (word === '-e') { if (rest[i + 1] !== undefined) scripts.push(rest[i + 1]); i += 1; }
    else if (/^-/.test(word)) { if (/n/.test(word.slice(1)) && /^-[a-zA-Z]+$/.test(word)) quiet = true; }
    else if (scripts.length === 0) scripts.push(word);
    else files.push(word);
  }
  if (!quiet || scripts.length === 0 || files.length === 0) return [];
  const ranges = [];
  for (const script of scripts) {
    for (const part of script.split(/[;\n]/).map((item) => item.trim()).filter(Boolean)) {
      const match = /^(\d+)(?:,(\d+|\$))?p$/.exec(part);
      if (!match) return [];
      const start = Number(match[1]);
      ranges.push({ start, end: match[2] === undefined ? start : (match[2] === '$' ? Number.MAX_SAFE_INTEGER : Number(match[2])) });
    }
  }
  return files.map((file) => ({ file, request: { type: 'ranges', ranges } }));
}

/**
 * The reads a shell command prints to the result: a reader whose output is
 * piped into a filter (`| grep`, `| head`, `| Select-Object`) or redirected
 * away is not one. `cd` moves the directory the next statements resolve from.
 */
function shellReads(command, cwd, { posix = true } = {}) {
  const reads = [];
  let dir = cwd || process.cwd();
  for (const statement of pipelines(lex(String(command || ''), { posix }))) {
    const first = statement[0].filter((token) => token.word !== undefined).map((token) => token.word);
    const head = commandName(first[0]);
    if (statement.length === 1 && (head === 'cd' || head === 'set-location' || head === 'sl' || head === 'pushd' || head === 'chdir')) {
      const target = first.slice(1).find((word) => !/^-/.test(word) && !/^\/[a-z]$/i.test(word));
      if (target) dir = path.resolve(dir, nativePath(target));
      continue;
    }
    statement.forEach((stage, index) => {
      const after = statement.slice(index + 1);
      const reaches = after.every((next) => {
        const words = next.filter((token) => token.word !== undefined).map((token) => token.word);
        const name = commandName(words[0]);
        return PASS_THROUGH.has(name) && (name !== 'cat' || words.slice(1).every((word) => /^-/.test(word)));
      });
      if (!reaches) return;
      for (const read of stageReads(stage, posix)) reads.push({ ...read, cwd: dir });
    });
  }
  return reads;
}

// ─── Hosts ───────────────────────────────────────────────────────────────────
//
// One guard, four harnesses, each with its own event and answer:
//   claude       Read / Bash (POSIX) / PowerShell; answers hookSpecificOutput.
//   codex        Bash or exec_command/shell (the session's shell: PowerShell on
//                Windows) and code-mode `exec` scripts calling
//                tools.exec_command({cmd}); answers hookSpecificOutput (0.172+).
//   antigravity  { toolCall: { name, args } } — view_file (AbsolutePath,
//                StartLine, EndLine) and run_command (CommandLine); answers
//                { decision, reason }.
//   opencode     the plugin sends a Claude-shaped event (Read / Shell).

const HOSTS = new Set(['claude', 'codex', 'antigravity', 'opencode']);
const SHELL_PROGRAMS = new Set(['bash', 'sh', 'zsh', 'dash', 'fish', 'powershell', 'pwsh', 'cmd']);

function hostOf(event, declared) {
  const named = String(declared || '').trim().toLowerCase();
  if (HOSTS.has(named)) return named;
  if (event && event.toolCall && typeof event.toolCall === 'object') return 'antigravity';
  return 'claude';
}

/** A command given as text, or as argv (`["bash", "-lc", "cat x"]` → its script). */
function commandText(value) {
  if (Array.isArray(value)) {
    const parts = value.map((part) => String(part));
    return SHELL_PROGRAMS.has(commandName(parts[0])) && parts.length > 1 ? parts[parts.length - 1] : parts.join(' ');
  }
  return typeof value === 'string' ? value : '';
}

/** The command strings a Codex code-mode script passes to its tools (`cmd:` / `command:` literals). */
function scriptCommands(script) {
  const out = [];
  const pattern = /\b(?:cmd|command)\s*:\s*(`(?:\\[\s\S]|[^`\\])*`|'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*")/g;
  for (const match of String(script || '').matchAll(pattern)) {
    const body = match[1].slice(1, -1);
    out.push(body.replace(/\\([\s\S])/g, (_, c) => ({ n: '\n', t: '\t', r: '\r' }[c] || c)));
  }
  return out;
}

function scriptOf(input) {
  if (typeof input === 'string') return input;
  const source = input && typeof input === 'object' ? input : {};
  return [source.code, source.input, source.source, source.script, source.command, source.cmd].find((value) => typeof value === 'string') || '';
}

/** The pending call as `{ tool: Read|Bash|PowerShell|Shell|Script, input, cwd }`, or null when no read can be in it. */
function normalizeEvent(event, host) {
  if (!event || typeof event !== 'object') return null;
  if (host === 'antigravity' || event.toolCall) {
    const call = event.toolCall && typeof event.toolCall === 'object' ? event.toolCall : {};
    const args = call.args && typeof call.args === 'object' ? call.args : {};
    const cwd = event.cwd || (Array.isArray(event.workspacePaths) && event.workspacePaths[0]) || process.cwd();
    const name = String(call.name || '').toLowerCase();
    if (name === 'view_file' || name === 'read_file') {
      const start = Number(args.StartLine);
      const end = Number(args.EndLine);
      const from = Number.isFinite(start) && start > 0 ? start : null;
      return {
        tool: 'Read',
        cwd,
        input: {
          file_path: args.AbsolutePath || args.Path || args.TargetFile || args.FilePath || args.file_path,
          offset: from || undefined,
          limit: Number.isFinite(end) && end > 0 ? end - (from || 1) + 1 : undefined
        }
      };
    }
    if (name === 'run_command' || name === 'run_shell_command') return { tool: 'Shell', cwd, input: { command: commandText(args.CommandLine || args.Command || args.command) } };
    return null;
  }
  const tool = String(event.tool_name || '');
  const input = event.tool_input && typeof event.tool_input === 'object' ? event.tool_input : {};
  const cwd = typeof event.cwd === 'string' && event.cwd ? event.cwd : process.cwd();
  if (tool === 'Read') return { tool: 'Read', cwd, input };
  // Claude's Bash is a POSIX shell everywhere; Codex reports the session's shell as Bash too.
  if (tool === 'Bash') return { tool: host === 'claude' ? 'Bash' : 'Shell', cwd, input: { command: commandText(input.command !== undefined ? input.command : input.cmd) } };
  if (tool === 'PowerShell') return { tool: 'PowerShell', cwd, input: { command: commandText(input.command) } };
  if (['Shell', 'exec_command', 'shell', 'local_shell', 'unified_exec'].includes(tool)) return { tool: 'Shell', cwd, input: { command: commandText(input.cmd !== undefined ? input.cmd : input.command) } };
  if (tool === 'exec') return { tool: 'Script', cwd, input: { script: scriptOf(event.tool_input) } };
  return null;
}

// ─── Decision ────────────────────────────────────────────────────────────────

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

function requestsOf(event, host = hostOf(event)) {
  const call = normalizeEvent(event, host);
  if (!call) return [];
  const { input, cwd } = call;
  if (call.tool === 'Read') {
    const offset = Number(input.offset);
    const limit = Number(input.limit);
    const hasOffset = Number.isFinite(offset) && offset > 0;
    const hasLimit = Number.isFinite(limit) && limit > 0;
    const request = !hasOffset && !hasLimit
      ? { type: 'whole' }
      : { type: 'lines', start: hasOffset ? offset : 1, end: (hasOffset ? offset : 1) + (hasLimit ? limit : READ_DEFAULT_LINES) - 1 };
    return [{ file: input.file_path, request, cwd }];
  }
  if (call.tool === 'Bash') return shellReads(input.command, cwd, { posix: true });
  if (call.tool === 'PowerShell') return shellReads(input.command, cwd, { posix: false });
  if (call.tool === 'Shell') return anyShellReads(input.command, cwd);
  if (call.tool === 'Script') return scriptCommands(input.script).flatMap((command) => anyShellReads(command, cwd));
  return [];
}

function charsFor(text, request) {
  if (request.type === 'ranges') {
    const lines = splitLines(text);
    return request.ranges.reduce((sum, range) => sum + rangeChars(lines, range.start, range.end), 0);
  }
  return returnedChars(text, request);
}

async function defaultResolveAgent(root, event) {
  try {
    const { resolveActiveAgent } = require('./active-agent');
    return (await resolveActiveAgent(root, { event })).agent;
  } catch {
    return null;
  }
}

/**
 * The verdict on one pending tool call: null (let it pass) or
 * `{ rel, chars, returned, reason }` for the first large read it would make.
 */
async function judgeRead(event, { resolveAgent = defaultResolveAgent, host } = {}) {
  if (!event || typeof event !== 'object') return null;
  const harness = hostOf(event, host);
  let agent;
  for (const read of requestsOf(event, harness)) {
    const target = guardedTarget(read.file, read.cwd);
    if (!target) continue;
    let stat;
    try { stat = fs.statSync(target.abs); } catch { continue; }
    // Bytes bound chars from above: at most RANGE_LIMIT bytes can never return more.
    if (!stat.isFile() || stat.size <= RANGE_LIMIT) continue;
    if (stat.size > OUTLINE_MAX_BYTES) {
      return { rel: target.rel, chars: stat.size, returned: null, reason: `AIOSON read guard: ${target.rel} is ${stat.size.toLocaleString('en-US')} bytes — read it by part: aioson read:find ${target.rel} --query="<what you need>", then Read with offset/limit on the lines it names (at most ${RANGE_LIMIT.toLocaleString('en-US')} chars per read).` };
    }
    let text;
    try { text = fs.readFileSync(target.abs, 'utf8'); } catch { continue; }
    if (text.length <= RANGE_LIMIT || text.includes('\u0000')) continue;
    const returned = charsFor(text, read.request);
    if (returned <= RANGE_LIMIT) continue;
    if (frontmatterSaysAlways(text)) continue;
    const owned = OWNED.find((rule) => rule.pattern.test(target.inner));
    if (owned) {
      if (agent === undefined) agent = await resolveAgent(target.root, event);
      if (agent && owned.agents.includes(agent)) continue;
    }
    return { rel: target.rel, chars: text.length, returned, reason: refusalText({ rel: target.rel, text, kind: kindOf(target.abs), returned, host: harness }) };
  }
  return null;
}

// What a harness gets when the guard has nothing to say: `{}` for Claude
// Code, Codex and the OpenCode plugin. Antigravity is different — measured
// live with agy 1.x: `{}` and `{"decision":""}` both DENY the call, `allow`
// would approve it past agy's permission policy, and only an empty stdout lets
// it run as if no hook were there. So its pass is no output at all (null).
const PASS = {};
const passFor = (host) => (host === 'antigravity' ? null : PASS);

/** The hook's answer in the harness's own shape: pass, an advisory injection, or a refusal with the outline. */
async function hookResponse(event, { env = process.env, resolveAgent, host } = {}) {
  const harness = hostOf(event, host);
  const mode = String((env && env.AIOSON_READ_GUARD) || '').trim().toLowerCase();
  if (OFF.has(mode)) return passFor(harness);
  let verdict;
  try { verdict = await judgeRead(event, { resolveAgent, host: harness }); } catch { verdict = null; }
  if (!verdict) return passFor(harness);
  if (harness === 'antigravity') {
    // No advisory channel before a tool there: advise mode lets the call through.
    return ADVISE.has(mode) ? passFor(harness) : { decision: 'deny', reason: verdict.reason };
  }
  if (ADVISE.has(mode)) return { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: verdict.reason } };
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: verdict.reason } };
}

function readStdin(stream, timeoutMs = 3000) {
  return new Promise((resolve) => {
    if (!stream || stream.isTTY) { resolve(''); return; }
    let data = '';
    const timer = setTimeout(() => resolve(data), timeoutMs);
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => { data += chunk; });
    stream.on('end', () => { clearTimeout(timer); resolve(data); });
    stream.on('error', () => { clearTimeout(timer); resolve(data); });
  });
}

/** `--host=<name>` from the hook line, or null (the event's shape decides). */
function hostFromArgv(argv) {
  const flag = (argv || []).find((arg) => /^--host=/.test(String(arg)));
  return flag ? String(flag).slice('--host='.length) : null;
}

/** bin/aioson-read-guard.js: the pending tool event on stdin, the answer on stdout, exit 0 always. */
async function runReadGuardHook({ stdin = process.stdin, stdout = process.stdout, env = process.env, argv = process.argv.slice(2) } = {}) {
  const declared = hostFromArgv(argv);
  let response;
  try {
    const raw = await readStdin(stdin);
    const event = raw.trim() ? JSON.parse(raw) : null;
    response = event ? await hookResponse(event, { env, host: declared }) : passFor(hostOf(null, declared));
  } catch {
    response = passFor(hostOf(null, declared));
  }
  // null = say nothing: the one pass Antigravity reads as "no hook".
  if (response !== null) stdout.write(JSON.stringify(response));
  return response;
}

module.exports = {
  EXEMPT_TOP,
  OWNED,
  HOSTS,
  guardedTarget,
  shellReads,
  scriptCommands,
  normalizeEvent,
  requestsOf,
  judgeRead,
  hookResponse,
  runReadGuardHook,
  nativePath
};
