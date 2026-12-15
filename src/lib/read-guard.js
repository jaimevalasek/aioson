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
 *   - the artifact the active agent of THIS chat writes or reviews as a whole
 *     (the PRD for @product/@sheldon/@planner, the plan for @planner, the
 *     briefing for @briefing/@refiner/@product, the QA report for @qa) — the
 *     agent this chat (or this subagent) activated, src/lib/active-agent.js:
 *     the kernel it loaded (`.aioson/agents/<id>.md`) or the brief it ran;
 *   - anything outside `.aioson/`, any non-document file, any error.
 *
 * The refusal names the file the way the agent can run the commands it
 * gives (relative to the agent's directory, absolute when the file is in
 * another project), points at `read:section` for a line too long for any
 * native read, and opens in the project's language.
 *
 * AIOSON_READ_GUARD=off turns it off; =advise injects the outline without
 * refusing. Always answers `{}` on doubt: a hook must never break a session.
 */

const fs = require('node:fs');
const path = require('node:path');
const { RANGE_LIMIT, kindOf, splitLines } = require('./read-tools');
const shell = require('./read-guard-shell');

const { nativePath, shellReads, anyShellReads, commandName } = shell;

const EXEMPT_TOP = new Set(['agents', 'my-agents', 'rules', 'skills', 'installed-skills', 'docs', 'brains', 'genomes', 'tasks', 'templates', 'plans']);
const DOCUMENT_EXT = new Set(['.md', '.markdown', '.mdx', '.html', '.htm', '.json', '.jsonl', '.txt', '.yaml', '.yml', '.csv', '.xml', '.log']);
const ALWAYS_WHOLE = new Set(['project.context.md', 'dev-state.md', 'project-pulse.md']);
const OWNED = [
  { pattern: /^context\/prd(?:-[^/]+)?\.md$/i, agents: ['product', 'sheldon', 'planner'] },
  { pattern: /^context\/implementation-plan(?:-[^/]+)?\.md$/i, agents: ['planner'] },
  { pattern: /^briefings\/[^/]+\/briefings\.md$/i, agents: ['briefing', 'refiner', 'product'] },
  { pattern: /^context\/qa-report(?:-[^/]+)?\.md$/i, agents: ['qa'] }
];
// What Read returns without a range: its first 2000 lines (Claude Code and
// OpenCode's read; measured — Read returns a long line whole, uncut).
const READ_DEFAULT_LINES = 2000;
const DEFAULT_LINES_HOSTS = new Set(['claude', 'opencode']);
// Past this the file is not mapped (reading it to map it costs the hook too
// much): a range of it is measured by reading only that far.
const OUTLINE_MAX_BYTES = 8 * 1024 * 1024;
// How far the guard reads into a file past OUTLINE_MAX_BYTES to measure a range.
const MEASURE_MAX_BYTES = 64 * 1024 * 1024;
const OFF = new Set(['off', '0', 'false', 'no', 'disabled']);
const ADVISE = new Set(['advise', 'warn', 'advisory']);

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

/** The project a path under `.aioson/` belongs to (any part of it), or null. */
function aiosonRootOf(file, cwd) {
  if (!file || typeof file !== 'string') return null;
  const abs = path.resolve(cwd || process.cwd(), nativePath(file));
  const at = abs.replace(/\\/g, '/').toLowerCase().indexOf('/.aioson/');
  return at < 0 ? null : abs.slice(0, at);
}

/**
 * The file as the agent can name it in its next command: relative to the
 * directory it works in when the file is inside it and the read ran there,
 * absolute otherwise — a relative path run from another directory reads that
 * project's file of the same name, silently.
 */
function displayPath(abs, baseCwd, readCwd) {
  const base = path.resolve(baseCwd || process.cwd());
  if (path.resolve(readCwd || base) === base) {
    const rel = path.relative(base, abs);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.replace(/\\/g, '/');
  }
  return abs.replace(/\\/g, '/');
}

