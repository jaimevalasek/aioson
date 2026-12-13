'use strict';

const { parseFrontmatter } = require('../preflight-engine');
const { readPolicy, evaluateFollowups, featureText, VERDICT } = require('./delivery-followups');

async function qaGuidance(root, slug) {
  const checks = await require('./external-checks').externalChecks(root, slug);
  const policy = await readPolicy(root);
  const cycle = await require('../commands/review-cycle').runReviewCycle({
    args: [root], options: { sub: 'status', feature: slug, source: 'qa', to: 'dev', json: true }, logger: { log() {} }
  });
  const lines = [
    'Final QA decision — read .aioson/docs/delivery-followups.md before returning work to DEV.',
    `Remaining DEV corrections: ${cycle.remaining_cycles}/${cycle.max_cycles}. Only send reproducible implementation defects.`,
    `Minor followups authorized: ${policy.enabled}. Auto-close authorized: ${policy.enabled && policy.auto_close} (suppressed by --step).`
  ];
  if (cycle.state?.cycle) lines.push('Replay previous findings first, then affected regressions and the production path. Do not restart the audit.');
  if (checks.length) lines.push(`${checks.length} external check(s). Run aioson feature:closure . --feature=${slug} --checks --json. Account for each ID. Never send an unavailable environment to DEV.`);
  return lines.join('\n');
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

module.exports = { deliveryStatus, closeAfterQa, qaGuidance };
