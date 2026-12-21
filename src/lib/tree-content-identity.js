'use strict';

// The content of a working tree, the same before and after a commit: every path
// with its blob id, read from HEAD and corrected by what `git status` reports. The implementation fingerprint answers "did anything
// move, HEAD included"; this one answers "is this still the code that was
// checked", so committing a proven tree does not throw its proof away.
//
// `.aioson/` is tool state and stays out, except the scripts under
// `.aioson/qa/`: the project's own checks replay them. A script QA writes AFTER
// a check never took part in it, while a changed one did.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { matchGlob } = require('../harness/glob-match');

const MAX_DIRTY_FILES = 4000;
const MAX_DIRTY_BYTES = 128 * 1024 * 1024;
// A folder of results is written BY the check, so it cannot be part of it.
const REPLAYED_SCRIPT = /^\.aioson\/qa\/(?!(?:.*\/)?(?:runs|results|output|artifacts|screenshots)\/).*\.(?:[cm]?[jt]sx?|json|py|rb|php|sh|ps1)$/i;
const ENV_FILE = /^\.env(?:\.|$)/;
const NO_REPOSITORY = 'it is not in a git repository with a commit';

function git(cwd, args, input) {
  return execFileSync('git', ['--no-optional-locks', ...args], {
    cwd, input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30000, windowsHide: true,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore']
  });
}

// Something no blob id describes; `why` completes "nothing to compare: …".
function undescribed(why) {
  return Object.assign(new Error(why), { why });
}

/** Whether git leaves a path out: what changes in it is then never reported. */
function isIgnored(folder, target = '.') {
  try {
    git(folder, ['check-ignore', '-q', '--', target]);
    return true;
  } catch {
    return false;
  }
}

