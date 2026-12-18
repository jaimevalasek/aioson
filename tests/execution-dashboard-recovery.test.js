'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createRecoveryController, stalledReviewCycle } = require('../src/execution-dashboard/recovery');
const { createExecutionDashboard, presentRecovery } = require('../src/execution-dashboard/server');
const { loopbackFetch } = require('./helpers/loopback-fetch');

function circularSnapshot() {
  return { run: { run_id: 'run-1', status: 'running' }, until_complete: true, engine: { alive: true, pid: 123 }, running: [], decisions_pending: [],
    units: [{ id: 'gate', status: 'pending', dev: { status: 'passed' }, qa: { status: 'failed' }, deferred_contract_repair: { blockers: ['later'], queued_at: '2026-01-01T00:00:00.000Z' } },
      { id: 'later', status: 'passed', dev: { status: 'passed' }, qa: { status: 'pending' } }],
    waiting: [{ unit: 'later', reason: 'review_order', holders: ['gate'], since: '2026-01-01T00:00:00.000Z' }]
  };
}

test('a live idle engine with a proven circular review wait exposes recovery without auto-restarting it', async () => {
  const snapshot = circularSnapshot();
  const controller = createRecoveryController('/project', { launch: async () => assert.fail('observing must not restart a live engine') });
  assert.equal(stalledReviewCycle(snapshot), true);
  const recovery = controller.status('feature', snapshot);
  assert.equal(recovery.stalled, true);
  assert.equal(presentRecovery(snapshot, recovery).visible, true, 'heartbeat alone cannot hide a deadlock');
  await controller.observe('feature', snapshot);
  for (const changed of [
    { running: [{ unit: 'later', stage: 'dev' }] },
    { units: [...snapshot.units, { id: 'active', dev: { status: 'running' } }] },
    { run: { run_id: 'run-1', status: 'completed' } }, { archived: true },
    { waiting: [{ unit: 'later', reason: 'review_order', holders: ['other'] }] },
    { units: [{ ...snapshot.units[0], deferred_contract_repair: { blockers: ['later'], queued_at: new Date().toISOString() } }] }
  ]) assert.equal(stalledReviewCycle({ ...snapshot, ...changed }), false, JSON.stringify(changed));
});

test('manual circular-wait recovery stops only the bound idle engine before resuming the same run', async () => {
  const snapshot = circularSnapshot();
  const stops = [], launches = [];
  let alive = true;
  const controller = createRecoveryController('/project', {
    status: async () => snapshot,
    isProcessAlive: pid => { assert.equal(pid, 123); return alive; },
    stopEngine: async pid => { stops.push(pid); alive = false; },
    decide: async () => assert.fail('failed QA is not approved or bypassed'),
    launch: async args => { assert.equal(alive, false); launches.push(args); return { pid: 456 }; }
  });
  assert.equal((await controller.recover('feature', { run_id: 'old' })).code, 409);
  assert.equal(stops.length, 0);
  assert.equal((await controller.recover('feature', { run_id: 'run-1' })).code, 202);
  assert.deepEqual(stops, [123]);
  assert.equal(launches[0].runId, 'run-1');
  assert.equal(snapshot.units[0].qa.status, 'failed', 'recovery itself never changes QA');
  assert.equal((await controller.recover('feature', { run_id: 'run-1' })).code, 409, 'duplicate clicks cannot start competing engines');
});

test('new worker activity or changed engine identity cancels a live deadlock recovery', async () => {
  for (const change of [{ running: [{ unit: 'later', stage: 'qa' }] }, { engine: { alive: true, pid: 999 } }, { run: { run_id: 'run-2', status: 'running' } }]) {
    let reads = 0;
    const snapshot = circularSnapshot();
    const controller = createRecoveryController('/project', {
      status: async () => ++reads === 1 ? snapshot : { ...snapshot, ...change },
      stopEngine: async () => assert.fail('must not interrupt a changed run'),
      launch: async () => assert.fail('must not launch a duplicate engine')
    });
    assert.equal((await controller.recover('feature', { run_id: 'run-1' })).code, 409);
  }
});

