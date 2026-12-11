'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { resolveAutopilotSignal } = require('../autopilot-signal');
const { isValidSlug } = require('../dossier/schema');
const { contextDir, parseFeaturesMap, readFileSafe } = require('../preflight-engine');
const { withRegistryLock, writeAtomically } = require('../lib/feature-registry-storage');
const { bindSessionFeature, readSessionFeature } = require('../lib/session-feature');
const { resolveChatIdentity } = require('../lib/chat-session');
const { resolveTargetDir } = require('../lib/project-root');
const { createCircuitBreaker } = require('./circuit-breaker');
const { isValidatorMessage } = require('./validator-output');
const { isStaticCriterion } = require('./static-criteria');

const PACKET = 'validator-recovery.json';

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// A legacy project with no mode can recover only from a timeout proved by
// harness:check. A failed assertion, a contract defect or an unknown result
// stays with its existing owner.
function timeoutEvidence(report, verdict, slug, checkedAt) {
  if (report?.slug !== slug || !report.integrity?.ok || !Array.isArray(report.checks)
      || report.checked_at !== checkedAt
      || report.static_failed || report.strict_errors?.length || report.placeholder_errors?.length
      || !(Date.parse(report.checked_at) <= Date.parse(verdict.validation_at))) return null;
  const failed = report.checks.filter(check => check.ok === false);
  const ids = new Set(verdict.results.filter(result => !result.passed).map(result => result.id));
  if (!failed.length || new Set(failed.map(check => check.id)).size !== ids.size
      || !failed.every(check => ids.has(check.id) && check.timedOut === true)) return null;
  return failed.map(({ id, command, durationMs, stdout, stderr }) => ({
    id, command, durationMs, stdout: String(stdout || '').slice(-4000), stderr: String(stderr || '').slice(-4000)
  }));
}

async function blockedReason(targetDir, slug, cb, options, phase) {
  const mode = await resolveAutopilotSignal(targetDir, { slug, step: options.step === true, auto: options.auto === true });
  if (!mode.enabled && mode.source && mode.source !== 'scheme_other_feature') return 'step_by_step';
  const gate = cb.check();
  if (!gate.allowed) return gate.reason;
  if (cb.progress.feature !== slug || cb.progress.phase !== phase) return 'stale_recovery';
  if (!['in_progress', 'waiting_validation'].includes(cb.progress.status)) return 'feature_inactive';
  const status = parseFeaturesMap(await readFileSafe(path.join(contextDir(targetDir), 'features.md'))).get(slug);
  if (status && status.toLowerCase() !== 'in_progress') return 'feature_inactive';
  const session = await readSessionFeature(targetDir);
  return session?.feature && session.feature !== slug ? 'session_feature_mismatch' : null;
}

async function save(planDir, packet) {
  await writeAtomically(path.join(planDir, PACKET), JSON.stringify(packet, null, 2) + '\n');
}

// A filtered harness:check also writes last-check-output.json and may be
// green. Check each kind against the contract, including judgment-only IDs
// in the verdict and the original timeouts in the executed checks.
function completeRecheck(contract, report, verdict, packet) {
  const checks = new Map((report.checks || []).map(check => [check.id, check]));
  const statics = new Set((report.static_checks || []).filter(check => check.ok).map(check => check.id));
  const passed = new Set(verdict.results.map(result => result.id));
  if (!verdict.ready_for_done_gate || verdict.results.some(result => !result.passed)) return false;
  if (!packet.evidence.every(item => checks.get(item.id)?.ok && passed.has(item.id))) return false;
  return contract.criteria.every(criterion => {
    if (!passed.has(criterion.id)) return false;
    if (isStaticCriterion(criterion) && !statics.has(criterion.id)) return false;
    if (!criterion.verification?.trim()) return true;
    const check = checks.get(criterion.id);
    return check?.ok && !check.timedOut && check.command === criterion.verification;
  });
}

