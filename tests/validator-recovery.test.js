'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { runHarnessInit, runHarnessApplyValidation, runHarnessRecovery } = require('../src/commands/harness');
const { pendingValidatorHandoff } = require('../src/harness/validation-recovery');
const { runLiveStart } = require('../src/commands/live');
const { openRuntimeDb } = require('../src/runtime-store');
const { createTranslator } = require('../src/i18n');
const { stopHookReplyCheck } = require('../src/lib/reply-language');

const logger = { log() {}, error() {} };
const { t } = createTranslator('en');
const slug = 'editor';
const checkedAt = '2026-01-01T00:00:00Z';
const check = { id: 'RG-build', ok: false, timedOut: true, command: 'npm test', durationMs: 300005, stdout: 'suite running', stderr: '' };
const verdict = { phase: 1, validation_at: '2026-01-01T00:01:00Z', overall_score: 0, ready_for_done_gate: false,
  results: [{ id: check.id, passed: false, reason: 'The tests are still running when the allotted time for the command expires.' }] };

async function fixture(tc) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'validator-recovery-'));
  tc.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const args = [dir];
  await runHarnessInit({ args, options: { slug }, logger, t });
  await fs.writeFile(path.join(dir, '.aioson', 'config.md'), '# Project\n');
  const plan = path.join(dir, '.aioson', 'plans', slug);
  const write = (name, value) => fs.writeFile(path.join(plan, name), JSON.stringify(value));
  const contract = JSON.parse(await fs.readFile(path.join(plan, 'harness-contract.json'), 'utf8'));
  contract.criteria = [{ ...contract.criteria[0], id: check.id, verification: check.command }];
  await write('harness-contract.json', contract);
  const report = { slug, checked_at: checkedAt, integrity: { ok: true }, checks: [check] };
  await write('last-check-output.json', report);
  async function apply(options = {}, output = verdict) {
    await write('last-validator-output.json', output);
    return runHarnessApplyValidation({ args, logger, t, options: { slug, json: true, recover: true, 'checked-at': checkedAt, ...options } });
  }
  const recover = (ticket, options) => runHarnessRecovery({ args, logger, options: { slug, ticket, json: true, ...options } });
  return { args, dir, plan, write, apply, recover, report };
}

test('confirmed timeout starts a single DEV investigation and returns to an independent Validator', async tc => {
  const f = await fixture(tc);
  const original = process.env;
  process.env = { ...original, CODEX_THREAD_ID: 'validator', AIOSON_LIVE_SESSION_KEY: 'none' };
  tc.after(() => { process.env = original; });
  const follow = (await f.apply()).recovery;
  assert.equal(follow.action, 'invoke');
  assert.equal(follow.agent, 'dev');
  const stop = { last_assistant_message: JSON.stringify(verdict) };
  assert.equal(await pendingValidatorHandoff(f.dir, { ...stop, stop_hook_active: true }, 'codex'), null);
  const hook = spawnSync(process.execPath, [path.resolve(__dirname, '../bin/aioson.js'), 'hooks:emit', f.dir, '--source=codex'], {
    env: process.env, encoding: 'utf8', input: JSON.stringify({ ...stop, hook_event_name: 'Stop', session_id: 'validator' })
  });
  assert.equal(hook.status, 0, hook.stderr);
  assert.match(JSON.parse(hook.stdout).reason, /Start an isolated @dev/);
  assert.equal(await pendingValidatorHandoff(f.dir, stop, 'codex'), null);
  assert.equal((await f.recover(follow.ticket, { claim: 'dev' })).reason, 'independent_dev_required');
  process.env.CODEX_THREAD_ID = 'dev';
  const claim = await f.recover(follow.ticket, { claim: 'dev' });
  assert.equal(claim.ok, true);
  assert.equal(claim.evidence[0].command, 'npm test');
  assert.equal(claim.evidence[0].stdout, 'suite running');
  const recheck = await f.recover(follow.ticket, { recheck: true });
  assert.equal(recheck.recovery.agent, 'validator');
  const premature = { ...verdict, overall_score: 1, ready_for_done_gate: true, results: [{ id: check.id, passed: true }] };
  assert.equal((await f.apply({ recover: false }, premature)).error, 'recovery_ticket_required');
  assert.equal((await f.apply({}, { ...premature, phase: 2 })).error, 'recovery_ticket_required');
  assert.equal((await f.recover(follow.ticket, { claim: 'validator' })).reason, 'independent_validator_required');
  process.env.CODEX_THREAD_ID = 'validator-recheck';
  assert.equal((await f.recover(follow.ticket, { claim: 'validator' })).ok, true);
  const repeated = await f.apply({}, { ...verdict, validation_at: '2026-01-01T00:10:00Z' });
  assert.equal(repeated.verdict, 'FAIL');
  assert.equal(repeated.recovery.action, 'stop');
  const pass = { ...verdict, validation_at: '2026-01-01T00:15:00Z', overall_score: 1, ready_for_done_gate: true, results: [{ id: check.id, passed: true }] };
  assert.equal((await f.apply({ ticket: follow.ticket }, pass)).error, 'fresh_validation_required');
  const rechecked = '2026-01-01T00:14:00Z';
  const options = { ticket: follow.ticket, 'checked-at': rechecked };
  const subset = { ...f.report, checked_at: rechecked, ok: true, checks: [{ id: 'fast', ok: true }] };
  await f.write('last-check-output.json', subset);
  assert.equal((await f.apply(options, pass)).error, 'incomplete_recheck');
  await f.write('last-check-output.json', { ...f.report, checked_at: rechecked, ok: true, checks: [{ ...check, ok: true, timedOut: false, cached: true, unaffected: true }] });
  assert.equal((await f.apply(options, pass)).error, 'incomplete_recheck', 'a check kept because nothing it reads changed did not run');
  await f.write('last-check-output.json', { ...f.report, checked_at: rechecked, ok: true, checks: [{ ...check, ok: true, timedOut: false }] });
  assert.equal((await f.apply(options, { ...pass, results: [] })).error, 'incomplete_recheck');
  // The repeated FAIL ended the recovery: its ticket and owner no longer gate
  // the phase — the complete fresh recheck does, from any chat.
  assert.equal(JSON.parse(await fs.readFile(path.join(f.plan, 'validator-recovery.json'), 'utf8')).stage, 'stopped');
  assert.equal((await f.recover(follow.ticket, { claim: 'validator' })).reason, 'recovery_stopped');
  process.env.CODEX_THREAD_ID = 'dev';
  assert.equal((await f.apply({}, pass)).error, 'fresh_validation_required');
  process.env.CODEX_THREAD_ID = 'human-later';
  const passed = await f.apply({ recover: false, 'checked-at': rechecked }, pass);
  assert.equal(passed.ok, true);
  assert.equal((await f.recover(follow.ticket, { claim: 'validator' })).reason, 'no_recovery');
});

