'use strict';

// A review of commit:prepare / commit:apply found the places where the machine
// checks that replaced the "may I commit?" question could be walked around:
// a file staged while the guard ran rode on its verdict; git's subject is the
// whole first paragraph, not the first line; a BOM or a UTF-16 message file
// reached git; a project in a monorepo subfolder lost its state line; a held
// index.lock read as a merge conflict; and a refusing hook could weld its
// append onto the state line so the rollback left it behind.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// commit:prepare takes runGitGuard when it loads: wrap it first, so a test can
// stage a file while the guard is running.
const guardModule = require('../src/commands/git-guard');
const realGuard = guardModule.runGitGuard;
let duringGuard = null;
guardModule.runGitGuard = async (input) => {
  const result = await realGuard(input);
  if (duringGuard) {
    const act = duringGuard;
    duringGuard = null;
    act();
  }
  return result;
};

const { runCommitPrepare } = require('../src/commands/commit-prepare');
const { runCommitApply } = require('../src/commands/commit-apply');
const { evaluateCommitMessage, commitSubject, decodeCommitMessageFile } = require('../src/lib/commit-message');

const QUIET = { log() {}, error() {} };
const STATE = '.aioson/context/bootstrap/current-state.md';
const STATE_TEXT = '# Current state\n\n## What the system already has\n\n- [base · 2026-01-01] first line\n\n## Open work\n\n- none\n';
const MESSAGE = '.aioson/runtime/commit-message.txt';

function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-apply-review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 75 }));
  for (const args of [['init', '-q'], ['config', 'user.email', 'test@example.com'], ['config', 'user.name', 'Test'], ['config', 'commit.gpgsign', 'false'], ['config', 'core.autocrlf', 'false']]) {
    execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  }
  return dir;
}

const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function write(dir, rel, content) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
}

