'use strict';

// The copies of the project in which correction lanes and checks work.
//
// A copy is a git worktree of the code as it is now, uncommitted work
// included, outside the project (a test runner of the project must not find
// it). What git ignores and the tests need is borrowed: installed dependencies
// are linked, `.env` files are copied.
//
// A linked folder is where it really is, and some loaders find the code from
// there: with `vendor` linked whole, a PHP test in the copy ran the classes of
// the project and never saw the fix. The loader is copied instead, and a
// package of the project itself (a workspace) is linked to the one of the copy.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const DEPENDENCIES = ['node_modules', 'vendor', '.venv', 'venv'];
const MANIFESTS = ['package.json', 'composer.json', 'pyproject.toml', 'requirements.txt', 'Gemfile'];
const COMPOSER_LOADER = /(?:^|\/)vendor\/(?:composer|bin)$/;
const ENV_FILE = /^\.env(?:\.|$)/;
const COPIES = 'aioson-lanes';
const LINK = process.platform === 'win32' ? 'junction' : 'dir';
// A file the user names keeps its name (accents), and one deep in the tree can be written on Windows.
const SETTINGS = ['--no-optional-locks', '-c', 'core.quotePath=false', '-c', 'core.longpaths=true'];
const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null'];
const AUTHOR = { GIT_AUTHOR_NAME: 'aioson', GIT_AUTHOR_EMAIL: 'aioson@localhost', GIT_COMMITTER_NAME: 'aioson', GIT_COMMITTER_EMAIL: 'aioson@localhost' };

function git(cwd, args, env = {}) {
  return execFileSync('git', [...SETTINGS, ...args], {
    cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 300000, windowsHide: true,
    env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe']
  });
}

/** The repository a project sits in and where; null without a commit to start from. */
function repositoryOf(root) {
  try {
    git(root, ['rev-parse', '--verify', '-q', 'HEAD']);
    const top = path.resolve(root, git(root, ['rev-parse', '--show-cdup']).trim());
    return { top: fs.realpathSync.native(top), prefix: git(root, ['rev-parse', '--show-prefix']).trim() };
  } catch {
    return null;
  }
}

// The code as it is now, uncommitted and new files included, staged in an index
// of its own: the user's index and branch stay as they were.
function withCurrentCode(top, action) {
  const index = path.join(os.tmpdir(), `aioson-lanes-index-${crypto.randomUUID()}`);
  try {
    const env = { GIT_INDEX_FILE: index };
    git(top, ['read-tree', 'HEAD'], env);
    git(top, ['add', '-A'], env);
    return action(env);
  } finally {
    fs.rmSync(index, { force: true });
  }
}

function commitOf(top, tree, parent) {
  return git(top, ['commit-tree', tree, '-p', parent, '-m', 'aioson: code under correction'], AUTHOR).trim();
}

/** That code as a commit no branch points at. */
function snapshotCommit(top) {
  return withCurrentCode(top, env => commitOf(top, git(top, ['write-tree'], env).trim(), 'HEAD'));
}

// Plumbing, so no diff setting of the user changes what is read here. A rename
// is a file that left and one that came: both have to be allowed.
function changedSince(cwd, snapshot, extra, env) {
  return git(cwd, ['diff-index', '--cached', '--no-renames', ...extra, snapshot], env);
}

function namesSince(cwd, snapshot, env) {
  return changedSince(cwd, snapshot, ['--name-only', '-z'], env).split('\0').filter(Boolean);
}

/** The files the project itself changed since the snapshot. */
function movedSince(top, snapshot) {
  return withCurrentCode(top, env => new Set(namesSince(top, snapshot, env)));
}

function entriesOf(folder) {
  try { return fs.readdirSync(folder, { withFileTypes: true }); } catch { return []; }
}

function isDirectory(file) {
  try { return fs.statSync(file).isDirectory(); } catch { return false; }
}

// Where in the repository an entry really is, when a package manager linked the
// project's own code among the dependencies.
function ownCode(top, file) {
  let relative;
  try { relative = path.relative(top, fs.realpathSync.native(file)).replace(/\\/g, '/'); } catch { return null; }
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  return relative.split('/').some(part => DEPENDENCIES.includes(part)) ? null : relative;
}

function holdsOwnCode(top, folder, depth = 1) {
  return entriesOf(folder).some(entry => {
    const file = path.join(folder, entry.name);
    return entry.isSymbolicLink() ? Boolean(ownCode(top, file)) : depth > 0 && entry.isDirectory() && holdsOwnCode(top, file, depth - 1);
  });
}

// One dependency folder entry by entry: the loader is copied, the project's own
// packages are the ones of the copy, and the rest is linked.
function rebuildFolder(top, copy, relative) {
  fs.mkdirSync(path.join(copy, relative), { recursive: true });
  for (const entry of entriesOf(path.join(top, relative))) {
    const at = `${relative}/${entry.name}`;
    const [from, to] = [path.join(top, at), path.join(copy, at)];
    const own = entry.isSymbolicLink() && ownCode(top, from);
    if (own) fs.symlinkSync(path.join(copy, own), to, LINK);
    else if (!isDirectory(from) || COMPOSER_LOADER.test(at)) fs.cpSync(from, to, { recursive: true, force: true });
    else if (entry.isDirectory() && holdsOwnCode(top, from, 0)) rebuildFolder(top, copy, at);
    else fs.symlinkSync(from, to, LINK);
  }
}

