'use strict';

// The content of a working tree as one value, the same before and after a
// commit: every path with its blob id, read from HEAD and corrected by what
// `git status` reports. The implementation fingerprint answers "did anything
// move, HEAD included"; this one answers "is this still the code that was
// checked", so committing a proven tree does not throw its proof away.
//
// `.aioson/` is tool state and stays out, except the scripts under
// `.aioson/qa/`: the project's own checks replay them. They are listed apart,
// because a script QA writes AFTER a check never took part in it, while a
// changed one did.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const MAX_DIRTY_FILES = 4000;
const MAX_DIRTY_BYTES = 128 * 1024 * 1024;
// A folder of results is written BY the check, so it cannot be part of it.
const REPLAYED_SCRIPT = /^\.aioson\/qa\/(?!(?:.*\/)?(?:runs|results|output|artifacts|screenshots)\/).*\.(?:[cm]?[jt]sx?|json|py|rb|php|sh|ps1)$/i;
const ENV_FILE = /^\.env(?:\.|$)/;

function git(cwd, args, input) {
  return execFileSync('git', ['--no-optional-locks', ...args], {
    cwd, input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30000, windowsHide: true,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore']
  });
}

function counted(file) {
  return !file.startsWith('.aioson/') || REPLAYED_SCRIPT.test(file);
}

// `<mode> <type> <blob>\t<path>`, relative to the project even when it is a
// folder of a larger repository.
function committedFiles(root) {
  const files = new Map();
  for (const line of git(root, ['ls-tree', '-r', '-z', 'HEAD']).split('\0')) {
    const tab = line.indexOf('\t');
    if (tab === -1) continue;
    const file = line.slice(tab + 1);
    if (counted(file)) files.set(file, line.slice(0, tab).split(' ')[2]);
  }
  return files;
}

function dirtyPaths(root) {
  const prefix = git(root, ['rev-parse', '--show-prefix']).trim();
  const raw = git(root, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--', '.']);
  const files = raw.split('\0').filter(entry => entry.length > 3).map(entry => entry.slice(3))
    .filter(file => file.startsWith(prefix)).map(file => file.slice(prefix.length));
  return [...new Set(files)].filter(counted);
}

// The files that still exist, within the limits; null when one cannot be read
// as a plain file (a nested repository, a link), which no blob id describes.
function hashable(root, files) {
  if (files.length > MAX_DIRTY_FILES) return null;
  const present = [];
  let bytes = 0;
  for (const file of files) {
    let stat;
    try { stat = fs.lstatSync(path.join(root, file)); }
    catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) continue; return null; }
    bytes += stat.size;
    if (!stat.isFile() || bytes > MAX_DIRTY_BYTES || /[\r\n]/.test(file)) return null;
    present.push(file);
  }
  return present;
}

// Hashed the way `git add` would store them, line-ending filters included, so
// a file has one id whether it is committed or not. The list git reads here is
// relative to the top of the repository, wherever the project sits in it.
function blobIds(root, files) {
  if (!files.length) return [];
  const prefix = git(root, ['rev-parse', '--show-prefix']).trim();
  const top = path.resolve(root, git(root, ['rev-parse', '--show-cdup']).trim());
  const ids = git(top, ['hash-object', '--stdin-paths'], files.map(file => prefix + file + '\n').join('')).trim().split('\n');
  if (ids.length !== files.length) throw new Error('hash-object answered for another number of files');
  return ids;
}

// The local environment decides what a runtime check meets and git ignores it.
function environmentFiles(root) {
  return fs.readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isFile() && ENV_FILE.test(entry.name))
    .map(entry => [entry.name, crypto.createHash('sha256').update(fs.readFileSync(path.join(root, entry.name))).digest('hex')]);
}

function digest(entries) {
  const hash = crypto.createHash('sha256');
  for (const [name, id] of [...entries].sort((a, b) => (a[0] < b[0] ? -1 : 1))) hash.update(name + '\0' + id + '\0');
  return 'sha256:' + hash.digest('hex');
}

/**
 * `{ tree, scripts }`: one value for the project's content and the blob id of
 * each replayed QA script. Null outside git, before the first commit, or when
 * something in the tree cannot be described; the caller then has no proof to
 * compare and runs its checks.
 */
function treeContentIdentity(root) {
  try {
    const files = committedFiles(root);
    const dirty = dirtyPaths(root);
    const present = hashable(root, dirty);
    if (!present) return null;
    for (const file of dirty) files.delete(file);
    blobIds(root, present).forEach((id, index) => files.set(present[index], id));
    const entries = [...files];
    return {
      tree: digest([...entries.filter(([file]) => !REPLAYED_SCRIPT.test(file)), ...environmentFiles(root)]),
      scripts: Object.fromEntries(entries.filter(([file]) => REPLAYED_SCRIPT.test(file)))
    };
  } catch {
    return null;
  }
}

// The projects beside this one that its checks reach, each with its own value.
function sameSiblings(earlier = {}, current = {}) {
  const names = Object.keys(current);
  return names.length === Object.keys(earlier).length && names.every(name => earlier[name] === current[name]);
}

/** Same content, and every script the earlier run could replay is unchanged. */
function sameContent(earlier, current) {
  if (!earlier || !current || earlier.tree !== current.tree || !sameSiblings(earlier.siblings, current.siblings)) return false;
  return Object.entries(earlier.scripts || {}).every(([file, id]) => current.scripts[file] === id);
}

module.exports = { treeContentIdentity, sameContent };
