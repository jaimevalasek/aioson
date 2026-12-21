'use strict';

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const LOCK_NAME = '.features.lock';
// Windows refuses a readdir/rmdir/unlink for a moment while another process
// renames or scans the same lock directory. Never a reason to fail the lock.
const TRANSIENT = ['EPERM', 'EBUSY', 'EACCES'];
const OWNER_MARKER = /^(\d+)-[a-f0-9-]+\.owner$/;
// A holder renews its marker's mtime every third of this while its action
// runs. The renewal is a timer, and a timer cannot fire while the holder is
// blocked in a synchronous call — workflow:next's technical gate runs npm
// test/build through execSync for up to 5 minutes per command, inside the
// workflow lock. Age alone therefore never takes a lock from a holder that is
// alive on this host: the marker records its host, and a same-host holder is
// reclaimed only when its PID is dead or now names a process that started
// after the marker was written (the PID was reused). When the start time
// cannot be read at all the lock stays — a live holder is never guessed dead —
// and the wait says so instead of "still running". A marker without that
// record (written by an older aioson) keeps the age rule.
const STALE_OWNER_MS = 30_000;
// A holder on another host (another machine on a shared folder, WSL beside
// Windows) is presumed alive until its marker is this old: far past a
// technical gate whose commands each run up to 5 minutes without renewing.
const LONG_HOLD_MS = 30 * 60_000;
// Clock rounding between the marker's stamp and the OS start time (Linux
// reports boot time in whole seconds).
const START_SLACK_MS = 2_000;
const HOST = `${os.hostname()}|${process.platform}`;
const execFileAsync = promisify(execFile);
// Readers, antivirus and sync clients hold a file open for a moment on
// Windows: a refused replacement is retried for about 2 s, the pause doubling.
const RENAME_RETRY_MS = 2_000;

async function retryTransient(operation, attempts = 6) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!TRANSIENT.includes(error.code) || attempt >= attempts - 1) throw error;
      await delay(10 * (attempt + 1));
    }
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Only ESRCH proves the owner is gone. Permission failures are not death.
    return error.code !== 'ESRCH';
  }
}

async function removeOwner(directory, owner) {
  try {
    // A marker left behind would hold the lock for a live PID until timeout.
    await retryTransient(() => fs.unlink(path.join(directory, owner)));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await removeEmptyDirectory(directory);
}

async function removeEmptyDirectory(directory) {
  try {
    // Never recursively remove a lock: another owner may have acquired it.
    await fs.rmdir(directory);
  } catch (error) {
    // An ownerless directory left by a refused rmdir is reaped by the next contender.
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', ...TRANSIENT].includes(error.code)) throw error;
  }
}

/** What a holder records in its marker: who it is, where, and since when. */
function ownerRecord() {
  return JSON.stringify({ pid: process.pid, host: HOST, at: Date.now() });
}

/**
 * The marker's record; null for an empty one (an older aioson) or a malformed
 * one; undefined while Windows refuses the read for a moment.
 */
async function readOwnerRecord(file, pid) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    return TRANSIENT.includes(error.code) ? undefined : null;
  }
  try {
    const record = JSON.parse(text);
    return record && record.pid === pid && typeof record.host === 'string' && Number.isFinite(record.at) ? record : null;
  } catch {
    return null;
  }
}

// The start-time question is asked only of a same-host marker past its
// renewal whose PID is alive — a holder blocked in a long check, or a dead one
// whose PID was reused. On a loaded machine PowerShell alone takes 6–16 s to
// start (measured with 2–4 busy processes per core), so the limit is generous.
const PROBE_TIMEOUT_MS = 30_000;
const DOTNET_EPOCH_TICKS = 621355968000000000n;

// Get-Process cannot read the start time of a process this user may not open
// (a service, an elevated or protected one: a quarter of a desktop's
// processes); CIM reads every process's. One PowerShell start for both, and
// the answer is .NET ticks — no locale in it, no type the constrained
// language mode refuses.
function windowsStartScript(pid) {
  return `$t = $null; try { $t = (Get-Process -Id ${pid} -ErrorAction Stop).StartTime } catch {}; `
    + `if (-not $t) { try { $t = (Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' -ErrorAction Stop).CreationDate } catch {} }; `
    + 'if ($t) { $t.ToUniversalTime().Ticks }';
}

