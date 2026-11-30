'use strict';

// A worker past its timeout must come back as a timeout. spawnWorker used to
// arm two timers: Node's own (the spawn `timeout` option, which kills the
// child) and its own, which marks the result as a timeout. Under load the
// second can be armed a few ms after the first; when the killed child's
// 'close' arrived in that gap, the result read "Process exited with code null"
// with no timedOut, and squad autorun recorded timed_out: false (a red CI run
// on 2026-11-30, tests/squad-autorun.test.js AC-premium-13).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

const RUNNER = require.resolve('../src/worker-runner');

async function makeWorker(t) {
  const projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-worker-timeout-'));
  t.after(() => fs.rm(projectDir, { recursive: true, force: true }));
  const workerDir = path.join(projectDir, '.aioson', 'squads', 'timeout-fixture', 'workers', 'slow');
  await fs.mkdir(workerDir, { recursive: true });
  await fs.writeFile(path.join(workerDir, 'worker.json'), JSON.stringify({ slug: 'slow', type: 'manual', timeout_ms: 20, retry: { attempts: 1 } }));
  await fs.writeFile(path.join(workerDir, 'run.js'), "setTimeout(() => process.stdout.write(JSON.stringify({ result: 'late' })), 5000);\n");
  return projectDir;
}

// A loaded machine, made repeatable: the process stalls right after each spawn,
// before the caller arms anything of its own.
function loadRunnerWithStalledSpawn(t, stallMs) {
  const realSpawn = childProcess.spawn;
  childProcess.spawn = (...args) => {
    const child = realSpawn(...args);
    const until = Date.now() + stallMs;
    while (Date.now() < until) { /* stalled */ }
    return child;
  };
  delete require.cache[RUNNER];
  const runner = require(RUNNER);
  t.after(() => {
    childProcess.spawn = realSpawn;
    delete require.cache[RUNNER];
  });
  return runner;
}

test('a worker past its timeout is a timeout even when the process stalls right after spawning it', async (t) => {
  const projectDir = await makeWorker(t);
  const { runWorker } = loadRunnerWithStalledSpawn(t, 300);
  const result = await runWorker(projectDir, 'timeout-fixture', 'slow', {}, { timeoutMs: 20, noRetry: true });
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true, JSON.stringify(result));
  assert.match(result.error, /timed out after 20ms/);
});

test('a worker past its timeout without any stall is a timeout too', async (t) => {
  const projectDir = await makeWorker(t);
  delete require.cache[RUNNER];
  const { runWorker } = require(RUNNER);
  const result = await runWorker(projectDir, 'timeout-fixture', 'slow', {}, { timeoutMs: 20, noRetry: true });
  assert.equal(result.timedOut, true, JSON.stringify(result));
});
