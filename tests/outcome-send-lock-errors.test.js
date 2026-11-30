'use strict';

/**
 * The outcomes send lock (~/.aioson/outcomes-send.lock): only "the lock file
 * already exists" means another send is running. Any other failure to create
 * it (EPERM, EACCES, a read-only home) is an error the caller sees at once —
 * never a 20 s wait that ends as if the lock were busy (OBS-c94144), and
 * never a --forget that goes on without holding the lock.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { sendWithLock, waitForSendLock } = require('../src/lib/outcomes/share-flow');
const { runOutcomeShare } = require('../src/commands/outcome-share');

const LOCK_NAME = 'outcomes-send.lock';

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-send-lock-'));
}

function lockPath(home) {
  return path.join(home, '.aioson', LOCK_NAME);
}

// The lock file cannot be created, for a reason other than "it exists".
function denyLockCreation(t, code = 'EPERM') {
  const openSync = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...rest) => {
    if (path.basename(String(file)) === LOCK_NAME) {
      throw Object.assign(new Error(`${code}: operation not permitted, open '${file}'`), { code, syscall: 'open', path: String(file) });
    }
    return openSync(file, ...rest);
  });
}

test('a lock that cannot be created fails waitForSendLock at once instead of waiting the timeout', async (t) => {
  const home = tmpHome();
  denyLockCreation(t);
  const started = Date.now();
  await assert.rejects(waitForSendLock(home), (error) => error.code === 'EPERM' && /outcomes-send\.lock/.test(error.message));
  assert.ok(Date.now() - started < 2000, `waited ${Date.now() - started} ms`);
});

test('a lock that cannot be created fails sendWithLock with that error, not "another send running"', async (t) => {
  const home = tmpHome();
  denyLockCreation(t, 'EACCES');
  let sends = 0;
  await assert.rejects(sendWithLock({ home, send: async () => { sends += 1; return { sent: 0 }; } }), { code: 'EACCES' });
  assert.equal(sends, 0);
});

test('outcome:share --send and --forget report a lock error as a failure with its message, at once', async (t) => {
  const home = tmpHome();
  denyLockCreation(t);
  const logger = { log() {} };
  for (const flag of ['send', 'forget']) {
    const started = Date.now();
    const result = await runOutcomeShare({ args: [home], options: { [flag]: true, json: true }, logger, home });
    assert.equal(result.ok, false, flag);
    assert.equal(result.exitCode, 1, flag);
    assert.equal(result.reason, 'EPERM', flag);
    assert.match(result.error, /operation not permitted.*outcomes-send\.lock/, flag);
    assert.doesNotMatch(result.error, /\n\s+at /, `${flag}: a message, not a stack trace`);
    assert.ok(Date.now() - started < 2000, `${flag} waited ${Date.now() - started} ms`);
  }
});

test('a lock that exists still means another send is running, and a stale one is still taken over', async () => {
  const home = tmpHome();
  fs.mkdirSync(path.dirname(lockPath(home)), { recursive: true });
  fs.writeFileSync(lockPath(home), '');
  let sends = 0;
  const send = async () => { sends += 1; return { sent: 0, dropped: 0, batches: 0, reason: 'stub' }; };
  const busy = await sendWithLock({ home, send });
  assert.deepEqual([busy.reason, sends], ['another_send_running', 0]);
  assert.equal(await waitForSendLock(home, { timeoutMs: 200, stepMs: 50 }), null, 'a held lock times out as before');
  assert.ok(fs.existsSync(lockPath(home)), 'the holder keeps its lock');

  const old = (Date.now() - 3 * 60 * 1000) / 1000;
  fs.utimesSync(lockPath(home), old, old);
  const taken = await sendWithLock({ home, send });
  assert.deepEqual([taken.reason, sends], ['stub', 1], 'a crashed sender\'s lock is taken over');
  assert.ok(!fs.existsSync(lockPath(home)), 'and released after the send');

  const release = await waitForSendLock(home, { timeoutMs: 200, stepMs: 50 });
  assert.equal(typeof release, 'function', 'a free lock is claimed');
  release();
  assert.ok(!fs.existsSync(lockPath(home)));
});