function ticksToMs(text) {
  const value = String(text || '').trim();
  return /^\d+$/.test(value) ? Number((BigInt(value) - DOTNET_EPOCH_TICKS) / 10000n) : null;
}

async function linuxStartMs(pid) {
  const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
  // Field 22 (starttime, clock ticks since boot), counted after the `(comm)` field.
  const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
  const boot = Number(/^btime (\d+)$/m.exec(await fs.readFile('/proc/stat', 'utf8'))?.[1]);
  return Number.isFinite(ticks) && Number.isFinite(boot) ? (boot + ticks / 100) * 1000 : null;
}

/** When process `pid` started, in epoch ms; null when this platform cannot read it. */
async function processStartMs(pid) {
  const options = { timeout: PROBE_TIMEOUT_MS, windowsHide: true, env: { ...process.env, LC_ALL: 'C' } };
  if (process.platform === 'linux') return linuxStartMs(pid);
  if (process.platform === 'win32') {
    return ticksToMs((await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsStartScript(pid)], options)).stdout);
  }
  const started = Date.parse(String((await execFileAsync('ps', ['-o', 'lstart=', '-p', String(pid)], options)).stdout).trim());
  return Number.isFinite(started) ? started : null;
}

// One answer per marker for a while: a contender polls every few ms, and on
// Windows the answer costs a PowerShell start.
const identityCache = new Map();
const IDENTITY_TTL_MS = 60_000;

/**
 * Whether `pid` is still the process that wrote a marker at `at`: true when
 * it started before the marker (the writer), false when it started after (a
 * reused PID), null when its start time could not be read. `startTimeOf` is
 * how the start time is read (the platform's, unless a caller brings its own).
 */
async function isMarkerWriter(pid, at, startTimeOf) {
  const shared = startTimeOf === processStartMs;
  const key = `${pid}:${at}`;
  const cached = shared ? identityCache.get(key) : null;
  if (cached && Date.now() - cached.checked < IDENTITY_TTL_MS) return cached.value;
  // A probe that fails or hangs (a stuck shell) answers "cannot tell".
  const answer = new Promise((resolve) => { resolve(startTimeOf(pid)); }).catch(() => null);
  const started = await Promise.race([answer, delay(PROBE_TIMEOUT_MS + 2_000, null, { ref: false })]);
  const value = Number.isFinite(started) ? started <= at + START_SLACK_MS : null;
  if (shared) identityCache.set(key, { value, checked: Date.now() });
  return value;
}

/**
 * A same-host marker past its renewal: a holder blocked in a synchronous
 * call, or a dead one whose PID was reused. An unreadable start time proves
 * neither, so the lock stays and the holder is named `unverified`.
 */
async function sameHostVerdict(record, holder, startTimeOf) {
  if (!isAlive(record.pid)) return { stale: true };
  const writer = await isMarkerWriter(record.pid, record.at, startTimeOf);
  if (writer === false) return { stale: true };
  return { stale: false, holder: { ...holder, ...(writer ? { alive: true } : { unverified: true }) } };
}

/**
 * Whether `entry` still holds the lock. `{ stale: true }` for a stray file, a
 * dead owner or a reused PID; otherwise `{ stale: false, holder }`, which the
 * timeout names.
 */
async function entryState(directory, entry, { staleMs, startTimeOf }) {
  const match = OWNER_MARKER.exec(entry);
  if (!match) return { stale: true };
  const pid = Number(match[1]);
  const file = path.join(directory, entry);
  let ageMs;
  try {
    ageMs = Date.now() - (await fs.stat(file)).mtimeMs;
  } catch (error) {
    if (TRANSIENT.includes(error.code)) return { stale: false };
    // Released between the listing and now: no live holder either.
    if (error.code === 'ENOENT') return { stale: true };
    throw error;
  }
  const record = await readOwnerRecord(file, pid);
  if (record === undefined) return { stale: false };
  if (!record) return { stale: !isAlive(pid) || ageMs > staleMs };
  const holder = { pid, host: record.host.split('|')[0], since: new Date(record.at).toISOString() };
  if (record.host !== HOST) return { stale: ageMs > Math.max(staleMs, LONG_HOLD_MS), holder: { ...holder, foreign: true } };
  if (ageMs <= staleMs) return isAlive(pid) ? { stale: false, holder: { ...holder, alive: true } } : { stale: true };
  return sameHostVerdict(record, holder, startTimeOf);
}

