'use strict';

// The workflow lock spans workflow:next's technical gate, which runs the test
// suite and the build through a blocking execSync: the holder's renewal timer
// cannot fire, and at 30 s a contender took the lock of a live holder, both
// wrote workflow.state.json, and a shorter wait told the other chat to delete
// the lock folder. A holder alive on this host now keeps its lock however
// long it blocks; a dead one, or a PID reused by a later process, is reaped.
//
// Whether a live PID is still the marker's writer is read from its start
// time. The reader is a seam (`startTimeOf`): the cases below answer it
// directly, so none of them depends on how fast a shell starts on a loaded
// machine. The platform's own reader has its two cases at the end.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { withRegistryLock, processStartMs } = require('../src/lib/feature-registry-storage');

const STORAGE = require.resolve('../src/lib/feature-registry-storage');
const HOST = `${os.hostname()}|${process.platform}`;
const LOCK = '.workflow.lock';
const HOUR = 3_600_000;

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

// A start-time reader that answers as told and counts how often it is asked.
function reader(answer) {
  const ask = async (pid) => {
    ask.calls.push(pid);
    return typeof answer === 'function' ? answer(pid) : answer;
  };
  ask.calls = [];
  return ask;
}

const neverAsked = () => reader(() => { throw new Error('the start time must not be read here'); });
const attempt = (dir, options = {}) => withRegistryLock(dir, () => 'entered', { name: LOCK, timeoutMs: 1500, pollMs: 10, startTimeOf: neverAsked(), ...options });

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
  // The holder started before it wrote its marker: it is the writer.
  const startedBeforeTheMarker = reader(Date.now() - HOUR);
  await assert.rejects(attempt(dir, { staleMs: 300, startTimeOf: startedBeforeTheMarker }), (error) => {
    assert.equal(error.code, 'EFEATURELOCK');
    assert.equal(error.holder.pid, holder.pid);
    assert.match(error.message, new RegExp(`held by process ${holder.pid} on this host .*still running`));
    assert.doesNotMatch(error.message, /if none is running, delete that folder/);
    return true;
  });
  assert.deepEqual([...new Set(startedBeforeTheMarker.calls)], [holder.pid]);
  await exited;
  assert.equal(await attempt(dir, { staleMs: 300 }), 'entered');
});

test('a same-host marker whose holder died is reaped at once, however fresh, without reading any start time', async t => {
  const dir = await runtimeDir(t);
  await plant(dir, { pid: deadPid() });
  const startTimeOf = neverAsked();
  assert.equal(await attempt(dir, { startTimeOf }), 'entered');
  assert.deepEqual(startTimeOf.calls, []);
  assert.equal(fsSync.existsSync(path.join(dir, LOCK)), false);
});

test('a same-host marker whose PID now names a process started after it (a reused PID) is reaped', async t => {
  const dir = await runtimeDir(t);
  // This process is alive, and it started after a marker written an hour ago.
  const at = Date.now() - HOUR;
  const startedAfterTheMarker = reader(at + 60_000);
  await plant(dir, { pid: process.pid, at, ageMs: 60_000 });
  assert.equal(await attempt(dir, { startTimeOf: startedAfterTheMarker }), 'entered');
  assert.deepEqual(startedAfterTheMarker.calls, [process.pid]);
});

test('a live PID that started before the marker is its writer: the lock stays, and the wait says it is still running', async t => {
  const dir = await runtimeDir(t);
  const at = Date.now() - 2 * HOUR;
  const lock = await plant(dir, { pid: process.pid, at, ageMs: 2 * HOUR });
  await assert.rejects(attempt(dir, { timeoutMs: 200, startTimeOf: reader(at - 5_000) }), (error) => {
    assert.equal(error.code, 'EFEATURELOCK');
    assert.match(error.message, new RegExp(`held by process ${process.pid} on this host .*still running`));
    return true;
  });
  assert.equal(fsSync.existsSync(lock), true);
});

