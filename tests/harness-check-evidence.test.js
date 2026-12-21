'use strict';

// A gate asked for the whole contract (build, migrate, boot, walk the app)
// right after the agent had run it on the same code, and paid it again. These
// hold when an earlier green run stands for the next gate, and when it cannot.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { evaluateContractIntegrityGate, contractChecksSummary } = require('../src/harness/contract-integrity-gate');
const { runHarnessCheck } = require('../src/commands/harness-check');
const { proveCriteria, EVIDENCE_PATH } = require('../src/harness/check-evidence');
const { treeFiles, describeTree, digestOf } = require('../src/lib/tree-content-identity');
const sandbox = require('../src/sandbox');

const logger = { log() {}, error() {} };
const git = (root, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'ignore' });

async function project(t, { repository = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-check-evidence-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const write = async (relative, text) => {
    await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await fs.writeFile(path.join(root, relative), text);
  };
  await write('app.js', 'module.exports = 1;\n');
  await write('.gitignore', '.env\n.aioson/runtime/\n');
  await write('.aioson/plans/demo/harness-contract.json', JSON.stringify({
    feature: 'demo', governor: {},
    criteria: [
      { id: 'RG-build', description: 'Builds the app', binary: true, verification: 'node build.js' },
      { id: 'RG-smoke', description: 'Walks the app', binary: true, verification: 'node smoke.js' }
    ]
  }));
  if (repository) {
    git(root, 'init', '-q');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'base');
  }
  const calls = [];
  const outcome = { ok: true, timedOut: false };
  t.mock.method(sandbox, 'executeInSandbox', async (command, options) => {
    calls.push({ command, timeout: options.timeout });
    return { ok: outcome.ok, exitCode: outcome.ok ? 0 : 1, stdout: '', stderr: outcome.ok ? '' : 'broken', timedOut: outcome.timedOut };
  });
  const gate = (options = {}) => evaluateContractIntegrityGate(root, 'demo', { runChecks: true, changedFiles: [], ...options });
  const byHand = (options = {}) => runHarnessCheck({ args: [root], options: { slug: 'demo', json: true, ...options }, logger, t: () => undefined });
  return { root, write, calls, outcome, gate, byHand };
}

test('the contract run by hand stands for the next gate, and the gate says when it ran', async t => {
  const { gate, byHand, calls } = await project(t);
  assert.equal((await byHand()).ok, true);
  assert.equal(calls.length, 2);
  const gated = await gate();
  assert.equal(gated.ok, true);
  assert.equal(calls.length, 2, 'nothing ran again');
  const summary = contractChecksSummary(gated);
  assert.equal(summary.reused, true);
  assert.equal(summary.passed, 2);
  assert.ok(Date.parse(summary.ran_at) <= Date.now());
  assert.equal((await byHand()).reused, undefined, 'the command itself always runs');
  assert.equal(calls.length, 4);
});

test('committing the proven code keeps the proof; editing it does not', async t => {
  const { root, write, gate, calls } = await project(t);
  await write('app.js', 'module.exports = 2;\n');
  await gate();
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'the same content');
  await gate();
  assert.equal(calls.length, 2, 'a commit changes no content');
  await write('app.js', 'module.exports = 3;\n');
  await gate();
  assert.equal(calls.length, 4);
  await write('new.js', 'module.exports = 4;\n');
  await gate();
  assert.equal(calls.length, 6, 'an untracked file is content too');
});

test('the local environment file, a changed command and a changed walkthrough each end the proof; QA adding a script does not', async t => {
  const { write, gate, calls } = await project(t);
  await write('.aioson/qa/walkthroughs/demo/dev.mjs', 'export default 1;\n');
  await gate();
  await write('.aioson/qa/walkthroughs/demo/qa-new.mjs', 'export default 2;\n');
  await write('.aioson/qa/walkthroughs/demo/runs/last.json', '{}\n');
  await write('.aioson/context/qa-report-demo.md', '# Report\n');
  await gate();
  assert.equal(calls.length, 2, 'reports and new QA scripts are not the code that was checked');
  await write('.aioson/qa/walkthroughs/demo/dev.mjs', 'export default 3;\n');
  await gate();
  assert.equal(calls.length, 4);
  await write('.env', 'DATABASE_URL=another\n');
  await gate();
  assert.equal(calls.length, 6);
  await write('.aioson/plans/demo/harness-contract.json', JSON.stringify({ feature: 'demo', governor: {}, criteria: [{ id: 'RG-build', description: 'Builds the app', binary: true, verification: 'node build.js --prod' }] }));
  await gate();
  assert.equal(calls.length, 7);
});