/** The project's language (interaction_language, then conversation_language), from the head of project.context.md. */
function projectLocale(root) {
  try {
    const fd = fs.openSync(path.join(root, '.aioson', 'context', 'project.context.md'), 'r');
    const buffer = Buffer.alloc(4096);
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    fs.closeSync(fd);
    const head = buffer.subarray(0, read).toString('utf8');
    const match = /^interaction_language:\s*["']?([A-Za-z][\w-]*)/m.exec(head) || /^conversation_language:\s*["']?([A-Za-z][\w-]*)/m.exec(head);
    return match ? match[1] : 'en';
  } catch {
    return 'en';
  }
}

function frontmatterSaysAlways(text) {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (!body.startsWith('---')) return false;
  const end = body.indexOf('\n---', 3);
  return end > 0 && /^load_tier:\s*always\s*$/m.test(body.slice(0, end));
}

// ─── Measuring a request ─────────────────────────────────────────────────────
//
// A request names the reader's own part of the file plus the `ops` of the
// stages it went through (read-guard-shell.js). Its answer is measured on
// the file's line lengths: a sequence of line ranges, cut by each op.

function seqLength(seq) {
  return seq.reduce((sum, [a, b]) => sum + (b - a + 1), 0);
}

/** Positions p1..p2 (1-based, inclusive) of a sequence of line ranges. */
function pick(seq, p1, p2) {
  const out = [];
  let position = 0;
  for (const [a, b] of seq) {
    const size = b - a + 1;
    const from = Math.max(p1, position + 1);
    const to = Math.min(p2, position + size);
    if (to >= from) out.push([a + (from - position - 1), a + (to - position - 1)]);
    position += size;
  }
  return out;
}

function baseSequence(request, n, total) {
  const clamp = (a, b) => (Math.max(1, a) <= Math.min(b, n) ? [[Math.max(1, a), Math.min(b, n)]] : []);
  switch (request.type) {
    case 'lines': return { seq: clamp(request.start, request.end), cap: Infinity };
    case 'tail': return { seq: clamp(n - request.count + 1, n), cap: Infinity };
    case 'ranges': return { seq: request.ranges.flatMap((range) => clamp(range.start, range.end)), cap: Infinity };
    case 'headBut': return { seq: clamp(1, n - request.count), cap: Infinity };
    case 'chars': return { seq: clamp(1, n), cap: request.count };
    case 'charsBut': return { seq: clamp(1, n), cap: Math.max(0, total - request.count) };
    default: return { seq: clamp(1, n), cap: Infinity };
  }
}

function applyOp(state, op, total) {
  const length = seqLength(state.seq);
  switch (op.op) {
    case 'head': return { ...state, seq: pick(state.seq, 1, op.n) };
    case 'tail': return { ...state, seq: pick(state.seq, length - op.n + 1, length) };
    case 'skip': return { ...state, seq: pick(state.seq, op.n + 1, length) };
    case 'skipLast': return { ...state, seq: pick(state.seq, 1, length - op.n) };
    case 'ranges': return { ...state, seq: op.ranges.flatMap((range) => pick(state.seq, range.start, range.end)) };
    case 'index': {
      const lo = op.lo < 0 ? length + op.lo : op.lo;
      const hi = op.hi < 0 ? length + op.hi : op.hi;
      return { ...state, seq: pick(state.seq, Math.min(lo, hi) + 1, Math.max(lo, hi) + 1) };
    }
    case 'cap': return { ...state, cap: Math.min(state.cap, op.n) };
    case 'capBut': return { ...state, cap: Math.min(state.cap, Math.max(0, total - op.n)) };
    default: return state;
  }
}

/**
 * The line lengths of a whole text, counted the way `tail`, `Get-Content` and
 * every reader count lines: a final newline ends the last line and opens no
 * new one. Counted as a line, the empty piece after it shifted every window
 * taken from the end by one — `tail -n 1` of a file whose last line is huge
 * measured that empty piece and the guard let the whole line through
 * (read-stream.js tailLengths does the same for files past OUTLINE_MAX_BYTES).
 */
function lineLengthsOf(text) {
  const lines = splitLines(text);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines.map((line) => line.length);
}

/** Characters a request prints from a file whose lines have these lengths. */
function charsOf(lengths, request) {
  const n = lengths.length;
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i += 1) prefix[i + 1] = prefix[i] + lengths[i] + 1;
  const total = Math.max(0, prefix[n] - 1);
  let state = baseSequence(request, n, total);
  for (const op of request.ops || []) state = applyOp(state, op, total);
  const printed = state.seq.reduce((sum, [a, b]) => sum + prefix[b] - prefix[a - 1], 0);
  return Math.min(printed, state.cap);
}