test('recovery banner follows the live engine instead of a stale recovery failure', () => {
  const run = { run_id: 'run-1', status: 'running' };
  const failed = { busy: false, phase: 'failed', message: 'Falha antiga.' };
  assert.equal(presentRecovery({ run, engine: { alive: true } }, failed).visible, false);
  assert.equal(presentRecovery({ run, engine: { alive: false } }, failed).visible, true);
  assert.equal(presentRecovery({ run: { ...run, status: 'completed' }, engine: { alive: false } }, failed).visible, false);
  assert.equal(presentRecovery({ run, engine: { alive: false }, archived: true }, failed).visible, false);
});

test('recovery uses only retry, binds the run, serializes clicks and waits for remaining decisions', async () => {
  const calls = [], launches = [];
  let pending = [{ unit: 'backend' }, { unit: 'frontend' }], finish;
  const controller = createRecoveryController('/project', {
    status: async () => ({ run: { run_id: 'run-1', status: 'decision_required' }, engine: { alive: false }, decisions_pending: pending }),
    decide: async args => { calls.push(args); pending = pending.filter(row => row.unit !== args.unit); return { ok: true }; },
    launch: async args => { launches.push(args); finish = args.onFinish; return { pid: 123 }; }
  });
  assert.equal((await controller.recover('feature', { run_id: 'old' })).code, 409);
  assert.equal((await controller.recover('feature', { run_id: 'run-1', choice: 'skip' })).code, 400);
  assert.equal(calls.length, 0);
  assert.equal((await controller.recover('feature', { run_id: 'run-1', unit: 'backend' })).data.status, 'other_decisions_pending');
  assert.equal(launches.length, 0);
  const result = await controller.recover('feature', { run_id: 'run-1' });
  assert.equal(result.code, 202);
  assert.equal(result.data.status, 'starting');
  assert.equal(launches[0].runId, 'run-1');
  assert.ok(calls.every(call => call.choice === 'retry' && call.expectedRunId === 'run-1'));
  assert.equal((await controller.recover('feature', { run_id: 'run-1' })).code, 409);
  finish(1);
  assert.equal(controller.status('feature', { run: { run_id: 'run-1' } }).busy, false);
  assert.equal(controller.status('feature', { run: { run_id: 'run-1' } }).phase, 'failed');
  assert.deepEqual(controller.status('feature', { run: { run_id: 'run-1' }, engine: { alive: true } }), { busy: false }, 'a live engine clears a stale finished recovery job');
});

test('active/finished runs and refused decisions cannot launch a recovery', async () => {
  for (const mode of ['active', 'completed', 'decision_refused']) {
    let launched = false;
    const controller = createRecoveryController('/project', {
      status: async () => ({ run: { run_id: 'run-1', status: mode === 'completed' ? 'completed' : 'decision_required' }, engine: { alive: mode === 'active' }, decisions_pending: [{ unit: 'unit' }] }),
      decide: async () => ({ ok: false, reason: 'run_changed' }),
      launch: async () => { launched = true; }
    });
    assert.equal((await controller.recover('feature', { run_id: 'run-1' })).code, 409);
    assert.equal(launched, false);
  }
});

test('supervisor maintenance is visible while its lease is live and cannot launch a competing executor', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dashboard-maintenance-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const lock = path.join(dir, '.aioson/context/agent-execution-state-example.json.lock');
  await fs.mkdir(path.dirname(lock), { recursive: true });
  const snapshot = { run: { run_id: 'run-1', status: 'paused', reason: 'supervisor_contract_repair' }, engine: { alive: false }, decisions_pending: [] };
  let launches = 0;
  const controller = createRecoveryController(dir, { status: async () => snapshot, launch: async () => { launches++; return { pid: 123 }; } });
  await fs.writeFile(lock, JSON.stringify({ owner: 'maintenance-owner', expires_at: Date.now() + 30000 }));
  assert.equal(controller.status('example', snapshot).phase, 'maintenance');
  assert.match(controller.status('example', snapshot).message, /nenhuma confirmação/);
  assert.equal((await controller.recover('example', { run_id: 'run-1' })).code, 409);
  assert.equal(launches, 0);
  await fs.writeFile(lock, JSON.stringify({ owner: 'maintenance-owner', expires_at: 0 }));
  assert.equal(controller.status('example', snapshot).busy, false);
  assert.equal((await controller.recover('example', { run_id: 'run-1' })).code, 202);
  assert.equal(launches, 1);
});

