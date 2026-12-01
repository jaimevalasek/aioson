'use strict';

// OBS-fe69e7. Three locks judged their holder by age alone and never renewed
// it, so a holder still working past the threshold lost its lock to a
// contender and both ran: the outcomes send lock (a send of many batches
// outlasts 2 min, and a second sender sent the same batches again) and the
// dossier lock (age checked before the pid, 60 s). The squad execution owner
// had the opposite fault: no age at all, so a crashed executor whose pid was
// reused held the session "in use" forever. Each holder now renews its lock
// while it holds it, and a lock not renewed for the threshold is reclaimed
// whatever its pid says. Time is moved by mocked timers and injected clocks.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { sendWithLock } = require('../src/lib/outcomes/share-flow');
const { acquireLock } = require('../src/dossier/lock');
const { acquireExecution } = require('../src/squad/plan-store');

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a sender still sending past the stale threshold keeps the send lock', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const home = tmpDir(t, 'aioson-send-renew-');
  const lock = path.join(home, '.aioson', 'outcomes-send.lock');
  let contender = null;
  const first = await sendWithLock({
    home,
    send: async () => {
      // Three minutes into the send (the threshold is two): the file was written then...
      const started = (Date.now() - 3 * 60 * 1000) / 1000;
      fs.utimesSync(lock, started, started);
      // ...and the holder's renewal (every 40 s) has run since.
      t.mock.timers.tick(40 * 1000);
      contender = await sendWithLock({ home, send: async () => assert.fail('a second sender ran beside the first') });
      return { sent: 0, dropped: 0, batches: 0, reason: 'stub' };
    }
  });
  assert.equal(first.reason, 'stub');
  assert.equal(contender.reason, 'another_send_running');
  assert.ok(!fs.existsSync(lock), 'the holder releases its lock');
});

test('a dossier lock holder working past the stale TTL keeps its lock', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const dir = tmpDir(t, 'aioson-dossier-renew-');
  let clock = Date.now();
  const opts = { staleTtlMs: 60_000, now: () => clock, isAlive: () => true, onWarn: () => {} };
  const release = await acquireLock(dir, 'agent-trail', opts);
  try {
    clock += 2 * 60_000; // two minutes of work under the lock
    t.mock.timers.tick(20_000); // the holder's renewal, a third of the TTL
    await assert.rejects(
      acquireLock(dir, 'compact', { ...opts, timeoutMs: 100, sleepFn: async () => { clock += 50; } }),
      { code: 'EDOSSIERLOCK' }
    );
  } finally {
    await release();
  }
  // Released: the next one takes it at once.
  const next = await acquireLock(dir, 'compact', { ...opts, timeoutMs: 100, sleepFn: async () => { clock += 50; } });
  await next();
});

test('a dossier lock no longer renewed is taken over even while its pid is alive', async (t) => {
  const dir = tmpDir(t, 'aioson-dossier-reused-');
  const clock = Date.now();
  const lockPath = path.join(dir, '.dossier.lock');
  const acquired = new Date(clock - 5 * 60_000);
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 4242, section: 'agent-trail', acquired_at: acquired.toISOString() }));
  fs.utimesSync(lockPath, acquired, acquired);
  let warned = null;
  const release = await acquireLock(dir, 'compact', {
    staleTtlMs: 60_000, now: () => clock, isAlive: () => true, onWarn: (msg) => { warned = msg; }, sleepFn: async () => {}
  });
  try {
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).section, 'compact');
    assert.match(warned, /pid=4242/);
  } finally {
    await release();
  }
});

function ownerRow(directory) {
  const db = new Database(path.join(directory, 'coordination.sqlite'));
  try {
    return db.prepare('SELECT * FROM execution_owner WHERE id = 1').get();
  } finally {
    db.close();
  }
}

test('a squad executor owner whose pid was reused stops holding the session once its renewals stop', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const directory = tmpDir(t, 'aioson-plan-owner-');
  let clock = Date.now();
  const release = acquireExecution(directory, { now: () => clock });
  assert.equal(typeof release, 'function');
  // The executor crashes without releasing (no renewal ticks); its pid now names a live process (this one).
  const db = new Database(path.join(directory, 'coordination.sqlite'));
  db.prepare('UPDATE execution_owner SET token = ?, pid = ? WHERE id = 1').run('crashed', process.pid);
  db.close();
  assert.equal(acquireExecution(directory, { now: () => clock }), null, 'a fresh owner still holds the session');
  clock += 11 * 60 * 1000;
  const taken = acquireExecution(directory, { now: () => clock });
  assert.equal(typeof taken, 'function', 'an owner silent past the threshold is reclaimed');
  taken();
  release();
  assert.equal(ownerRow(directory), undefined);
});

test('a squad executor that runs past the threshold keeps its session while it renews', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const directory = tmpDir(t, 'aioson-plan-renew-');
  let clock = Date.now();
  const release = acquireExecution(directory, { now: () => clock });
  for (let minute = 0; minute < 30; minute += 1) {
    clock += 60 * 1000;
    t.mock.timers.tick(60 * 1000);
  }
  assert.equal(acquireExecution(directory, { now: () => clock }), null, 'thirty minutes in, the live executor keeps it');
  assert.equal(ownerRow(directory).renewed_at, clock);
  release();
  const next = acquireExecution(directory, { now: () => clock });
  assert.equal(typeof next, 'function', 'released, the session is free');
  next();
});

test('an owner row written before renewals existed is judged by its pid alone', (t) => {
  const directory = tmpDir(t, 'aioson-plan-legacy-');
  const db = new Database(path.join(directory, 'coordination.sqlite'));
  db.exec('CREATE TABLE execution_owner (id INTEGER PRIMARY KEY CHECK (id = 1), token TEXT, pid INTEGER, host TEXT)');
  db.prepare('INSERT INTO execution_owner (id, token, pid, host) VALUES (1, ?, ?, ?)').run('legacy', process.pid, os.hostname());
  db.close();
  assert.equal(acquireExecution(directory, { now: () => Date.now() + 60 * 60 * 1000 }), null, 'a live pid with no renewal on record keeps it');
});
