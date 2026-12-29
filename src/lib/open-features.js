'use strict';

/**
 * The features already open when a new one is registered.
 *
 * Opening a feature said nothing about the ones before it, and the warnings
 * that exist (doctor, update, @neo) sit outside the chain: measured on
 * consumer projects, about one open row in five was work under way. This is the
 * one moment every tracked feature goes through, so the answer names each
 * other open feature, where it stands and the command for each choice.
 *
 * There is no limit on open features and nothing here blocks: an owner may
 * keep several on purpose. A feature another session is on is named, never
 * offered.
 */

const { triageFeatures } = require('./feature-lifecycle');
const { otherActiveFronts, describeFront } = require('./open-fronts');

const IN_PROGRESS = new Set(['in_progress', 'qa_failed', 'qa_blocked']);
const LINES_SHOWN = 6;

const idle = (days) => (days ? `, ${days} day(s) without activity` : '');

// Where the row stands, in words, and the finding's own commands that settle it.
const STANDS = {
  ready_to_close: (item) => (item.changed_after_qa
    ? { state: 'approved_then_changed', says: 'QA approved it and the plan changed afterwards: @qa verifies again before closing' }
    : { state: 'approved', says: `QA approved it and it was never closed${idle(item.idle_days)}` }),
  awaiting_not_parked: () => ({ state: 'awaiting_owner', says: 'QA finished and waits for tests only the owner can do' }),
  stale_open: (item) => ({ state: 'quiet', says: `no activity for ${item.idle_days} day(s)` })
};

function triageCommand(action, feature) {
  return `aioson feature:triage . --${action}=${feature.slug}${feature.active && action !== 'close' ? ' --include-active' : ''}`;
}

function choicesFor(state, feature, finding) {
  if (state === 'approved') return { close: triageCommand('close', feature) };
  if (state === 'awaiting_owner') return { set_aside: finding.commands[0] };
  if (state === 'approved_then_changed') return {};
  const pause = { pause: triageCommand('pause', feature) };
  return state === 'quiet' ? { ...pause, abandon: triageCommand('abandon', feature) } : pause;
}

function describeOpen(feature, front) {
  const base = { slug: feature.slug, status: feature.status, last_activity: feature.last_activity };
  if (front) return { ...base, state: 'in_use', says: `${describeFront(front)} is on it: leave it alone`, choices: {} };
  const finding = feature.findings.find((item) => STANDS[item.kind]);
  if (!finding) return { ...base, state: 'in_progress', says: 'work under way', choices: choicesFor('in_progress', feature) };
  const { state, says } = STANDS[finding.kind](finding);
  return { ...base, state, says, choices: choicesFor(state, feature, finding) };
}

/** Every other feature in progress, settled ones first. Best-effort: [] when the tree cannot be read. */
async function otherOpenFeatures(targetDir, slug, { env = process.env } = {}) {
  try {
    const triage = await triageFeatures(targetDir);
    if (!triage.ok) return [];
    const open = triage.features.filter((feature) => IN_PROGRESS.has(feature.status) && feature.slug !== slug);
    if (open.length === 0) return [];
    const fronts = await otherActiveFronts(targetDir, { env }).catch(() => []);
    const order = ['approved', 'awaiting_owner', 'approved_then_changed', 'quiet', 'in_progress', 'in_use'];
    return open
      .map((feature) => describeOpen(feature, fronts.find((front) => front.feature === feature.slug)))
      .sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state));
  } catch {
    return [];
  }
}

function openFeatureLines(items) {
  if (items.length === 0) return [];
  const lines = [`${items.length} other feature(s) still open:`];
  for (const item of items.slice(0, LINES_SHOWN)) {
    lines.push(`  - ${item.slug}: ${item.says}`);
    for (const [choice, command] of Object.entries(item.choices)) lines.push(`      ${choice.replace('_', ' ')}: ${command}`);
  }
  if (items.length > LINES_SHOWN) lines.push(`  … and ${items.length - LINES_SHOWN} more: aioson feature:triage .`);
  lines.push('Tell the owner in the chat, one line each and in their language, offering to close, pause or keep. Run only what they choose; no answer means keep. Several open features are fine: do not stop the work to wait.');
  return lines;
}

module.exports = { otherOpenFeatures, openFeatureLines };
