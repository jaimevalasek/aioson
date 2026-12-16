'use strict';

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { renewWhileHeld } = require('../lib/feature-registry-storage');

const LOCK_FILENAME = '.dossier.lock';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 200;
const DEFAULT_STALE_TTL_MS = 60_000;

function defaultIsAlive(pid) {
  if (typeof pid !== 'number' || !Number.isFinite(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A dead pid frees the lock at once. A live one holds it until the lockfile
 * goes `staleTtlMs` without a sign of life — its acquisition or the holder's
 * last renewal of the file's mtime (`renewedMs`) — since Windows reuses pids
 * and a reused one would otherwise hold the lock forever. Counting from the
 * acquisition alone handed a live holder's lock to a contender after 60 s.
 */
function isStaleLock(payload, { staleTtlMs, now, isAlive, renewedMs }) {
  if (!payload || typeof payload !== 'object') return true;
  if (typeof payload.pid !== 'number' || !isAlive(payload.pid)) return true;
  const acquiredMs = Date.parse(payload.acquired_at);
  if (!Number.isFinite(acquiredMs)) return true;
  // A renewal later than this clock comes from another clock (a skewed share): not counted.
  const renewed = Number.isFinite(renewedMs) && renewedMs <= now() ? renewedMs : -Infinity;
  return now() - Math.max(acquiredMs, renewed) >= staleTtlMs;
}

/**
 * Creates the lockfile with its payload in one step (a hard link of a written
 * temp file), so no reader ever finds a live lock empty and takes it for a
 * stale one. A filesystem without hard links falls back to create-then-write.
 */
async function createLockFile(lockPath, payload) {
  const temp = `${lockPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, payload, { flag: 'wx' });
    try {
      await fs.link(temp, lockPath);
      return;
    } catch (err) {
      if (err && err.code === 'EEXIST') throw err;
    }
  } finally {
    await fs.rm(temp, { force: true }).catch(() => {});
  }
  const fh = await fs.open(lockPath, 'wx');
  try {
    await fh.writeFile(payload);
  } finally {
    await fh.close();
  }
}

/**
 * The release of one held lock: idempotent, and a lockfile already gone is
 * released. Until then the holder renews the lockfile's mtime on its own
 * clock (`now`), so a long hold never looks stale to a contender.
 */
function releaser(lockPath, { staleTtlMs, now }) {
  const stopRenewing = renewWhileHeld(lockPath, staleTtlMs, (file) => {
    const at = new Date(now());
    fsSync.utimesSync(file, at, at);
  });
  let released = false;
  return async function release() {
    if (released) return;
    released = true;
    await stopRenewing();
    try {
      await fs.unlink(lockPath);
    } catch (err) {
      if (err && err.code !== 'ENOENT') throw err;
    }
  };
}

function parsePayload(raw) {
  try {
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

// Which lockfile a path names: device + file id + payload, read through one
// handle. The file id alone is not enough — Linux hands a freed inode to the
// next file at once, so a new holder's lockfile can carry the released one's
// id; the payload (pid + acquisition time) is written once and never changes
// while the lock is held (renewals touch only the mtime).
async function readLockFile(file) {
  const handle = await fs.open(file, 'r').catch(() => null);
  if (!handle) return null;
  try {
    const raw = await handle.readFile('utf8');
    const stat = await handle.stat({ bigint: true });
    return { raw, renewedMs: Number(stat.mtimeMs), identity: `${stat.dev}:${stat.ino}:${raw}` };
  } catch (_) {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

async function fileIdentity(file) {
  const read = await readLockFile(file);
  return read ? read.identity : null;
}

// The lockfile as found after a failed create: `gone` when it was released
// (or is mid-delete) since, `existing` its payload, or null when unreadable,
// `renewedMs` its mtime (the holder's last renewal) and `identity` the file itself.
async function readLockHolder(lockPath) {
  const read = await readLockFile(lockPath);
  if (!read) return { gone: true, existing: null };
  return { gone: false, existing: parsePayload(read.raw), renewedMs: read.renewedMs, identity: read.identity };
}

/**
 * Removes the lockfile judged stale — and only that file. Between reading a
 * holder's payload and finding its pid dead, the holder may have released and
 * exited and another writer taken the lock: the path then names the new
 * holder's file, and unlinking it gave the lock to two writers at once (an
 * entry lost under parallel writers on a loaded machine). The file is moved
 * aside first and kept only if it is the one judged; another one goes back.
 */
async function removeJudgedLock(lockPath, judged) {
  if (!judged.identity || (await fileIdentity(lockPath)) !== judged.identity) return false;
  const aside = `${lockPath}.${process.pid}.${randomUUID()}.stale`;
  try {
    await fs.rename(lockPath, aside);
  } catch (_) {
    return false; // released, or held open for a moment: the next round reads it again
  }
  const judgedFile = (await fileIdentity(aside)) === judged.identity;
  if (!judgedFile) await fs.link(aside, lockPath).catch(() => {});
  await fs.rm(aside, { force: true }).catch(() => {});
  return judgedFile;
}

// 'retry' at once for a lockfile gone within the timeout, 'stale' for one to
// take over, null to wait (or time out). A gone lockfile is never stale.
function holderAction({ gone, existing, renewedMs }, { start, timeoutMs, staleTtlMs, now, isAlive }) {
  if (gone) return now() - start < timeoutMs ? 'retry' : null;
  return isStaleLock(existing, { staleTtlMs, now, isAlive, renewedMs }) ? 'stale' : null;
}

async function acquireLock(lockDir, section, opts = {}) {
  if (typeof lockDir !== 'string' || !lockDir) {
    throw new TypeError('acquireLock: lockDir must be a non-empty string');
  }
  if (typeof section !== 'string' || !section) {
    throw new TypeError('acquireLock: section must be a non-empty string');
  }

  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    staleTtlMs = DEFAULT_STALE_TTL_MS,
    now = Date.now,
    pid = process.pid,
    isAlive = defaultIsAlive,
    onWarn = (msg) => process.emitWarning(msg, 'DossierLockStale'),
    sleepFn = sleep
  } = opts;

  const lockPath = path.join(lockDir, LOCK_FILENAME);
  const start = now();

  await fs.mkdir(lockDir, { recursive: true });

  while (true) {
    try {
      const payload = {
        pid,
        section,
        acquired_at: new Date(now()).toISOString()
      };
      await createLockFile(lockPath, JSON.stringify(payload));
      return releaser(lockPath, { staleTtlMs, now });
    } catch (err) {
      // On Windows a lockfile being deleted answers EPERM/EBUSY for a moment: held, not broken.
      if (!err || !['EEXIST', 'EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;

      const holder = await readLockHolder(lockPath);
      const existing = holder.existing;
      const action = holderAction(holder, { start, timeoutMs, staleTtlMs, now, isAlive });
      // Released (or mid-delete) since the failed create: try again, and never
      // unlink — the next holder may already have it.
      if (action === 'retry') {
        await sleepFn(0);
        continue;
      }

      // Removed: try again at once. No longer the judged file: wait like behind any holder.
      if (action === 'stale' && await removeJudgedLock(lockPath, holder)) {
        onWarn(
          `stale dossier lockfile at ${lockPath} (pid=${existing && existing.pid != null ? existing.pid : '?'}); overriding`
        );
        continue;
      }

      if (now() - start >= timeoutMs) {
        const timeoutErr = new Error(
          `timed out acquiring dossier lock at ${lockPath} after ${timeoutMs}ms`
        );
        timeoutErr.code = 'EDOSSIERLOCK';
        timeoutErr.lockPath = lockPath;
        timeoutErr.holder = existing;
        throw timeoutErr;
      }

      await sleepFn(pollIntervalMs);
    }
  }
}

/**
 * Runs `work` holding the feature's dossier lock. Every read-modify-write of
 * dossier.md and the files beside it goes through here: two agents closing a
 * phase at once must not write over each other's entries.
 */
async function withDossierLock(lockDir, section, work, opts = {}) {
  const release = await acquireLock(lockDir, section, { pollIntervalMs: 25, ...opts });
  try {
    return await work();
  } finally {
    await release();
  }
}

module.exports = {
  LOCK_FILENAME,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_STALE_TTL_MS,
  acquireLock,
  withDossierLock,
  isStaleLock,
  defaultIsAlive
};
