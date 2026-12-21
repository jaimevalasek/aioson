'use strict';

// Checks of a contract run side by side only where the contract says so. These
// hold what may overlap, what never does, and what a crowded machine may not
// decide: a failure beside others is judged again alone.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { runScheduled, planSchedule, defaultJobs } = require('../src/harness/check-scheduler');
const { validateContract } = require('../src/harness/contract-schema');
const { evaluateContractIntegrityGate, contractChecksSummary } = require('../src/harness/contract-integrity-gate');
const { runHarnessCheck } = require('../src/commands/harness-check');
const { parallelAdvice, planHints } = require('../src/harness/check-report');
const sandbox = require('../src/sandbox');

const criterion = (id, needs = {}) => ({ id, verification: `run ${id}`, ...needs });

// Each check ends when the test says so: no clock decides what overlapped.
function stage(verdicts = {}) {
  const log = [];
  const open = new Map();
  const runOne = ({ id }) => new Promise(resolve => {
    log.push(`+${id}`);
    const outcomes = verdicts[id] || [true];
    open.set(id, () => {
      log.push(`-${id}`);
      open.delete(id);
      resolve({ id, ok: outcomes.length > 1 ? outcomes.shift() : outcomes[0], exitCode: 1, durationMs: 1, timedOut: false });
    });
  });
  // Ends the oldest open check, so what is open together is what may overlap.
  const waitNext = running => { [...open.values()][0](); return Promise.race(running); };
  return { log, runOne, waitNext, open };
}
async function play(criteria, { jobs = 4, verdicts } = {}) {
  const scene = stage(verdicts);
  let most = 0;
  const together = new Set();
  const waitNext = running => {
    const names = [...scene.open.keys()].sort();
    most = Math.max(most, names.length);
    if (names.length > 1) together.add(names.join('+'));
    return scene.waitNext(running);
  };
  const checks = await runScheduled({ criteria, runOne: scene.runOne, jobs, waitNext });
  return { checks, log: scene.log, most, together: [...together] };
}

test('criteria that state nothing keep running one after the other, in order', async () => {
  const { log, most } = await play([criterion('a'), criterion('b'), criterion('c')]);
  assert.deepEqual(log, ['+a', '-a', '+b', '-b', '+c', '-c']);
  assert.equal(most, 1);
});

test('independent checks overlap up to the limit; a shared resource and a prerequisite do not', async () => {
  const criteria = [
    criterion('build', { uses: [] }), criterion('unit', { uses: [] }), criterion('migrate', { uses: ['test-db'] }),
    criterion('boot', { after: ['build'], uses: ['test-db', 'port:3000'] }), criterion('smoke', { after: ['boot'], uses: ['test-db'] })
  ];
  const wide = await play(criteria);
  assert.equal(wide.most, 3);
  assert.ok(wide.log.indexOf('+boot') > wide.log.indexOf('-build'));
  assert.ok(wide.log.indexOf('+boot') > wide.log.indexOf('-migrate'), 'the database is one at a time');
  assert.ok(wide.log.indexOf('+smoke') > wide.log.indexOf('-boot'));
  assert.deepEqual(wide.checks.map(check => check.id), ['build', 'unit', 'migrate', 'boot', 'smoke'], 'reported in contract order');
  assert.equal((await play(criteria, { jobs: 2 })).most, 2);
  assert.equal((await play(criteria, { jobs: 1 })).most, 1);
});

test('one undeclared check in the middle runs with nothing beside it', async () => {
  const { log, together } = await play([criterion('a', { uses: [] }), criterion('b', { uses: [] }), criterion('old'), criterion('c', { uses: [] }), criterion('d', { uses: [] })]);
  assert.deepEqual(together, ['a+b', 'c+d']);
  assert.ok(log.indexOf('+old') > log.indexOf('-b') && log.indexOf('+c') > log.indexOf('-old'));
});

