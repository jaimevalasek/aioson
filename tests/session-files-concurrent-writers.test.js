'use strict';

// OBS-ce2dd6. Outside hooks:emit the session files were still written in
// place and without a lock: session:guard checked "no session" and started
// one outside the lock hooks:emit takes for the same check (two runs, one
// left running forever); writeAgentSession, live:* (writeLiveState) and the
// guard's close rewrote their file in place, so a reader could parse half a
// file (readAgentSession then answers "no session", live:* rebuilds the
// state from scratch), and a live:* write landing inside a hook's
// read-modify-write of state.json was overwritten by the hook's older copy.
// The session file is now replaced by rename, which Windows answers with a
// brief EPERM to a reader: readAgentSession reads again instead of "none".

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createTranslator } = require('../src/i18n');
const { runSessionGuard, closeSession } = require('../src/commands/session-guard');
const { runLiveStart, runLiveClose } = require('../src/commands/live');
const { sessionKeyToDirName } = require('../src/lib/session-feature');
const { openRuntimeDb, readAgentSession, writeAgentSession } = require('../src/runtime-store');
const { withRegistryLock } = require('../src/lib/feature-registry-storage');

const silent = { log() {}, error() {} };
const { t } = createTranslator('en');

async function makeProject(tc) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-session-writers-'));
  tc.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.aioson'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.aioson', 'config.md'), '# project\n', 'utf8');
  const { db } = await openRuntimeDb(dir);
  db.close();
  return { dir, runtimeDir: path.join(dir, '.aioson', 'runtime') };
}

async function runningRuns(dir) {
  const { db } = await openRuntimeDb(dir, { mustExist: true });
  try {
    return db.prepare("SELECT COUNT(*) AS n FROM agent_runs WHERE status = 'running'").get().n;
  } finally {
    db.close();
  }
}

// A second name for `file`'s current content: a write in place changes it, a
// replacement by rename leaves it whole (what a reader that opened it keeps).
function pinCurrentVersion(file, dir) {
  const alias = path.join(dir, `pinned-${path.basename(file)}`);
  fs.rmSync(alias, { force: true });
  fs.linkSync(file, alias);
  return alias;
}

test('two session:guard ticks that both find no session open one run, not two', async (tc) => {
  const { dir } = await makeProject(tc);
  // Both ticks read the session file before either starts one: the race window, held open.
  const realReadFile = fsp.readFile;
  let arrivals = 0;
  let openGate;
  const gate = new Promise((resolve) => { openGate = resolve; });
  tc.mock.method(fsp, 'readFile', async function readFile(file, ...rest) {
    if (String(file).endsWith('@dev.json') && arrivals < 2) {
      arrivals += 1;
      if (arrivals === 2) openGate();
      await gate;
    }
    return realReadFile.call(this, file, ...rest);
  });
  const guard = () => runSessionGuard({ args: [dir], options: { agent: 'dev', tool: 'claude', once: true, json: true }, logger: silent });
  const results = await Promise.all([guard(), guard()]);
  assert.equal(await runningRuns(dir), 1, 'one guarded run, not one per tick');
  assert.equal(results.filter((result) => result.runKey).length, 1, 'the other tick joined the session without owning it');
});

test('writeAgentSession replaces the session file instead of rewriting it in place', async (tc) => {
  const { dir, runtimeDir } = await makeProject(tc);
  await writeAgentSession(runtimeDir, '@dev', { runKey: 'run-1' });
  const file = path.join(runtimeDir, '.sessions', '@dev.json');
  const pinned = pinCurrentVersion(file, dir);
  await writeAgentSession(runtimeDir, '@dev', { runKey: 'run-2' });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).runKey, 'run-2');
  assert.equal(JSON.parse(fs.readFileSync(pinned, 'utf8')).runKey, 'run-1', 'the version a reader opened stays whole');
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith('.tmp')), []);
});

