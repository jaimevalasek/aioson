'use strict';

// Review fixes for the validator timeout recovery: an ended recovery is never
// a dead end for the phase (yet its PASS is still the complete fresh recheck),
// Claude Code subagents can take the isolated roles, the recheck runs the
// commands the recovery started from, and the Stop hook reads its chat from
// the payload when the environment lacks it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runHarnessInit, runHarnessApplyValidation, runHarnessRecovery } = require('../src/commands/harness');
const { pendingValidatorHandoff } = require('../src/harness/validation-recovery');
const { createTranslator } = require('../src/i18n');

const logger = { log() {}, error() {} };
const { t } = createTranslator('en');
const slug = 'editor';
const checkedAt = '2026-01-01T00:00:00Z';
const rechecked = '2026-01-02T00:00:00Z';
const check = { id: 'RG-build', ok: false, timedOut: true, command: 'npm test', durationMs: 300005, stdout: 'suite running', stderr: '' };
const verdict = { phase: 1, validation_at: '2026-01-01T00:01:00Z', overall_score: 0, ready_for_done_gate: false,
  results: [{ id: check.id, passed: false, reason: 'The suite is still running when the command times out.' }] };
const pass = { ...verdict, validation_at: '2026-01-02T00:05:00Z', overall_score: 1, ready_for_done_gate: true, results: [{ id: check.id, passed: true }] };
const HOST_ENV = /^(CLAUDE|CODEX|OPENCODE|ANTIGRAVITY|AIOSON_LIVE)/i;

// Only the named host variables: the runner's own chat ids never leak in.
function useChat(tc, vars = {}) {
  const original = process.env;
  const clean = Object.fromEntries(Object.entries(original).filter(([key]) => !HOST_ENV.test(key)));
  process.env = { ...clean, AIOSON_LIVE_SESSION_KEY: 'none', ...vars };
  tc.after(() => { process.env = original; });
  return (next) => { process.env = { ...clean, AIOSON_LIVE_SESSION_KEY: 'none', ...next }; };
}

async function fixture(tc, featureSlug = slug) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'validator-recovery-fixes-'));
  tc.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const args = [dir];
  await runHarnessInit({ args, options: { slug: featureSlug }, logger, t });
  await fs.writeFile(path.join(dir, '.aioson', 'config.md'), '# Project\n');
  const plan = path.join(dir, '.aioson', 'plans', featureSlug);
  const write = (name, value) => fs.writeFile(path.join(plan, name), JSON.stringify(value));
  const contract = JSON.parse(await fs.readFile(path.join(plan, 'harness-contract.json'), 'utf8'));
  contract.criteria = [{ ...contract.criteria[0], id: check.id, verification: check.command }];
  await write('harness-contract.json', contract);
  const report = { slug: featureSlug, checked_at: checkedAt, integrity: { ok: true }, checks: [check] };
  await write('last-check-output.json', report);
  const apply = async (options = {}, output = verdict) => {
    await write('last-validator-output.json', output);
    return runHarnessApplyValidation({ args, logger, t, options: { slug: featureSlug, json: true, recover: true, 'checked-at': checkedAt, ...options } });
  };
  const recover = (ticket, options) => runHarnessRecovery({ args, logger, options: { slug: featureSlug, ticket, json: true, ...options } });
  const freshGreenCheck = (command = check.command) => write('last-check-output.json',
    { ...report, checked_at: rechecked, ok: true, checks: [{ ...check, command, ok: true, timedOut: false }] });
  const packet = async () => JSON.parse(await fs.readFile(path.join(plan, 'validator-recovery.json'), 'utf8'));
  return { dir, plan, write, apply, recover, freshGreenCheck, packet, contract };
}