test('a failure beside others is judged again alone, and the result says which it was', async () => {
  const criteria = [criterion('flaky', { uses: [] }), criterion('broken', { uses: [] }), criterion('slow', { uses: [] }), criterion('next', { after: ['flaky'] })];
  const { checks, log } = await play(criteria, { verdicts: { flaky: [false, true], broken: [false] } });
  const [flaky, broken, slow, next] = checks;
  assert.deepEqual([flaky.ok, flaky.retriedAlone], [true, true]);
  assert.deepEqual([broken.ok, broken.retriedAlone], [false, true]);
  assert.equal(slow.retriedAlone, undefined);
  assert.equal(next.ok, true, 'what depends on it waits for the second verdict');
  assert.equal(log.filter(line => line === '+broken').length, 2);
  assert.ok(log.lastIndexOf('+flaky') > log.indexOf('-slow'), 'alone means nothing else is open');
});

test('a failure with nothing beside it stands, and what comes after it is not run', async () => {
  const { checks, log } = await play([criterion('build', { uses: [] }), criterion('boot', { after: ['build'] }), criterion('smoke', { after: ['boot'] }), criterion('last')], { jobs: 1, verdicts: { build: [false] } });
  assert.equal(log.filter(line => line === '+build').length, 1);
  assert.deepEqual(checks.map(check => [check.id, check.ok, Boolean(check.notRun)]), [['build', false, false], ['boot', false, true], ['smoke', false, true], ['last', true, false]]);
  assert.match(checks[1].stderr, /not run: build did not pass/);
  assert.match(checks[2].stderr, /not run: boot did not pass/);
});

test('the plan tells when each check starts and what the whole costs, without running anything', async () => {
  const minutes = { build: 7, unit: 5, boot: 1, extra: null };
  const plan = await planSchedule({
    criteria: [criterion('build', { uses: [] }), criterion('unit', { uses: [] }), criterion('boot', { after: ['build'] }), criterion('extra', { uses: [] })],
    durationOf: item => minutes[item.id] === null ? null : minutes[item.id] * 60000, jobs: 4
  });
  assert.equal(plan.wall_ms, 8 * 60000);
  assert.equal(plan.serial_ms, 13 * 60000);
  assert.equal(plan.checks.find(row => row.id === 'boot').starts_ms, 7 * 60000);
  assert.deepEqual(plan.unmeasured, ['extra']);
});

test('the plan names what keeps it long: the longest check and the resource most of it queues for', async () => {
  const minutes = { build: 1, migrate: 3, boot: 4, smoke: 14 };
  const planFor = uses => planSchedule({
    criteria: Object.keys(minutes).map(id => criterion(id, { uses: id === 'build' ? [] : uses(id) })), durationOf: item => minutes[item.id] * 60000, jobs: 4
  });
  const shared = planHints(await planFor(() => ['test-db']));
  assert.match(shared[0], /^smoke alone takes 14\.0 min: split it into parts/);
  assert.match(shared[1], /^migrate, boot, smoke queue for test-db \(21\.0 min\)/);
  assert.equal(planHints(await planFor(id => [`db-${id}`])).length, 1, 'with a database each, only the longest is left');
  minutes.smoke = 2;
  assert.deepEqual(planHints(await planFor(id => [`db-${id}`])), [], 'a short plan needs no advice');
});

test('the limit follows the machine and never takes it whole', () => {
  assert.deepEqual([1, 4, 8, 16, 64].map(defaultJobs), [1, 1, 2, 4, 4]);
});

test('the contract refuses a prerequisite that is not an earlier check and a resource that is not a name', () => {
  const contract = criteria => ({ feature: 'demo', governor: {}, criteria: criteria.map(item => ({ binary: true, description: 'x', ...item })) });
  const fields = criteria => validateContract(contract(criteria)).errors.map(error => error.field);
  assert.deepEqual(fields([criterion('a', { uses: [] }), criterion('b', { after: ['a'], uses: ['test-db', 'port:3000'] })]), []);
  assert.deepEqual(fields([criterion('a', { after: ['b'] }), criterion('b')]), ['criteria[0].after']);
  assert.deepEqual(fields([criterion('a', { after: ['a'] })]), ['criteria[0].after']);
  assert.deepEqual(fields([criterion('a', { after: 'b' })]), ['criteria[0].after']);
  assert.deepEqual(fields([criterion('a', { uses: ['Test DB'] })]), ['criteria[0].uses']);
});

