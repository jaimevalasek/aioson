'use strict';

/**
 * The command lines AIOSON's hooks run, one builder per kind — shared by the
 * harness installers (src/commands/hooks-install.js, src/lib/antigravity-hooks.js).
 */

const fs = require('node:fs');
const path = require('node:path');
const { getAgentDefinition, normalizeAgentName } = require('../agents');

const HOOK_AGENT_NAME_RE = /^[a-z][a-z0-9-]*$/;

function normalizeHookAgentName(input = 'dev') {
  const raw = normalizeAgentName(input || 'dev').replace(/^\//, '');
  const definition = getAgentDefinition(raw);
  const agentName = definition ? definition.id : raw;

  if (!HOOK_AGENT_NAME_RE.test(agentName)) {
    throw new Error(
      `invalid agent name "${String(input)}"; use a known agent id or kebab-case identifier`
    );
  }

  return agentName;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// ─── What runs the command ───────────────────────────────────────────────────

// Claude Code on Windows runs hook lines in Git Bash, where `aioson` resolves
// to npm's sh shim — which starts sed, uname and cygpath before node: measured,
// ~0.6 s per Read/Bash/Write through the shim against ~0.2 s calling node on
// the script. So the line runs what that shim would run: the node beside it
// (else `node`) on the script it names, both read from the shim found first on
// PATH at install. It stays what the shim runs: `npm i -g` updates in place,
// `npm link` is a junction at the same path, an nvm-windows switch moves
// node.exe and the global packages together; a removed package leaves a script
// that is not there, and the line passes silently, as a missing shim does. An
// npx run (its cache is transient), a shim of another shape (Volta, fnm), a
// path bash would need to escape, or any other OS keeps the bare name.
function npmShimLauncher(name, { platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32') return null;
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path');
  const dirs = String((pathKey && env[pathKey]) || '').split(';').map((dir) => dir.trim().replace(/^"|"$/g, '')).filter(Boolean);
  for (const dir of dirs) {
    let shim = null;
    try { shim = fs.readFileSync(path.join(dir, name), 'utf8'); } catch { /* not here */ }
    if (shim !== null) return shimLauncher(dir, shim);
    if (fs.existsSync(path.join(dir, `${name}.exe`))) return null;
  }
  return null;
}

/** What npm's sh shim found in `dir` runs, `{ node, script }`, or null when the line must keep the bare name. */
function shimLauncher(dir, shim) {
  const target = /"\$basedir\/([^"]+\.js)"/.exec(shim);
  if (!target) return null;
  const script = path.resolve(dir, target[1]);
  const nodeExe = path.join(dir, 'node.exe');
  const node = fs.existsSync(nodeExe) ? nodeExe : 'node';
  if (script.split(/[\\/]/).includes('_npx') || !fs.existsSync(script) || /'/.test(script + node)) return null;
  return { node, script };
}

/** The start of a line: `aioson`, or the launcher as one single-quoted node call. */
function commandHead(name, launcher) {
  if (!launcher) return name;
  const posix = (value) => String(value).replace(/\\/g, '/');
  return `${shellQuote(posix(launcher.node))} ${shellQuote(posix(launcher.script))}`;
}

// `$PWD` is the SHELL's working directory when the hook fires — NOT the project
// directory. Any `cd` during the session moves it, so every command below treats
// it as a starting point and walks up to the nearest `.aioson/` (see
// `src/lib/project-root.js`). Commands that write refuse to run outside a
// project rather than scaffolding a store in whatever directory was current.
// `then` closes the turn in-process after the event (`--then=agent:done`);
// `extra` carries further flags (`--event=SessionEnd`).
function makeEmitCommand(agentName, source, { then = null, extra = [], launcher = null } = {}) {
  const thenFlag = then ? ` --then=${then}` : '';
  const extraFlags = extra.length ? ` ${extra.join(' ')}` : '';
  return `${commandHead('aioson', launcher)} hooks:emit "$PWD"${thenFlag} --agent=${shellQuote(agentName)} --source=${shellQuote(source)}${extraFlags} 2>/dev/null || true`;
}

// SessionStart after a compaction: re-inject the checkpoint rebuilt from the
// events recorded before it. Other session starts answer `{}`.
function makeRecapCommand(agentName, source, { launcher = null } = {}) {
  return `${commandHead('aioson', launcher)} hooks:recap "$PWD" --agent=${shellQuote(agentName)} --source=${shellQuote(source)} --json 2>/dev/null || true`;
}

function makeGuardCommand(agentName, { launcher = null } = {}) {
  // PreToolUse: the harness pipes the pending edit event (JSON on stdin); the
  // guard derives a query from the artifact itself, runs context:brief, and
  // injects salient project-rule constraints before the write lands. Advisory —
  // always exits 0, never blocks the tool.
  return `${commandHead('aioson', launcher)} context:guard "$PWD" --tool=claude --agent=${shellQuote(agentName)} --json 2>/dev/null || true`;
}

// PreToolUse on Read, Bash and PowerShell: a read that would print more than
// 12k chars of a data file under `.aioson/` is refused with the file's outline,
// so the agent reads the lines it needs (src/lib/read-guard.js). Its own light
// entry point — it runs before every read — and it never fails the tool call.
function makeReadGuardCommand(host = null, { launcher = null } = {}) {
  return `${commandHead('aioson-read-guard', launcher)} "$PWD"${host ? ` --host=${host}` : ''} 2>/dev/null || true`;
}

module.exports = {
  normalizeHookAgentName,
  npmShimLauncher,
  makeEmitCommand,
  makeRecapCommand,
  makeGuardCommand,
  makeReadGuardCommand
};
