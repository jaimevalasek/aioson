'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { resolveTargetDir } = require('../lib/project-root');
const { parseFrontmatter } = require('../preflight-engine');
const { readProjectFile } = require('../lib/plan-document');
const { POLICY_PATH, readPolicy, safeWrite, prepareFollowups, evaluateFollowups } = require('../lib/delivery-followups');
const { waiversOf, openRechecks } = require('../lib/external-waivers');
const { waiveChecks, restoreChecks, settleRecheck } = require('../lib/external-decisions');
const { toolReadiness } = require('../lib/tool-readiness');

async function listFollowups(root) {
  const directory = '.aioson/context/simple-plans';
  let entries;
  try { entries = await fs.readdir(path.join(root, directory)); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const plans = [];
  for (const entry of entries.sort()) {
    if (!entry.endsWith('.md')) continue;
    const file = `${directory}/${entry}`;
    const meta = parseFrontmatter(await readProjectFile(root, file));
    if (meta.source_feature && meta.source_finding) plans.push({ file, feature: meta.source_feature, finding: meta.source_finding, status: meta.status || 'pending' });
  }
  return plans;
}

// Checks the owner asked to try again, of any feature, with whether the tool
// each one waits for is known to answer now.
async function describeRechecks(root) {
  const items = await openRechecks(root);
  const tools = new Map((await toolReadiness(items.flatMap(item => item.requires || []))).map(entry => [entry.tool, entry]));
  return items.map(({ feature, id, ac, reason, requires = [], check }) => ({
    retest: feature + '/' + id, ac, reason, requires: requires.map(tool => tools.get(tool)), steps: check?.steps, expected: check?.expected
  }));
}

/** What this delivery owes, what the owner set aside, and the round under way. */
async function describeChecks(root, slug, replaced = []) {
  const { externalChecks } = require('../lib/external-checks');
  const checks = await externalChecks(root, slug);
  const waived = [...(await waiversOf(root, slug)).values()].map(({ id, ac, mode, reason, by }) => ({ id, ac, mode, reason, by }));
  const rechecks = await describeRechecks(root);
  const tools = await toolReadiness(checks.flatMap(check => check.requires || []));
  const review = await require('../lib/delivery-lifecycle').qaReviewLines(root, slug);
  return {
    ok: true, feature: slug, checks,
    ...(replaced.length ? { replaced_checks: replaced } : {}),
    ...(waived.length ? { waived } : {}),
    ...(tools.length ? { tools } : {}),
    ...(rechecks.length ? { rechecks } : {}),
    ...(review.length ? { review } : {}),
    policy: await readPolicy(root)
  };
}

const WAIVED_NEXT = {
  open: 'The other checks still hold the delivery: run them, or ask the owner about them too.',
  none: 'No external check is open. QA keeps each waived AC row as WAIVED (never PASS) with the owner\'s reason, sets the verdict and completes the stage.'
};

// The owner's decisions about checks nobody can run here. Null when the call
// asks for none of them.
async function decideChecks(root, slug, options) {
  if (options.retest !== undefined) return { ok: true, ...await settleRecheck(root, options) };
  if (options.waive === undefined && options.unwaive === undefined) return null;
  if (!slug) throw new Error('--feature=<slug> names the delivery that owes the check');
  if (options.unwaive !== undefined) return { ok: true, feature: slug, ...await restoreChecks(root, slug, options.unwaive) };
  const result = await waiveChecks(root, slug, options);
  const parked = (await require('../lib/qa-handoff').awaitingValidation(root)).find(item => item.feature === slug);
  return {
    ok: true, feature: slug, ...result, next: result.remaining.length ? WAIVED_NEXT.open : WAIVED_NEXT.none,
    ...(parked && !result.remaining.length ? { resume: parked.resume } : {})
  };
}

async function inspectClosure(root, options) {
  const slug = String(options.feature || options.slug || '');
  const decided = await decideChecks(root, slug, options);
  if (decided) return decided;
  if (!slug) return { ok: true, policy: await readPolicy(root) };
  if (options.checks || options.defer !== undefined) {
    const { replaced } = options.defer === undefined ? {} : await require('../lib/qa-handoff').deferChecks(root, slug, options.defer);
    return describeChecks(root, slug, replaced);
  }
  if (options.prepare) {
    const input = JSON.parse(await readProjectFile(root, String(options.prepare)));
    const evaluation = await prepareFollowups(root, slug, input);
    return { ...evaluation, ok: evaluation.eligible };
  }
  return { ok: true, ...await evaluateFollowups(root, slug) };
}

const AUTO_CLOSE = { on: true, off: false };

// The owner's standing choices. `--auto-close=on|off` records only who closes
// after QA and keeps the rest: it never authorizes minor followups.
async function recordPolicy(root, options) {
  if (options.enable && options.disable) throw new Error('Choose enable or disable');
  if (!options.by || !String(options.by).trim()) throw new Error('--by=<owner> records the policy authorization');
  const choice = options['auto-close'];
  let choices = { enabled: options.enable === true, auto_close: options.enable === true && options.auto === true, allow_secondary_ac_deferral: options['allow-secondary'] === true };
  if (choice !== undefined) {
    if (options.enable || options.disable) throw new Error('--auto-close=on|off is its own choice; use --enable --auto to authorize followups too');
    if (!Object.hasOwn(AUTO_CLOSE, choice)) throw new Error('Use --auto-close=on or --auto-close=off');
    const { enabled, allow_secondary_ac_deferral } = await readPolicy(root);
    choices = { enabled, auto_close: AUTO_CLOSE[choice], allow_secondary_ac_deferral };
  }
  const policy = { schema_version: 1, ...choices, authorized_by: String(options.by).trim(), authorized_at: new Date().toISOString() };
  await safeWrite(root, POLICY_PATH, JSON.stringify(policy, null, 2) + '\n');
  return { ok: true, policy, policy_path: POLICY_PATH };
}

function printOutstanding(logger, { plans, awaiting_validation: waiting, rechecks }) {
  for (const plan of plans) logger.log(`${plan.status} | ${plan.feature} | ${plan.file}`);
  for (const item of waiting) logger.log(`awaiting_validation | ${item.feature} | ${item.report} | ${item.resume}`);
  for (const item of rechecks) logger.log(`recheck | ${item.retest} | ${item.requires.map(tool => tool.tool + ' ' + tool.state).join(', ') || 'no tool named'} | ${item.expected || ''}`);
}

async function runFeatureClosure({ args = [], options = {}, logger = console }) {
  const root = resolveTargetDir(args);
  try {
    let result;
    if (options.enable === true || options.disable === true || options['auto-close'] !== undefined) {
      result = await recordPolicy(root, options);
    } else if (options.list) {
      const plans = await listFollowups(root);
      result = { ok: true, awaiting_validation: await require('../lib/qa-handoff').awaitingValidation(root), rechecks: await describeRechecks(root), plans: options['include-resolved'] ? plans : plans.filter(plan => !['done', 'dismissed'].includes(plan.status)) };
    } else {
      result = await inspectClosure(root, options);
    }
    if (options.json) logger.log(JSON.stringify(result, null, 2));
    else if (result.plans) printOutstanding(logger, result);
    else logger.log(JSON.stringify(result, null, 2));
    return result;
  } catch (error) {
    const result = { ok: false, reason: 'feature_closure_failed', error: error.message };
    logger.log(options.json ? JSON.stringify(result) : error.message);
    return result;
  }
}

module.exports = { runFeatureClosure, listFollowups };
