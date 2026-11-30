'use strict';

// agy (Antigravity) hooks against what agy itself hands a hook. The payloads
// below carry the keys a matcher-"*" probe captured in a live agy 1.5.19 (CLI,
// ACP) session: the CLI creates a file with `write_file` (`Path`, `Content`),
// edits with `edit_file` (`Path`, `Target`, `Replacement`), reads with
// `read_file` (`Path`) and runs `run_command` (`CommandLine`); every payload
// carries `lastUserInput`, and a PostToolUse carries `error: ""` on success
// (the call id looks like `call_16578474301463907782`).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');
const { runHooksInstall } = require('../src/commands/hooks-install');
const { buildAntigravityHooks, buildAntigravityReadGuard } = require('../src/lib/antigravity-hooks');
const { fromAntigravity } = require('../src/commands/hooks-emit');
const { configPaths } = require('../src/lib/hook-settings-files');

const CLI = path.join(__dirname, '..', 'bin', 'aioson.js');
const GUARD = path.join(__dirname, '..', 'bin', 'aioson-read-guard.js');

function makeProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-agy-'));
  fs.mkdirSync(path.join(dir, '.aioson'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.aioson', 'config.md'), '# project\n', 'utf8');
  return dir;
}

/** One agy hook payload, shaped as captured live. */
function agyPayload(project, event, toolCall, extra = {}) {
  return {
    artifactDirectoryPath: path.join(project, '.gemini', 'antigravity-cli', 'artifacts'),
    conversationId: 'ca8b359d-57af-4cc0-855a-df80ce8e8645',
    cwd: project,
    ...(event === 'PostToolUse' ? { error: '' } : {}),
    hookEventName: event,
    lastUserInput: 'In the current folder do exactly these steps, using your file tools (not the shell)',
    modelName: 'auto',
    stepIdx: 3,
    ...(toolCall ? { toolCall } : {}),
    transcriptPath: path.join(project, '.gemini', 'antigravity-cli', 'transcript.jsonl'),
    workspacePaths: [project],
    ...extra
  };
}

function cleanEnv(extra = {}) {
  const env = { ...process.env, AIOSON_OUTCOME_SHARE: 'off', AIOSON_FEEDBACK: 'off', ...extra };
  for (const key of ['AIOSON_LIVE_SESSION_KEY', 'AIOSON_LIVE_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'ANTIGRAVITY_CONVERSATION_ID']) delete env[key];
  return env;
}

/** hooks:emit as agy's line runs it: in agy's own folder, the project only in the payload. */
function emitAsAgy(payload, extra = []) {
  return spawnSync(process.execPath, [CLI, 'hooks:emit', '.', '--agent=dev', '--source=antigravity', ...extra], {
    cwd: os.tmpdir(),
    input: JSON.stringify(payload),
    env: cleanEnv(),
    encoding: 'utf8'
  });
}

function events(project) {
  const db = new Database(path.join(project, '.aioson', 'runtime', 'aios.sqlite'), { readonly: true });
  try {
    return db.prepare('SELECT event_type, message, payload_json FROM agent_events ORDER BY id').all();
  } finally {
    db.close();
  }
}

test('a file the agy CLI creates (write_file, measured live) is recorded as a written file', () => {
  const project = '/w/app';
  const created = fromAntigravity(agyPayload(project, 'PostToolUse', { id: 'call_16578474301463907782', name: 'write_file', args: { Path: '/w/app/notes.txt', Content: 'alpha beta delta\n' } }));
  assert.equal(created.hook_event_name, 'PostToolUse', 'error "" on a success is not a failure');
  assert.equal(created.tool_name, 'Write');
  assert.deepEqual(created.tool_input, { file_path: '/w/app/notes.txt' });
  const edited = fromAntigravity(agyPayload(project, 'PostToolUse', { id: 'call_16578474301463907783', name: 'edit_file', args: { Path: '/w/app/notes.txt', Target: 'beta', Replacement: 'gamma' } }));
  assert.equal(edited.tool_name, 'Edit');
  assert.deepEqual(edited.tool_input, { file_path: '/w/app/notes.txt' });
  const ran = fromAntigravity(agyPayload(project, 'PostToolUse', { id: 'call_16578474301463907784', name: 'run_command', args: { CommandLine: 'node --version', WaitMsBeforeAsync: 500, toolSummary: 'node version' } }));
  assert.deepEqual([ran.tool_name, ran.tool_input], ['Bash', { command: 'node --version' }]);
});

test('every tool the agy telemetry matcher admits is read by hooks:emit, and the measured CLI names are all in it', () => {
  const telemetry = buildAntigravityHooks('dev', 'linux');
  const names = telemetry.PostToolUse[0].matcher.split('|');
  for (const measured of ['write_file', 'edit_file', 'run_command']) assert.ok(names.includes(measured), `${measured} is matched`);
  for (const name of names) {
    const translated = fromAntigravity(agyPayload('/w/app', 'PostToolUse', { name, args: { Path: '/w/app/a.txt', TargetFile: '/w/app/a.txt', CommandLine: 'ls' } }));
    assert.ok(['Write', 'Edit', 'MultiEdit', 'Bash'].includes(translated.tool_name), `${name} reads as ${translated.tool_name}`);
  }
  // `manage_task` lists, kills and feeds input to the background tasks run_command started: no command of its own.
  assert.equal(names.includes('manage_task'), false);
  const guard = buildAntigravityReadGuard('linux').PreToolUse[0].matcher.split('|');
  for (const measured of ['read_file', 'run_command']) assert.ok(guard.includes(measured), `${measured} is guarded`);
});

test('hooks:emit records a file agy created, from agy\'s own folder, with the file it named', (t) => {
  const project = makeProject();
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const result = emitAsAgy(agyPayload(project, 'PostToolUse', { id: 'call_16578474301463907782', name: 'write_file', args: { Path: path.join(project, 'notes.txt'), Content: 'alpha\n' } }));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '', 'agy reads any output as an answer');
  const artifact = events(project).find((row) => row.event_type === 'artifact');
  assert.ok(artifact, 'the creation is an artifact event');
  assert.equal(artifact.message, 'Write: notes.txt');
  assert.equal(JSON.parse(artifact.payload_json).file, path.join(project, 'notes.txt'));
});

test('an agent the person activates in agy (/qa in the prompt) is recorded once for the conversation', (t) => {
  const project = makeProject();
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const activate = { lastUserInput: '/qa revise o fluxo de login' };
  const run = (name, args) => emitAsAgy(agyPayload(project, 'PostToolUse', { name, args }, activate));
  assert.equal(run('run_command', { CommandLine: 'npm test' }).status, 0);
  assert.equal(run('edit_file', { Path: path.join(project, 'a.js'), Target: 'a', Replacement: 'b' }).status, 0);
  assert.equal(emitAsAgy(agyPayload(project, 'Stop', null, activate)).status, 0);
  const activations = events(project).filter((row) => row.event_type === 'agent_activated');
  assert.equal(activations.length, 1, 'once per change, not once per tool call');
  assert.equal(activations[0].message, '@qa');
  assert.equal(JSON.parse(activations[0].payload_json).session_id, 'ca8b359d-57af-4cc0-855a-df80ce8e8645');
  const plain = makeProject();
  t.after(() => fs.rmSync(plain, { recursive: true, force: true }));
  emitAsAgy(agyPayload(plain, 'PostToolUse', { name: 'run_command', args: { CommandLine: 'ls' } }, { lastUserInput: 'what does /qa do?' }));
  assert.equal(events(plain).filter((row) => row.event_type === 'agent_activated').length, 0, 'a prompt that only mentions an agent activates none');
});

test('the hook line probe runs a line as agy\'s shell does and tells an empty answer from one that prints', async () => {
  const { probeHookLine } = require('../src/lib/hook-shell');
  const windows = process.platform === 'win32';
  const noisy = await probeHookLine(windows ? 'echo Active code page: 65001& exit /b 0' : 'echo "Active code page: 65001"');
  assert.equal(noisy.clean, false);
  assert.match(noisy.stdout, /Active code page: 65001/);
  const guard = windows
    ? `node "${GUARD}" . --host=antigravity 2>nul & exit /b 0`
    : `node '${GUARD}' "$PWD" --host=antigravity 2>/dev/null || true`;
  const quiet = await probeHookLine(guard);
  assert.equal(quiet.clean, true, `a pass answer is empty: ${JSON.stringify(quiet)}`);
});

// A fake `aioson-read-guard` first on PATH stands for any line whose cmd prints
// before it answers (an AutoRun such as `chcp 65001` without `>nul`).
test('a read guard line that prints anything is not installed in agy, and the warning says what it printed', async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'aioson-agy-home-'));
  const bin = path.join(home, 'noisy-bin');
  await fsp.mkdir(bin, { recursive: true });
  if (process.platform === 'win32') {
    await fsp.writeFile(path.join(bin, 'aioson-read-guard.cmd'), '@echo Active code page: 65001\r\n', 'utf8');
  } else {
    await fsp.writeFile(path.join(bin, 'aioson-read-guard'), '#!/bin/sh\necho "Active code page: 65001"\n', { mode: 0o755 });
  }
  const keys = ['HOME', 'USERPROFILE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME'];
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') || 'PATH';
  const saved = Object.fromEntries([...keys, pathKey].map((key) => [key, process.env[key]]));
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fsp.rm(home, { recursive: true, force: true });
  });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  for (const key of keys.slice(2)) delete process.env[key];
  const shared = configPaths().antigravity_shared;
  await fsp.mkdir(path.dirname(shared), { recursive: true });
  await fsp.writeFile(shared, JSON.stringify({ 'aioson-read-guard': buildAntigravityReadGuard() }, null, 2), 'utf8');
  process.env[pathKey] = `${bin}${path.delimiter}${saved[pathKey]}`;
  const lines = [];
  const result = await runHooksInstall({ args: [home], options: { tool: 'antigravity', agent: 'dev' }, logger: { log: (line) => lines.push(String(line)) } });
  const written = JSON.parse(await fsp.readFile(shared, 'utf8'));
  assert.equal(written['aioson-read-guard'], undefined, 'a guard agy would fail every read_file on is not left in place');
  assert.ok(written.aioson && written.aioson.PostToolUse, 'the telemetry stays: a PostToolUse answer never fails the tool');
  assert.ok(lines.some((line) => /read guard/i.test(line) && /Active code page: 65001/.test(line)), lines.join('\n'));
  assert.equal(result.results[0].readGuard, false);
  assert.ok(!lines.some((line) => /Before each read of a large/.test(line)), 'the summary does not claim the guard');
});