test('a recovery stopped by its failed recheck accepts a later PASS from any chat, on the complete fresh recheck only', async tc => {
  const f = await fixture(tc);
  const chat = useChat(tc, { CODEX_THREAD_ID: 'validator' });
  const follow = (await f.apply()).recovery;
  chat({ CODEX_THREAD_ID: 'dev' });
  assert.equal((await f.recover(follow.ticket, { claim: 'dev' })).ok, true);
  assert.equal((await f.recover(follow.ticket, { recheck: true })).ok, true);
  chat({ CODEX_THREAD_ID: 'validator-recheck' });
  assert.equal((await f.recover(follow.ticket, { claim: 'validator' })).ok, true);
  const repeated = await f.apply({}, { ...verdict, validation_at: '2026-01-01T00:10:00Z' });
  assert.deepEqual(repeated.recovery, { action: 'stop', reason: 'recovery_already_attempted' });
  const stopped = await f.packet();
  assert.equal(stopped.stage, 'stopped');
  assert.equal(stopped.stopped.reason, 'recovery_already_attempted');
  assert.equal(stopped.stopped.previous_stage, 'validator');

  chat({ CODEX_THREAD_ID: 'human-later' });
  assert.equal((await f.recover(follow.ticket, { claim: 'validator' })).reason, 'recovery_stopped');
  // Never a PASS without the recheck: the old timed-out report, then a filtered one.
  assert.equal((await f.apply({ recover: false }, pass)).error, 'fresh_validation_required');
  await f.write('last-check-output.json', { slug, checked_at: rechecked, ok: true, integrity: { ok: true }, checks: [{ id: 'fast', ok: true }] });
  assert.equal((await f.apply({ recover: false, 'checked-at': rechecked }, pass)).error, 'incomplete_recheck');
  await f.freshGreenCheck();
  const passed = await f.apply({ recover: false, 'checked-at': rechecked }, pass);
  assert.equal(passed.ok, true);
  await assert.rejects(fs.stat(path.join(f.plan, 'validator-recovery.json')), { code: 'ENOENT' });
});

test('switching to step-by-step ends an in-flight recovery for the next PASS; while it runs the ticket is still required', async tc => {
  const f = await fixture(tc);
  useChat(tc, { CODEX_THREAD_ID: 'validator' });
  await f.apply();
  await f.freshGreenCheck();
  const refused = await f.apply({ recover: false, 'checked-at': rechecked }, pass);
  assert.equal(refused.error, 'recovery_ticket_required');
  assert.match(refused.hint, /harness:recovery \. --slug=editor --release=/);
  const passed = await f.apply({ recover: false, step: true, 'checked-at': rechecked }, pass);
  assert.equal(passed.ok, true);
});

test('an abandoned recovery is released on record with a reason; the release never skips the recheck', async tc => {
  const f = await fixture(tc);
  const chat = useChat(tc, { CODEX_THREAD_ID: 'validator' });
  const follow = (await f.apply()).recovery;
  chat({ CODEX_THREAD_ID: 'dev' });
  assert.equal((await f.recover(follow.ticket, { claim: 'dev' })).ok, true);
  // The DEV chat closed. A new chat has no ticket and cannot claim.
  chat({ CODEX_THREAD_ID: 'human-later' });
  assert.equal((await f.recover(undefined, { release: true })).reason, 'release_reason_required');
  assert.equal((await f.recover(undefined, { release: '   ' })).reason, 'release_reason_required');
  const released = await f.recover(undefined, { release: 'the DEV chat was closed before its recheck' });
  assert.equal(released.ok, true);
  assert.equal(released.released.reason, 'released');
  assert.equal(released.released.note, 'the DEV chat was closed before its recheck');
  assert.equal(released.released.previous_stage, 'dev');
  assert.ok(released.released.by);
  assert.equal((await f.packet()).stage, 'stopped');
  assert.equal((await f.recover(follow.ticket, { recheck: true })).reason, 'recovery_stopped');
  assert.equal((await f.apply({ recover: false }, pass)).error, 'fresh_validation_required');
  await f.freshGreenCheck();
  assert.equal((await f.apply({ recover: false, 'checked-at': rechecked }, pass)).ok, true);
});