function checkReportRefusal(report, packet, options, verdict, contract) {
  if (report?.slug !== packet.feature || report.checked_at !== options['checked-at']
      || !(Date.parse(report.checked_at) > Date.parse(packet.checked_at))
      || !(Date.parse(verdict.validation_at) >= Date.parse(report.checked_at))) return 'fresh_validation_required';
  if (verdict.overall_score !== 1) return null;
  if (!report.ok || !report.integrity?.ok) return 'failed_check';
  return completeRecheck(contract, report, verdict, packet) ? null : 'incomplete_recheck';
}

async function recheckRefusal({ targetDir, planDir, options, verdict, cb }) {
  const packet = await readJson(path.join(planDir, PACKET));
  if (!options.ticket) {
    // A duplicate FAIL may retry the original handoff. A PASS must come
    // from the independent validator while this phase is in recovery.
    return packet && packet.phase === cb.progress.phase && verdict.overall_score === 1
      ? 'recovery_ticket_required' : null;
  }
  if (packet?.ticket !== options.ticket || packet.phase !== verdict.phase || packet.stage !== 'validator') return 'stale_recovery';
  if (packet.phase !== cb.progress.phase || packet.feature !== cb.progress.feature) return 'stale_recovery';
  if (packet.owner && packet.owner !== ownerKey(await readSessionFeature(targetDir))) return 'recovery_owner_mismatch';
  const report = await readJson(path.join(planDir, 'last-check-output.json'));
  return checkReportRefusal(report, packet, options, verdict, cb.contract);
}

// Native subagents can share the Play terminal while owning distinct chats.
function ownerKey(session) {
  const chat = resolveChatIdentity();
  if (session && !session.chat && chat) return session.sessionKey + '/chat:' + chat.key;
  return session?.sessionKey || null;
}

async function dispatch(targetDir, packet) {
  const { requestRecoverySession } = require('./recovery-session');
  return requestRecoverySession(targetDir, packet);
}

// Older Play builds and direct chats delegate through the host. If the
// Validator emits its verdict before starting DEV, give that same turn one
// opportunity to perform the pending handoff. A later turn or another chat
// must never be restarted by an old packet.
async function pendingValidatorHandoff(targetDir, payload, source) {
  if (!['claude', 'codex'].includes(source) || payload?.stop_hook_active) return null;
  const text = payload?.last_assistant_message;
  if (typeof text !== 'string' || !isValidatorMessage(text)) return null;
  const verdict = JSON.parse(text);
  if (verdict.overall_score !== 0) return null;
  const session = await readSessionFeature(targetDir);
  if (!isValidSlug(session?.feature)) return null;
  const dir = path.join(targetDir, '.aioson', 'plans', session.feature);
  const file = path.join(dir, PACKET);
  if (!await readJson(file)) return null;
  return withRegistryLock(dir, async () => {
    const packet = await readJson(file);
    if (packet?.stage !== 'request_dev' || packet.transport !== 'invoke' || packet.reminded
        || packet.requested_by !== ownerKey(session) || packet.verdict_at !== verdict.validation_at) return null;
    packet.reminded = true;
    await save(dir, packet);
    return { decision: 'block', reason: packet.directive };
  }, { name: '.validation.lock' });
}

// The caller serializes verdict consumption and claims in the same plan.
async function recoverVerdict({ targetDir, planDir, slug, cb, options, verdict }) {
  const file = path.join(planDir, PACKET);
  if (verdict.overall_score === 1) {
    const current = await readJson(file);
    if (current?.phase === verdict.phase && Date.parse(verdict.validation_at) >= Date.parse(current.verdict_at)) {
      await fs.rm(file, { force: true });
    }
    return null;
  }
  if (options.recover !== true || !isValidSlug(slug)) return null;
  const previous = await readJson(file);
  if (previous?.phase === verdict.phase && previous.stage === 'validator') {
    return { action: 'stop', reason: 'recovery_already_attempted' };
  }
  const evidence = timeoutEvidence(await readJson(path.join(planDir, 'last-check-output.json')), verdict, slug, options['checked-at']);
  if (!evidence) return null;
  const blocked = await blockedReason(targetDir, slug, cb, options, verdict.phase);
  if (blocked) return { action: 'stop', reason: blocked };
  if (previous && previous.phase === verdict.phase) {
    if (previous.verdict_at === verdict.validation_at && previous.stage === 'request_dev'
        && previous.requested_by === ownerKey(await readSessionFeature(targetDir))) return dispatch(targetDir, previous);
    return { action: 'stop', reason: 'recovery_already_attempted' };
  }
  return startRecovery({ targetDir, planDir, slug, options, verdict, evidence });
}

