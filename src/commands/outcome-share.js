'use strict';

/**
 * aioson outcome:share — the person's control over sharing outcomes with
 * aioson.com. Off until the person says yes.
 *
 *   aioson outcome:share [path]              status (state, install, outbox, last send)
 *   aioson outcome:share [path] --preview    the exact markdown the next send carries
 *   aioson outcome:share [path] --on         consent: this project's deliveries are queued and sent
 *   aioson outcome:share [path] --off        stop sharing (nothing more is sent; the queue is cleared)
 *   aioson outcome:share [path] --link       link this install to the account of `aioson auth login`
 *   aioson outcome:share [path] --forget     delete everything this install sent, then forget it here
 *   aioson outcome:share [path] --send       send the queue now (what the background sender runs)
 */

const crypto = require('node:crypto');
const { resolveTargetDir, resolveProjectRootOrSelf, isProjectRoot } = require('../lib/project-root');
const share = require('../lib/outcomes/share');
const { readRecords } = require('../lib/outcomes/ledger');
const { buildPayload } = require('../lib/outcomes/share-payload');
const { previewOutbox, linkInstall, forgetInstall } = require('../lib/outcomes/share-client');
const { queueRecord, sendWithLock, waitForSendLock, kickSender } = require('../lib/outcomes/share-flow');
const { projectLocale, aiosonVersion } = require('../lib/outcomes/record');

function projectOf(args) {
  const dir = resolveProjectRootOrSelf(resolveTargetDir(args));
  return isProjectRoot(dir) ? dir : null;
}

function status(home) {
  const s = share.readSharing(home);
  return {
    state: s.state,
    install: s.install_id ? `${s.install_id.slice(0, 8)}…` : null,
    linked: Boolean(s.linked_at),
    queued: share.readOutbox(home).length,
    last_sent_at: s.last_sent_at
  };
}

// The shape of one delivery, for a preview with nothing recorded yet (a
// desktop client asking before any project closed a delivery).
const EXAMPLE_RECORD = {
  feature: 'example', kind: 'feature', classification: 'SMALL', verdict: 'PASS', closed_at: new Date(0).toISOString(),
  aioson_version: null, catalog_version: 1, shape: 'single-dev', autopilot: false,
  practices: { visual_inputs: true, prototype_approved: true, prd_reviewed: true, phased_plan: true, browser_walkthrough: false },
  outcome: { first_pass: true, fail_cycles: 0, findings_critical: 0, findings_high: 0, findings_medium: 1, findings_low: 0, tokens: null, duration_hours: 12, gate_reds: 0 },
  feedback: { rating: 5, good: 'O protótipo antes do código acertou a tela de primeira', bad: '', answered_at: new Date(0).toISOString() }
};

/**
 * What would leave: the queue when sharing is on, else this project's
 * deliveries, else (`example: true`) one sample delivery showing the shape.
 */
function preview(targetDir, home, locale) {
  // A queue is sent in the language consented to; preview it in that language.
  const queued = previewOutbox({ home, aiosonVersion: aiosonVersion() });
  if (queued) return { markdown: queued.markdown, example: false };
  const { toDelivery } = require('../lib/outcomes/share-payload');
  const records = targetDir ? readRecords(targetDir) : [];
  const secret = share.readSharing(home).install_secret || crypto.randomBytes(32).toString('base64url');
  const deliveries = records.length > 0
    ? records.map((r) => toDelivery(r, share.deliveryId(secret, targetDir, r.feature)))
    : [toDelivery({ ...EXAMPLE_RECORD, closed_at: new Date().toISOString(), aioson_version: aiosonVersion() }, '0'.repeat(24))];
  return { markdown: buildPayload(deliveries, { aiosonVersion: aiosonVersion(), locale }).markdown, example: records.length === 0 };
}