test('a red run, a partial run and an old run prove nothing', async t => {
  const { root, gate, byHand, calls, outcome } = await project(t);
  await byHand({ criteria: 'RG-build' });
  await gate();
  assert.equal(calls.length, 3, 'one criterion is not the contract');
  outcome.ok = false;
  assert.equal((await byHand()).ok, false);
  outcome.ok = true;
  await gate();
  assert.equal(calls.length, 7, 'a red run took the earlier proof away');

  const file = path.join(root, EVIDENCE_PATH);
  const stored = JSON.parse(await fs.readFile(file, 'utf8'));
  for (const check of Object.values(stored.features.demo.checks)) check.ran_at = new Date(Date.now() - 25 * 3600000).toISOString();
  await fs.writeFile(file, JSON.stringify(stored));
  await gate();
  assert.equal(calls.length, 9, 'a day later the services around the app may differ');

});

// Runs `during(command)` while each check of the project is under way.
function whileRunning(calls, during) {
  sandbox.executeInSandbox.mock.mockImplementation(async command => {
    calls.push({ command });
    await during(command);
    return { ok: true, exitCode: 0, stdout: '', stderr: '', timedOut: false };
  });
}

test('a gate answers for the code that is there when its checks end', async t => {
  const { write, gate, calls } = await project(t);
  let edits = 1;
  whileRunning(calls, async () => { if (edits-- > 0) await write('app.js', 'broken\n'); });
  const lines = [];
  assert.equal((await gate({ onProgress: line => lines.push(line) })).ok, true);
  assert.equal(calls.length, 4, 'what the edit touched ran again on the new code');
  assert.ok(lines.some(line => /app\.js changed while the checks ran; what it touches runs again/.test(line)), lines.join('\n'));
  await gate();
  assert.equal(calls.length, 4, 'and now it is proven');

  await write('app.js', 'one more change\n');
  whileRunning(calls, () => write('app.js', `edit ${calls.length}\n`));
  const refused = await gate();
  assert.equal(refused.ok, false);
  assert.equal(refused.errors[0].code, 'code_changed_during_checks');
  assert.match(refused.errors[0].message, /app\.js changed while the contract checks ran, twice/);
});

test('a file the checks rewrite on every run costs one repetition and then holds nothing back', async t => {
  const { write, gate, byHand, calls } = await project(t);
  whileRunning(calls, () => write('report.json', `{ "run": ${calls.length} }\n`));
  assert.equal((await byHand()).ok, true);
  assert.match((await byHand({ status: true })).message, /0 green on this code; still to prove: RG-build \(passed, but report\.json changed while it ran\)/);
  assert.equal((await gate()).ok, true);
  const spent = calls.length;
  assert.equal(spent, 4);
  assert.equal((await gate()).ok, true);
  assert.equal((await gate()).ok, true);
  assert.equal(calls.length, spent, 'the report is no longer taken for the code');
  await write('app.js', 'module.exports = 9;\n');
  await gate();
  assert.ok(calls.length > spent, 'the code still is');
});

test('a proof that expired and one that nothing describes each say why', async t => {
  const { root, gate, byHand } = await project(t);
  await gate();
  const file = path.join(root, EVIDENCE_PATH);
  const stored = JSON.parse(await fs.readFile(file, 'utf8'));
  for (const check of Object.values(stored.features.demo.checks)) check.ran_at = new Date(Date.now() - 25 * 3600000).toISOString();
  await fs.writeFile(file, JSON.stringify(stored));
  assert.match((await byHand({ status: true })).message, /RG-build \(its last green run is more than a day old\)/);
  await fs.mkdir(path.join(root, 'nested'));
  git(path.join(root, 'nested'), 'init', '-q');
  assert.match((await byHand({ status: true })).message, /Nothing is kept between runs: nested\/ is a repository inside this one/);
  assert.match((await byHand({ detach: true })).message, /Not started: .*because nested\/ is a repository inside this one/);
});

test('a red check never stays green because its record could not be replaced', async t => {
  const { gate, byHand, calls, outcome } = await project(t);
  await gate();
  const nodeFs = require('node:fs');
  const rename = t.mock.method(nodeFs, 'renameSync', (from, to) => {
    if (String(to).endsWith('harness-evidence.json')) throw Object.assign(new Error('open elsewhere'), { code: 'EPERM' });
    return rename.mock.original.call(nodeFs, from, to);
  });
  outcome.ok = false;
  await byHand({ criteria: 'RG-build' });
  outcome.ok = true;
  const before = calls.length;
  await gate();
  assert.ok(calls.length > before, 'the red check took its proof away');
});