async function project(t, criteria) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-check-scheduler-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await fs.mkdir(path.join(root, '.aioson/plans/demo'), { recursive: true });
  await fs.writeFile(path.join(root, '.gitignore'), '.aioson/runtime/\n');
  await fs.writeFile(path.join(root, 'app.js'), '1\n');
  await fs.writeFile(path.join(root, '.aioson/plans/demo/harness-contract.json'), JSON.stringify({ feature: 'demo', governor: {}, criteria: criteria.map(item => ({ binary: true, description: 'x', ...item })) }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'ignore' });
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'base');
  const calls = [];
  const failing = new Set();
  t.mock.method(sandbox, 'executeInSandbox', async command => {
    calls.push(command.slice(4));
    const ok = !failing.has(command.slice(4));
    return { ok, exitCode: ok ? 0 : 1, stdout: '', stderr: '', timedOut: false };
  });
  const lines = [];
  const logger = { log: line => lines.push(line), error: line => lines.push(line) };
  const command = (options = {}) => runHarnessCheck({ args: [root], options: { slug: 'demo', jobs: '1', ...options }, logger, t: () => undefined });
  const gate = () => evaluateContractIntegrityGate(root, 'demo', { runChecks: true, changedFiles: [], onProgress: line => lines.push(line) });
  return { root, calls, failing, lines, command, gate };
}

test('after a red run on the same code only the red check and what it comes after run again', async t => {
  const { calls, failing, command, gate } = await project(t, [criterion('build', { uses: [] }), criterion('unit', { uses: [] }), criterion('boot', { after: ['build'] })]);
  failing.add('boot');
  assert.equal((await command({ json: true })).ok, false);
  failing.clear();
  calls.length = 0;
  const gated = await gate();
  assert.equal(gated.ok, true);
  assert.deepEqual(calls.sort(), ['boot', 'build'], 'unit is still proven');
  const summary = contractChecksSummary(gated);
  assert.deepEqual([summary.passed, summary.total, summary.kept_green, summary.reused], [3, 3, 1, false]);
  calls.length = 0;
  assert.equal(contractChecksSummary(await gate()).reused, true);
  assert.deepEqual(calls, []);
});

test('a contract with one undeclared check runs whole after a red run', async t => {
  const { calls, failing, command, gate } = await project(t, [criterion('build'), criterion('unit', { uses: [] })]);
  failing.add('unit');
  await command({ json: true });
  failing.clear();
  calls.length = 0;
  await gate();
  assert.deepEqual(calls, ['build', 'unit']);
});

test('--dry-run shows the plan and runs nothing; each check is announced as it ends', async t => {
  const { calls, lines, command, gate } = await project(t, [criterion('build', { uses: [] }), criterion('boot', { after: ['build'], uses: ['port:3000'] })]);
  const preview = await command({ 'dry-run': true });
  assert.equal(preview.dry_run, true);
  assert.deepEqual(calls, []);
  assert.match(lines.join('\n'), /Plan — demo: 2 checks, up to 1 at a time; nothing was run/);
  assert.match(lines.join('\n'), /boot \(not measured yet\) — after build; uses port:3000/);
  lines.length = 0;
  await gate();
  assert.match(lines[0], /^\[Contract Checks\] build passed in \d+s \(0 running, 1 waiting\)$/);
  lines.length = 0;
  await command({ 'dry-run': true, json: true });
  assert.equal(JSON.parse(lines[0]).plan.unmeasured.length, 0, 'the last run left its measures');
});

test('a long run in order is told how to split it; a short, a declared or a reused one is not', () => {
  const minutes = count => ['a', 'b', 'c'].map(id => ({ id, durationMs: count * 60000 }));
  const plain = [criterion('a'), criterion('b'), criterion('c')];
  const advice = parallelAdvice('demo', plain, minutes(10));
  if (defaultJobs() > 1) assert.match(advice, /3 of 3 checks run one after the other \(30\.0 min in all\).*harness-contract\.md.*--dry-run/);
  assert.equal(parallelAdvice('demo', plain, minutes(1)), null);
  assert.equal(parallelAdvice('demo', plain.map(item => ({ ...item, uses: [] })), minutes(10)), null);
  assert.equal(parallelAdvice('demo', plain, minutes(10).map(check => ({ ...check, cached: true }))), null);
});