async function removeEntry(entry) {
  try {
    await retryTransient(() => fs.unlink(entry));
  } catch (error) {
    // A stray folder: removed only when empty, like the lock itself.
    if (error.code !== 'ENOENT') await fs.rmdir(entry).catch(() => {});
  }
}

/** Reaps a lock nobody holds; returns the live holder (`{}` when unnamed), or null once reaped. */
async function reapDeadOwner(directory, rules) {
  let entries;
  try {
    entries = await fs.readdir(directory);
  } catch (error) {
    if (error.code === 'ENOENT' || TRANSIENT.includes(error.code)) return null;
    throw error;
  }
  for (const entry of entries) {
    const state = await entryState(directory, entry, rules);
    if (!state.stale) return state.holder || {}; // a live holder keeps its lock
  }
  // A process may have died between unlinking its owner marker and rmdir, or a
  // tool dropped a file beside it (desktop.ini, Thumbs.db): each listed entry
  // goes one by one — never recursively — and then the empty folder.
  for (const entry of entries) await removeEntry(path.join(directory, entry));
  await removeEmptyDirectory(directory);
  return null;
}

// A holder alive on this host is never "none running": deleting its lock lets
// two commands write the same files, and the holder's late write wins.
function describeHolder(holder) {
  if (holder && holder.alive) {
    return `held by process ${holder.pid} on this host since ${holder.since}, which is still running — a long check (a test suite, a build) can hold it for minutes. Wait for it to finish and retry; do not delete the lock while process ${holder.pid} is an aioson command`;
  }
  if (holder && holder.unverified) {
    return `held by process ${holder.pid} on this host since ${holder.since}; aioson could not verify that process ${holder.pid} is still the command that took the lock (its start time could not be read), so the lock was left in place. Check process ${holder.pid}: if it is not a running aioson command, delete that folder by hand and retry`;
  }
  if (holder && holder.foreign) {
    return `held by process ${holder.pid} on ${holder.host} since ${holder.since}; if that command is no longer running there, delete that folder and retry`;
  }
  return 'another aioson command is writing; if none is running, delete that folder and retry';
}

function lockTimeout(name, directory, holder = null) {
  const label = name === LOCK_NAME ? 'feature registry' : name;
  const locked = new Error(`Timed out waiting for ${label} lock: ${directory} — ${describeHolder(holder)}`);
  locked.code = 'EFEATURELOCK';
  if (holder && holder.pid) locked.holder = holder;
  return locked;
}

/** A marker that waited for the lock is as fresh as the attempt, never as old as the wait. */
async function touch(file) {
  const now = new Date();
  await fs.utimes(file, now, now).catch(() => {});
}

/** One renewal; a failed one is skipped, the next tick tries again. */
async function renewQuietly(renew, marker) {
  try {
    await renew(marker);
  } catch {
    // An unreadable or vanished marker: the holder's release settles it.
  }
}

/**
 * Keep a held marker younger than `staleMs` for as long as the action runs: a
 * slow action (a big registry, a busy disk) otherwise lost its lock to a
 * contender at the threshold and both wrote. The timer is unref'd so it never
 * keeps a process alive; stop() waits out a renewal in flight so the release
 * never races a handle Windows still holds open on the marker. `renew` is how
 * the lock marks itself alive (default: the marker's mtime); a synchronous one
 * runs whole inside the timer tick.
 */
function renewWhileHeld(marker, staleMs, renew = touch) {
  let renewal = Promise.resolve();
  const timer = setInterval(() => { renewal = renewQuietly(renew, marker); }, Math.max(1, Math.floor(staleMs / 3)));
  timer.unref();
  return async () => {
    clearInterval(timer);
    await renewal;
  };
}

/** True once the candidate is the lock; false while another entry holds the name. */
async function publishCandidate(candidate, directory, owner) {
  try {
    await touch(path.join(candidate, owner));
    await fs.rename(candidate, directory);
    return true;
  } catch (error) {
    if (!['EEXIST', 'ENOTEMPTY', ...TRANSIENT].includes(error.code)) throw error;
    return false;
  }
}

