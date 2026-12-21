'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { resolveAutopilotSignal } = require('../autopilot-signal');
const { SAFE_SLUG, canonicalStatus } = require('../lib/feature-registry');
const { contextDir, parseFeaturesMap, readFileSafe } = require('../preflight-engine');
const { withRegistryLock, writeAtomically } = require('../lib/feature-registry-storage');
const { bindSessionFeature, readSessionFeature } = require('../lib/session-feature');
const { resolveChatIdentity } = require('../lib/chat-session');
const { resolveTargetDir } = require('../lib/project-root');
const { createCircuitBreaker } = require('./circuit-breaker');
const { isValidatorMessage } = require('./validator-output');
const { isStaticCriterion } = require('./static-criteria');
const { TOOL_CAPS } = require('../lib/tool-capabilities');

const PACKET = 'validator-recovery.json';
// A recovery that ended — its validator recheck failed, its mode stopped it,
// or someone released it — keeps its packet: the next PASS for the phase needs
// no ticket, and still the complete fresh recheck against the evidence.
const STOPPED = 'stopped';
// A chat bound to another feature, or a packet of another phase, says nothing
// about whether this recovery can still continue.
const PASSING_BLOCKS = new Set(['session_feature_mismatch', 'stale_recovery']);
// Hosts whose subagents run under a chat id of their own (a Codex thread).
// Claude Code subagents inherit the parent chat's CLAUDE_CODE_SESSION_ID, and
// an OpenCode or Play terminal is one process for all of them: there the chat
// id cannot tell the isolated DEV from the validator that requested it, and
// the ticket and the claimed role are what separate them.
const SUBAGENT_OWN_ID_HOSTS = new Set(['codex']);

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
  if (status && !devStillWorks(status)) return 'feature_inactive';
  const session = await readSessionFeature(targetDir);
  return session?.feature && session.feature !== slug ? 'session_feature_mismatch' : null;
}

// The registry statuses DEV keeps working in — the set a phase kickoff
// resumes (`dev:resume-data --resume`), read through the same aliases: a
// feature QA sent back (`qa_failed`) or a row spelled `in-progress` still
// recovers from a validator timeout.
function devStillWorks(status) {
  return require('../commands/dev-resume').RESUMABLE_STATUSES.has(canonicalStatus(status));
}

/** A feature slug as the registry writes it (`user_auth` too): one safe path segment. */
function isFeatureSlug(value) {
  return typeof value === 'string' && SAFE_SLUG.test(value);
}

async function save(planDir, packet) {
  await writeAtomically(path.join(planDir, PACKET), JSON.stringify(packet, null, 2) + '\n');
}

function endsRecovery(reason) {
  return Boolean(reason) && !PASSING_BLOCKS.has(reason);
}

/** Ends the phase's recovery on record (once) and answers the stop. */
async function stopRecovery(planDir, packet, reason) {
  if (packet && packet.stage !== STOPPED) {
    await save(planDir, { ...packet, stage: STOPPED, stopped: { reason, at: new Date().toISOString(), previous_stage: packet.stage } });
  }
  return { action: 'stop', reason };
}

function criterionCommands(contract) {
  return new Map((contract?.criteria || []).map(criterion => [criterion.id, String(criterion.verification || '')]));
}

// A command as compared: surrounding and repeated whitespace is not a change.
function squash(command) {
  return String(command || '').trim().replace(/\s+/g, ' ');
}

function baselineCommands(packet) {
  return packet.contract && typeof packet.contract === 'object'
    ? Object.entries(packet.contract)
    : (packet.evidence || []).map(item => [item.id, String(item.command || '')]);
}

// The commands the recovery started from. DEV preserves the acceptance
// criteria: a green recheck of a criterion whose command changed (the slow
// suite swapped for `node --version`) or vanished proves nothing. A packet
// written before the snapshot existed falls back to its timed-out commands.
function contractDrift(contract, packet) {
  const live = criterionCommands(contract);
  return baselineCommands(packet)
    .filter(([id, command]) => !live.has(id) || squash(live.get(id)) !== squash(command))
    .map(([id]) => id);
}

// The timed-out criteria the recheck must pass: all of them, except one the
// owner removed from the contract and accepted (`--accept-contract`).
function timedOutStillCovered(packet) {
  const baseline = packet.contract && typeof packet.contract === 'object' ? packet.contract : null;
  return (packet.evidence || []).filter(item => !baseline || Object.hasOwn(baseline, item.id));
}