/** The contiguous lines a request prints, `[a, b]` (b may be Infinity), when it prints one span. */
function spanOf(request) {
  let start;
  let end;
  if (request.type === 'whole') { start = 1; end = Infinity; } else if (request.type === 'lines') { start = request.start; end = request.end; } else return null;
  for (const op of request.ops || []) {
    if (op.op === 'skip') start += op.n;
    else if (op.op === 'head') end = Math.min(end, start + op.n - 1);
    else if (op.op === 'index' && op.lo >= 0 && op.hi >= 0) { end = Math.min(end, start + op.hi); start += op.lo; } else if (op.op !== 'cap') return null;
  }
  return [start, end];
}

/** The last line a request reaches when it names one — a span, or ranges no stage cuts — else null. */
function lastLineOf(request, staged) {
  const span = spanOf(request);
  if (span) return span[1];
  return request.type === 'ranges' && !staged ? Math.max(...request.ranges.map((range) => range.end)) : null;
}

/** The lines a request prints from the end of the file (`tail -n N`, a whole print `| tail -n N`), else null. */
function tailCountOf(request, staged) {
  if (request.type === 'tail' && !staged) return request.count;
  const ops = request.ops || [];
  return request.type === 'whole' && ops.length === 1 && ops[0].op === 'tail' ? ops[0].n : null;
}

/**
 * Characters a request prints from a file past OUTLINE_MAX_BYTES, read only
 * as far as the request reaches: a number, or null when it cannot be
 * measured cheaply (a whole print, an open range — all of them large).
 */
function measureLargeFile(file, request) {
  const { lineLengths, tailLengths } = require('./read-stream');
  const staged = (request.ops || []).length > 0;
  if (request.type === 'chars' && !staged) return request.count;
  const last = lastLineOf(request, staged);
  if (last != null && Number.isFinite(last) && last < Number.MAX_SAFE_INTEGER) {
    const walked = lineLengths(file, { maxLines: last, maxBytes: MEASURE_MAX_BYTES });
    return walked.complete ? charsOf(walked.lengths, request) : null;
  }
  const tail = tailCountOf(request, staged);
  if (tail != null) {
    const lengths = tailLengths(file, tail, { maxBytes: MEASURE_MAX_BYTES });
    return lengths ? charsOf(lengths, { type: 'whole' }) : null;
  }
  return null;
}

// ─── Hosts ───────────────────────────────────────────────────────────────────
//
// One guard, four harnesses, each with its own event and answer:
//   claude       Read / Bash (POSIX) / PowerShell; answers hookSpecificOutput.
//   codex        Bash or exec_command/shell (the session's shell: PowerShell on
//                Windows; `workdir` is where it runs) and code-mode `exec`
//                scripts calling tools.exec_command({cmd}); answers
//                hookSpecificOutput (0.172+).
//   antigravity  { toolCall: { name, args } } — view_file (AbsolutePath,
//                StartLine, EndLine) and run_command (CommandLine, Cwd);
//                answers { decision, reason }.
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

function scriptOf(input) {
  if (typeof input === 'string') return input;
  const source = input && typeof input === 'object' ? input : {};
  return [source.code, source.input, source.source, source.script, source.command, source.cmd].find((value) => typeof value === 'string') || '';
}

// Measured in agy transcripts: an argument can arrive as a JSON string of its value (`"\"C:\\dev\\…\""`).
function decodeArg(value) {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try { const decoded = JSON.parse(text); if (typeof decoded === 'string') return decoded; } catch { /* the value itself */ }
  }
  return value;
}

function dirOf(base, value) {
  const dir = decodeArg(value);
  return typeof dir === 'string' && dir.trim() ? path.resolve(base, nativePath(dir)) : base;
}

