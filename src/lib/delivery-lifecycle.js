'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseFrontmatter } = require('../preflight-engine');
const { evaluateFollowups, featureText, VERDICT } = require('./delivery-followups');
const { closureAuthority, closureQuestion } = require('./closure-authority');

// A side file QA guidance reads may be hand-edited or cut short; the reading
// that failed is named in the guidance instead of stopping the activation.
async function settle(read) {
  try { return { value: await read() }; } catch (error) { return { error: error.message }; }
}

function cycleLine(cycle) {
  const value = cycle.value;
  if (cycle.error || !value || value.ok === false) {
    return `Remaining DEV corrections: unknown (${cycle.error || value?.reason || 'review cycle unreadable'}). Only send reproducible implementation defects.`;
  }
  return `Remaining DEV corrections: ${value.remaining_cycles}/${value.max_cycles}. Only send reproducible implementation defects.`;
}

// An unreadable closure policy is never an authorization.
function policyLine(authority) {
  if (authority.error) return `Closure policy unreadable (${authority.error}): minor followups and auto-close are NOT authorized until the owner repairs .aioson/closure-policy.json.`;
  const { auto_close: autoClose, source, ask, policy } = authority.value;
  const asked = ask ? ' After PASS the completion prints the question for the owner: ask it in the chat and run what they choose.' : '';
  return `Minor followups authorized: ${policy.enabled}. Auto-close authorized: ${autoClose} (${source}; suppressed by --step).${asked}`;
}

function checksLine(checks, slug) {
  const command = `aioson feature:closure . --feature=${slug} --checks --json`;
  if (checks.error) return `External checks could not be read (${checks.error}). Repair that file and run ${command} before any approval; never approve while it fails.`;
  if (!checks.value.length) return null;
  return `${checks.value.length} external check(s). Run ${command}. Account for each ID. Never send an unavailable environment to DEV.`;
}

// Checks set aside in any feature, to be tried again when their tool answers.
async function recheckLine(root) {
  const items = await settle(() => require('./external-waivers').openRechecks(root));
  if (items.error) return `Waived checks could not be read (${items.error}): no waiver counts until the file is repaired.`;
  if (!items.value.length) return null;
  return `${items.value.length} check(s) the owner asked to try again: ${items.value.slice(0, 5).map(item => item.feature + '/' + item.id).join(', ')}. Probe the tool once; if it answers, run the check and file it with aioson feature:closure . --retest=<feature>/<check> --result=pass|fail --evidence="...".`;
}

// The first review finishes its sweep, and its reading can be split between
// readers working at the same time.
function firstReviewLine(slug) {
  return `First review: finish the sweep before the verdict, one packet with every defect you confirmed. Run aioson qa:readers . --feature=${slug} --json: it says whether to split the reading between readers that work at the same time (.aioson/docs/qa/parallel-readers.md).`;
}

// The contract checks run while QA reads, instead of after it.
function checksLines(root, slug) {
  if (!fs.existsSync(path.join(root, '.aioson', 'plans', slug, 'harness-contract.json'))) return [];
  return [
    `Start the contract checks now and read while they run: aioson harness:check . --slug=${slug} --detach (--status follows them). Until they end, do not start the app or touch its test database.`,
    ...proofLines(root, slug)
  ];
}

// A green command proves what it drives, not what its description says.
function proofLines(root, slug) {
  const { runtimeProofs } = require('../harness/done-gate');
  let contract = null;
  try { contract = JSON.parse(fs.readFileSync(path.join(root, '.aioson', 'plans', slug, 'harness-contract.json'), 'utf8')); } catch { /* the contract gate names it */ }
  const proofs = runtimeProofs(contract);
  return proofs.length ? [`Read what ${proofs.join(', ')} really drive, and say it in the report, one line each: approval is refused without it. One that proves less than its description is a finding.`] : [];
}

// The review that starts now, for whoever opens QA by hand: a first audit, or
// round N of one, with what it has to replay. `corrected`: a correction is on
// record from before the rounds were kept.
async function qaReviewLines(root, slug, { corrected = false } = {}) {
  const { readRounds, isReReview, reReviewLines } = require('./qa-rounds');
  const record = await readRounds(root, slug);
  const replay = 'Replay previous findings first, then affected regressions and the production path. Do not restart the audit.';
  const opening = isReReview(record) ? reReviewLines(record) : [corrected ? replay : firstReviewLine(slug)];
  return [...opening, require('./missing-information').missingLine(root), ...checksLines(root, slug)];
}