test('what git ignores still ends a proof: an environment file in any folder, a script the command names, a silenced file', async t => {
  const { root, write, gate, calls } = await project(t);
  await write('.gitignore', '.env\n.aioson/\n');
  await write('.aioson/plans/demo/harness-contract.json', JSON.stringify({ feature: 'demo', governor: {}, criteria: [{ id: 'RG-walk', description: 'Walks', binary: true, verification: 'node .aioson/qa/walk.mjs' }] }));
  await write('apps/api/index.js', '1\n');
  await write('apps/api/.env', 'A=1\n');
  await write('.aioson/qa/walk.mjs', 'import "./steps.mjs";\n');
  await write('.aioson/qa/steps.mjs', '1\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'more');
  git(root, 'update-index', '--skip-worktree', 'app.js');
  await gate();
  await gate();
  assert.equal(calls.length, 1);
  for (const [file, text] of [['apps/api/.env', 'A=2\n'], ['.aioson/qa/walk.mjs', '2\n'], ['.aioson/qa/steps.mjs', '2\n'], ['app.js', 'silent\n']]) {
    const before = calls.length;
    await write(file, text);
    await gate();
    assert.equal(calls.length, before + 1, file);
  }
});

test('a folder that took the place of a file is described by what is in it', async t => {
  const { root, write } = await project(t);
  await write('config', '1\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'a file');
  await fs.rm(path.join(root, 'config'));
  await write('config/app.json', '{}\n');
  const files = treeFiles(root);
  assert.deepEqual([files.has('config'), files.has('config/app.json')], [false, true]);
});

test('a project the repository around it ignores has no content to compare', async t => {
  const { root, write } = await project(t);
  await write('.gitignore', 'inner/\n');
  await write('inner/app.js', '1\n');
  const { files, why } = describeTree(path.join(root, 'inner'));
  assert.equal(files, null);
  assert.match(why, /the repository around it ignores it/);
});

test('outside a repository every gate runs its checks', async t => {
  const { gate, calls } = await project(t, { repository: false });
  await gate();
  await gate();
  assert.equal(calls.length, 4);
});

test('the time limit follows what the check needed, and the block says the clock ended it', async t => {
  const { root, gate, calls, outcome } = await project(t);
  Object.assign(outcome, { ok: false, timedOut: true });
  const late = await gate();
  assert.equal(late.ok, false);
  assert.match(late.errors[0].message, /RG-build ran out of time after \d+s; RG-smoke ran out of time/);
  assert.match(late.errors[0].message, /No check proved a defect; run it again/);
  await gate();
  assert.deepEqual(calls.map(call => call.timeout), [300000, 300000, 600000, 600000]);
  Object.assign(outcome, { ok: false, timedOut: false });
  assert.match((await gate()).errors[0].message, /RG-build exited 1; RG-smoke exited 1\.$/);

  const criteria = [{ id: 'RG-slow', verification: 'node slow.js' }];
  const file = path.join(root, EVIDENCE_PATH);
  Object.assign(outcome, { ok: true, timedOut: false });
  await proveCriteria({ targetDir: root, slug: 'other', criteria });
  const stored = JSON.parse(await fs.readFile(file, 'utf8'));
  const key = Object.keys(stored.features.other.checks)[0];
  stored.timings[key] = { pass_ms: 12 * 60000 };
  await fs.writeFile(file, JSON.stringify(stored));
  await proveCriteria({ targetDir: root, slug: 'other', criteria });
  assert.equal(calls.at(-1).timeout, 36 * 60000);
  await proveCriteria({ targetDir: root, slug: 'other', criteria, timeout: '900000' });
  assert.equal(calls.at(-1).timeout, 900000, 'an explicit limit wins');
});

test('the identity of a tree reads a project inside a larger repository and a deleted file', async t => {
  const { root, write } = await project(t);
  await write('packages/web/index.js', 'one\n');
  await write('packages/api/index.js', 'one\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'two packages');
  const web = path.join(root, 'packages/web');
  const content = () => digestOf(treeFiles(web));
  const before = content();
  assert.match(before, /^sha256:/);
  await write('packages/api/index.js', 'two\n');
  assert.equal(content(), before, 'a sibling package is not this project');
  await write('packages/web/index.js', 'two\n');
  const edited = content();
  assert.notEqual(edited, before);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'the same content');
  assert.equal(content(), edited, 'a file has one id, committed or not');
  await fs.rm(path.join(web, 'index.js'));
  assert.equal(treeFiles(web).size, 0);
});