// agy runs a hook in the folder of its hooks.json: the agent's own folder is the payload's `cwd`, else its first workspace.
function antigravityBase(event) {
  if (typeof event.cwd === 'string' && event.cwd) return event.cwd;
  return (Array.isArray(event.workspacePaths) && event.workspacePaths[0]) || process.cwd();
}

/** view_file / read_file as a Read: StartLine/EndLine become its offset/limit. */
function antigravityRead(args, base) {
  const start = Number(decodeArg(args.StartLine));
  const end = Number(decodeArg(args.EndLine));
  const from = Number.isFinite(start) && start > 0 ? start : null;
  return {
    tool: 'Read',
    cwd: base,
    base,
    input: {
      file_path: decodeArg(args.AbsolutePath || args.Path || args.TargetFile || args.FilePath || args.file_path),
      offset: from || undefined,
      limit: Number.isFinite(end) && end > 0 ? end - (from || 1) + 1 : undefined
    }
  };
}

/** agy's `{ toolCall: { name, args } }`: a read or a command, else null. */
function antigravityCall(event) {
  const call = event.toolCall && typeof event.toolCall === 'object' ? event.toolCall : {};
  const args = call.args && typeof call.args === 'object' ? call.args : {};
  const base = antigravityBase(event);
  const name = String(call.name || '').toLowerCase();
  if (name === 'view_file' || name === 'read_file') return antigravityRead(args, base);
  if (name === 'run_command' || name === 'run_shell_command') {
    return { tool: 'Shell', cwd: dirOf(base, args.Cwd || args.cwd), base, input: { command: commandText(decodeArg(args.CommandLine || args.Command || args.command)) } };
  }
  return null;
}

/** The command of a call's input: the `first` field when the harness set it, else the `second`. */
function commandField(input, first, second) {
  return commandText(input[first] !== undefined ? input[first] : input[second]);
}

/** Claude Code, Codex and the OpenCode plugin: `{ tool_name, tool_input, cwd }`. */
function hostCall(event, host) {
  const tool = String(event.tool_name || '');
  const input = event.tool_input && typeof event.tool_input === 'object' ? event.tool_input : {};
  const base = typeof event.cwd === 'string' && event.cwd ? event.cwd : process.cwd();
  const cwd = dirOf(base, input.workdir || input.cwd);
  if (tool === 'Read') return { tool: 'Read', cwd: base, base, input };
  // Claude's Bash is a POSIX shell everywhere; Codex reports the session's shell as Bash too.
  if (tool === 'Bash') return { tool: host === 'claude' ? 'Bash' : 'Shell', cwd, base, input: { command: commandField(input, 'command', 'cmd') } };
  if (tool === 'PowerShell') return { tool: 'PowerShell', cwd, base, input: { command: commandText(input.command) } };
  if (['Shell', 'exec_command', 'shell', 'local_shell', 'unified_exec'].includes(tool)) return { tool: 'Shell', cwd, base, input: { command: commandField(input, 'cmd', 'command') } };
  if (tool === 'exec') return { tool: 'Script', cwd: base, base, input: { script: scriptOf(event.tool_input) } };
  return null;
}

/** The pending call as `{ tool, input, cwd, base }` — `cwd` where it runs, `base` the event's own directory — or null. */
function normalizeEvent(event, host) {
  if (!event || typeof event !== 'object') return null;
  if (host === 'antigravity' || event.toolCall) return antigravityCall(event);
  return hostCall(event, host);
}

// ─── Decision ────────────────────────────────────────────────────────────────

function readRequest(input, host) {
  const offset = Number(input.offset);
  const limit = Number(input.limit);
  const hasOffset = Number.isFinite(offset) && offset > 0;
  const hasLimit = Number.isFinite(limit) && limit > 0;
  if (!hasOffset && !hasLimit) {
    return DEFAULT_LINES_HOSTS.has(host) ? { type: 'lines', start: 1, end: READ_DEFAULT_LINES, whole: true } : { type: 'whole' };
  }
  const start = hasOffset ? offset : 1;
  return { type: 'lines', start, end: start + (hasLimit ? limit : READ_DEFAULT_LINES) - 1 };
}