function turnOn(targetDir, home, locale) {
  const records = targetDir ? readRecords(targetDir) : [];
  share.setSharing({ choice: 'on', home, records: records.length, locale });
  let queued = 0;
  for (const record of records) if (queueRecord(targetDir, record, { home })) queued += 1;
  const sender = kickSender({ targetDir, home });
  return { queued, sender: sender.started ? 'started' : sender.reason };
}

async function sendNow(home) {
  return sendWithLock({ home, aiosonVersion: aiosonVersion() });
}

/** Waits for a running send, then deletes on the server: no send lands after the deletion. */
async function forgetNow(home) {
  const release = await waitForSendLock(home);
  try {
    return await forgetInstall({ home });
  } finally {
    if (release) release();
  }
}

async function linkNow(home) {
  const { readConfig, resolveSite } = require('./config');
  const site = resolveSite(await readConfig(), {}, null);
  if (!site.token) return { linked: false, reason: 'not_logged_in', line: 'outcomes: log in first with aioson auth login' };
  return linkInstall({ baseUrl: site.baseUrl, token: site.token, home });
}

function report(logger, options, result, line) {
  if (!options.json && logger) logger.log(line);
  return result;
}

async function runOutcomeShare({ args = [], options = {}, logger = console, home } = {}) {
  const targetDir = projectOf(args);
  try {
    if (options.preview === true) {
      const locale = typeof options.locale === 'string' ? options.locale : (targetDir ? projectLocale(targetDir) : 'pt-BR');
      const shown = preview(targetDir, home, locale);
      return report(logger, options, { ok: true, ...shown }, shown.example ? `(example — nothing recorded here yet)\n\n${shown.markdown}` : shown.markdown);
    }
    if (options.on === true) {
      const locale = typeof options.locale === 'string' ? options.locale : (targetDir ? projectLocale(targetDir) : 'pt-BR');
      const on = turnOn(targetDir, home, locale);
      return report(logger, options, { ok: true, ...on, status: status(home) }, `outcome:share — on · ${on.queued} delivery(ies) queued · see exactly what goes with --preview · turn off with --off`);
    }
    if (options.off === true) {
      share.setSharing({ choice: 'off', home });
      share.clearOutbox(home);
      return report(logger, options, { ok: true, status: status(home) }, 'outcome:share — off · nothing more is sent (delete what was sent with --forget)');
    }
    if (options.send === true) {
      const sent = await sendNow(home);
      const setAside = sent.dropped ? ` · ${sent.dropped} set aside (could not be sent)` : '';
      return report(logger, options, { ok: true, ...sent, exitCode: 0 }, `outcome:share — ${sent.sent} sent in ${sent.batches || 0} batch(es) (${sent.reason})${setAside}`);
    }
    if (options.link === true) {
      const linked = await linkNow(home);
      return report(logger, options, { ok: true, ...linked, exitCode: 0 }, linked.line || `outcome:share — link: ${linked.reason}`);
    }
    if (options.forget === true) {
      const forgot = await forgetNow(home);
      const ok = forgot.reason === 'deleted' || forgot.reason === 'nothing_on_server' || forgot.reason === 'no_install';
      return report(logger, options, { ok, ...forgot, ...(ok ? {} : { exitCode: 1 }) }, ok
        ? `outcome:share — forgotten (${forgot.reason}); this machine no longer shares`
        : `outcome:share — could not delete on the server (${forgot.reason}); nothing was forgotten here, try again`);
    }
    const s = status(home);
    return report(logger, options, { ok: true, status: s }, `outcome:share — ${s.state}${s.install ? ` · install ${s.install}${s.linked ? ' (linked to your account)' : ''}` : ''} · ${s.queued} queued${s.last_sent_at ? ` · last sent ${s.last_sent_at}` : ''}`);
  } catch (error) {
    return report(logger, options, { ok: false, exitCode: 1, error: String((error && error.message) || error) }, `outcome:share — ${(error && error.message) || error}`);
  }
}

module.exports = { runOutcomeShare };
