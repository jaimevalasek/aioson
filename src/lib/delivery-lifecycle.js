'use strict';

const { parseFrontmatter } = require('../preflight-engine');
const { readPolicy, evaluateFollowups, featureText, VERDICT } = require('./delivery-followups');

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
function policyLine(policy) {
  if (policy.error) return `Closure policy unreadable (${policy.error}): minor followups and auto-close are NOT authorized until the owner repairs .aioson/closure-policy.json.`;
  return `Minor followups authorized: ${policy.value.enabled}. Auto-close authorized: ${policy.value.enabled && policy.value.auto_close} (suppressed by --step).`;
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

// The review that starts now, for whoever opens QA by hand: a first audit, or
// round N of one, with what it has to replay.
async function qaReviewLines(root, slug) {
  const { readRounds, reReviewLines } = require('./qa-rounds');
  return reReviewLines(await readRounds(root, slug));
}

async function qaGuidance(root, slug) {
  const checks = await settle(() => require('./external-checks').externalChecks(root, slug));
  const policy = await settle(() => readPolicy(root));
  const cycle = await settle(() => require('../commands/review-cycle').runReviewCycle({
    args: [root], options: { sub: 'status', feature: slug, source: 'qa', to: 'dev', json: true }, logger: { log() {} }
  }));
  const lines = [
    'Final QA decision — read .aioson/docs/delivery-followups.md before returning work to DEV.',
    cycleLine(cycle),
    policyLine(policy)
  ];
  const review = await qaReviewLines(root, slug);
  if (review.length) lines.push(...review);
  else if (cycle.value?.state?.cycle) lines.push('Replay previous findings first, then affected regressions and the production path. Do not restart the audit.');
  lines.push(checksLine(checks, slug), await recheckLine(root));
  return lines.filter(Boolean).join('\n');
}

async function validationStatus(root, slug, report, policy) {
  const command = 'aioson workflow:next . --expect-feature=' + slug + ' --complete=qa';
  const fresh = await require('./external-checks').newHandoff(root, slug, report);
  return { verdict: 'awaiting_validation', auto_close: policy.enabled && policy.auto_close,
    state: fresh ? 'validation_ready' : 'validation_resumed', command: fresh ? command : null };
}

async function describeDelivery(root, slug, report, verdict, policy) {
  if (verdict === 'awaiting_validation') return validationStatus(root, slug, report, policy);
  const followups = verdict === VERDICT ? await evaluateFollowups(root, slug) : null;
  return { verdict, auto_close: policy.enabled && policy.auto_close,
    state: verdict === VERDICT ? (followups.eligible ? 'ready_with_followups' : 'blocked_followups')
      : verdict === 'pass' ? 'ready_for_close_check' : verdict === 'fail' ? 'qa_failed' : 'qa_pending',
    reason: followups?.error || followups?.reason || (verdict === 'fail' ? `QA rejected delivery; inspect qa-report-${slug}.md before the next bounded correction` : null),
    command: ['pass', VERDICT].includes(verdict)
      ? `aioson feature:close . --feature=${slug} --verdict=${verdict.toUpperCase()}` : null };
}

async function deliveryStatus(root, slug) {
  if (!slug) return null;
  try {
    const report = await featureText(root, slug, 'qa-report');
    const verdict = String(parseFrontmatter(report).verdict || '').toLowerCase();
    const policy = await readPolicy(root);
    return await describeDelivery(root, slug, report, verdict, policy);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    return { state: 'blocked_followups', reason: error.message };
  }
}

async function closeAfterQa(root, { completedStage, featureSlug, nextAgent, step = false }, logger) {
  if (completedStage !== 'qa' || !featureSlug || nextAgent || step) return null;
  const delivery = await deliveryStatus(root, featureSlug);
  if (!delivery?.auto_close) return delivery ? { attempted: false, ...delivery } : null;
  if (!['ready_with_followups', 'ready_for_close_check'].includes(delivery.state)) return { attempted: false, ...delivery };
  // A normal PASS must meet the same comprehensive Gate D as conditional QA.
  const check = await require('../commands/gate-check').runGateCheck({ args: [root], options: { feature: featureSlug, gate: 'D', json: true }, logger });
  if (!check.ok) return { attempted: true, ok: false, reason: 'gate_d_blocked', missing: check.missing, command: delivery.command };
  const result = await require('../commands/feature-close').runFeatureClose({ args: [root],
    options: { feature: featureSlug, verdict: delivery.verdict, json: true }, logger });
  return { attempted: true, ...result, command: result.ok ? null : delivery.command };
}

module.exports = { deliveryStatus, closeAfterQa, qaGuidance, qaReviewLines };
