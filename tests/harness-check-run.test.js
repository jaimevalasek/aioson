'use strict';

// QA read the code and only then ran the checks, so a round cost the sum of the
// two. The checks now run in the background while QA reads, one run at a time:
// whoever needs them meanwhile waits for that run instead of starting a second
// one over the same database and port.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { runHarnessCheck } = require('../src/commands/harness-check');
const { evaluateContractIntegrityGate } = require('../src/harness/contract-integrity-gate');
const { detachRun, haltRun, runStatus } = require('../src/harness/check-run');
const { executeInSandbox } = require('../src/sandbox');
const sandbox = require('../src/sandbox');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'ignore' });
const until = async (condition, ms = 20000) => {
  for (const started = Date.now(); Date.now() - started < ms; await new Promise(resolve => setTimeout(resolve, 100))) if (await condition()) return true;
  return false;
};

async function project(t, criteria) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-check-run-')));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10 }));
  const write = async (relative, text) => {
    await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await fs.writeFile(path.join(root, relative), text);
  };
  await write('app.js', '1\n');
  await write('.gitignore', '.aioson/runtime/\n');
  await write('.aioson/plans/demo/harness-contract.json', JSON.stringify({ feature: 'demo', governor: {}, criteria: criteria.map(item => ({ binary: true, description: 'x', uses: [], ...item })) }));
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'base');
  const lines = [];
  const logger = { log: line => lines.push(line), error: line => lines.push(line) };
  const command = (options = {}) => runHarnessCheck({ args: [root], options: { slug: 'demo', jobs: '2', ...options }, logger, t: () => undefined });
  return { root, write, lines, command };
}

// Each check waits until the test lets it end, and tells when it was started.
// Like the process of a real one, it keeps this one alive: with only the timers
// of the run left, which hold nothing, Node ended the file before the halt.
function heldChecks(t) {
  const waiting = new Map();
  const started = [];
  t.mock.method(sandbox, 'executeInSandbox', (command, options) => new Promise(resolve => {
    started.push(command);
    const alive = setInterval(() => {}, 1000);
    t.after(() => clearInterval(alive));
    const end = ok => { clearInterval(alive); resolve({ ok, exitCode: ok ? 0 : null, stdout: '', stderr: '', timedOut: false }); };
    waiting.set(command, end);
    options.signal?.addEventListener('abort', () => { waiting.delete(command); end(false); }, { once: true });
  }));
  const release = async command => {
    assert.ok(await until(() => waiting.has(command)), `${command} never started`);
    waiting.get(command)(true);
    waiting.delete(command);
  };
  return { started, release };
}

test('a gate that needs the checks waits for the run under way and repeats nothing it proved', async t => {
  const { root, lines, command } = await project(t, [{ id: 'build', verification: 'build' }, { id: 'smoke', verification: 'smoke' }]);
  const { started, release } = heldChecks(t);
  const first = command({ json: true });
  assert.ok(await until(() => started.length === 2));
  const gate = evaluateContractIntegrityGate(root, 'demo', { runChecks: true, changedFiles: [], onProgress: line => lines.push(line) });
  assert.ok(await until(() => lines.some(line => /Waiting for the run of these checks started at .* \(process \d+\); what it proves is not run again/.test(line))));
  assert.equal(runStatus(root, 'demo').state, 'running');
  await release('build');
  await release('smoke');
  assert.equal((await first).ok, true);
  assert.equal((await gate).ok, true);
  assert.deepEqual(started, ['build', 'smoke'], 'the gate ran nothing again');
  assert.deepEqual([runStatus(root, 'demo').state, runStatus(root, 'demo').finished], ['ended', 2]);
});

test('--halt ends the run; what ended green stays proven and --pending runs the rest', async t => {
  const { root, command } = await project(t, [{ id: 'unit', verification: 'unit' }, { id: 'walk', verification: 'walk' }]);
  const { started, release } = heldChecks(t);
  const run = command({ json: true });
  await release('unit');
  assert.ok(await until(() => runStatus(root, 'demo').finished === 1));
  assert.equal(haltRun(root, 'demo'), true);
  const halted = await run;
  assert.deepEqual([halted.ok, halted.halted], [false, true]);
  assert.equal(runStatus(root, 'demo').state, 'halted');
  assert.equal(haltRun(root, 'demo'), false, 'nothing left to end');
  started.length = 0;
  const rest = command({ json: true, pending: true });
  await release('walk');
  assert.equal((await rest).ok, true);
  assert.deepEqual(started, ['walk'], 'the green unit check was kept');
});

test('a gate stopped by --halt reports no failure, and the status counts only what ended', async t => {
  const { root, command } = await project(t, [{ id: 'build', verification: 'build' }, { id: 'walk', verification: 'walk' }, { id: 'smoke', verification: 'smoke', after: ['walk'] }]);
  const { release } = heldChecks(t);
  const gate = evaluateContractIntegrityGate(root, 'demo', { runChecks: true, changedFiles: [], onProgress() {} });
  await release('build');
  assert.ok(await until(() => runStatus(root, 'demo').finished === 1));
  haltRun(root, 'demo');
  const { errors } = await gate;
  assert.deepEqual(errors.map(error => error.code), ['harness_check_halted']);
  assert.match(errors[0].message, /before walk, smoke finished\. Nothing failed/);
  assert.match((await command({ status: true })).message, /The last run was halted \(1 of 3 ended\)/);
});

