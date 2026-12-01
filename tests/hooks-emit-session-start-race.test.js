'use strict';

// OBS-8e4bf0. Parallel tool calls (and Codex's async hooks) fire several
// hooks:emit processes at once. When none of them found an open per-agent
// hooks session, each one started its own: one run became the session file's,
// the others stayed "running" with nobody to ever close them.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { openRuntimeDb } = require('../src/runtime-store');

const CLI = path.join(__dirname, '..', 'bin', 'aioson.js');
const BURST = 6;
const ROUNDS = 3;

// A suite run from inside a launched session must not route these events there.
function cleanEnv() {
  const env = { ...process.env };
  delete env.AIOSON_LIVE_SESSION_KEY;
  delete env.AIOSON_LIVE_SESSION;
  return env;
}

// The command the Claude Code hook runs, as its own process.
function emitHook(dir, file) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'hooks:emit', dir, '--agent=dev', '--source=claude'], {
      env: cleanEnv(),
      stdio: ['pipe', 'ignore', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stderr }));
    child.stdin.end(JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: file } }));
  });
}

// A project whose runtime db already exists, as in any session after the first.
async function makeProject(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-hooks-start-race-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.aioson'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.aioson', 'config.md'), '# project\n', 'utf8');
  const { db } = await openRuntimeDb(dir);
  db.close();
  return dir;
}

async function devRuns(dir) {
  const { db } = await openRuntimeDb(dir, { mustExist: true });
  try {
    return db.prepare("SELECT run_key, status FROM agent_runs WHERE agent_name = '@dev'").all();
  } finally {
    db.close();
  }
}

async function editEventsOf(dir, runKey) {
  const { db } = await openRuntimeDb(dir, { mustExist: true });
  try {
    return db.prepare("SELECT count(*) AS n FROM agent_events WHERE run_key = ? AND event_type = 'artifact'").get(runKey).n;
  } finally {
    db.close();
  }
}

test('concurrent first hook events open one hooks session: one run, and the session file names it', async (t) => {
  for (let round = 0; round < ROUNDS; round += 1) {
    const dir = await makeProject(t);
    const results = await Promise.all(Array.from({ length: BURST }, (_, i) => emitHook(dir, `src/file-${i}.js`)));
    for (const result of results) assert.equal(result.code, 0, result.stderr);

    const runs = await devRuns(dir);
    assert.equal(runs.length, 1, `round ${round}: ${runs.length} runs opened for one hooks session`);
    const session = JSON.parse(fs.readFileSync(path.join(dir, '.aioson', 'runtime', '.sessions', '@dev.json'), 'utf8'));
    assert.equal(session.runKey, runs[0].run_key);
    assert.equal(session.finished, false);
    // The hooks that lost the start joined the winner's run instead of dropping their event.
    assert.equal(await editEventsOf(dir, runs[0].run_key), BURST);
  }
});

test('a hook that cannot take the session lock gives its event up quickly and opens no run', async (t) => {
  const dir = await makeProject(t);
  // A live holder (this process) that never lets go.
  const lockDir = path.join(dir, '.aioson', 'runtime', '.sessions', '@dev.session.lock');
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, `${process.pid}-${crypto.randomUUID()}.owner`), '');

  const started = Date.now();
  const result = await emitHook(dir, 'src/blocked.js');
  assert.equal(result.code, 0, result.stderr);
  assert.ok(Date.now() - started < 8_000, 'the hook waited far past its lock budget');
  assert.equal((await devRuns(dir)).length, 0);
});
