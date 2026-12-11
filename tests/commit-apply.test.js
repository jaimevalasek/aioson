'use strict';

// Every "is this commit draft acceptable? may I commit?" question the
// committer asked across real sessions (65 of them) was answered yes, and the
// waits stalled sessions for hours. commit:apply commits the prepared stage
// with the agent's message and puts the safety the question bought into checks
// the machine runs: the message passes the commit-message checks BEFORE the
// commit, the stage is the exact content commit:prepare inspected, and git's
// hooks run. The current-state line rides inside the same commit, so no amend
// and no dirty tree follow it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { runCommitPrepare } = require('../src/commands/commit-prepare');
const { runCommitApply, insertStateLine } = require('../src/commands/commit-apply');
const { verifyAgentArtifact } = require('../src/artifact-kinds');
const { ensureProjectGitignorePolicy } = require('../src/installer');

const QUIET = { log() {}, error() {} };
const STATE = '.aioson/context/bootstrap/current-state.md';
const MESSAGE = '.aioson/runtime/commit-message.txt';

function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-commit-apply-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 75 }));
  for (const args of [['init', '-q'], ['config', 'user.email', 'test@example.com'], ['config', 'user.name', 'Test'], ['config', 'commit.gpgsign', 'false'], ['config', 'core.autocrlf', 'false']]) {
    execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  }
  return dir;
}

const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function write(dir, rel, content) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content, 'utf8');
}

async function prepare(dir) {
  const result = await runCommitPrepare({ args: [dir], options: { json: true, 'agent-safe': true, 'staged-only': true, mode: 'headless', 'hold-flagged': true }, logger: QUIET });
  process.exitCode = 0;
  return result;
}

async function apply(dir, message, options = {}) {
  write(dir, MESSAGE, message);
  const result = await runCommitApply({ args: [dir], options: { json: true, 'message-file': MESSAGE, ...options }, logger: QUIET });
  process.exitCode = 0;
  return result;
}