// A filtered harness:check also writes last-check-output.json and may be
// green, and so does one that kept what the changes did not touch. Check each kind against the contract, including judgment-only IDs
// in the verdict and the original timeouts in the executed checks.
function completeRecheck(contract, report, verdict, packet) {
  const checks = new Map((report.checks || []).map(check => [check.id, check]));
  const statics = new Set((report.static_checks || []).filter(check => check.ok).map(check => check.id));
  const passed = new Set(verdict.results.map(result => result.id));
  if (!verdict.ready_for_done_gate || verdict.results.some(result => !result.passed)) return false;
  if (!timedOutStillCovered(packet).every(item => checks.get(item.id)?.ok && passed.has(item.id))) return false;
  return contract.criteria.every(criterion => {
    if (!passed.has(criterion.id)) return false;
    if (isStaticCriterion(criterion) && !statics.has(criterion.id)) return false;
    if (!criterion.verification?.trim()) return true;
    const check = checks.get(criterion.id);
    return check?.ok && !check.timedOut && !check.unaffected && check.command === criterion.verification;
  });
}

function checkReportRefusal(report, packet, options, verdict, contract) {
  if (report?.slug !== packet.feature || report.checked_at !== options['checked-at']
      || !(Date.parse(report.checked_at) > Date.parse(packet.checked_at))
      || !(Date.parse(verdict.validation_at) >= Date.parse(report.checked_at))) return 'fresh_validation_required';
  if (verdict.overall_score !== 1) return null;
  if (!report.ok || !report.integrity?.ok) return 'failed_check';
  if (contractDrift(contract, packet).length > 0) return 'contract_changed';
  return completeRecheck(contract, report, verdict, packet) ? null : 'incomplete_recheck';
}

async function recheckRefusal({ targetDir, planDir, options, verdict, cb }) {
  const packet = await readJson(path.join(planDir, PACKET));
  if (!options.ticket || packet?.stage === STOPPED) return ticketlessRefusal({ targetDir, planDir, options, verdict, cb, packet });
  if (packet?.ticket !== options.ticket || packet.phase !== verdict.phase || packet.stage !== 'validator') return 'stale_recovery';
  if (packet.phase !== cb.progress.phase || packet.feature !== cb.progress.feature) return 'stale_recovery';
  if (packet.owner && packet.owner !== ownerKey(await readSessionFeature(targetDir))) return 'recovery_owner_mismatch';
  const report = await readJson(path.join(planDir, 'last-check-output.json'));
  return checkReportRefusal(report, packet, options, verdict, cb.contract);
}

// A duplicate FAIL may retry the original handoff. While the phase is in
// recovery a PASS must come from the independent validator; once the
// recovery ended there is nobody left to hand the ticket to, and a PASS from
// anyone is accepted on the complete fresh recheck alone — never without it.
async function ticketlessRefusal({ targetDir, planDir, options, verdict, cb, packet }) {
  if (!packet || packet.phase !== cb.progress.phase || verdict.overall_score !== 1) return null;
  if (!await recoveryEnded(targetDir, packet, cb, options)) return 'recovery_ticket_required';
  return checkReportRefusal(await readJson(path.join(planDir, 'last-check-output.json')), packet, options, verdict, cb.contract);
}

// Stopped on record, or its mode no longer lets it continue (step-by-step,
// an open circuit, an inactive feature) — the switch itself writes nothing.
async function recoveryEnded(targetDir, packet, cb, options) {
  if (packet.stage === STOPPED) return true;
  return endsRecovery(await blockedReason(targetDir, packet.feature, cb, { auto: packet.auto, step: options.step === true }, packet.phase));
}

// Native subagents can share the Play terminal while owning distinct chats.
function ownerKey(session, env = process.env) {
  const chat = resolveChatIdentity(env);
  if (session && !session.chat && chat) return session.sessionKey + '/chat:' + chat.key;
  return session?.sessionKey || null;
}

/**
 * Whether this chat's id differs between a parent and the subagents it
 * starts. A host that gives them ids of its own anywhere in the chain (Codex
 * run from a Claude Code chat) keeps the check: independence fails closed.
 */
function distinguishesSubagents(env = process.env) {
  const chat = resolveChatIdentity(env);
  return Boolean(chat && chat.hosts.some(host => SUBAGENT_OWN_ID_HOSTS.has(host)));
}

// A Stop hook's environment may lack the host's chat variable; the payload's
// session_id names the chat then, as hooks:recap reads it.
function hookChatEnv(source, payload, env = process.env) {
  const id = typeof payload?.session_id === 'string' ? payload.session_id.trim() : '';
  const names = TOOL_CAPS[source]?.chat_env || [];
  if (!id || names.length === 0 || names.some(name => String(env[name] || '').trim())) return env;
  return { ...env, [names[0]]: id };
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
  const env = hookChatEnv(source, payload);
  const session = await readSessionFeature(targetDir, env);
  if (!isFeatureSlug(session?.feature)) return null;
  const dir = path.join(targetDir, '.aioson', 'plans', session.feature);
  const file = path.join(dir, PACKET);
  if (!await readJson(file)) return null;
  return withRegistryLock(dir, async () => {
    const packet = await readJson(file);
    if (packet?.stage !== 'request_dev' || packet.transport !== 'invoke' || packet.reminded
        || packet.requested_by !== ownerKey(session, env) || packet.verdict_at !== verdict.validation_at) return null;
    packet.reminded = true;
    await save(dir, packet);
    return { decision: 'block', reason: packet.directive };
  }, { name: '.validation.lock' });
}

