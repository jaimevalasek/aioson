'use strict';

/**
 * The two points where a delivery's close touches the outcome records:
 *
 *   captureAtClose   right after the close gates, before the workflow state,
 *                    the features.md row and the feature folder change —
 *                    the practices and results are read while they exist.
 *   finishAtClose    at the end of the close: the report is regenerated and,
 *                    for an accepted delivery, the review screen may open
 *                    (feedback.js decides; invite.js launches it detached).
 *
 * Both are best-effort and return a line for the close summary; neither can
 * fail a close.
 */

const path = require('node:path');
const { recordOutcome, refreshReport, projectLocale } = require('./record');
const { closeInsightLine } = require('./insights');
const { maybeInviteAfterClose } = require('./invite');
const { queueRecord, kickSender } = require('./share-flow');

function rel(targetDir, file) {
  return path.relative(targetDir, file).replace(/\\/g, '/');
}

async function captureAtClose({ targetDir, slug, kind = 'feature', verdict, integrity = null, forceBypass = null }) {
  const result = await recordOutcome(targetDir, slug, { kind, verdict, integrity, forceBypass });
  if (!result.ok) return { ok: false, line: `outcome: not recorded (${result.reason}: ${result.error})` };
  // Sharing on (the person said yes): the delivery joins the outbox.
  let queued;
  try { queued = queueRecord(targetDir, result.record); } catch { queued = false; }
  return {
    ok: true,
    file: rel(targetDir, result.file),
    detected: result.detected,
    queued,
    line: `outcome: ${rel(targetDir, result.file)} — ${result.detected} practice(s) detected, measured without a model${queued ? '; queued for aioson.com (sharing is on)' : ''}`
  };
}

const REASON_LINES = {
  due: 'feedback: review screen opened in the browser (once a day at most; skip, snooze or turn off there)',
  snoozed: 'feedback: not asked — snoozed until {until}',
  off: 'feedback: not asked — turned off (aioson outcome:feedback --on turns it back on)',
  recent: 'feedback: not asked — already asked today; review it any time with aioson outcome:feedback',
  answered: 'feedback: already answered for this delivery',
  skipped: 'feedback: skipped for this delivery'
};

async function finishAtClose({ targetDir, slug, accepted, options = {} }) {
  // What the records show, in the summary the agent relays: one line, only
  // with strong evidence (the person never has to open REPORT.md).
  let insight = null;
  try {
    const report = refreshReport(targetDir);
    insight = closeInsightLine(report.analysis, projectLocale(targetDir));
  } catch { /* the report is a view */ }
  const invitation = accepted
    ? await maybeInviteAfterClose({ targetDir, slug, options })
    : { invited: false, reason: 'not_accepted' };
  // An open screen sends when it closes (with the person's answer); otherwise
  // the outbox goes now, in a detached process.
  if (!invitation.invited) kickSender({ targetDir });
  const template = invitation.invited ? REASON_LINES.due : REASON_LINES[invitation.reason];
  const line = template ? template.replace('{until}', String(invitation.until || '').slice(0, 10)) : null;
  return { ...invitation, line, insight };
}

module.exports = { captureAtClose, finishAtClose };
