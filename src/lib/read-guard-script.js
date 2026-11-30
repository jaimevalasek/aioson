'use strict';

/**
 * Codex code-mode scripts (its `exec` tool): JavaScript that runs commands
 * through `tools.exec_command({ cmd, workdir })`. The read guard used to read
 * only `cmd:"<literal>"`; in real rollouts 12% of the scripts over `.aioson/`
 * data passed the command another way — `String.raw\`…\``, a variable
 * (`exec_command({cmd})`), a list of commands, a template naming a path
 * variable — so every string literal is read as a possible command
 * (src/lib/read-guard-shell.js judges it), `${name}` resolved from the
 * script's own string variables.
 */

const JS_ESCAPES = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };

function unescapeJs(body) {
  return body.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (_, code) => {
    if (code[0] === 'u' && code.length > 1) return String.fromCodePoint(parseInt(code.replace(/[u{}]/g, ''), 16));
    if (code[0] === 'x' && code.length === 3) return String.fromCharCode(parseInt(code.slice(1), 16));
    if (code === '\n') return '';
    return JS_ESCAPES[code] !== undefined ? JS_ESCAPES[code] : code;
  });
}

/** A '…' or "…" literal starting at `start`: its body (escapes kept) and the index past it. */
function readQuoted(source, start) {
  const quote = source[start];
  let i = start + 1;
  while (i < source.length && source[i] !== quote) { if (source[i] === '\\') i += 1; i += 1; }
  return { body: source.slice(start + 1, i), end: i + 1 };
}

/** The index past the `${ … }` that starts at `start`, strings and nested templates respected. */
function skipInterpolation(source, start) {
  let depth = 1;
  let j = start + 2;
  while (j < source.length && depth > 0) {
    const c = source[j];
    if (c === "'" || c === '"') { j = readQuoted(source, j).end; continue; }
    if (c === '`') { j = readTemplate(source, j).end; continue; }
    if (c === '{') depth += 1;
    else if (c === '}') depth -= 1;
    j += 1;
  }
  return j;
}

/** A template literal starting at `start`: its body with each `${…}` kept as `${expr}`, and the index past it. */
function readTemplate(source, start) {
  let i = start + 1;
  let body = '';
  while (i < source.length && source[i] !== '`') {
    if (source[i] === '\\') { body += source.slice(i, i + 2); i += 2; continue; }
    if (source[i] === '$' && source[i + 1] === '{') {
      const end = skipInterpolation(source, i);
      body += `\${${source.slice(i + 2, end - 1).trim()}}`;
      i = end;
      continue;
    }
    body += source[i];
    i += 1;
  }
  return { body, end: i + 1 };
}

/** The index past a regex literal starting at `start` (a quote inside it never opens a string). */
function skipRegex(source, start) {
  let j = start + 1;
  let inClass = false;
  while (j < source.length && source[j] !== '\n') {
    if (source[j] === '\\') { j += 2; continue; }
    if (source[j] === '[') inClass = true;
    else if (source[j] === ']') inClass = false;
    else if (source[j] === '/' && !inClass) break;
    j += 1;
  }
  return j + 1;
}

/** The index past a comment starting at `start`, or -1 when none starts there. */
function skipComment(source, start) {
  if (source[start] !== '/') return -1;
  if (source[start + 1] === '/') { const nl = source.indexOf('\n', start); return nl < 0 ? source.length : nl; }
  if (source[start + 1] === '*') { const end = source.indexOf('*/', start + 2); return end < 0 ? source.length : end + 2; }
  return -1;
}

/** A template's value: raw for `String.raw`, otherwise with its escapes applied (an escaped `\${` stays text). */
function templateValue(source, start, body) {
  if (/String\.raw\s*$/.test(source.slice(Math.max(0, start - 20), start))) return body;
  return unescapeJs(body);
}

