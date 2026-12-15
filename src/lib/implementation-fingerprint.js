'use strict';

const crypto = require('node:crypto');
const fsSync = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const MAX_FINGERPRINT_FILE_BYTES = 16 * 1024 * 1024;
const MAX_FINGERPRINT_TOTAL_BYTES = 64 * 1024 * 1024;

// Bind the executed command and its enforcement policy to the same source snapshot.
function checkIdentity(check) {
  return [check.id, check.argv || check.command, check.stage || 'qa', check.required !== false, check.timeout_ms ?? null];
}

function computeImplementationFingerprint(targetDir, checks, limits = {}) {
  try {
    const normalizeLimit = (value, fallback) => {
      const parsed = Number(value);
      return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
    };
    const maxFileBytes = normalizeLimit(limits.maxFileBytes, MAX_FINGERPRINT_FILE_BYTES);
    const maxTotalBytes = normalizeLimit(limits.maxTotalBytes, MAX_FINGERPRINT_TOTAL_BYTES);
    const implementationPathspec = [
      '.',
      ':(exclude).aioson/runtime/**',
      ':(exclude).aioson/context/**'
    ];
    const repoRoot = String(execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: targetDir,
      encoding: 'utf8',
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'ignore']
    })).trim();
    const head = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: targetDir,
      encoding: null,
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const diff = execFileSync('git', ['diff', '--binary', '--no-ext-diff', 'HEAD', '--', ...implementationPathspec], {
      cwd: targetDir,
      encoding: null,
      maxBuffer: 64 * 1024 * 1024,
      timeout: 30000,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const untrackedRaw = execFileSync('git', ['ls-files', '--full-name', '--others', '--exclude-standard', '-z', '--', ...implementationPathspec], {
      cwd: targetDir,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout: 30000,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const hash = crypto.createHash('sha256');
    const update = (part) => {
      hash.update(Buffer.isBuffer(part) ? part : Buffer.from(String(part)));
      hash.update('\0');
    };
    update(head);
    update(diff);
    update(JSON.stringify(checks.map(checkIdentity)));
    let totalBytes = 0;
    for (const relativePath of untrackedRaw.split('\0').filter(Boolean).sort()) {
      const absolute = path.resolve(repoRoot, relativePath);
      const insideRepo = path.relative(repoRoot, absolute);
      if (insideRepo.startsWith('..') || path.isAbsolute(insideRepo)) continue;
      update(relativePath);
      try {
        const stat = fsSync.lstatSync(absolute);
        if (stat.isSymbolicLink()) {
          update(`<symlink:${fsSync.readlinkSync(absolute)}>`);
          continue;
        }
        if (!stat.isFile()) {
          update('<non-regular>');
          continue;
        }
        if (stat.size > maxFileBytes || totalBytes + stat.size > maxTotalBytes) {
          return null;
        }
        totalBytes += stat.size;
        const handle = fsSync.openSync(absolute, 'r');
        try {
          const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, stat.size)));
          let bytesRead;
          do {
            bytesRead = fsSync.readSync(handle, buffer, 0, buffer.length, null);
            if (bytesRead > 0) hash.update(buffer.subarray(0, bytesRead));
          } while (bytesRead > 0);
          hash.update('\0');
        } finally {
          fsSync.closeSync(handle);
        }
      } catch {
        return null;
      }
    }
    return `sha256:${hash.digest('hex')}`;
  } catch {
    return null;
  }
}

// The fingerprint says THAT the tree moved under a running check, never WHICH
// file moved. Two chats on one folder do this to each other — the second edits
// any file, or commits, while the first one's tests run — and the gate answered
// with a bare `implementation_changed_during_checks`: nothing told the owner
// whether the check wrote the file, the other chat did, or HEAD moved. The
// snapshot is the cheap half of that answer: the dirty paths with size and
// mtime (one `git status`, no file read), taken beside the fingerprint and
// compared only when the two fingerprints differ.
const MAX_SNAPSHOT_PATHS = 20000;
const MAX_REPORTED_PATHS = 12;
const PARALLEL_SESSIONS_DOC = '.aioson/docs/dev/parallel-sessions.md';

const IMPLEMENTATION_TREE_PATHSPEC = ['.', ':(exclude).aioson/runtime/**', ':(exclude).aioson/context/**'];

function snapshotImplementationTree(targetDir) {
  return snapshotDirtyTree(targetDir, IMPLEMENTATION_TREE_PATHSPEC);
}

// A file at most this large is identified by its bytes when the caller asks
// for content identity; a larger one keeps size:mtime. Decided per file from
// its own size, so two snapshots always identify one file the same way.
const CONTENT_IDENTITY_MAX_BYTES = 1024 * 1024;