/** The reads of a call — `[{ file, request, cwd }]` — and the call itself. */
function inspect(event, host = hostOf(event)) {
  const call = normalizeEvent(event, host);
  if (!call) return { call: null, reads: [] };
  const { input, cwd } = call;
  let reads = [];
  if (call.tool === 'Read') reads = [{ file: input.file_path, request: readRequest(input, host), cwd }];
  else if (call.tool === 'Bash') reads = shellReads(input.command, cwd, { posix: true });
  else if (call.tool === 'PowerShell') reads = shellReads(input.command, cwd, { posix: false });
  else if (call.tool === 'Shell') reads = anyShellReads(input.command, cwd);
  else if (call.tool === 'Script') {
    const { scriptCommands } = require('./read-guard-script');
    reads = scriptCommands(input.script).flatMap(({ command, workdir }) => anyShellReads(command, dirOf(cwd, workdir)));
  }
  return { call, reads };
}

function requestsOf(event, host = hostOf(event)) {
  return inspect(event, host).reads;
}

async function defaultResolveAgent(root, event, context = {}) {
  try {
    const { resolveActiveAgent } = require('./active-agent');
    return (await resolveActiveAgent(root, { event, env: context.env, now: context.now, host: context.host })).agent;
  } catch {
    return null;
  }
}

/** A file past OUTLINE_MAX_BYTES: measured only as far as the read reaches, and refused without an outline. */
function largeFileVerdict(read, target, size, { file, harness }) {
  const returned = measureLargeFile(target.abs, read.request);
  if (returned != null && returned <= RANGE_LIMIT) return null;
  const { largeRefusalText } = require('./read-refusal');
  return { rel: target.rel, chars: size, returned, reason: largeRefusalText({ file, bytes: size, host: harness, locale: projectLocale(target.root) }) };
}

/** Whether the target is the artifact the active agent of this chat writes or reviews whole (OWNED). */
async function ownedByActiveAgent(target, { event, resolveAgent, context, agentCache }) {
  const owned = OWNED.find((rule) => rule.pattern.test(target.inner));
  if (!owned) return false;
  if (!agentCache.has(target.root)) agentCache.set(target.root, await resolveAgent(target.root, event, context));
  const agent = agentCache.get(target.root);
  return Boolean(agent && owned.agents.includes(agent));
}

/** The verdict on one read of a guarded target, or null to let it pass. */
async function judgeOne(read, target, { call, harness, event, resolveAgent, context, agentCache }) {
  let stat;
  try { stat = fs.statSync(target.abs); } catch { return null; }
  // Bytes bound chars from above: at most RANGE_LIMIT bytes can never return more.
  if (!stat.isFile() || stat.size <= RANGE_LIMIT) return null;
  const file = displayPath(target.abs, call.base, read.cwd);
  if (stat.size > OUTLINE_MAX_BYTES) return largeFileVerdict(read, target, stat.size, { file, harness });
  let text;
  try { text = fs.readFileSync(target.abs, 'utf8'); } catch { return null; }
  if (text.length <= RANGE_LIMIT || text.includes('\u0000')) return null;
  const lengths = lineLengthsOf(text);
  const returned = charsOf(lengths, read.request);
  if (returned <= RANGE_LIMIT) return null;
  if (frontmatterSaysAlways(text)) return null;
  if (await ownedByActiveAgent(target, { event, resolveAgent, context, agentCache })) return null;
  const span = read.request.whole ? null : spanOf(read.request);
  const range = span ? [span[0], Math.min(span[1], lengths.length)] : null;
  const { refusalText } = require('./read-refusal');
  return { rel: target.rel, chars: text.length, returned, reason: refusalText({ file, text, kind: kindOf(target.abs), returned, host: harness, range, locale: projectLocale(target.root), firstLines: Boolean(read.request.whole) }) };
}