/** A `/` after this token (`last`) opens a regex literal, not a division: the start, an operator or an opening bracket. */
function regexMayStart(last) {
  return last === '' || /[(,=:[!&|?{};+\-*%<>~^]/.test(last);
}

/** A '…', "…" or `…` literal at `start`, handed to `literal` as its value. Returns the index past it. */
function readLiteral(source, start, literal) {
  if (source[start] === '`') {
    const { body, end } = readTemplate(source, start);
    literal(templateValue(source, start, body));
    return end;
  }
  const { body, end } = readQuoted(source, start);
  literal(unescapeJs(body));
  return end;
}

/** An identifier at `start`; `const|let|var` arms the next one as a variable name. Returns the index past it. */
function readWord(source, start, state) {
  let j = start;
  while (j < source.length && /[\w$]/.test(source[j])) j += 1;
  const word = source.slice(start, j);
  if (state.declaring) { state.name = word; state.declaring = false; } else if (/^(const|let|var)$/.test(word)) state.declaring = true;
  state.ident = word;
  state.last = 'x';
  return j;
}

/** A punctuation character: `ident:` makes a key, braces open and close frames, anything else ends a pending name or key. */
function readPunctuation(c, state, frames) {
  if (c === ':' && state.ident) { state.key = state.ident; state.ident = ''; state.last = c; return; }
  if (c === '{') frames.push(state.nextFrame++);
  else if (c === '}' && frames.length > 1) frames.pop();
  // `NAME = 'x'` keeps the name across the `=`; a list or a call keeps a pending key.
  if (c !== '=') state.name = null;
  if (c !== '[' && c !== '(' && c !== '.') state.key = null;
  state.ident = '';
  state.last = c;
}

/**
 * Every string literal of a script, in order: `{ value, key, frame, name }` —
 * `key` the object key it is the value of (`cmd`, `workdir`), `frame` the id
 * of the innermost `{ }`, `name` the variable a `const|let|var NAME =` gives it.
 */
function scriptLiterals(script) {
  const source = String(script || '');
  const literals = [];
  const frames = [0];
  const state = { nextFrame: 1, ident: '', declaring: false, key: null, name: null, last: '' };
  const literal = (value) => {
    literals.push({ value, key: state.key, frame: frames[frames.length - 1], name: state.name });
    state.key = null;
    state.name = null;
    state.last = 'x';
  };
  for (let i = 0; i < source.length;) {
    const c = source[i];
    const comment = skipComment(source, i);
    if (comment >= 0) { i = comment; continue; }
    if (c === '/' && regexMayStart(state.last)) { i = skipRegex(source, i); state.last = 'x'; continue; }
    if (c === "'" || c === '"' || c === '`') { i = readLiteral(source, i, literal); continue; }
    if (/[A-Za-z_$]/.test(c)) { i = readWord(source, i, state); continue; }
    i += 1;
    if (!/\s/.test(c)) readPunctuation(c, state, frames);
  }
  return literals;
}

/**
 * The commands a script may run: `[{ command, workdir }]`, each literal read
 * as one, `${name}` resolved from the script's string variables, `workdir`
 * the one of its call when the literal is that call's `cmd`.
 */
function scriptCommands(script) {
  const literals = scriptLiterals(script);
  const vars = {};
  for (const item of literals) if (item.name && !(item.name in vars)) vars[item.name] = item.value;
  const resolve = (value) => value.replace(/\$\{\s*([A-Za-z_$][\w$]*)\s*\}/g, (whole, name) => (typeof vars[name] === 'string' ? vars[name] : whole));
  const workdirs = {};
  for (const item of literals) if (item.key === 'workdir') workdirs[item.frame] = resolve(item.value);
  return literals
    .filter((item) => item.key !== 'workdir' && item.value.trim())
    .map((item) => ({ command: resolve(item.value), workdir: ['cmd', 'command'].includes(item.key) ? workdirs[item.frame] || null : null }));
}

module.exports = { scriptCommands };
