'use strict';

// The workflow lock spans workflow:next's technical gate, which runs the test
// suite and the build through a blocking execSync: the holder's renewal timer
// cannot fire, and at 30 s a contender took the lock of a live holder, both
// wrote workflow.state.json, and a shorter wait told the other chat to delete
// the lock folder. A holder alive on this host now keeps its lock however
// long it blocks; a dead one, or a PID reused by a later process, is reaped.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { withRegistryLock } = require('../src/lib/feature-registry-storage');

const STORAGE = require.resolve('../src/lib/feature-registry-storage');
const HOST = `${os.hostname()}|${process.platform}`;
const LOCK = '.workflow.lock';

async function runtimeDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-lock-fixes-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

function deadPid() {
  return Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout);
}

// A marker as a holder writes it, aged `ageMs`.
async function plant(dir, { pid, host = HOST, at = Date.now(), ageMs = 0 }) {
  const lock = path.join(dir, LOCK);
  await fs.mkdir(lock, { recursive: true });
  const marker = path.join(lock, `${pid}-00000000-0000-0000-0000-000000000000.owner`);
  await fs.writeFile(marker, JSON.stringify({ pid, host, at }));
  if (ageMs) {
    const then = new Date(Date.now() - ageMs);
    await fs.utimes(marker, then, then);
  }
  return lock;
}

const attempt = (dir, options = {}) => withRegistryLock(dir, () => 'entered', { name: LOCK, timeoutMs: 1500, pollMs: 10, ...options });

test('a holder blocked in a synchronous call past the stale threshold keeps its lock, and the wait never says to delete it', { timeout: 60000 }, async t => {
  const dir = await runtimeDir(t);
  const ready = path.join(dir, 'holder-ready');
  // The holder blocks its event loop the way execSync does during the gate.
  const script = `
    const { withRegistryLock } = require(${JSON.stringify(STORAGE)});
    withRegistryLock(${JSON.stringify(dir)}, async () => {
      require('node:fs').writeFileSync(${JSON.stringify(ready)}, 'locked');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
    }, { name: ${JSON.stringify(LOCK)}, staleMs: 300 });
  `;
  const holder = spawn(process.execPath, ['-e', script], { stdio: 'ignore', windowsHide: true });
  const exited = once(holder, 'exit');
  t.after(() => { if (holder.exitCode === null) holder.kill(); });
  while (!fsSync.existsSync(ready)) await new Promise((resolve) => setTimeout(resolve, 20));
  await new Promise((resolve) => setTimeout(resolve, 600)); // the marker is now twice the threshold old
  await assert.rejects(attempt(dir, { staleMs: 300 }), (error) => {
    assert.equal(error.code, 'EFEATURELOCK');
    assert.equal(error.holder.pid, holder.pid);
    assert.match(error.message, new RegExp(`held by process ${holder.pid} on this host .*still running`));
    assert.doesNotMatch(error.message, /if none is running, delete that folder/);
    return true;
  });
  await exited;
  assert.equal(await attempt(dir, { staleMs: 300 }), 'entered');
});

test('a same-host marker whose holder died is reaped at once, however fresh', async t => {
  const dir = await runtimeDir(t);
  await plant(dir, { pid: deadPid() });
  assert.equal(await attempt(dir), 'entered');
  assert.equal(fsSync.existsSync(path.join(dir, LOCK)), false);
});

test('a same-host marker whose PID now names a process started after it (a reused PID) is reaped', { timeout: 30000 }, async t => {
  const dir = await runtimeDir(t);
  // This process is alive, but it started long after a marker written an hour ago.
  await plant(dir, { pid: process.pid, at: Date.now() - 3_600_000, ageMs: 60_000 });
  assert.equal(await attempt(dir, { timeoutMs: 10_000 }), 'entered');
});

test('a holder on another host keeps its lock until far past any gate, and the wait names that host', async t => {
  const dir = await runtimeDir(t);
  const lock = await plant(dir, { pid: deadPid(), host: 'build-box|linux', ageMs: 5 * 60_000 });
  await assert.rejects(attempt(dir, { timeoutMs: 200 }), (error) => {
    assert.equal(error.code, 'EFEATURELOCK');
    assert.match(error.message, /held by process \d+ on build-box since .*if that command is no longer running there, delete that folder and retry/);
    return true;
  });
  assert.equal(fsSync.existsSync(lock), true);
  await fs.rm(lock, { recursive: true, force: true });
  await plant(dir, { pid: deadPid(), host: 'build-box|linux', ageMs: 31 * 60_000 });
  assert.equal(await attempt(dir), 'entered');
});