async function startRecovery({ targetDir, planDir, slug, options, verdict, evidence }) {
  const packet = { ticket: randomUUID(), feature: slug, phase: verdict.phase, verdict_at: verdict.validation_at, checked_at: options['checked-at'],
    stage: 'request_dev', evidence, auto: options.auto === true,
    requested_by: ownerKey(await readSessionFeature(targetDir)) };
  await save(planDir, packet);
  const recovery = await dispatch(targetDir, packet);
  if (recovery.action === 'invoke' && packet.requested_by) {
    await bindSessionFeature(targetDir, slug, { source: 'harness:apply-validation' });
    packet.transport = recovery.action;
    packet.directive = recovery.directive;
    await save(planDir, packet);
  }
  return recovery;
}

async function claim(targetDir, planDir, packet, agent) {
  const session = await readSessionFeature(targetDir);
  const owner = ownerKey(session);
  if (packet.stage === agent && packet.owner && packet.owner === owner) {
    return { ok: true, agent, feature: packet.feature, evidence: packet.evidence };
  }
  if (packet.stage !== 'request_' + agent) return { ok: false, reason: 'recovery_already_claimed' };
  if (agent === 'dev' && owner && owner === packet.requested_by) return { ok: false, reason: 'independent_dev_required' };
  if (agent === 'validator' && owner && owner === packet.dev_session) {
    return { ok: false, reason: 'independent_validator_required' };
  }
  const binding = await bindSessionFeature(targetDir, packet.feature, { source: 'harness:recovery' });
  if (session && !binding.bound) return { ok: false, reason: 'session_binding_failed' };
  packet.stage = agent;
  packet.owner = owner;
  if (agent === 'dev') packet.dev_session = packet.owner;
  await save(planDir, packet);
  return { ok: true, agent, feature: packet.feature, evidence: packet.evidence };
}

async function recoverValidation({ args, options = {}, logger }) {
  const targetDir = resolveTargetDir(args);
  const slug = options.slug;
  if (!isValidSlug(slug)) return { ok: false, reason: 'invalid_feature' };
  const planDir = path.join(targetDir, '.aioson', 'plans', slug);
  if (!await readJson(path.join(planDir, PACKET))) return { ok: false, reason: 'no_recovery' };
  const result = await withRegistryLock(planDir, async () => {
    const packet = await readJson(path.join(planDir, PACKET));
    if (!packet || packet.feature !== slug || packet.ticket !== options.ticket) return { ok: false, reason: 'stale_recovery' };
    const cb = createCircuitBreaker(path.join(planDir, 'harness-contract.json'), path.join(planDir, 'progress.json'));
    await cb.load();
    const blocked = await blockedReason(targetDir, slug, cb, { auto: packet.auto, step: options.step }, packet.phase);
    if (blocked) return { ok: false, reason: blocked };
    if (['dev', 'validator'].includes(options.claim)) return claim(targetDir, planDir, packet, options.claim);
    if (options.recheck !== true) return { ok: false, reason: 'missing_recovery_action' };
    const session = await readSessionFeature(targetDir);
    if (packet.dev_session && packet.dev_session !== ownerKey(session)) return { ok: false, reason: 'recovery_owner_mismatch' };
    if (!['dev', 'request_validator'].includes(packet.stage)) return { ok: false, reason: 'dev_claim_required' };
    packet.stage = 'request_validator';
    await save(planDir, packet);
    return { ok: true, recovery: await dispatch(targetDir, packet) };
  }, { name: '.validation.lock' });
  if (!options.json && logger) logger.log(JSON.stringify(result, null, 2));
  return result;
}

module.exports = { recoverVerdict, recheckRefusal, recoverValidation, pendingValidatorHandoff };