function runGit(targetDir, args) {
  return execFileSync('git', args, {
    cwd: targetDir,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 30000,
    stdio: ['ignore', 'pipe', 'ignore']
  });
}

// A repository with no commit yet has no HEAD; its status is still a status.
function headOrNull(targetDir) {
  try {
    return runGit(targetDir, ['rev-parse', '--verify', '--quiet', 'HEAD']).trim() || null;
  } catch {
    return null;
  }
}

/**
 * One path's identity: size:mtime, or size:sha1 of its bytes under
 * `contentIdentity` — a write that leaves the same bytes behind (a
 * regenerated file equal to the one it replaced) is then no change. 'gone'
 * when the path no longer exists.
 */
function pathIdentity(absolute, contentIdentity) {
  try {
    const stat = fsSync.lstatSync(absolute);
    if (contentIdentity && stat.isFile() && stat.size <= CONTENT_IDENTITY_MAX_BYTES) {
      return `${stat.size}:${crypto.createHash('sha1').update(fsSync.readFileSync(absolute)).digest('hex')}`;
    }
    return `${stat.size}:${Math.round(stat.mtimeMs)}`;
  } catch {
    return 'gone';
  }
}

/** The paths of `git status --porcelain=v1 -z` output, a rename or copy by its new path. */
function statusPaths(raw) {
  const fields = raw.split('\0');
  const out = [];
  for (let index = 0; index < fields.length; index += 1) {
    const entry = fields[index];
    if (entry.length < 4) continue;
    // `R  new\0old\0`: the field after a rename or copy is its source path.
    if (/[RC]/.test(entry.slice(0, 2))) index += 1;
    out.push(entry.slice(3));
  }
  return out;
}

/**
 * The dirty paths under `pathspec` (repo-relative, `/`-separated) with their
 * size:mtime identity (size:sha1 with `contentIdentity`), plus HEAD (null in
 * a repository with no commit yet) and the repository root; null outside a
 * git work tree, when git fails, or past MAX_SNAPSHOT_PATHS.
 */
function snapshotDirtyTree(targetDir, pathspec, { contentIdentity = false } = {}) {
  try {
    const repoRoot = runGit(targetDir, ['rev-parse', '--show-toplevel']).trim();
    const head = headOrNull(targetDir);
    // --no-optional-locks: a plain `git status` refreshes the index under
    // index.lock, which is the lock the OTHER chat's git commands contend for.
    const raw = runGit(targetDir, [
      '--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--',
      ...pathspec
    ]);
    const relatives = statusPaths(raw);
    if (relatives.length > MAX_SNAPSHOT_PATHS) return null;
    const paths = new Map();
    for (const relative of relatives) paths.set(relative, pathIdentity(path.resolve(repoRoot, relative), contentIdentity));
    return { head, paths, repoRoot };
  } catch {
    return null;
  }
}

/**
 * What moved between two snapshots: the dirty paths that appeared, vanished or
 * changed size/mtime, and whether HEAD moved. `null` when either snapshot is
 * unavailable or nothing differs (then the fingerprints differed for a reason
 * the snapshot cannot see, and the caller keeps the bare reason).
 */
function describeTreeChange(before, after) {
  if (!before || !after) return null;
  const moved = new Set();
  for (const [relative, identity] of after.paths) {
    if (before.paths.get(relative) !== identity) moved.add(relative);
  }
  for (const relative of before.paths.keys()) {
    if (!after.paths.has(relative)) moved.add(relative);
  }
  const headMoved = before.head !== after.head;
  if (!moved.size && !headMoved) return null;
  const sorted = [...moved].sort();
  const paths = sorted.slice(0, MAX_REPORTED_PATHS);
  const more = sorted.length - paths.length;
  const what = [];
  if (paths.length) what.push(`${paths.join(', ')}${more > 0 ? ` (+${more} more)` : ''} changed`);
  if (headMoved) what.push('HEAD moved (a commit or a checkout)');
  return {
    paths,
    more,
    head_changed: headMoved,
    message: `${what.join('; ')} while the checks ran: the check itself, another session or another tool wrote to this tree. Two chats on one folder do this to each other — re-run when the other one settles, or give each chat its own worktree (${PARALLEL_SESSIONS_DOC}).`
  };
}

module.exports = {
  computeImplementationFingerprint,
  snapshotImplementationTree,
  snapshotDirtyTree,
  describeTreeChange,
  checkIdentity,
  MAX_FINGERPRINT_FILE_BYTES,
  MAX_FINGERPRINT_TOTAL_BYTES
};