// The caller serializes verdict consumption and claims in the same plan.
async function recoverVerdict(input) {
  const { planDir, slug, options, verdict } = input;
  if (verdict.overall_score === 1) return clearOnPass(planDir, verdict);
  if (options.recover !== true) return null;
  if (!isFeatureSlug(slug)) return { action: 'stop', reason: 'invalid_feature' };
  const previous = await readJson(path.join(planDir, PACKET));
  return continueRecovery(input, previous?.phase === verdict.phase ? previous : null);
}

// The accepted PASS of the phase ends its recovery and removes the packet.
async function clearOnPass(planDir, verdict) {
  const file = path.join(planDir, PACKET);
  const current = await readJson(file);
  if (current?.phase === verdict.phase && Date.parse(verdict.validation_at) >= Date.parse(current.verdict_at)) await fs.rm(file, { force: true });
  return null;
}

async function continueRecovery({ targetDir, planDir, slug, cb, options, verdict }, current) {
  // The validator's recheck failed: the one recovery attempt is spent.
  if (current && [STOPPED, 'validator'].includes(current.stage)) return stopRecovery(planDir, current, 'recovery_already_attempted');
  const evidence = timeoutEvidence(await readJson(path.join(planDir, 'last-check-output.json')), verdict, slug, options['checked-at']);
  if (!evidence) return null;
  const blocked = await blockedReason(targetDir, slug, cb, options, verdict.phase);
  if (blocked) return endsRecovery(blocked) ? stopRecovery(planDir, current, blocked) : { action: 'stop', reason: blocked };
  if (!current) return startRecovery({ targetDir, planDir, slug, options, verdict, evidence, contract: cb.contract });
  return await retriesOwnRequest(targetDir, current, verdict) ? dispatch(targetDir, current) : { action: 'stop', reason: 'recovery_already_attempted' };
}

// The requesting chat repeating the same FAIL re-dispatches the DEV nobody claimed yet.
async function retriesOwnRequest(targetDir, current, verdict) {
  return current.verdict_at === verdict.validation_at && current.stage === 'request_dev'
    && current.requested_by === ownerKey(await readSessionFeature(targetDir));
}