async function evaluate(event, { resolveAgent = defaultResolveAgent, host, env = process.env, now = Date.now() } = {}) {
  if (!event || typeof event !== 'object') return { verdict: null, roots: [], call: null, harness: hostOf(event, host) };
  const harness = hostOf(event, host);
  const { call, reads } = inspect(event, harness);
  const roots = new Set();
  const context = { env, now, host: harness };
  const agentCache = new Map();
  for (const read of reads) {
    const root = aiosonRootOf(read.file, read.cwd);
    if (root) roots.add(root);
    const target = guardedTarget(read.file, read.cwd);
    if (!target) continue;
    const verdict = await judgeOne(read, target, { call, harness, event, resolveAgent, context, agentCache });
    if (verdict) return { verdict, roots: [...roots], call, harness };
  }
  return { verdict: null, roots: [...roots], call, harness };
}

/**
 * The verdict on one pending tool call: null (let it pass) or
 * `{ rel, chars, returned, reason }` for the first large read it would make.
 */
async function judgeRead(event, options = {}) {
  return (await evaluate(event, options)).verdict;
}

// ─── Whose chat is this ──────────────────────────────────────────────────────

const ACTIVATION_HINT = /context[:-](?:brief|select)/i;

/** A `context:brief|select --agent=X` in the call: this chat (or subagent) took X over. */
function observeActivations(event, call, harness, { env, now }) {
  if (!call || !['Bash', 'PowerShell', 'Shell', 'Script'].includes(call.tool)) return;
  const text = call.tool === 'Script' ? call.input.script : call.input.command;
  if (!ACTIVATION_HINT.test(String(text || ''))) return;
  let found;
  if (call.tool === 'Script') {
    const { scriptCommands } = require('./read-guard-script');
    found = scriptCommands(text).filter(({ command }) => ACTIVATION_HINT.test(command)).flatMap(({ command, workdir }) => shell.activationsIn(command, dirOf(call.cwd, workdir)));
  } else {
    found = shell.activationsIn(text, call.cwd, { posix: call.tool !== 'PowerShell' });
  }
  if (found.length === 0) return;
  const active = require('./active-agent');
  const identity = active.chatIdentityOf({ event, env, host: harness });
  if (!identity) return;
  const { resolveProjectRoot } = require('./project-root');
  for (const { agent, dir } of found) {
    const root = resolveProjectRoot(dir);
    if (root) active.noteActivation(root, identity, agent, { now });
  }
}

const KERNEL_HINT = /agents[\\/]/i;
const KERNEL_PATH = /^agents\/([a-z][\w-]*)\.md$/i;

/** Whether a read starts at the file's first line — the way an agent loads its kernel. */
function readsFromTop(request) {
  if (!request) return false;
  if (['whole', 'chars', 'headBut'].includes(request.type)) return true;
  return request.type === 'lines' && request.start === 1;
}

/** The text of a call that can name a file: a Read's path, a script, a command. */
function callText(call) {
  if (call.tool === 'Read') return call.input.file_path;
  return call.tool === 'Script' ? call.input.script : call.input.command;
}

/** The kernel one read loads, `{ agent, root }`, or null. */
function kernelOf(read) {
  if (!readsFromTop(read.request) || typeof read.file !== 'string') return null;
  const abs = path.resolve(read.cwd || process.cwd(), nativePath(read.file)).replace(/\\/g, '/');
  const at = abs.toLowerCase().indexOf('/.aioson/');
  const match = at < 0 ? null : KERNEL_PATH.exec(abs.slice(at + '/.aioson/'.length));
  const { getAgentDefinition, canonicalAgentId } = require('../agents');
  if (!match || !getAgentDefinition(match[1])) return null;
  const root = path.resolve(abs.slice(0, at));
  if (!fs.existsSync(path.join(root, '.aioson', 'context', 'project.context.md'))) return null;
  return { agent: canonicalAgentId(match[1]), root };
}

/**
 * The agents whose kernel (`.aioson/agents/<id>.md`) the call loads from its
 * top, `[{ agent, root }]`. Every activation on every host reads that file
 * first — the slash command, the skill, the gateway's "executes
 * .aioson/agents/{agent}.md" — so it names the agent even when the kernel's
 * `context:brief --agent=<id>` comes late or never runs (measured: a @qa that
 * read its kernel, skipped the brief, and was refused its own QA report).
 * Only known agents, only in a set-up project (its project.context.md).
 */