test('watchdog resumes only a previously observed continuous run after its exact engine process dies', async () => {
  let snapshot = { run: { run_id: 'run-1', status: 'running' }, until_complete: true, engine: { alive: false, pid: 123 }, decisions_pending: [] };
  const launches = [];
  let alive = false;
  const controller = createRecoveryController('/project', { status: async () => snapshot, isProcessAlive: () => alive, launch: async args => { launches.push(args); return { pid: 456 }; } });
  await controller.observe('example', snapshot);
  assert.equal(launches.length, 0, 'opening history does not execute it');
  snapshot.engine.alive = true;
  await controller.observe('example', snapshot);
  snapshot.engine.alive = false;
  alive = true;
  await controller.observe('example', snapshot);
  assert.equal(launches.length, 0, 'a slow live engine is not killed or duplicated');
  alive = false;
  const result = await controller.observe('example', snapshot);
  assert.equal(result.code, 202);
  assert.equal(launches[0].runId, 'run-1');
  await controller.observe('example', snapshot);
  assert.equal(launches.length, 1, 'starting recovery is serialized');
});

test('watchdog preserves explicit pauses, bounded runs, decisions, changed runs and archived history', async () => {
  for (const change of [{ run: { run_id: 'run-1', status: 'paused' } }, { until_complete: false }, { decisions_pending: [{ unit: 'backend', reason: 'capacity' }] }, { run: { run_id: 'run-2', status: 'running' } }, { archived: true }, { engine: { alive: false, pid: 999 } }]) {
    const live = { run: { run_id: 'run-1', status: 'running' }, until_complete: true, engine: { alive: true, pid: 123 }, decisions_pending: [] };
    const controller = createRecoveryController('/project', { isProcessAlive: () => false, launch: async () => assert.fail('unexpected launch') });
    await controller.observe('example', live);
    assert.equal(await controller.observe('example', { ...live, engine: { alive: false, pid: 123 }, ...change }), undefined);
  }
});

test('dashboard watches an active approved run and requests crash recovery without a browser click', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dashboard-watchdog-'));
  const context = path.join(dir, '.aioson/context');
  await fs.mkdir(context, { recursive: true });
  const file = path.join(context, 'execution-state-example.json');
  const state = { version: 1, feature: 'example', run_id: 'run-1', status: 'running', until_complete: true, units: {}, waves: [], findings: [], decisions: [], engine: { pid: 123, heartbeat_ms: 15000, heartbeat_at: new Date().toISOString() } };
  await fs.writeFile(file, JSON.stringify(state));
  const launches = [];
  const controller = createRecoveryController(dir, { isProcessAlive: () => false, launch: async args => { launches.push(args); return { pid: 456 }; } });
  let observations = 0;
  const original = controller.observe.bind(controller);
  controller.observe = async (...args) => { await original(...args); observations++; };
  const dashboard = createExecutionDashboard(dir, { port: 0, recoveryController: controller, recoveryPollMs: 250 });
  t.after(async () => { await dashboard.stop(); await fs.rm(dir, { recursive: true, force: true }); });
  await dashboard.start();
  const waitFor = async predicate => { for (let i = 0; i < 100 && !predicate(); i++) await new Promise(resolve => setTimeout(resolve, 25)); assert.ok(predicate()); };
  await waitFor(() => observations > 0);
  assert.equal(launches.length, 0);
  state.engine.heartbeat_at = '2020-01-01T00:00:00.000Z';
  await fs.writeFile(file, JSON.stringify(state));
  await waitFor(() => launches.length === 1);
  assert.equal(launches[0].runId, 'run-1');
  await dashboard.stop();
  const stoppedAt = observations;
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(observations, stoppedAt);
});