// A project with one commit and a tracked current-state.md, then a staged change.
function projectWithState(t) {
  const dir = repo(t);
  write(dir, 'src/app.js', 'module.exports = 1;\n');
  write(dir, STATE, '# Current state\n\n## What the system already has\n\n- [base · 2026-01-01] first line\n\n## Open work\n\n- none\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  write(dir, 'src/app.js', 'module.exports = 2;\n');
  git(dir, 'add', '--', 'src/app.js');
  return dir;
}

const prepPath = (dir) => path.join(dir, '.aioson', 'context', 'commit-prep.json');

test('the prepared stage commits with the agent\'s message, the state line inside it, and no prep left behind', async (t) => {
  const dir = projectWithState(t);
  assert.equal((await prepare(dir)).ready, true);
  const result = await apply(dir, 'feat(app): bump the exported value\n\n- The app now exports 2.\n', { slug: 'bump', 'state-line': 'O app exporta 2.' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(git(dir, 'log', '-1', '--pretty=%s').trim(), 'feat(app): bump the exported value');
  assert.match(git(dir, 'show', `HEAD:${STATE}`), /^- \[bump · \d{4}-\d{2}-\d{2}\] O app exporta 2\.$/m);
  assert.deepEqual(git(dir, 'show', '--name-only', '--pretty=format:', 'HEAD').split('\n').filter(Boolean).sort(), [STATE, 'src/app.js']);
  assert.equal(git(dir, 'status', '--porcelain', '--', STATE, 'src/app.js'), '', 'nothing of the commit is left dirty');
  assert.equal(fs.existsSync(prepPath(dir)), false);
  assert.equal(result.stateLine.status, 'staged');
});

test('a flagged message goes back to the agent before anything is committed', async (t) => {
  const dir = projectWithState(t);
  await prepare(dir);
  const head = git(dir, 'rev-parse', 'HEAD');
  for (const bad of ['feat(app): bump the exported value.\n', '```text\nfeat(app): bump\n```\n', `feat(app): ${'x'.repeat(80)}\n`]) {
    const result = await apply(dir, bad);
    assert.equal(result.ok, false);
    assert.equal(result.error, 'message_rejected');
    assert.ok(result.issues.length > 0);
  }
  assert.equal(git(dir, 'rev-parse', 'HEAD'), head);
  assert.equal(fs.existsSync(prepPath(dir)), true, 'the prep stays for the corrected message');
});

test('a file staged again after the prep refuses the commit instead of riding on the old message', async (t) => {
  const dir = projectWithState(t);
  await prepare(dir);
  write(dir, 'src/app.js', 'module.exports = 3;\n');
  git(dir, 'add', '--', 'src/app.js');
  const head = git(dir, 'rev-parse', 'HEAD');
  const result = await apply(dir, 'feat(app): bump the exported value\n');
  assert.equal(result.error, 'stage_changed');
  assert.equal(git(dir, 'rev-parse', 'HEAD'), head);

  const again = await prepare(dir);
  assert.equal(again.reused, undefined, 'the same file name with new content is not the prepared stage');
  assert.match(JSON.parse(fs.readFileSync(prepPath(dir), 'utf8')).diff, /module\.exports = 3/);
});

test('without a prep there is nothing the message was written from', async (t) => {
  const dir = projectWithState(t);
  const result = await apply(dir, 'feat(app): bump the exported value\n');
  assert.equal(result.error, 'no_prep');
});

test('an unstaged edit of current-state.md stays out of the commit; only the state line goes in', async (t) => {
  const dir = projectWithState(t);
  fs.appendFileSync(path.join(dir, STATE), '\nnote the person is still writing\n');
  await prepare(dir);
  const result = await apply(dir, 'feat(app): bump the exported value\n', { slug: 'bump' });
  assert.equal(result.ok, true, JSON.stringify(result));
  const committed = git(dir, 'show', `HEAD:${STATE}`);
  assert.doesNotMatch(committed, /still writing/);
  assert.match(committed, /\[bump · .*\] feat\(app\): bump the exported value/);
  const worktree = fs.readFileSync(path.join(dir, STATE), 'utf8');
  assert.match(worktree, /still writing/);
  assert.match(worktree, /\[bump · .*\] feat\(app\): bump/);
});

test('a hook that refuses the commit leaves the stage and the state file as they were', async (t) => {
  const dir = projectWithState(t);
  const hook = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(hook, '#!/bin/sh\necho "blocked by the project hook" 1>&2\nexit 1\n', { mode: 0o755 });
  await prepare(dir);
  const indexBefore = git(dir, 'ls-files', '-s', '--', STATE);
  const result = await apply(dir, 'feat(app): bump the exported value\n', { slug: 'bump' });
  assert.equal(result.error, 'commit_failed');
  assert.ok(result.gitMessage.some((line) => line.includes('blocked by the project hook')), JSON.stringify(result.gitMessage));
  assert.equal(git(dir, 'ls-files', '-s', '--', STATE), indexBefore);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, STATE), 'utf8'), /\[bump ·/);
  assert.equal(fs.existsSync(prepPath(dir)), true);
});

test('--hold-flagged takes a flagged file out of the stage, keeps it on disk and commits the rest', async (t) => {
  const dir = projectWithState(t);
  // aioson-secret: fixture
  write(dir, 'src/config.js', "const API_TOKEN = 'abcd1234efgh5678';\n");
  git(dir, 'add', '--', 'src/config.js');
  process.exitCode = 0;
  const prepared = await runCommitPrepare({ args: [dir], options: { json: true, 'agent-safe': true, 'staged-only': true, mode: 'headless', 'hold-flagged': true }, logger: QUIET });
  assert.equal(process.exitCode, 0, 'a held-back run that left a clean stage exits 0');
  assert.equal(prepared.ready, true, JSON.stringify(prepared));
  assert.deepEqual(prepared.heldBack.map((entry) => entry.path), ['src/config.js']);
  assert.equal(prepared.heldBack[0].findings[0].id, 'generic_secret_assignment');
  assert.equal(git(dir, 'diff', '--cached', '--name-only').trim(), 'src/app.js');
  assert.equal(fs.existsSync(path.join(dir, 'src/config.js')), true);
  const prep = JSON.parse(fs.readFileSync(prepPath(dir), 'utf8'));
  assert.equal(prep.guard.files, undefined, 'the prep carries findings, not the per-file inspection dump');
  const result = await apply(dir, 'feat(app): bump the exported value\n', { 'no-state-line': true });
  assert.equal(result.ok, true);
  assert.deepEqual(result.heldBack.map((entry) => entry.path), ['src/config.js']);
});

test('holding a renamed file never commits the deletion of its source', async t => {
  const dir = repo(t);
  write(dir, 'old name.txt', 'demo\n');
  git(dir, 'add', 'old name.txt');
  git(dir, 'commit', '-qm', 'init');
  git(dir, 'mv', 'old name.txt', '.env.local');
  write(dir, 'app.js', 'module.exports = 1;\n');
  git(dir, 'add', 'app.js');
  const prepared = await prepare(dir);
  assert.deepEqual(prepared.heldBack.map(e => e.path), ['.env.local']);
  assert.equal(git(dir, 'diff', '--cached', '--name-only').trim(), 'app.js');
  assert.ok((await apply(dir, 'feat(app): export the value')).ok);
  assert.equal(git(dir, 'show', 'HEAD:old name.txt'), 'demo\n');
  assert.equal(fs.readFileSync(path.join(dir, '.env.local'), 'utf8'), 'demo\n');
});

test('rollback preserves edits made during a refusing hook', async t => {
  const dir = projectWithState(t);
  const before = fs.readFileSync(path.join(dir, STATE), 'utf8');
  write(dir, '.git/hooks/pre-commit', `#!/bin/sh\necho 'local edit' >> ${STATE}\nexit 1\n`);
  fs.chmodSync(path.join(dir, '.git/hooks/pre-commit'), 0o755);
  await prepare(dir);
  assert.equal((await apply(dir, 'feat(app): change the value')).error, 'commit_failed');
  assert.equal(fs.readFileSync(path.join(dir, STATE), 'utf8'), before + 'local edit\n');
  assert.equal(git(dir, 'show', ':' + STATE), before);
});

test('an empty stage answers with the outstanding work, so the agent does not need another status call', async (t) => {
  const dir = projectWithState(t);
  git(dir, 'reset', '-q');
  write(dir, 'notes.md', 'new\n');
  const result = await prepare(dir);
  assert.equal(result.error, 'no_staged_files');
  assert.deepEqual(result.unstagedFiles, ['src/app.js']);
  assert.deepEqual(result.untrackedFiles, ['notes.md']);
});

test('a person running commit:prepare without --json gets the summary of the prep', async (t) => {
  const dir = projectWithState(t);
  const lines = [];
  const result = await runCommitPrepare({ args: [dir], options: { 'staged-only': true }, logger: { log: (line) => lines.push(String(line)), error: (line) => lines.push(String(line)) } });
  process.exitCode = 0;
  assert.equal(result.ok, true, lines.join('\n'));
  assert.ok(lines.some((line) => /Diff: \d+ linhas/.test(line)), lines.join('\n'));
});

test('the state line lands as the last entry of its section, once', () => {
  const text = '## What the system already has\n\n- a\n- b\n\n## Next\n';
  const once = insertStateLine(text, '- c');
  assert.equal(once, '## What the system already has\n\n- a\n- b\n- c\n\n## Next\n');
  assert.equal(insertStateLine(once, '- c'), once);
  assert.equal(insertStateLine('# no section\n', '- c'), null);
});

test('the committer\'s session-end check reads the commit without writing a report into the tree', async (t) => {
  const dir = projectWithState(t);
  git(dir, 'commit', '-qm', 'feat(app): bump the exported value');
  const verdict = await verifyAgentArtifact({ targetDir: dir, agent: 'committer' });
  assert.equal(verdict.ok, true);
  assert.equal(fs.existsSync(path.join(dir, '.aioson', 'context', 'verify-artifact-commit-message.json')), false);
});

test('commit-prep.json is local-only: the project gitignore policy keeps it out of commits', async (t) => {
  const dir = repo(t);
  await ensureProjectGitignorePolicy(dir);
  write(dir, '.aioson/context/commit-prep.json', '{}\n');
  assert.equal(spawnSync('git', ['check-ignore', '-q', '.aioson/context/commit-prep.json'], { cwd: dir }).status, 0);
  assert.equal(spawnSync('git', ['check-ignore', '-q', '.aioson/context/project-pulse.md'], { cwd: dir }).status, 1);
});

test('the committer kernel commits through commit:apply and never asks whether the draft is acceptable', () => {
  const kernel = fs.readFileSync(path.join(__dirname, '..', 'template', '.aioson', 'agents', 'committer.md'), 'utf8');
  assert.match(kernel, /aioson commit:apply \. --message-file=/);
  assert.match(kernel, /--hold-flagged/);
  assert.doesNotMatch(kernel, /May I proceed|draft acceptable\?|Upon approval/i);
});