test('a closed feature still has its checks: the contract is read from the archive, which stays as it was', async t => {
  const { root, command } = await project(t, [{ id: 'build', verification: 'node -e ""' }]);
  const archive = path.join(root, '.aioson/context/done/demo/plans');
  await fs.mkdir(path.dirname(archive), { recursive: true });
  await fs.rename(path.join(root, '.aioson/plans/demo'), archive);
  assert.equal((await command({ json: true })).ok, true);
  assert.match((await command({ status: true })).message, /All 1 check\(s\) green on this code/);
  assert.deepEqual(await fs.readdir(archive), ['harness-contract.json']);
});

test('one run at a time in a project, whichever the feature', async t => {
  const { root, write, command } = await project(t, [{ id: 'build', verification: 'build' }]);
  await write('.aioson/plans/other/harness-contract.json', JSON.stringify({ feature: 'other', governor: {}, criteria: [{ id: 'migrate', binary: true, description: 'x', verification: 'migrate', uses: ['test-db'] }] }));
  const { started, release } = heldChecks(t);
  const lines = [];
  const first = command({ json: true });
  assert.ok(await until(() => started.length === 1));
  const second = runHarnessCheck({ args: [root], options: { slug: 'other', json: true }, logger: { log() {}, error: line => lines.push(line) }, t: () => undefined });
  assert.ok(await until(() => lines.some(line => /Waiting for the checks of demo, running since .*: one run at a time in a project/.test(line))));
  assert.deepEqual(started, ['build']);
  await release('build');
  await release('migrate');
  assert.deepEqual([(await first).ok, (await second).ok], [true, true]);
});

test('a check that runs the checks of the same project does not wait for itself', async t => {
  const { write, command } = await project(t, [{ id: 'nested', verification: `node "${path.join(__dirname, '..', 'bin', 'aioson.js')}" harness:check . --slug=inner` }]);
  await write('.aioson/plans/inner/harness-contract.json', JSON.stringify({ feature: 'inner', governor: {}, criteria: [{ id: 'one', binary: true, description: 'x', verification: 'node -e ""', uses: [] }] }));
  const report = await command({ json: true, timeout: '60000' });
  assert.equal(report.ok, true, JSON.stringify(report.checks));
});

test('ending a run leaves alone the processes whose checks already ended', async () => {
  const controller = new AbortController();
  const listeners = new Set();
  const signal = {
    aborted: false,
    addEventListener: (name, listener) => { listeners.add(listener); controller.signal.addEventListener(name, listener); },
    removeEventListener: (name, listener) => { listeners.delete(listener); controller.signal.removeEventListener(name, listener); }
  };
  assert.equal((await executeInSandbox(`"${process.execPath}" -e ""`, { timeout: 60000, signal })).ok, true);
  assert.equal(listeners.size, 0);
});

test('a check that left a process holding its output is not waited for after --halt', async t => {
  const controller = new AbortController();
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-check-orphan-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true, maxRetries: 10 }));
  const script = path.join(folder, 'leaves.js');
  await fs.writeFile(script, "const { spawn } = require('node:child_process');\nconst child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { detached: true, stdio: 'inherit' });\nchild.unref();\nprocess.exit(0);\n");
  const began = Date.now();
  const running = executeInSandbox(`"${process.execPath}" "${script}"`, { timeout: 60000, signal: controller.signal });
  setTimeout(() => controller.abort(), 1500);
  await running;
  assert.ok(Date.now() - began < 12000, `${Date.now() - began} ms`);
});

test('a check ended by --halt stops its own process', async () => {
  const controller = new AbortController();
  const began = Date.now();
  const running = executeInSandbox(`"${process.execPath}" -e "setTimeout(() => {}, 60000)"`, { timeout: 60000, signal: controller.signal });
  setTimeout(() => controller.abort(), 300);
  const result = await running;
  assert.equal(result.ok, false);
  assert.ok(Date.now() - began < 20000, 'it did not wait for the minute');
});

test('--detach runs what is not green in a process of its own, and --status follows it from anywhere', async t => {
  const mark = name => `node -e "require('fs').appendFileSync('.aioson/runtime/ran.log', '${name} ')"`;
  const { root, write, lines, command } = await project(t, [{ id: 'build', verification: mark('build') }, { id: 'unit', verification: mark('unit') }]);
  await write('.aioson/runtime/ran.log', '');
  const started = await command({ detach: true, json: true });
  assert.equal(started.started, true, JSON.stringify(started));
  assert.deepEqual(started.checks, ['build', 'unit']);
  assert.match(started.message, /--status\. Until it ends, do not start the app or touch its test database/);
  assert.ok(await until(() => runStatus(root, 'demo').state === 'ended', 60000), JSON.stringify(runStatus(root, 'demo')));
  assert.deepEqual((await fs.readFile(path.join(root, '.aioson/runtime/ran.log'), 'utf8')).trim().split(' ').sort(), ['build', 'unit']);
  lines.length = 0;
  const status = await command({ status: true });
  assert.match(status.message, /The last run ended \(2 of 2 ended\)\. All 2 check\(s\) green on this code\./);
  assert.equal((await command({ detach: true })).reason, 'nothing_pending');
  await write('app.js', '2\n');
  assert.match((await command({ status: true })).message, /0 green on this code; still to prove: build \(does not state what it reads; changed: app\.js\); unit \(does not state what it reads; changed: app\.js\)/);
});