async function qaGuidance(root, slug) {
  const checks = await settle(() => require('./external-checks').externalChecks(root, slug));
  const authority = await settle(() => closureAuthority(root, { slug }));
  const cycle = await settle(() => require('../commands/review-cycle').runReviewCycle({
    args: [root], options: { sub: 'status', feature: slug, source: 'qa', to: 'dev', json: true }, logger: { log() {} }
  }));
  const lines = [
    'Final QA decision — read .aioson/docs/delivery-followups.md before returning work to DEV.',
    cycleLine(cycle),
    policyLine(authority)
  ];
  lines.push(...await qaReviewLines(root, slug, { corrected: Boolean(cycle.value?.state?.cycle) }));
  lines.push(checksLine(checks, slug), await recheckLine(root));
  return lines.filter(Boolean).join('\n');
}

// Setting the delivery aside for the owner's checks approves nothing, so it
// needs no authority; only a measured round keeps its files where they are.
async function validationStatus(root, slug, report, authority) {
  const command = 'aioson workflow:next . --expect-feature=' + slug + ' --complete=qa';
  const fresh = authority.source !== 'measured_run' && await require('./external-checks').newHandoff(root, slug, report);
  return { verdict: 'awaiting_validation', auto_close: authority.auto_close,
    state: fresh ? 'validation_ready' : 'validation_resumed', command: fresh ? command : null };
}

const CLOSABLE = new Set(['ready_with_followups', 'ready_for_close_check']);

async function describeDelivery(root, slug, report, verdict, authority) {
  if (verdict === 'awaiting_validation') return validationStatus(root, slug, report, authority);
  const followups = verdict === VERDICT ? await evaluateFollowups(root, slug) : null;
  return { verdict, auto_close: authority.auto_close, close_authority: authority.source,
    state: verdict === VERDICT ? (followups.eligible ? 'ready_with_followups' : 'blocked_followups')
      : verdict === 'pass' ? 'ready_for_close_check' : verdict === 'fail' ? 'qa_failed' : 'qa_pending',
    reason: followups?.error || followups?.reason || (verdict === 'fail' ? `QA rejected delivery; inspect qa-report-${slug}.md before the next bounded correction` : null),
    command: ['pass', VERDICT].includes(verdict)
      ? `aioson feature:close . --feature=${slug} --verdict=${verdict.toUpperCase()}` : null };
}

async function deliveryStatus(root, slug, activation = {}) {
  if (!slug) return null;
  try {
    const report = await featureText(root, slug, 'qa-report');
    const verdict = String(parseFrontmatter(report).verdict || '').toLowerCase();
    const authority = await closureAuthority(root, { slug, ...activation });
    const delivery = await describeDelivery(root, slug, report, verdict, authority);
    const question = CLOSABLE.has(delivery.state) ? closureQuestion(authority.ask, slug, delivery.command) : null;
    return question ? { ...delivery, question } : delivery;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    return { state: 'blocked_followups', reason: error.message };
  }
}

async function closeAfterQa(root, { completedStage, featureSlug, nextAgent, auto = false, step = false }, logger) {
  if (completedStage !== 'qa' || !featureSlug || nextAgent) return null;
  const delivery = await deliveryStatus(root, featureSlug, { auto, step });
  if (!delivery) return null;
  if (!delivery.auto_close || !CLOSABLE.has(delivery.state)) return { attempted: false, ...delivery };
  // A normal PASS must meet the same comprehensive Gate D as conditional QA.
  const check = await require('../commands/gate-check').runGateCheck({ args: [root], options: { feature: featureSlug, gate: 'D', json: true }, logger });
  if (!check.ok) return { attempted: true, ok: false, reason: 'gate_d_blocked', missing: check.missing, command: delivery.command };
  const result = await require('../commands/feature-close').runFeatureClose({ args: [root],
    options: { feature: featureSlug, verdict: delivery.verdict, json: true }, logger });
  return { attempted: true, ...result, command: result.ok ? null : delivery.command };
}

/** The command that completes a QA stage whose verdict already lets it, or null. */
async function pendingQaCompletion(root, slug) {
  const delivery = await deliveryStatus(root, slug);
  if (!delivery || delivery.close_authority === 'measured_run') return null;
  if (!CLOSABLE.has(delivery.state) && !(delivery.state === 'validation_ready' && delivery.command)) return null;
  return { verdict: delivery.verdict, command: `aioson workflow:next . --complete=qa --expect-feature=${slug}` };
}

module.exports = { deliveryStatus, pendingQaCompletion, closeAfterQa, qaGuidance, qaReviewLines };