function hashOf(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// Which paths count. `alsoCounted`: what a check states it reads inside
// `.aioson/`; `except`: a folder somebody else describes.
function countedBy({ alsoCounted = [], except = null }) {
  return file => !(except && (file + '/').startsWith(except + '/'))
    && (!file.startsWith('.aioson/') || REPLAYED_SCRIPT.test(file) || alsoCounted.some(glob => matchGlob(glob, file)));
}

// `<mode> <type> <blob>\t<path>`, relative to the project even when it is a
// folder of a larger repository.
function committedFiles(root, counted) {
  const files = new Map();
  for (const line of git(root, ['ls-tree', '-r', '-z', 'HEAD']).split('\0')) {
    const tab = line.indexOf('\t');
    if (tab === -1) continue;
    const file = line.slice(tab + 1);
    if (counted(file)) files.set(file, line.slice(0, tab).split(' ')[2]);
  }
  return files;
}

// What status reports: the paths that differ from HEAD, and the ones it
// ignores, where a folder ignored whole (`node_modules/`) is one entry.
function reportedPaths(root, prefix) {
  const raw = git(root, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignored=matching', '--', '.']);
  const entries = raw.split('\0').filter(entry => entry.length > 3 && entry.startsWith(prefix, 3));
  const paths = ignored => entries.filter(entry => entry.startsWith('!!') === ignored).map(entry => entry.slice(3 + prefix.length));
  return { dirty: paths(false), ignored: paths(true) };
}

// Files git was told not to look at (`--skip-worktree`, `--assume-unchanged`):
// status never reports them. One a sparse checkout left out is not on disk.
function silencedPaths(root) {
  return git(root, ['ls-files', '-v', '-z']).split('\0').filter(entry => /^(?:S|[a-z]) /.test(entry)).map(entry => entry.slice(2))
    .filter(file => fs.existsSync(path.join(root, file)));
}

// The size of a changed file, or null when it is gone. A nested repository or
// a link has no blob id of its own.
function sizeOf(root, file) {
  let stat;
  try { stat = fs.lstatSync(path.join(root, file)); }
  catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null; throw undescribed(`${file} cannot be read`); }
  if (/[\r\n]/.test(file)) throw undescribed('a file name has a line break');
  if (stat.isFile()) return stat.size;
  // A folder where a file was: what is in it is reported by itself.
  if (stat.isDirectory() && !fs.existsSync(path.join(root, file, '.git'))) return null;
  throw undescribed(`${file} is ${stat.isSymbolicLink() ? 'an uncommitted link' : 'a repository inside this one with changes of its own'}`);
}

// The files that still exist, within the limits.
function hashable(root, files) {
  if (files.length > MAX_DIRTY_FILES) throw undescribed(`more than ${MAX_DIRTY_FILES} files changed since the last commit`);
  const present = files.map(file => ({ file, size: sizeOf(root, file) })).filter(({ size }) => size !== null);
  const bytes = present.reduce((sum, { size }) => sum + size, 0);
  if (bytes > MAX_DIRTY_BYTES) throw undescribed(`more than ${MAX_DIRTY_BYTES / 1024 / 1024} MB changed since the last commit`);
  return present.map(({ file }) => file);
}

// Hashed the way `git add` would store them, line-ending filters included, so
// a file has one id whether it is committed or not. The list git reads here is
// relative to the top of the repository, wherever the project sits in it.
function blobIds(top, prefix, files) {
  if (!files.length) return [];
  const ids = git(top, ['hash-object', '--stdin-paths'], files.map(file => prefix + file + '\n').join('')).trim().split('\n');
  if (ids.length !== files.length) throw new Error('hash-object answered for another number of files');
  return ids;
}

function namesIn(folder) {
  try { return fs.readdirSync(folder); } catch { return []; }
}

// The local environment decides what a runtime check meets and git ignores it,
// in any folder. A folder ignored whole is only looked at, never walked.
function environmentFiles(root, ignored, counted) {
  const found = ignored.flatMap(entry => (entry.endsWith('/') ? namesIn(path.join(root, entry)).map(name => entry + name) : [entry]));
  return found.filter(file => ENV_FILE.test(path.posix.basename(file)) && counted(file)).flatMap(file => {
    try { return [[file, hashOf(path.join(root, file))]]; } catch { return []; }
  });
}

// Where the project sits in its repository, and what git was told not to look at.
function placeInRepository(root) {
  const [prefix, top] = git(root, ['rev-parse', '--show-prefix', '--show-cdup']).split('\n').map(line => line.trim());
  if (prefix && isIgnored(root)) throw undescribed('the repository around it ignores it');
  return { prefix, top, silenced: silencedPaths(root) };
}

function readTree(root, options) {
  const counted = countedBy(options);
  const places = options.places || new Map();
  if (!places.has(root)) places.set(root, placeInRepository(root));
  const { prefix, top, silenced } = places.get(root);
  const files = committedFiles(root, counted);
  const reported = reportedPaths(root, prefix);
  const dirty = [...new Set([...reported.dirty, ...silenced])].filter(counted);
  const present = hashable(root, dirty);
  for (const file of dirty) files.delete(file);
  blobIds(path.resolve(root, top), prefix, present).forEach((id, index) => files.set(present[index], id));
  for (const [name, id] of environmentFiles(root, reported.ignored, counted)) files.set(name, id);
  return files;
}

/**
 * `{ files }`: every file of the project with the id of its content, as a Map;
 * or `{ files: null, why }` when something in the tree cannot be described. The
 * caller then has nothing to compare and runs its checks. A Map in `places`
 * keeps what does not change between two readings of one run.
 */
function describeTree(root, options = {}) {
  try {
    return { files: readTree(root, options) };
  } catch (error) {
    return { files: null, why: error.why || NO_REPOSITORY };
  }
}

function treeFiles(root, alsoCounted = []) {
  return describeTree(root, { alsoCounted }).files;
}

function isReplayedScript(file) {
  return REPLAYED_SCRIPT.test(file);
}

/** One value for a set of files, the scripts QA adds between runs left out. */
function digestOf(files) {
  const hash = crypto.createHash('sha256');
  for (const [name, id] of [...files].filter(([file]) => !isReplayedScript(file)).sort((a, b) => (a[0] < b[0] ? -1 : 1))) hash.update(name + '\0' + id + '\0');
  return 'sha256:' + hash.digest('hex');
}

module.exports = { treeFiles, describeTree, isIgnored, hashOf, isReplayedScript, digestOf };
