'use strict';

// A check nobody can run here (a revoked login, a machine nobody has, an
// account that costs money) held the delivery open for good: the only way out
// was to take the promise out of the PRD, which sent the feature through
// Product, Sheldon and Planner again. The owner may now set such a check
// aside, either for good (`skip`) or to be tried again later (`recheck`). A
// waiver never says the check passed, and a check that ran and FAILED is a
// defect, not a waiver.
const { externalChecks, reportedChecks } = require('./external-checks');
const { WAIVERS_PATH, readWaivers } = require('./external-waivers');
const { safeWrite } = require('./delivery-followups');
const { withWorkflowLock } = require('./workflow-binding');
const { addObservation } = require('./observations');

const MODES = new Set(['skip', 'recheck']);

function writeWaivers(root, items) {
  return safeWrite(root, WAIVERS_PATH, JSON.stringify({ schema_version: 1, items }, null, 2) + '\n');
}

function requested(value) {
  return [...new Set(String(value || '').split(',').map(id => id.trim()).filter(Boolean))];
}

function ownerWords(options, name) {
  const text = typeof options[name] === 'string' ? options[name].trim() : '';
  if (!text) throw new Error(`--${name}=<text> is required: a waiver is the owner's decision, in the owner's words`);
  return text;
}

function selectChecks(open, asked) {
  const ids = asked.includes('all') ? open.map(check => check.id) : asked;
  const known = new Map(open.map(check => [check.id, check]));
  const unknown = ids.filter(id => !known.has(id));
  if (!ids.length || unknown.length) {
    throw new Error(`No open external check ${unknown.length ? 'named ' + unknown.join(', ') : 'to waive'}. Open: ${[...known.keys()].join(', ') || 'none'}`);
  }
  return ids.map(id => known.get(id));
}

/** Sets open checks aside on the owner's word. */
async function waiveChecks(root, slug, options, { now = Date.now() } = {}) {
  const mode = String(options.as || '');
  if (!MODES.has(mode)) throw new Error('--as=skip (never again) or --as=recheck (try again in a later feature)');
  const by = ownerWords(options, 'by');
  const reason = ownerWords(options, 'reason');
  return withWorkflowLock(root, async () => {
    const open = await externalChecks(root, slug);
    const { failed, criteria } = await reportedChecks(root, slug, open);
    const chosen = selectChecks(open, requested(options.waive)).map(check => ({ ...check, ac: check.ac || criteria.get(check.id) }));
    const defects = chosen.filter(check => failed.has(check.id)).map(check => check.id);
    if (defects.length) throw new Error(`QA ran and FAILED ${defects.join(', ')}: that is a defect to correct or accept as a followup, not a check to skip`);
    // Without its criterion the waiver would release nothing, and say it did.
    const loose = chosen.filter(check => !check.ac).map(check => check.id);
    if (loose.length) throw new Error(`${loose.join(', ')} name(s) no acceptance criterion, so setting it aside would release none. Give each a row in External checks of the QA report with its AC, and repeat the command`);
    const at = new Date(now).toISOString();
    const waived = chosen.map(({ id, ac, reason: why, steps, expected, requires }) => ({
      feature: slug, id, ac: ac || null, mode, reason, by, at, requires: requires || [], check: { reason: why, steps, expected }
    }));
    await writeWaivers(root, [...await readWaivers(root), ...waived]);
    return { waived, remaining: (await externalChecks(root, slug)).map(check => check.id) };
  });
}

/** Puts waived checks back among the ones the delivery owes. */
async function restoreChecks(root, slug, value) {
  return withWorkflowLock(root, async () => {
    const items = await readWaivers(root);
    const ids = requested(value);
    const back = items.filter(item => item.feature === slug && ids.includes(item.id)).map(item => item.id);
    if (!ids.length || back.length !== ids.length) throw new Error('No waived check named ' + (ids.filter(id => !back.includes(id)).join(', ') || '(none given)'));
    await writeWaivers(root, items.filter(item => !(item.feature === slug && ids.includes(item.id))));
    return { restored: back };
  });
}

function retestTarget(items, value) {
  const [feature, id] = String(value || '').split('/');
  const item = items.find(entry => entry.feature === feature && entry.id === id && entry.mode === 'recheck' && !entry.settled);
  if (!item) throw new Error('--retest=<feature>/<check> names a check waiting to be tried again. Waiting: '
    + (items.filter(entry => entry.mode === 'recheck' && !entry.settled).map(entry => entry.feature + '/' + entry.id).join(', ') || 'none'));
  return item;
}

/** Files the result of a check tried again; a failure becomes a defect. */
async function settleRecheck(root, options, { now = Date.now() } = {}) {
  const result = String(options.result || '').toLowerCase();
  if (!['pass', 'fail'].includes(result)) throw new Error('--result=pass or --result=fail');
  const evidence = ownerWords(options, 'evidence');
  const item = await withWorkflowLock(root, async () => {
    const items = await readWaivers(root);
    const target = retestTarget(items, options.retest);
    target.settled = { result, evidence, at: new Date(now).toISOString() };
    await writeWaivers(root, items);
    return target;
  });
  if (result === 'pass') return { settled: item };
  const { item: observation } = await addObservation(root, {
    kind: 'defect', summary: `Check ${item.id} (${item.ac || 'no AC'}), set aside in ${item.feature}, was tried again and fails`,
    detail: `${evidence} Expected: ${item.check.expected || 'see the check'}`, agent: 'qa'
  });
  return { settled: item, observation: observation.id, next: `${item.feature} owes ${item.id} again: while that delivery is open, it does not close until the check passes. The failure is a defect to correct, not a check to set aside.` };
}

module.exports = { waiveChecks, restoreChecks, settleRecheck };