test('doctor reads cmd.exe\'s AutoRun (read-only) and warns only when it is set and agy runs AIOSON\'s hooks', async () => {
  const { parseRegAutoRun, cmdAutoRunChecks } = require('../src/lib/hook-shell');
  const reg = '\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Command Processor\r\n    AutoRun    REG_SZ    chcp 65001\r\n\r\n';
  assert.equal(parseRegAutoRun(reg), 'chcp 65001');
  assert.equal(parseRegAutoRun('ERROR: The system was unable to find the specified registry key or value.'), null);
  const read = (scope) => (scope === 'HKCU' ? 'chcp 65001' : null);
  const [check] = await cmdAutoRunChecks({ platform: 'win32', readAutoRun: read, aiosonHooksInAgy: async () => true });
  assert.equal(check.id, 'hooks:cmd_autorun');
  assert.equal(check.severity, 'warning');
  assert.equal(check.ok, false);
  assert.deepEqual(check.params, { scope: 'HKCU', value: 'chcp 65001' });
  assert.deepEqual(await cmdAutoRunChecks({ platform: 'win32', readAutoRun: () => null, aiosonHooksInAgy: async () => true }), []);
  assert.deepEqual(await cmdAutoRunChecks({ platform: 'win32', readAutoRun: read, aiosonHooksInAgy: async () => false }), []);
  assert.deepEqual(await cmdAutoRunChecks({ platform: 'linux', readAutoRun: read, aiosonHooksInAgy: async () => true }), []);
});

test('a hook gives up quickly on a runtime db another writer holds, instead of holding the session for seconds', (t) => {
  const project = makeProject();
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const timed = (command) => {
    const started = Date.now();
    const result = emitAsAgy(agyPayload(project, 'PostToolUse', { name: 'run_command', args: { CommandLine: command } }));
    return { result, ms: Date.now() - started };
  };
  assert.equal(timed('ls').result.status, 0);
  // The same call with the db free, on this machine under this load: what a lock may add is measured against it.
  const free = timed('pwd');
  const holder = new Database(path.join(project, '.aioson', 'runtime', 'aios.sqlite'));
  holder.pragma('journal_mode = WAL');
  holder.exec('BEGIN EXCLUSIVE');
  try {
    const { result, ms } = timed('npm test');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.ok(ms - free.ms < 2500, `a held db added ${ms - free.ms} ms (free: ${free.ms} ms, held: ${ms} ms); the default wait alone is 5,000`);
  } finally {
    holder.exec('ROLLBACK');
    holder.close();
  }
});