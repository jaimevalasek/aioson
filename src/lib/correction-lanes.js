'use strict';

// Corrections that share no file, made at the same time.
//
// A correction packet with five findings went to one DEV, who fixed them one
// after the other. Findings whose suspected files do not meet can be fixed
// side by side, each in a copy of the project of its own, so one half-written
// file never breaks the tests of another; the copies come back as patches,
// and the contract runs once, on the whole.
//
// A copy is a git worktree of the code as it is now, uncommitted work
// included, outside the project (a test runner of the project must not find
// it). The installed dependencies are linked, never copied, and the links go
// before the copy does: removing a copy never reaches into them.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const MAX_LANES = 3;
const LINKED = ['node_modules', 'vendor', '.venv', 'venv'];
const ENV_FILE = /^\.env(?:\.|$)/;
// A worker may add or change the tests of its own findings.
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[^/]+$|_test\.[^/]+$|(?:^|\/)tests\.rs$/;

function git(cwd, args, env, input) {
  return execFileSync('git', ['--no-optional-locks', ...args], {
    cwd, input, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 120000, windowsHide: true,
    env: env ? { ...process.env, ...env } : process.env, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']
  });
}

/** Writes a lane's changes into the project's files; its index is left alone. */
function applyPatch(root, patch) {
  git(root, ['apply', '--binary', '--whitespace=nowarn', '-'], null, patch);
}

/**
 * The findings in groups that share no suspected file, largest first. A
 * finding without a path cannot be placed: `unplaced`.
 */
function groupFindings(findings) {
  const placed = findings.filter(item => item.paths.length);
  const groups = [];
  for (const finding of placed) {
    const meeting = groups.filter(group => finding.paths.some(file => group.paths.has(file)));
    const merged = { findings: [finding, ...meeting.flatMap(group => group.findings)], paths: new Set([...finding.paths, ...meeting.flatMap(group => [...group.paths])]) };
    for (const group of meeting) groups.splice(groups.indexOf(group), 1);
    groups.push(merged);
  }
  return {
    groups: groups.map(group => ({ findings: group.findings.sort((a, b) => a.index - b.index), paths: [...group.paths].sort() })).sort((a, b) => b.findings.length - a.findings.length),
    unplaced: findings.filter(item => !item.paths.length)
  };
}

/** Whether the packet is worth splitting, and why not. */
function laneVerdict({ groups, unplaced }) {
  if (unplaced.length) return { parallel: false, reason: `${unplaced.length} finding(s) name no suspected file; correct the packet in order` };
  if (groups.length < 2) return { parallel: false, reason: groups.length ? 'every finding meets another in a file' : 'the packet has no finding' };
  return { parallel: true, reason: null };
}

// The code as it is now, uncommitted and new files included, staged in an index
// of its own: the user's index and branch stay as they were.
function withCurrentCode(root, action) {
  const index = path.join(os.tmpdir(), `aioson-lanes-index-${crypto.randomUUID()}`);
  try {
    const env = { GIT_INDEX_FILE: index };
    git(root, ['read-tree', 'HEAD'], env);
    git(root, ['add', '-A', '--', '.'], env);
    return action(env);
  } finally {
    fs.rmSync(index, { force: true });
  }
}

/** That code as a commit no branch points at. */
function snapshotCommit(root) {
  return withCurrentCode(root, env => {
    const tree = git(root, ['write-tree'], env).trim();
    return git(root, ['commit-tree', tree, '-p', 'HEAD', '-m', 'aioson: code under correction'], {
      GIT_AUTHOR_NAME: 'aioson', GIT_AUTHOR_EMAIL: 'aioson@localhost', GIT_COMMITTER_NAME: 'aioson', GIT_COMMITTER_EMAIL: 'aioson@localhost'
    }).trim();
  });
}

function linkDependencies(root, dir) {
  const links = [];
  for (const name of LINKED) {
    const source = path.join(root, name);
    if (!fs.existsSync(source) || fs.existsSync(path.join(dir, name))) continue;
    fs.symlinkSync(source, path.join(dir, name), process.platform === 'win32' ? 'junction' : 'dir');
    links.push(name);
  }
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isFile() && ENV_FILE.test(entry.name) && !fs.existsSync(path.join(dir, entry.name))) fs.copyFileSync(path.join(root, entry.name), path.join(dir, entry.name));
  }
  return links;
}

// The link alone, never what it points at.
function unlinkDependencies(dir, links) {
  for (const name of links) {
    const link = path.join(dir, name);
    try { if (fs.lstatSync(link).isSymbolicLink()) fs.unlinkSync(link); } catch { /* already gone */ }
  }
}

function openCopy(root, snapshot, dir) {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  git(root, ['worktree', 'add', '--detach', dir, snapshot]);
  return linkDependencies(root, dir);
}

function closeCopy(root, lane) {
  unlinkDependencies(lane.dir, lane.links || []);
  try { git(root, ['worktree', 'remove', '--force', lane.dir]); } catch { /* removed by hand, or never made */ }
  git(root, ['worktree', 'prune']);
}

/** What a copy changed since the snapshot: the file names and the patch. */
function laneChanges(lane, snapshot) {
  // A link the project does not ignore would bring the dependencies along; one
  // it ignores cannot even be named to git.
  const kept = lane.links.filter(name => {
    try { git(lane.dir, ['check-ignore', '-q', name]); return false; } catch { return true; }
  });
  git(lane.dir, ['add', '-A', '--', '.', ...kept.map(name => `:(exclude)${name}`)]);
  const files = git(lane.dir, ['diff', '--cached', '--name-only', snapshot]).split('\n').filter(Boolean);
  return { files, patch: files.length ? git(lane.dir, ['diff', '--cached', '--binary', snapshot]) : '' };
}

// Files the main tree changed since the snapshot: a lane that touches one of
// them would write over work done meanwhile.
function movedInMain(root, snapshot) {
  return withCurrentCode(root, env => new Set(git(root, ['diff', '--cached', '--name-only', snapshot], env).split('\n').filter(Boolean)));
}

function judgeLane(lane, changes, { moved, elsewhere }) {
  const allowed = new Set(lane.paths);
  const outside = changes.files.filter(file => !allowed.has(file) && !TEST_FILE.test(file));
  const clash = changes.files.filter(file => moved.has(file) || elsewhere.has(file));
  if (outside.length) return { applied: false, reason: `changed files outside its findings: ${outside.join(', ')}` };
  if (clash.length) return { applied: false, reason: `changed files that changed elsewhere meanwhile: ${clash.join(', ')}` };
  return { applied: true };
}

module.exports = { groupFindings, laneVerdict, snapshotCommit, openCopy, closeCopy, laneChanges, movedInMain, judgeLane, applyPatch, MAX_LANES };
