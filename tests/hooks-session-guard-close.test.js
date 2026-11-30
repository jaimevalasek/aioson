'use strict';

// session:guard closed an idle session with `updateRun(db, runKey, {...})` and
// `updateTask(db, taskKey, {...})`, while the store takes one options object:
// "Run not found: undefined" — the run stayed running, the session file stayed,
// and the polling loop appended another `session_ended` row every 30 s, now on
// the session file hooks:emit and agent:done share (`@dev.json`).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { openRuntimeDb, updateRun } = require('../src/runtime-store');

const CLI = path.join(__dirname, '..', 'bin', 'aioson.js');

test('session:guard --idle-minutes=0 closes the idle session: run and task completed, session file gone', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-guard-close-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-guard-close-home-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(dir, '.aioson'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.aioson', 'config.md'), '# project\n', 'utf8');
  const env = { ...process.env, HOME: home, USERPROFILE: home, AIOSON_OPERATOR_MEMORY: 'false' };
  delete env.AIOSON_LIVE_SESSION;
  delete env.AIOSON_LIVE_SESSION_KEY;
  const guard = (extra = []) => spawnSync(process.execPath, [CLI, 'session:guard', dir, '--agent=dev', '--tool=claude', '--once', ...extra], { env, encoding: 'utf8' });

  const started = guard();
  assert.equal(started.status, 0, started.stderr);
  const sessionFile = path.join(dir, '.aioson', 'runtime', '.sessions', '@dev.json');
  const { runKey, taskKey, sessionKey } = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
  // The last recorded activity, long ago: the session is idle whatever the clock says.
  fs.writeFileSync(path.join(dir, '.aioson', 'runtime', 'live', sessionKey, 'events.ndjson'), `${JSON.stringify({ ts: '2020-01-01T00:00:00.000Z', type: 'artifact' })}\n`, 'utf8');

  const closed = guard(['--idle-minutes=0']);
  assert.equal(closed.status, 0, closed.stderr);
  assert.equal(fs.existsSync(sessionFile), false, 'the session file is cleared');
  const { db } = await openRuntimeDb(dir, { mustExist: true });
  try {
    assert.equal(db.prepare('SELECT status FROM agent_runs WHERE run_key = ?').get(runKey).status, 'completed');
    assert.equal(db.prepare('SELECT status FROM tasks WHERE task_key = ?').get(taskKey).status, 'completed');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM agent_events WHERE run_key = ? AND event_type = 'session_ended'").get(runKey).n, 1);
  } finally {
    db.close();
  }
  const state = JSON.parse(fs.readFileSync(path.join(dir, '.aioson', 'runtime', 'live', sessionKey, 'state.json'), 'utf8'));
  assert.equal(state.status, 'closed');
});

// closeSession re-reads the session file to find its live folder. Whoever
// else closes a session (agent:done, live:close, a handoff) finishes the run
// and then removes that file, so it can vanish between the guard deciding to
// close and the read — and the read resolves null, which closeSession
// destructured: "Cannot destructure property 'db' of null".

async function startGuardedSession(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-guard-gone-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-guard-gone-home-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(dir, '.aioson'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.aioson', 'config.md'), '# project\n', 'utf8');
  const env = { ...process.env, HOME: home, USERPROFILE: home, AIOSON_OPERATOR_MEMORY: 'false' };
  delete env.AIOSON_LIVE_SESSION;
  delete env.AIOSON_LIVE_SESSION_KEY;
  const started = spawnSync(process.execPath, [CLI, 'session:guard', dir, '--agent=dev', '--tool=claude', '--once'], { env, encoding: 'utf8' });
  assert.equal(started.status, 0, started.stderr);
  const runtimeDir = path.join(dir, '.aioson', 'runtime');
  const sessionFile = path.join(runtimeDir, '.sessions', '@dev.json');
  return { dir, runtimeDir, sessionFile, ...JSON.parse(fs.readFileSync(sessionFile, 'utf8')) };
}

async function runRow(dir, runKey) {
  const { db } = await openRuntimeDb(dir, { mustExist: true });
  try {
    return {
      ...db.prepare('SELECT status, summary FROM agent_runs WHERE run_key = ?').get(runKey),
      ended: db.prepare("SELECT COUNT(*) AS n FROM agent_events WHERE run_key = ? AND event_type = 'session_ended'").get(runKey).n
    };
  } finally {
    db.close();
  }
}

test('closeSession on a session someone else already closed is a quiet no-op that keeps their verdict', async (t) => {
  const { closeSession } = require('../src/commands/session-guard');
  const session = await startGuardedSession(t);
  // Another closer got there first: it recorded its own verdict, then removed the file.
  const { db } = await openRuntimeDb(session.dir, { mustExist: true });
  try {
    updateRun(db, { runKey: session.runKey, status: 'failed', summary: 'closed by agent:done' });
  } finally {
    db.close();
  }
  fs.rmSync(session.sessionFile);

  const result = await closeSession(session.dir, session.runtimeDir, 'dev', session.runKey, session.taskKey, 'Idle for 61 minutes');

  assert.deepEqual(result, { closed: false, reason: 'session_gone' });
  assert.deepEqual(await runRow(session.dir, session.runKey), { status: 'failed', summary: 'closed by agent:done', ended: 0 });
});

test('closeSession with an unreadable session file still closes the run and clears the file', async (t) => {
  const { closeSession } = require('../src/commands/session-guard');
  const session = await startGuardedSession(t);
  fs.writeFileSync(session.sessionFile, '{ not json', 'utf8');

  const result = await closeSession(session.dir, session.runtimeDir, 'dev', session.runKey, session.taskKey, 'Idle for 61 minutes');

  assert.deepEqual(result, { closed: true });
  assert.deepEqual(await runRow(session.dir, session.runKey), { status: 'completed', summary: 'Idle for 61 minutes', ended: 1 });
  assert.equal(fs.existsSync(session.sessionFile), false, 'the session file is cleared');
});