test('step-by-step, stale evidence, other failures, closed features and headless verdict ingestion do not dispatch', async tc => {
  for (const scenario of ['step', 'headless', 'stale', 'assertion', 'mixed', 'contract', 'closed', 'manual policy']) {
    await tc.test(scenario, async sub => {
      const f = await fixture(sub);
      const ctx = path.join(f.dir, '.aioson', 'context');
      await fs.mkdir(ctx, { recursive: true });
      if (scenario === 'closed') await fs.writeFile(path.join(ctx, 'features.md'), '| editor | done | Feature | date |');
      if (scenario === 'manual policy') await fs.writeFile(path.join(ctx, 'project.context.md'), '---\nproject_name: "demo"\nclassification: "SMALL"\nauto_handoff: false\n---\n');
      if (scenario === 'assertion') f.report.checks[0] = { ...check, timedOut: false };
      if (scenario === 'mixed') f.report.checks.push({ id: 'RG-smoke', ok: false, timedOut: false });
      if (scenario === 'contract') f.report.integrity.ok = false;
      await f.write('last-check-output.json', f.report);
      const result = await f.apply({ step: scenario === 'step', recover: scenario !== 'headless', 'checked-at': scenario === 'stale' ? 'old' : checkedAt });
      assert.equal(result.ok, false);
      assert.ok(!result.recovery || result.recovery.action === 'stop');
      await assert.rejects(fs.stat(path.join(f.plan, 'validator-recovery.json')), { code: 'ENOENT' });
    });
  }
});

test('the Play request is scoped to the live session; delivery and taking ownership are distinct', async tc => {
  const f = await fixture(tc);
  const session = (agent, feature = slug) => runLiveStart({ args: f.args, options: { agent, tool: 'codex', 'tool-bin': 'node', 'no-launch': true, 'own-session': true, session: randomUUID(), feature, json: true }, logger, t });
  const initial = await session('validator');
  const next = await session('dev');
  const final = await session('validator');
  const other = await session('dev', 'billing');
  const env = { ...process.env, AIOSON_PLAY_VALIDATOR_RECOVERY: '1', AIOSON_LIVE_SESSION_KEY: initial.sessionKey };
  const original = process.env;
  process.env = env;
  tc.after(() => { process.env = original; });
  const { recovery } = await f.apply();
  assert.equal(recovery.action, 'requested');
  async function requests() {
    const opened = await openRuntimeDb(f.dir, { mustExist: true });
    try {
      return opened.db.prepare("SELECT session_key, payload_json FROM execution_events WHERE event_type='validator_recovery_requested' ORDER BY id").all();
    } finally {
      opened.db.close();
    }
  }
  const [request] = await requests();
  assert.equal(request.session_key, initial.sessionKey);
  assert.match(JSON.parse(request.payload_json).kickoff.codex, /--claim=dev/);
  process.env.AIOSON_LIVE_SESSION_KEY = other.sessionKey;
  assert.equal((await f.recover(recovery.ticket, { claim: 'dev' })).reason, 'session_feature_mismatch');
  process.env.AIOSON_LIVE_SESSION_KEY = next.sessionKey;
  assert.equal((await f.recover('wrong', { claim: 'dev' })).ok, false);
  assert.equal((await f.recover(recovery.ticket, { claim: 'dev' })).ok, true);
  await f.recover(recovery.ticket, { recheck: true });
  await f.recover(recovery.ticket, { recheck: true });
  assert.deepEqual((await requests()).map(row => row.session_key), [initial.sessionKey, next.sessionKey]);
  assert.equal((await f.recover(recovery.ticket, { claim: 'validator' })).reason, 'independent_validator_required');
  process.env.AIOSON_LIVE_SESSION_KEY = final.sessionKey;
  assert.equal((await f.recover(recovery.ticket, { claim: 'validator' })).ok, true);
});

test('the Stop hook preserves the machine-readable Validator verdict', async tc => {
  const f = await fixture(tc);
  const ctx = path.join(f.dir, '.aioson', 'context');
  await fs.mkdir(ctx, { recursive: true });
  await fs.writeFile(path.join(ctx, 'project.context.md'), '---\ninteraction_language: pt-BR\n---\n');
  for (const source of ['codex', 'claude', 'opencode', 'antigravity']) {
    assert.equal(stopHookReplyCheck(f.dir, { session_id: 'v', last_assistant_message: JSON.stringify(verdict) }, source), null);
  }
});
