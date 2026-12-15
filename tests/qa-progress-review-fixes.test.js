'use strict';

// The no-progress stop compares a fingerprint of the failed ACs and the work
// between two QA FAILs. It must keep measuring when a planned file is retired
// or large, and must count a correction in a file the plan does not list.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { failureFingerprint } = require('../src/lib/qa-progress');

const REPORT = '.aioson/context/qa-report-demo.md';
const failed = '---\nverdict: fail\n---\n\n## CAP/AC evidence table\n| CAP | AC | Result | Evidence |\n|---|---|---|---|\n| CAP-demo-01 | AC-demo-01 | FAIL | O valor salvo nao aparece |\n';

async function project(t, deltaRows = ['| CAP-demo-01 | modify | demo.js writes | demo.js | Keep |']) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-qa-progress-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const ctx = path.join(root, '.aioson', 'context');
  await fs.mkdir(ctx, { recursive: true });
  await fs.writeFile(path.join(ctx, 'implementation-plan-demo.md'), '# Plan\n\n## Implementation Delta\n| CAP | Action | Existing evidence | Exact paths | Required change |\n|---|---|---|---|---|\n' + deltaRows.join('\n') + '\n');
  await fs.writeFile(path.join(ctx, 'qa-report-demo.md'), failed);
  await fs.writeFile(path.join(root, 'demo.js'), 'module.exports = 1;\n');
  const file = (name, data) => fs.mkdir(path.dirname(path.join(root, name)), { recursive: true }).then(() => fs.writeFile(path.join(root, name), data));
  const fingerprint = () => failureFingerprint(root, 'demo', REPORT, 'qa', 'dev', 3);
  return { root, file, fingerprint };
}

test('a retired planned file is measured as absent instead of switching the stop off', async t => {
  const { fingerprint, file } = await project(t, [
    '| CAP-demo-01 | modify | demo.js writes | demo.js | Keep |',
    '| CAP-demo-01 | retire | legacy.js is the old writer | legacy.js | Remove |'
  ]);
  const first = await fingerprint();
  assert.ok(first);
  assert.equal(await fingerprint(), first);
  await file('legacy.js', 'module.exports = "back";\n');
  assert.notEqual(await fingerprint(), first);
});

test('a planned file over 4 MB is hashed by streaming and its change counts', async t => {
  const { fingerprint, file } = await project(t, ['| CAP-demo-01 | modify | big data | data/big.json | Keep |']);
  await file('data/big.json', 'x'.repeat(5 * 1024 * 1024));
  const first = await fingerprint();
  assert.ok(first);
  await file('data/big.json', 'x'.repeat(5 * 1024 * 1024 - 1) + 'y');
  assert.notEqual(await fingerprint(), first);
});

test('without git, a correction in an unplanned file is progress; tool state, logs and the reworded report are not', async t => {
  const { fingerprint, file, root } = await project(t);
  const first = await fingerprint();
  await file('.aioson/runtime/qa-dev-cycle.json', '{"cycle":1}');
  await file('debug.log', 'noise');
  await file('node_modules/pkg/index.js', 'module.exports = 0;');
  await fs.appendFile(path.join(root, REPORT), '\nReworded.\n');
  assert.equal(await fingerprint(), first);
  await file('src/helper.js', 'module.exports = 2;\n');
  const second = await fingerprint();
  assert.notEqual(second, first);
  await file('src/helper.js', 'module.exports = 2;\n');
  assert.equal(await fingerprint(), second, 'rewriting the same bytes is not progress');
});

function gitAvailable() {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

test('in a git work tree, an untracked or committed fix outside the plan is progress', { skip: !gitAvailable() && 'git not installed' }, async t => {
  const { fingerprint, file, root } = await project(t);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore', env });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const first = await fingerprint();
  assert.ok(first);
  await file('.aioson/context/notes.md', 'changed');
  assert.equal(await fingerprint(), first);
  await file('lib/helper.js', 'module.exports = 2;\n');
  const second = await fingerprint();
  assert.notEqual(second, first);
  git('add', '-A');
  git('commit', '-q', '-m', 'fix');
  assert.notEqual(await fingerprint(), second);
});

test('no fingerprint without a FAIL row or outside the QA to DEV route', async t => {
  const { root } = await project(t);
  assert.equal(await failureFingerprint(root, 'demo', REPORT, 'qa', 'dev', 1), null);
  assert.equal(await failureFingerprint(root, 'demo', REPORT, 'tester', 'dev', 3), null);
  await fs.writeFile(path.join(root, REPORT), failed.replace('FAIL |', 'PASS |'));
  assert.equal(await failureFingerprint(root, 'demo', REPORT, 'qa', 'dev', 3), null);
});