function kernelLoads(event, call, harness) {
  if (!call || !KERNEL_HINT.test(String(callText(call) || ''))) return [];
  return inspect(event, harness).reads.map(kernelOf).filter(Boolean);
}

/** A kernel load in the call: this chat (or subagent) took that agent over. */
function observeKernelLoads(event, call, harness, { env, now }) {
  const found = kernelLoads(event, call, harness);
  if (found.length === 0) return;
  const active = require('./active-agent');
  const identity = active.chatIdentityOf({ event, env, host: harness });
  if (!identity) return;
  for (const { agent, root } of found) active.noteActivation(root, identity, agent, { now, via: 'kernel' });
}

/** The chat kept working in these projects: its activation there stays current. */
function observeActivity(event, roots, harness, { env, now }) {
  if (roots.length === 0) return;
  const active = require('./active-agent');
  const identity = active.chatIdentityOf({ event, env, host: harness });
  if (!identity) return;
  for (const root of roots) active.noteActivity(root, identity, { now });
}

// What a harness gets when the guard has nothing to say: `{}` for Claude
// Code, Codex and the OpenCode plugin. Antigravity is different — measured
// live with agy 1.x: `{}` and `{"decision":""}` both DENY the call, `allow`
// would approve it past agy's permission policy, and only an empty stdout lets
// it run as if no hook were there. So its pass is no output at all (null).
const PASS = {};
const passFor = (host) => (host === 'antigravity' ? null : PASS);

/** The hook's answer in the harness's own shape: pass, an advisory injection, or a refusal with the outline. */
async function hookResponse(event, { env = process.env, resolveAgent, host, now = Date.now() } = {}) {
  const harness = hostOf(event, host);
  const mode = String((env && env.AIOSON_READ_GUARD) || '').trim().toLowerCase();
  if (OFF.has(mode)) return passFor(harness);
  let result;
  try {
    const call = normalizeEvent(event, harness);
    try { observeKernelLoads(event, call, harness, { env, now }); } catch { /* telemetry never blocks */ }
    try { observeActivations(event, call, harness, { env, now }); } catch { /* telemetry never blocks */ }
    result = await evaluate(event, { resolveAgent, host: harness, env, now });
    // After the verdict: the current call never revives an activation that had already ended.
    try { observeActivity(event, result.roots, harness, { env, now }); } catch { /* best-effort */ }
  } catch {
    result = { verdict: null };
  }
  const { verdict } = result;
  if (!verdict) return passFor(harness);
  if (harness === 'antigravity') {
    // No advisory channel before a tool there: advise mode lets the call through.
    return ADVISE.has(mode) ? passFor(harness) : { decision: 'deny', reason: verdict.reason };
  }
  if (ADVISE.has(mode)) return { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: verdict.reason } };
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: verdict.reason } };
}

/**
 * The event on stdin. Resolves as soon as what arrived parses as one JSON
 * value — a harness that never closes stdin still gets its answer — or at
 * the end of the stream, or after `timeoutMs`; then lets go of the stream,
 * so the process can end.
 */
function readStdin(stream, timeoutMs = 3000) {
  return new Promise((resolve) => {
    if (!stream || stream.isTTY) { resolve(''); return; }
    let data = '';
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.removeListener('data', onData);
      stream.removeListener('end', finish);
      stream.removeListener('error', finish);
      if (typeof stream.pause === 'function') stream.pause();
      resolve(data);
    };
    function onData(chunk) {
      data += chunk;
      if (!/[}\]]\s*$/.test(data)) return;
      try { JSON.parse(data.replace(/^\uFEFF/, '')); finish(); } catch { /* more to come */ }
    }
    timer = setTimeout(finish, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    if (typeof stream.setEncoding === 'function') stream.setEncoding('utf8');
    stream.on('data', onData);
    stream.on('end', finish);
    stream.on('error', finish);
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
    const raw = (await readStdin(stdin)).replace(/^\uFEFF/, '');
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
  normalizeEvent,
  requestsOf,
  judgeRead,
  hookResponse,
  runReadGuardHook,
  displayPath,
  charsOf
};
