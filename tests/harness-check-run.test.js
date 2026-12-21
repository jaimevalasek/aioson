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
const { execFileSync } = require('node:child_process');
const { runHarnessCheck } = require('../src/commands/harness-check');
const { evaluateContractIntegrityGate } = require('../src/harness/contract-integrity-gate');
const { haltRun, runStatus } = require('../src/harness/check-run');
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
function heldChecks(t) {
  const waiting = new Map();
  const started = [];
  t.mock.method(sandbox, 'executeInSandbox', (command, options) => new Promise(resolve => {
    started.push(command);
    const end = ok => resolve({ ok, exitCode: ok ? 0 : null, stdout: '', stderr: '', timedOut: false });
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

test('a run that stopped without ending is told apart, and nothing it left blocks the next one', async t => {
  const { root, write, command } = await project(t, [{ id: 'build', verification: 'node -e ""' }]);
  const dead = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  await write('.aioson/runtime/harness-runs/demo/run.json', JSON.stringify({ id: 'x', pid: Number(dead), started_at: new Date().toISOString(), total: 1, finished: [], ended_at: null }));
  assert.equal(runStatus(root, 'demo').state, 'died');
  assert.match((await command({ status: true })).message, /The run stopped without ending/);
  assert.equal((await command({ json: true })).ok, true);
});