test('HTTP recovery requires same origin, action token, JSON and bounded payload; other writes remain forbidden', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dashboard-recovery-'));
  let calls = 0;
  const recoveryController = { status: () => ({ busy: false }), recover: async (feature, data) => { calls++; assert.equal(feature, 'example'); assert.equal(data.run_id, 'run-1'); return { code: 202, data: { status: 'starting' } }; } };
  const dashboard = createExecutionDashboard(dir, { port: 0, recoveryController });
  t.after(async () => { await dashboard.stop(); await fs.rm(dir, { recursive: true, force: true }); });
  const info = await dashboard.start(), base = new URL(info.url).origin;
  const token = (await (await loopbackFetch(base + '/api/features')).json()).action_token;
  const post = (headers, body = '{"run_id":"run-1"}', suffix = 'example/recover') => loopbackFetch(`${base}/api/features/${suffix}`, { method: 'POST', headers, body });
  const valid = { Origin: base, 'Content-Type': 'application/json', 'X-Aioson-Action': token };
  assert.equal((await post({ ...valid, Origin: 'https://attacker.example' })).status, 403);
  assert.equal((await post({ Origin: base, 'Content-Type': 'application/json', 'X-Aioson-Action': token })).status, 202);
  assert.equal(calls, 1);
  calls = 0;
  assert.equal((await post({ ...valid, 'X-Aioson-Action': 'wrong' })).status, 403);
  assert.equal((await post({ ...valid, 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post(valid, 'x'.repeat(5000))).status, 413);
  assert.equal((await post(valid, '{')).status, 400);
  assert.equal((await post(valid, '{}', '%2e%2e%2fsecret/recover')).status, 400);
  assert.equal(calls, 0);
  assert.equal((await post(valid)).status, 202);
  assert.equal(calls, 1);
  assert.equal((await post(valid, '{}', 'example/status')).status, 405);
});

test('browser recovery click sends one bound request, disables duplicate actions and displays later failure', { skip: !process.env.AIOSON_TEST_BROWSER_PROJECT }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dashboard-recovery-browser-'));
  const context = path.join(dir, '.aioson/context');
  await fs.mkdir(context, { recursive: true });
  const at = new Date().toISOString();
  const unit = { id: 'backend', lane: 'backend', wave: 1, status: 'decision_required', dev: { status: 'crashed', reason: 'report_binding_invalid' }, qa: { status: 'pending' }, pending_decision: { stage: 'dev', reason: 'report_binding_invalid', kind: 'crashed', choices: ['retry'] } };
  const state = { version: 1, run_id: 'run-1', status: 'decision_required', current_wave: 1, started_at: at, updated_at: at, units: { backend: unit }, findings: [], decisions: [], waves: [{ wave: 1, status: 'decision_required', units: ['backend'] }], integration: { owner: 'dev', units: [] } };
  const plan = { lanes: { backend: { dev: { host: 'codex', model: 'gpt-5.6-sol' }, qa: { host: 'codex', model: 'gpt-6-astra' } } }, parallel: { max_concurrent_lanes: 2 }, units: [{ id: 'backend', lane: 'backend', wave: 1, depends_on: [] }] };
  await fs.writeFile(path.join(context, 'execution-state-example.json'), JSON.stringify(state));
  await fs.writeFile(path.join(context, 'execution-plan-example.json'), JSON.stringify(plan));
  let requests = 0, job = { busy: false };
  const controller = {
    status: () => job,
    recover: async (feature, payload) => {
      requests++; assert.equal(feature, 'example'); assert.deepEqual(payload, { run_id: 'run-1' });
      job = { busy: true, phase: 'starting', message: 'Executor iniciado; aguardando atividade.' };
      return { code: 202, data: { status: 'starting', message: job.message } };
    }
  };
  const dashboard = createExecutionDashboard(dir, { port: 0, feature: 'example', recoveryController: controller });
  const info = await dashboard.start();
  const { openBrowser } = require('../src/lib/browser-session');
  const browser = await openBrowser({ projectDir: process.env.AIOSON_TEST_BROWSER_PROJECT, env: {}, config: {}, channel: 'msedge', headless: true, viewport: { width: 1280, height: 900 } });
  t.after(async () => { if (browser.ok) await browser.close(); await dashboard.stop(); await fs.rm(dir, { recursive: true, force: true }); });
  assert.ok(browser.ok);
  const page = await browser.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(info.url);
  await page.locator('#recover-run').waitFor({ state: 'visible' });
  assert.match(await page.locator('#recovery-title').textContent(), /Execução interrompida/);
  const actionStyle = await page.locator('#recover-run').evaluate(node => ({ height: node.getBoundingClientRect().height, background: globalThis.getComputedStyle(node).backgroundColor }));
  assert.ok(actionStyle.height >= 48);
  assert.equal(actionStyle.background, 'rgb(245, 185, 66)');
  await page.locator('#recover-run').click();
  await page.waitForFunction(() => globalThis.document.querySelector('#recovery-feedback').textContent.includes('Executor iniciado'));
  assert.equal(requests, 1);
  assert.equal(await page.locator('#recover-run').isDisabled(), true);
  job = { busy: false, phase: 'failed', message: 'Falha posterior: confira as pendências.' };
  await page.locator('#refresh').click();
  await page.waitForFunction(() => globalThis.document.querySelector('#recovery-feedback').textContent.includes('Falha posterior'));
  assert.equal(await page.locator('#recover-run').isEnabled(), true);
  assert.equal(requests, 1);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth > globalThis.innerWidth + 1), false);
  assert.deepEqual(errors, []);
});