async function startRecovery({ targetDir, planDir, slug, options, verdict, evidence, contract }) {
  const packet = { ticket: randomUUID(), feature: slug, phase: verdict.phase, verdict_at: verdict.validation_at, checked_at: options['checked-at'],
    stage: 'request_dev', evidence, contract: Object.fromEntries(criterionCommands(contract)), auto: options.auto === true,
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
  // Play starts every agent in a live session of its own, so its keys always
  // tell them apart. A host subagent (`invoke`) is told apart only where the
  // host gives it a chat id of its own.
  const sameChat = Boolean(owner) && (packet.transport !== 'invoke' || distinguishesSubagents());
  if (agent === 'dev' && sameChat && owner === packet.requested_by) return { ok: false, reason: 'independent_dev_required' };
  if (agent === 'validator' && sameChat && owner === packet.dev_session) {
    return { ok: false, reason: 'independent_validator_required' };
  }
  const binding = await bindSessionFeature(targetDir, packet.feature, { source: 'harness:recovery' });
  if (session && !binding.bound && !unbindableSlug(binding)) return { ok: false, reason: 'session_binding_failed' };
  packet.stage = agent;
  packet.owner = owner;
  if (agent === 'dev') packet.dev_session = packet.owner;
  await save(planDir, packet);
  return { ok: true, agent, feature: packet.feature, evidence: packet.evidence };
}

// The session binding follows the workflow's slug grammar, which has no `_`.
// A registry slug it cannot hold (`user_auth`) leaves the claimer's session
// where it was; the claim itself is the packet's owner, recorded either way.
function unbindableSlug(binding) {
  return binding.reason === 'invalid_feature';
}

const SLUG_HINT = '--slug=<feature> as features.md writes it: lowercase letters, digits, - and _ (one path segment)';

async function recoverValidation({ args, options = {}, logger }) {
  const targetDir = resolveTargetDir(args);
  const slug = options.slug;
  if (!isFeatureSlug(slug)) return { ok: false, reason: 'invalid_feature', hint: SLUG_HINT };
  const planDir = path.join(targetDir, '.aioson', 'plans', slug);
  if (!await readJson(path.join(planDir, PACKET))) return { ok: false, reason: 'no_recovery' };
  const result = await withRegistryLock(planDir, () => recoveryAction(targetDir, planDir, slug, options), { name: '.validation.lock' });
  if (!options.json && logger) logger.log(JSON.stringify(result, null, 2));
  return result;
}

async function loadBreaker(planDir) {
  const cb = createCircuitBreaker(path.join(planDir, 'harness-contract.json'), path.join(planDir, 'progress.json'));
  await cb.load();
  return cb;
}

async function recoveryAction(targetDir, planDir, slug, options) {
  const packet = await readJson(path.join(planDir, PACKET));
  if (options.release !== undefined || acceptsContract(options)) return releaseRecovery(targetDir, planDir, slug, packet, options);
  if (!packet || packet.feature !== slug || packet.ticket !== options.ticket) return { ok: false, reason: 'stale_recovery' };
  if (packet.stage === STOPPED) return { ok: false, reason: 'recovery_stopped', stopped: packet.stopped || null };
  const cb = await loadBreaker(planDir);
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
}

// `--accept-contract` is a switch; `--accept-contract=false` leaves it off.
function acceptsContract(options) {
  const value = options['accept-contract'];
  return value !== undefined && value !== false && String(value).trim().toLowerCase() !== 'false';
}

const RELEASE_HINT = '--release="<why this recovery will not finish>"';
const RELEASE_NEXT = 'Run the complete harness:check, then the Validator; its PASS is applied with --checked-at and needs no ticket.';

function contractChangedHint(slug) {
  return `The contract changed since the recovery started; the next PASS is refused as contract_changed until each command is restored, or until the owner accepts the new contract: aioson harness:recovery . --slug=${slug} --release="<reason>" --accept-contract`;
}

// The owner's decision that the contract itself had to change (the timed-out
// command was the defect): the recovery's baseline becomes today's commands,
// and the commands it replaces stay on record beside who decided it and why.
function acceptContract(packet, contract, drift) {
  const previous = Object.fromEntries(baselineCommands(packet).filter(([id]) => drift.includes(id)));
  return { contract: Object.fromEntries(criterionCommands(contract)), accepted: { criteria: drift, previous } };
}

function releaseEntry(options, by, accepted) {
  return { note: String(options.release).trim(), at: new Date().toISOString(), by, ...(accepted ? { contract_accepted: accepted } : {}) };
}

// Every release stays on record, newest last; `stopped` is the latest. A
// packet released before the history existed brings its one release along.
function releaseHistory(packet, entry) {
  const earlier = Array.isArray(packet.releases) ? packet.releases
    : packet.stopped?.reason === 'released' ? [{ note: packet.stopped.note, at: packet.stopped.at, by: packet.stopped.by }] : [];
  return [...earlier, entry];
}

function releaseResult(packet, entry, drift, slug) {
  const pending = entry.contract_accepted ? [] : drift;
  return { ok: true, released: packet.stopped, releases: packet.releases, phase: packet.phase, next: RELEASE_NEXT,
    ...(entry.contract_accepted ? { contract_accepted: entry.contract_accepted } : {}),
    ...(pending.length > 0 ? { contract_changed: pending, hint: contractChangedHint(slug) } : {}) };
}

// The way out of a recovery nobody will finish (its DEV chat closed, its
// claimer gone): `--release="<reason>"`, on record with who and when. The
// ticket is not needed — the next PASS for the phase still is the complete
// fresh recheck against the contract the recovery started from, or against
// the one the owner accepted with `--accept-contract`.
async function releaseRecovery(targetDir, planDir, slug, packet, options) {
  if (typeof options.release !== 'string' || !options.release.trim()) return { ok: false, reason: 'release_reason_required', hint: RELEASE_HINT };
  if (!packet || packet.feature !== slug) return { ok: false, reason: 'no_recovery' };
  const contract = (await loadBreaker(planDir)).contract;
  const drift = contractDrift(contract, packet);
  const change = acceptsContract(options) ? acceptContract(packet, contract, drift) : null;
  const by = ownerKey(await readSessionFeature(targetDir));
  const entry = releaseEntry(options, by, change && change.accepted);
  const stopped = { reason: 'released', note: entry.note, at: entry.at, by, previous_stage: packet.stopped?.previous_stage || packet.stage };
  const next = { ...packet, ...(change ? { contract: change.contract } : {}), stage: STOPPED, stopped, releases: releaseHistory(packet, entry) };
  await save(planDir, next);
  return releaseResult(next, entry, drift, slug);
}

module.exports = { recoverVerdict, recheckRefusal, recoverValidation, pendingValidatorHandoff };