test('a start time that cannot be read never frees the lock, however old the marker, and the wait says what could not be verified', async t => {
  for (const unreadable of [null, undefined, Number.NaN, () => { throw new Error('powershell.exe not found'); }]) {
    const dir = await runtimeDir(t);
    const at = Date.now() - 5 * HOUR;
    const lock = await plant(dir, { pid: process.pid, at, ageMs: 5 * HOUR });
    await assert.rejects(attempt(dir, { timeoutMs: 200, startTimeOf: reader(unreadable) }), (error) => {
      assert.equal(error.code, 'EFEATURELOCK');
      assert.equal(error.holder.pid, process.pid);
      assert.equal(error.holder.unverified, true);
      assert.match(error.message, new RegExp(`could not verify that process ${process.pid} is still the command that took the lock`));
      assert.match(error.message, /delete that folder by hand and retry/);
      assert.ok(error.message.includes(lock), 'the wait names the lock folder to remove');
      assert.doesNotMatch(error.message, /still running/);
      return true;
    });
    assert.equal(fsSync.existsSync(lock), true, 'an unverified holder keeps its lock');
  }
});

test('a reused PID recognized only after the deadline (a slow answer on a loaded machine) still frees the lock for this attempt', async t => {
  const dir = await runtimeDir(t);
  const at = Date.now() - HOUR;
  await plant(dir, { pid: process.pid, at, ageMs: 60_000 });
  const slow = reader(async () => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    return at + 60_000;
  });
  assert.equal(await attempt(dir, { timeoutMs: 100, startTimeOf: slow }), 'entered');
});

test('the start time is read only for a live same-host holder past its renewal: never to take a free lock, nor to wait behind a fresh marker', async t => {
  const startTimeOf = neverAsked();
  const free = await runtimeDir(t);
  assert.equal(await attempt(free, { startTimeOf }), 'entered');
  const fresh = await runtimeDir(t);
  const lock = await plant(fresh, { pid: process.pid });
  await assert.rejects(attempt(fresh, { timeoutMs: 200, startTimeOf }), (error) => {
    assert.match(error.message, new RegExp(`held by process ${process.pid} on this host .*still running`));
    return true;
  });
  assert.deepEqual(startTimeOf.calls, []);
  assert.equal(fsSync.existsSync(lock), true);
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

// ── The platform's own reader ───────────────────────────────────────────────

const READABLE_PLATFORM = ['win32', 'linux', 'darwin'].includes(process.platform);

test('the platform reader answers when this process started', { timeout: 90000, skip: !READABLE_PLATFORM }, async () => {
  const started = await processStartMs(process.pid);
  const expected = Date.now() - process.uptime() * 1000;
  assert.ok(Number.isFinite(started), `no start time for this process: ${started}`);
  assert.ok(Math.abs(started - expected) < 10_000, `start ${started} is not near ${expected}`);
});

// A process this user may not open (a service, a protected one), with its
// creation time as CIM reports it; null when this session can open them all
// (an elevated shell, a CI runner) or PowerShell did not answer.
function unopenableProcess() {
  const script = '$p = Get-Process | Where-Object { $_.Id -gt 4 -and $null -eq $_.StartTime } | Select-Object -First 1; '
    + 'if ($p) { $c = Get-CimInstance Win32_Process -Filter "ProcessId=$($p.Id)"; if ($c -and $c.CreationDate) { "$($p.Id) $($c.CreationDate.ToUniversalTime().Ticks)" } }';
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 60000, windowsHide: true });
  const match = /^(\d+) (\d+)$/.exec(String(result.stdout || '').trim());
  return match ? { pid: Number(match[1]), created: Number((BigInt(match[2]) - 621355968000000000n) / 10000n) } : null;
}

test('on Windows the reader also answers for a process this user may not open (Get-Process reads no start time for it)', { timeout: 150000, skip: process.platform !== 'win32' }, async t => {
  const target = unopenableProcess();
  if (!target) return t.skip('every process is readable from this session, or PowerShell did not answer');
  const started = await processStartMs(target.pid);
  assert.ok(Number.isFinite(started), `no start time for process ${target.pid}`);
  assert.ok(Math.abs(started - target.created) < 2_000, `start ${started} is not the creation time ${target.created}`);
});