/**
 * Publish a populated directory atomically: a contender never sees an
 * ownerless acquisition, and an old reaper cannot rmdir a new owner's lock.
 * Waits out a live holder until the deadline. A reap that ends past it (the
 * identity check of a reused PID is slow on a loaded machine) gets one more
 * attempt: the lock it just freed is not reported as held.
 */
async function acquireLockDirectory(candidate, directory, owner, { name, rules, deadline, pollMs }) {
  let reapedLate = false;
  while (!(await publishCandidate(candidate, directory, owner))) {
    const holder = await reapDeadOwner(directory, rules);
    if (Date.now() < deadline) {
      await delay(pollMs);
    } else if (holder || reapedLate) {
      throw lockTimeout(name, directory, holder);
    } else {
      reapedLate = true;
    }
  }
}

/**
 * Serialize the entire read/mutate/write transaction across CLI processes.
 * `name` lets another single-writer store in the same directory take its own
 * lock (e.g. `.observations.lock`) without contending with features.md.
 * `startTimeOf(pid)` answers when a process started (epoch ms, or null): the
 * platform's reader unless a caller brings its own.
 */
async function withRegistryLock(ctxDir, action, { timeoutMs = 10_000, pollMs = 25, name = LOCK_NAME, staleMs = STALE_OWNER_MS, startTimeOf = processStartMs } = {}) {
  await fs.mkdir(ctxDir, { recursive: true });
  const directory = path.join(ctxDir, name);
  const owner = `${process.pid}-${randomUUID()}.owner`;
  const candidate = await fs.mkdtemp(path.join(ctxDir, `${name.replace(/\.lock$/, '')}-lock-`));
  let acquired = false;
  let stopRenewing = async () => {};
  const deadline = Date.now() + timeoutMs;
  try {
    await fs.writeFile(path.join(candidate, owner), ownerRecord(), { flag: 'wx' });
    await acquireLockDirectory(candidate, directory, owner, { name, rules: { staleMs, startTimeOf }, deadline, pollMs });
    acquired = true;
    stopRenewing = renewWhileHeld(path.join(directory, owner), staleMs);
    return await action();
  } finally {
    await stopRenewing();
    await removeOwner(acquired ? directory : candidate, owner);
  }
}

/** Replace `file` with `temp`, waiting out a reader that holds it open for up to RENAME_RETRY_MS. */
async function renameWithRetry(temp, file) {
  for (let attempt = 0, waited = 0; ; attempt += 1) {
    try {
      return await fs.rename(temp, file);
    } catch (error) {
      if (!TRANSIENT.includes(error.code) || waited >= RENAME_RETRY_MS) throw error;
      const pause = Math.min(25 * 2 ** attempt, 400, RENAME_RETRY_MS - waited);
      await delay(pause);
      waited += pause;
    }
  }
}

/** Readers see either complete version; a failed replacement keeps the old one. */
async function writeAtomically(file, content) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, content, { encoding: 'utf8', flag: 'wx' });
    await renameWithRetry(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

// A synchronous writer (one inside a SQLite transaction cannot await) blocks
// its thread for the pause between rename attempts.
const PAUSE_CELL = new Int32Array(new SharedArrayBuffer(4));

/** The same retry budget as renameWithRetry, for a caller that cannot await. */
function renameWithRetrySync(temp, file) {
  let waited = 0;
  for (let attempt = 0; ; attempt += 1) {
    try {
      fsSync.renameSync(temp, file);
      return;
    } catch (error) {
      if (!TRANSIENT.includes(error.code) || waited >= RENAME_RETRY_MS) throw error;
    }
    const pause = Math.min(25 * 2 ** attempt, 400, RENAME_RETRY_MS - waited);
    Atomics.wait(PAUSE_CELL, 0, 0, pause);
    waited += pause;
  }
}

/**
 * writeAtomically for synchronous callers. The temp name is unique per write:
 * a fixed `${file}.tmp` let a second writer overwrite the first one's temp
 * before its rename, and one of the two writes was lost.
 */
function writeAtomicallySync(file, content) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fsSync.writeFileSync(temp, content, { encoding: 'utf8', flag: 'wx' });
    renameWithRetrySync(temp, file);
  } finally {
    fsSync.rmSync(temp, { force: true });
  }
}

module.exports = { withRegistryLock, renewWhileHeld, writeAtomically, writeAtomicallySync, processStartMs, ticksToMs };