test('the recovery launch starts the engine detached, logs under its own folder and reports the exit', async () => {
  const { EventEmitter } = require('node:events');
  const fsSync = require('node:fs');
  const osMod = require('node:os');
  const pathMod = require('node:path');
  const { launchRecovery } = require('../src/execution-dashboard/recovery');
  const dir = fsSync.mkdtempSync(pathMod.join(osMod.tmpdir(), 'aioson-recovery-launch-'));
  try {
    const spawned = [];
    const spawnImpl = (command, args, options) => {
      const child = new EventEmitter();
      child.pid = 4321;
      child.unref = () => { child.unreffed = true; };
      spawned.push({ command, args, options, child });
      setImmediate(() => { child.emit('spawn'); child.emit('exit', 3); });
      return child;
    };
    const exits = [];
    const launched = await launchRecovery({ projectDir: dir, feature: 'orders', runId: 'run-9', onFinish: (code) => exits.push(code), spawnImpl });

    assert.deepEqual(Object.keys(launched), ['pid', 'log']);
    assert.equal(launched.pid, 4321);
    assert.match(launched.log, /^\.aioson\/runtime\/dashboard-recovery\/[0-9a-f-]{36}$/);
    assert.deepEqual(fsSync.readdirSync(pathMod.join(dir, launched.log)).sort(), ['stderr.log', 'stdout.log']);
    const [{ command, args, options, child }] = spawned;
    assert.equal(command, process.execPath);
    assert.deepEqual(args.slice(1), ['execution:run', dir, '--feature=orders', '--resume', '--expect-run=run-9', '--json']);
    assert.match(args[0], /bin[\\/]aioson\.js$/);
    assert.deepEqual([options.cwd, options.detached, options.windowsHide, options.stdio[0]], [dir, true, true, 'ignore']);
    assert.equal(child.unreffed, true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(exits, [3]);
  } finally {
    fsSync.rmSync(dir, { recursive: true, force: true });
  }
});
