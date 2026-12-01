'use strict';

// OBS-41fb62. Every hooks:emit of a per-agent hooks session rewrote the
// session's state.json whole (read, push the event, write in place). Parallel
// tool calls run those hooks as concurrent processes: a reader (live:status,
// the dashboard, the next hook) could open the file between the truncate and
// the write and get invalid JSON, and two writers that read the same version
// kept only one of their two events.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setImmediate: tick } = require('node:timers/promises');
const { openRuntimeDb } = require('../src/runtime-store');

const CLI = path.join(__dirname, '..', 'bin', 'aioson.js');
// The burst plus session_started fits in the 10 last_events state.json keeps.
const BURST = 8;
const ROUNDS = 3;
// Windows refuses an open for a moment while the file is being replaced: that is not a torn read.
const TRANSIENT = ['EPERM', 'EBUSY', 'EACCES'];

function cleanEnv() {
  const env = { ...process.env };
  delete env.AIOSON_LIVE_SESSION_KEY;
  delete env.AIOSON_LIVE_SESSION;
  return env;
}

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

async function makeProject(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-hooks-state-race-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.aioson'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.aioson', 'config.md'), '# project\n', 'utf8');
  const { db } = await openRuntimeDb(dir);
  db.close();
  return dir;
}

// Polls the file until stopped; returns every content that was not valid JSON.
function watchForTornReads(file) {
  const torn = [];
  let running = true;
  const done = (async () => {
    while (running) {
      try {
        JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (error) {
        if (!TRANSIENT.includes(error.code)) torn.push(error.message);
      }
      await tick();
    }
  })();
  return async () => { running = false; await done; return torn; };
}

test('concurrent hook events never tear the hooks session state.json nor drop an event from it', async (t) => {
  for (let round = 0; round < ROUNDS; round += 1) {
    const dir = await makeProject(t);
    // One event opens the session; the burst then lands in it.
    assert.equal((await emitHook(dir, 'src/opening.js')).code, 0);
    const session = JSON.parse(fs.readFileSync(path.join(dir, '.aioson', 'runtime', '.sessions', '@dev.json'), 'utf8'));
    const sessionDir = path.join(dir, '.aioson', 'runtime', 'live', session.sessionKey);
    const statePath = path.join(sessionDir, 'state.json');

    const stopWatching = watchForTornReads(statePath);
    const files = Array.from({ length: BURST }, (_, i) => `src/burst-${i}.js`);
    const results = await Promise.all(files.map((file) => emitHook(dir, file)));
    const torn = await stopWatching();
    for (const result of results) assert.equal(result.code, 0, result.stderr);

    assert.deepEqual(torn, [], `round ${round}: a reader saw state.json half-written`);
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const summaries = state.last_events.map((event) => event.summary).join('\n');
    const events = fs.readFileSync(path.join(sessionDir, 'events.ndjson'), 'utf8');
    for (const file of files) {
      // The summary names the file by its base name ("Edit: burst-0.js").
      assert.ok(summaries.includes(path.basename(file)), `round ${round}: state.json lost the event for ${file}`);
      assert.ok(events.includes(file), `round ${round}: events.ndjson lost the event for ${file}`);
    }
  }
});

test('a hook that cannot take the state lock still appends its event and leaves state.json whole', async (t) => {
  const dir = await makeProject(t);
  assert.equal((await emitHook(dir, 'src/opening.js')).code, 0);
  const session = JSON.parse(fs.readFileSync(path.join(dir, '.aioson', 'runtime', '.sessions', '@dev.json'), 'utf8'));
  const sessionDir = path.join(dir, '.aioson', 'runtime', 'live', session.sessionKey);
  const before = fs.readFileSync(path.join(sessionDir, 'state.json'), 'utf8');
  // A live holder (this process) that never lets go.
  const lockDir = path.join(sessionDir, '.state.lock');
  fs.mkdirSync(lockDir);
  fs.writeFileSync(path.join(lockDir, `${process.pid}-${crypto.randomUUID()}.owner`), '');

  const started = Date.now();
  const result = await emitHook(dir, 'src/blocked.js');
  assert.equal(result.code, 0, result.stderr);
  assert.ok(Date.now() - started < 8_000, 'the hook waited far past its lock budget');
  assert.ok(fs.readFileSync(path.join(sessionDir, 'events.ndjson'), 'utf8').includes('src/blocked.js'));
  assert.equal(fs.readFileSync(path.join(sessionDir, 'state.json'), 'utf8'), before);
});