test('Claude Code subagents share their parent chat id: the isolated DEV and Validator claim by ticket and role', async tc => {
  const f = await fixture(tc);
  // Every subagent of one Claude Code chat inherits CLAUDE_CODE_SESSION_ID.
  useChat(tc, { CLAUDE_CODE_SESSION_ID: 'main-chat', CLAUDE_PID: '111' });
  const follow = (await f.apply()).recovery;
  assert.equal(follow.action, 'invoke');
  assert.equal((await f.recover(follow.ticket, { claim: 'dev' })).ok, true);
  assert.equal((await f.recover(follow.ticket, { recheck: true })).ok, true);
  assert.equal((await f.recover(follow.ticket, { claim: 'validator' })).ok, true);
  await f.freshGreenCheck();
  assert.equal((await f.apply({ ticket: follow.ticket, 'checked-at': rechecked }, pass)).ok, true);
});

test('a Codex chat still cannot take the DEV role of the recovery it requested', async tc => {
  const f = await fixture(tc);
  useChat(tc, { CODEX_THREAD_ID: 'validator', CLAUDE_CODE_SESSION_ID: 'outer-chat' });
  const follow = (await f.apply()).recovery;
  assert.equal((await f.recover(follow.ticket, { claim: 'dev' })).reason, 'independent_dev_required');
});

test('a recheck against a weakened criterion command is refused until the original command is back', async tc => {
  const f = await fixture(tc);
  const chat = useChat(tc, { CODEX_THREAD_ID: 'validator' });
  const follow = (await f.apply()).recovery;
  assert.deepEqual((await f.packet()).contract, { [check.id]: check.command });
  chat({ CODEX_THREAD_ID: 'dev' });
  await f.recover(follow.ticket, { claim: 'dev' });
  await f.write('harness-contract.json', { ...f.contract, criteria: [{ ...f.contract.criteria[0], verification: 'node --version' }] });
  await f.recover(follow.ticket, { recheck: true });
  chat({ CODEX_THREAD_ID: 'validator-recheck' });
  await f.recover(follow.ticket, { claim: 'validator' });
  await f.freshGreenCheck('node --version');
  const refused = await f.apply({ ticket: follow.ticket, 'checked-at': rechecked }, pass);
  assert.equal(refused.error, 'contract_changed');
  assert.ok(refused.hint);
  // Released or not, the weakened contract stays refused.
  chat({ CODEX_THREAD_ID: 'human-later' });
  const released = await f.recover(undefined, { release: 'owner takes over' });
  assert.deepEqual(released.contract_changed, [check.id]);
  assert.equal((await f.apply({ recover: false, 'checked-at': rechecked }, pass)).error, 'contract_changed');
  await f.write('harness-contract.json', f.contract);
  await f.freshGreenCheck();
  assert.equal((await f.apply({ recover: false, 'checked-at': rechecked }, pass)).ok, true);
});

test('the Stop hook reminder reads its chat from the payload when the hook environment lacks it', async tc => {
  const f = await fixture(tc);
  const chat = useChat(tc, { CODEX_THREAD_ID: 'validator-thread' });
  assert.equal((await f.apply()).recovery.action, 'invoke');
  chat({});
  const stop = { session_id: 'validator-thread', last_assistant_message: JSON.stringify(verdict) };
  assert.equal(await pendingValidatorHandoff(f.dir, { ...stop, session_id: 'other-thread' }, 'codex'), null);
  const reminder = await pendingValidatorHandoff(f.dir, stop, 'codex');
  assert.equal(reminder.decision, 'block');
  assert.match(reminder.reason, /Start an isolated @dev/);
});

test('apply-validation accepts the registry slug grammar (`user_auth`) and still refuses a path', async tc => {
  const f = await fixture(tc, 'user_auth');
  useChat(tc);
  const passed = await f.apply({ recover: false }, { ...pass, results: [] });
  assert.equal(passed.ok, true);
  assert.equal(passed.slug, 'user_auth');
  const escaped = await runHarnessApplyValidation({ args: [f.dir], logger, t, options: { slug: '../user_auth', json: true } });
  assert.equal(escaped.ok, false);
});