test('a session file refused for a moment (Windows, mid-rename) is read again, not taken for "no session"', async (tc) => {
  const { runtimeDir } = await makeProject(tc);
  await writeAgentSession(runtimeDir, '@dev', { runKey: 'run-1' });
  const realReadFile = fsp.readFile;
  let refusals = 0;
  tc.mock.method(fsp, 'readFile', async function readFile(file, ...rest) {
    if (String(file).endsWith('@dev.json') && refusals < 2) {
      refusals += 1;
      throw Object.assign(new Error(`EPERM: operation not permitted, open '${file}'`), { code: 'EPERM' });
    }
    return realReadFile.call(this, file, ...rest);
  });
  assert.deepEqual(await readAgentSession(runtimeDir, '@dev'), { runKey: 'run-1' });
  assert.equal(refusals, 2);
});

async function startLive(dir) {
  const start = await runLiveStart({ args: [dir], options: { tool: 'claude', 'tool-bin': 'node', agent: 'product', 'no-launch': true, json: true }, logger: silent, t });
  assert.equal(start.ok, true);
  return start;
}

test('live:* writes replace state.json instead of rewriting it in place', async (tc) => {
  const { dir, runtimeDir } = await makeProject(tc);
  const start = await startLive(dir);
  const statePath = path.join(runtimeDir, 'live', sessionKeyToDirName(start.sessionKey), 'state.json');
  const pinned = pinCurrentVersion(statePath, dir);
  const before = fs.readFileSync(pinned, 'utf8');
  await runLiveClose({ args: [dir], options: { agent: 'product', summary: 'done', json: true }, logger: silent, t });
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).phase, 'closed');
  assert.equal(fs.readFileSync(pinned, 'utf8'), before, 'the version a reader opened stays whole');
});

test('a live:* write waits for a hook folding an event into state.json, instead of being overwritten by it', async (tc) => {
  const { dir, runtimeDir } = await makeProject(tc);
  const start = await startLive(dir);
  const sessionDir = path.join(runtimeDir, 'live', sessionKeyToDirName(start.sessionKey));
  const statePath = path.join(sessionDir, 'state.json');
  let pending = null;
  // The hook's read-modify-write, holding the session dir's lock as hooks:emit does.
  await withRegistryLock(sessionDir, async () => {
    const hookCopy = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const realMkdtemp = fsp.mkdtemp;
    let contending;
    const contended = new Promise((resolve) => { contending = resolve; });
    tc.mock.method(fsp, 'mkdtemp', function mkdtemp(prefix, ...rest) {
      if (String(prefix).includes('.state-lock-')) contending();
      return realMkdtemp.call(this, prefix, ...rest);
    });
    pending = runLiveClose({ args: [dir], options: { agent: 'product', summary: 'done', json: true }, logger: silent, t });
    // Old code: live:close finished its write inside this section. New code: it queues for the lock.
    await Promise.race([pending, contended]);
    hookCopy.last_events = [...(hookCopy.last_events || []), { ts: new Date().toISOString(), type: 'artifact', summary: 'Edit: app.js' }];
    fs.writeFileSync(statePath, JSON.stringify(hookCopy, null, 2), 'utf8');
  }, { name: '.state.lock', timeoutMs: 1000, pollMs: 10 });
  assert.equal((await pending).ok, true);
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).phase, 'closed', 'the close survived the hook');
});

test('session:guard closes state.json by replacing it, under the session dir lock', async (tc) => {
  const { dir, runtimeDir } = await makeProject(tc);
  const started = await runSessionGuard({ args: [dir], options: { agent: 'dev', tool: 'claude', once: true, json: true }, logger: silent });
  const statePath = path.join(runtimeDir, 'live', started.sessionKey, 'state.json');
  const pinned = pinCurrentVersion(statePath, dir);
  const session = JSON.parse(fs.readFileSync(path.join(runtimeDir, '.sessions', '@dev.json'), 'utf8'));
  const closed = await closeSession(dir, runtimeDir, 'dev', session.runKey, session.taskKey, 'test');
  assert.equal(closed.closed, true);
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).status, 'closed');
  assert.equal(JSON.parse(fs.readFileSync(pinned, 'utf8')).status, 'running', 'the version a reader opened stays whole');
});