test('--status and --halt right after --detach speak of the run it started', async t => {
  const { root, command } = await project(t, [{ id: 'build', verification: 'build' }, { id: 'unit', verification: 'unit' }]);
  let environment;
  const launched = await detachRun({ targetDir: root, slug: 'demo', options: { criteria: 'unit' }, launch: async ({ args, env }) => { environment = env; assert.ok(args.includes('--criteria=unit')); return { pid: 1 }; } });
  assert.equal(launched.started, true);
  assert.match((await command({ status: true })).message, /^Starting\./);
  assert.equal((await detachRun({ targetDir: root, slug: 'demo', launch: () => assert.fail('a second one started') })).started, false);
  assert.match((await command({ halt: true })).message, /Asked the run to end/);
  const { started } = heldChecks(t);
  Object.assign(process.env, { AIOSON_CHECK_RUN_ID: environment.AIOSON_CHECK_RUN_ID });
  t.after(() => { delete process.env.AIOSON_CHECK_RUN_ID; });
  assert.equal((await command({ json: true, pending: true })).halted, true);
  assert.deepEqual(started, [], 'it ended before running anything');
  assert.equal(runStatus(root, 'demo').state, 'halted');
});

test('a PID that now belongs to another process does not keep a dead run alive', async t => {
  const { root, write, command } = await project(t, [{ id: 'build', verification: 'node -e ""' }]);
  const file = '.aioson/runtime/harness-runs/demo/run.json';
  await write(file, JSON.stringify({ id: 'x', pid: process.pid, started_at: new Date(Date.now() - 36 * 3600000).toISOString(), total: 3, finished: [], ended_at: null }));
  const yesterday = new Date(Date.now() - 36 * 3600000);
  await fs.utimes(path.join(root, file), yesterday, yesterday);
  assert.equal(runStatus(root, 'demo').state, 'died');
  assert.equal(haltRun(root, 'demo'), false);
  assert.equal((await command({ json: true })).ok, true);
});

test('the checks a killed run left behind are ended before the next one', async t => {
  const { write, command } = await project(t, [{ id: 'build', verification: 'node -e ""' }]);
  const orphan = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', detached: process.platform !== 'win32' });
  t.after(() => orphan.kill('SIGKILL'));
  const gone = new Promise(resolve => orphan.once('exit', resolve));
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', detached: process.platform !== 'win32' });
  t.after(() => other.kill('SIGKILL'));
  const dead = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  await write('.aioson/runtime/harness-runs/demo/run.json', JSON.stringify({
    id: 'x', pid: Number(dead), started_at: new Date().toISOString(), total: 2, finished: [], ended_at: null,
    open: [{ id: 'walk', pid: orphan.pid, at: Date.now() }, { id: 'old', pid: other.pid, at: Date.now() - 3600000 }]
  }));
  assert.equal((await command({ json: true })).ok, true);
  await gone;
  assert.equal(other.exitCode, null, 'a process that is not the check it recorded is left alone');
});

test('a check goes with the run that was killed, though the shell between them is gone', async t => {
  const beat = 'const fs = require("node:fs"); setInterval(() => fs.appendFileSync(".aioson/runtime/beats.log", "."), 100); setTimeout(() => process.exit(0), 45000);';
  const { root, write, command } = await project(t, [{ id: 'db', verification: 'node db.js' }]);
  await write('db.js', beat);
  const beats = async () => (await fs.readFile(path.join(root, '.aioson/runtime/beats.log'), 'utf8').catch(() => '')).length;
  const run = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'aioson.js'), 'harness:check', root, '--slug=demo'], { cwd: root, stdio: 'ignore' });
  assert.ok(await until(async () => await beats() > 3, 40000), 'the check never started');
  run.kill('SIGKILL');
  await new Promise(resolve => run.once('exit', resolve));
  await write('db.js', '');
  assert.equal((await command({ json: true })).ok, true);
  const ended = await beats();
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.equal(await beats(), ended, 'the check of the dead run went on beside the next one');
});

test('a run that stopped without ending is told apart, and nothing it left blocks the next one', async t => {
  const { root, write, command } = await project(t, [{ id: 'build', verification: 'node -e ""' }]);
  const dead = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  await write('.aioson/runtime/harness-runs/demo/run.json', JSON.stringify({ id: 'x', pid: Number(dead), started_at: new Date().toISOString(), total: 1, finished: [], ended_at: null }));
  assert.equal(runStatus(root, 'demo').state, 'died');
  assert.match((await command({ status: true })).message, /The run stopped without ending/);
  assert.equal((await command({ json: true })).ok, true);
});