// A project (at the repo root or in `sub`) with one commit, a tracked
// current-state.md, and a staged change.
function project(t, { sub = '', state = STATE_TEXT } = {}) {
  const root = repo(t);
  const dir = sub ? path.join(root, sub) : root;
  write(dir, 'src/app.js', 'module.exports = 1;\n');
  write(dir, STATE, state);
  write(dir, '.gitignore', '.aioson/runtime/\n.aioson/context/commit-prep.json\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'init');
  write(dir, 'src/app.js', 'module.exports = 2;\n');
  git(root, 'add', '-A');
  return { root, dir };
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

const committedFiles = (dir) => git(dir, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean).sort();

test('a file staged while the guard runs is judged before the prep is ready, never committed unguarded', async (t) => {
  const { dir } = project(t);
  duringGuard = () => {
    write(dir, 'src/keys.js', `module.exports = { aws: '${['AK', 'IA', 'Z7Q2X9W4V6T3R8P5'].join('')}' };\n`);
    git(dir, 'add', '--', 'src/keys.js');
  };
  const prepared = await prepare(dir);
  assert.equal(prepared.ready, true, JSON.stringify(prepared));
  assert.deepEqual(prepared.heldBack.map((entry) => entry.path), ['src/keys.js'], 'the second guard run saw the late file and held it back');
  const result = await apply(dir, 'feat(app): bump the exported value\n', { 'no-state-line': true });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(committedFiles(dir), ['src/app.js']);
});

test('a held index.lock is reported as a lock by prepare and apply, and prepare never writes a ready prep without a tree', async (t) => {
  const { dir } = project(t);
  assert.equal((await prepare(dir)).ready, true);
  const prepPath = path.join(dir, '.aioson', 'context', 'commit-prep.json');
  fs.rmSync(prepPath);
  const lock = path.join(dir, '.git', 'index.lock');
  fs.writeFileSync(lock, '');
  const prepared = await prepare(dir);
  const applied = await apply(dir, 'feat(app): bump the exported value\n');
  fs.rmSync(lock);
  assert.equal(prepared.ready, false);
  assert.equal(prepared.error, 'index_locked');
  assert.match(prepared.message, /index\.lock/);
  assert.equal(fs.existsSync(prepPath), false, 'no prep is written for a stage that has no tree');
  assert.equal(applied.error, 'no_prep');

  assert.equal((await prepare(dir)).ready, true);
  fs.writeFileSync(lock, '');
  const locked = await apply(dir, 'feat(app): bump the exported value\n');
  fs.rmSync(lock);
  assert.equal(locked.error, 'index_locked');
  assert.match(locked.message, /index\.lock/);
  assert.equal((await apply(dir, 'feat(app): bump the exported value\n')).ok, true, 'the same prep commits once the lock is gone');
});

test('git\'s subject is the first paragraph: a run-on subject or a preamble goes back to the agent', async (t) => {
  const { dir } = project(t);
  await prepare(dir);
  const head = git(dir, 'rev-parse', 'HEAD');
  const runOn = await apply(dir, 'feat(app): bump the exported value so the billing report\nreads the new total from the shared module\n\n- body\n');
  assert.equal(runOn.error, 'message_rejected');
  assert.ok(runOn.issues.some((issue) => /2 lines/.test(issue)), JSON.stringify(runOn.issues));
  const preamble = await apply(dir, 'Commit message:\n\n```\nfeat(app): bump the exported value\n```\n');
  assert.equal(preamble.error, 'message_rejected');
  assert.ok(preamble.issues.some((issue) => /preamble/.test(issue)), JSON.stringify(preamble.issues));
  assert.equal(git(dir, 'rev-parse', 'HEAD'), head);
});

test('the subject checks read git\'s subject and say vague things in Portuguese too', () => {
  assert.equal(commitSubject('feat(app): one\ntwo\n\nbody'), 'feat(app): one two');
  assert.deepEqual(evaluateCommitMessage('fix(cobrança): corrige o cálculo do total com desconto à vista\n\n- O total agora desconta o PIX.\n'), []);
  assert.deepEqual(evaluateCommitMessage('feat(api): add a token refresh endpoint\n\nbody here'), []);
  for (const vague of ['ajustes', 'correções', 'melhorias', 'atualizações', 'Alterações', 'chore: ajustes', 'fix: pequenos ajustes', 'corrige bugs', 'chore: updates']) {
    assert.ok(evaluateCommitMessage(vague).some((issue) => /vague/.test(issue)), vague);
  }
  assert.ok(evaluateCommitMessage('Here is the commit:').some((issue) => /colon/.test(issue)));
});

test('a message file with a BOM or in UTF-16 is decoded; UTF-16 without a BOM is refused before git sees it', async (t) => {
  assert.deepEqual(decodeCommitMessageFile(Buffer.from('\uFEFFfeat: x\n', 'utf8')), { text: 'feat: x\n' });
  const be = Buffer.from('feat: x\n', 'utf16le').swap16();
  assert.deepEqual(decodeCommitMessageFile(Buffer.concat([Buffer.from([0xfe, 0xff]), be])), { text: 'feat: x\n' });

  const { dir } = project(t);
  await prepare(dir);
  const noBom = Buffer.from('feat(app): bump the value\r\n', 'utf16le');
  const refused = await apply(dir, noBom, { 'no-state-line': true });
  assert.equal(refused.error, 'message_file_encoding');

  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('feat(app): bump the value\r\n', 'utf16le')]);
  const result = await apply(dir, utf16, { 'no-state-line': true });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(git(dir, 'log', '-1', '--format=%B'), 'feat(app): bump the value\n\n');

  const { dir: bomDir } = project(t);
  await prepare(bomDir);
  assert.equal((await apply(bomDir, '\uFEFFfeat(app): bump the exported value\n', { 'no-state-line': true })).ok, true);
  const raw = git(bomDir, 'cat-file', 'commit', 'HEAD');
  assert.ok(raw.slice(raw.indexOf('\n\n') + 2).startsWith('feat(app):'), 'no BOM in the stored message');
});

test('a project in a monorepo subfolder keeps its prep and its state line in its own folder', async (t) => {
  const { root, dir } = project(t, { sub: path.join('apps', 'web') });
  const prepared = await prepare(dir);
  assert.equal(prepared.prepPath, path.join(dir, '.aioson', 'context', 'commit-prep.json'));
  const result = await apply(dir, 'feat(app): bump the exported value\n', { slug: 'bump' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.stateLine.status, 'staged');
  assert.equal(result.stateLine.file, 'apps/web/.aioson/context/bootstrap/current-state.md');
  assert.match(git(root, 'show', `HEAD:apps/web/${STATE}`), /\[bump · \d{4}-\d{2}-\d{2}\] feat\(app\): bump/);
  assert.equal(git(root, 'status', '--porcelain', '--untracked-files=all'), '', 'no prep or state edit left behind at the repo root');
});

test('rollback removes the state line even when a refusing hook appends to a file with no final newline', async (t) => {
  const state = '# Current state\n\n## What the system already has\n\n- [base · 2026-01-01] first line';
  const { dir } = project(t, { state });
  write(dir, '.git/hooks/pre-commit', `#!/bin/sh\necho 'local edit' >> ${STATE}\nexit 1\n`);
  fs.chmodSync(path.join(dir, '.git/hooks/pre-commit'), 0o755);
  await prepare(dir);
  const result = await apply(dir, 'feat(app): change the value\n', { slug: 'bump' });
  assert.equal(result.error, 'commit_failed');
  const after = fs.readFileSync(path.join(dir, STATE), 'utf8');
  assert.doesNotMatch(after, /\[bump ·/);
  assert.match(after, /first line\nlocal edit\n$/);
  assert.equal(git(dir, 'show', `:${STATE}`), state);
});