function borrowFolder(top, copy, relative) {
  const [from, to] = [path.join(top, relative), path.join(copy, relative)];
  if (!isDirectory(from) || fs.existsSync(to)) return;
  if (fs.existsSync(path.join(from, 'composer', 'autoload_real.php')) || holdsOwnCode(top, from)) return rebuildFolder(top, copy, relative);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.symlinkSync(from, to, LINK);
}

function borrowEnvironment(top, copy, folder) {
  for (const entry of entriesOf(path.join(top, folder))) {
    const to = path.join(copy, folder, entry.name);
    if (entry.isFile() && ENV_FILE.test(entry.name) && !fs.existsSync(to) && isDirectory(path.dirname(to))) fs.copyFileSync(path.join(top, folder, entry.name), to);
  }
}

/** The folders that may hold installed dependencies: the project, and every one with a manifest. */
function dependencyFolders({ top, prefix }) {
  const manifests = git(top, ['ls-files', '-z', '--', ...MANIFESTS.map(name => `:(glob)**/${name}`)]).split('\0').filter(Boolean);
  return [...new Set(['.', path.posix.normalize(prefix || '.').replace(/\/$/, ''), ...manifests.map(file => path.posix.dirname(file))])];
}

/** A folder outside the project that no other start uses, for the copies of one. */
function newCopiesFolder(root, slug) {
  const mark = crypto.createHash('sha256').update(root + '\0' + slug).digest('hex').slice(0, 6);
  return path.join(os.tmpdir(), COPIES, `${mark}-${crypto.randomUUID().slice(0, 6)}`);
}

/** Opens one copy at `copy`, with what it borrows from the project. */
function openCopy(top, snapshot, { copy, folders }) {
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  git(top, [...NO_HOOKS, 'worktree', 'add', '--detach', copy, snapshot]);
  for (const folder of folders) {
    for (const name of DEPENDENCIES) borrowFolder(top, copy, path.posix.join(folder, name));
    borrowEnvironment(top, copy, folder);
  }
}

// Every link inside a dependency folder of the copy, never what it points at.
// They are looked for, not remembered: a copy that was half opened has some.
function dropLinks(file, depth = 2) {
  let stat;
  try { stat = fs.lstatSync(file); } catch { return; }
  if (stat.isSymbolicLink()) fs.unlinkSync(file);
  else if (stat.isDirectory() && depth > 0) for (const entry of entriesOf(file)) dropLinks(path.join(file, entry.name), depth - 1);
}

function returnBorrowed({ copy, folders }) {
  for (const folder of folders) for (const name of DEPENDENCIES) dropLinks(path.join(copy, folder, name));
}

/** Removes a worktree, its links to the dependencies first; false when something still holds its folder. */
function removeWorktree(top, lane) {
  returnBorrowed(lane);
  try { git(top, ['worktree', 'remove', '--force', lane.copy]); } catch { /* removed by hand, held by a process, or never made */ }
  try { fs.rmSync(lane.copy, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* reported below */ }
  git(top, ['worktree', 'prune']);
  return !fs.existsSync(lane.copy);
}

/** Closes a copy aioson opened; false when something still holds its folder. */
function closeCopy(top, lane) {
  if (path.basename(path.resolve(lane.copy, '..', '..')) !== COPIES) throw new Error(`Not a copy aioson opened: ${lane.copy}`);
  const closed = removeWorktree(top, lane);
  // The folder of this start goes with its last copy, and the one of every start with the last of them.
  for (const folder of [path.resolve(lane.copy, '..'), path.resolve(lane.copy, '..', '..')]) {
    try { fs.rmdirSync(folder); } catch { break; /* another copy is still there */ }
  }
  return closed;
}

/** What a copy changed since the snapshot: the names, and the patch in `file` as git wrote it. */
function copyChanges(lane, snapshot, file) {
  // Without its link, git would answer for whatever repository the folder above sits in.
  if (!fs.existsSync(path.join(lane.copy, '.git'))) throw new Error('its link to the repository is gone');
  returnBorrowed(lane);
  git(lane.copy, ['add', '-A']);
  const files = namesSince(lane.copy, snapshot);
  if (files.length) changedSince(lane.copy, snapshot, ['-p', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-color', `--output=${file}`]);
  return files;
}

/** Writes a patch into the project's files, all of it or nothing; its index is left alone. */
function applyPatch(top, file) {
  git(top, ['apply', '--binary', '--whitespace=nowarn', file]);
}

/**
 * The change of a copy on top of what the project is now, joined as git joins
 * two branches: two changes of one file meet only where they touch the same
 * lines. `file` receives the patch the project lacks (`empty`: it has it all);
 * `conflicts` names the files where both changed the same lines. Call it after
 * `copyChanges`, which stages the copy. null: this git (before 2.40) cannot.
 */
function joinChanges(top, snapshot, lane, file) {
  const theirs = commitOf(top, git(lane.copy, ['write-tree']).trim(), snapshot);
  const ours = snapshotCommit(top);
  let answer;
  try {
    answer = git(top, ['merge-tree', '--write-tree', '--no-messages', '--name-only', '-z', `--merge-base=${snapshot}`, ours, theirs]);
  } catch (error) {
    if (error.status === 1) return { conflicts: String(error.stdout).split('\0').slice(1).filter(Boolean) };
    if (error.status === 129) return null;
    throw error;
  }
  git(top, ['diff-tree', '-p', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', `--output=${file}`, ours, answer.split('\0')[0].trim()]);
  return { conflicts: [], empty: fs.statSync(file).size === 0 };
}

module.exports = { git, repositoryOf, snapshotCommit, movedSince, dependencyFolders, newCopiesFolder, openCopy, removeWorktree, closeCopy, copyChanges, joinChanges, applyPatch };
