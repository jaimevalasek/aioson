'use strict';

/**
 * aioson outcome:share — the person's control over sharing outcomes with
 * aioson.com. Off until the person says yes.
 *
 *   aioson outcome:share [path]              status (state, site, install, outbox, last send)
 *   aioson outcome:share [path] --preview    what would leave: the queue when there is one, else
 *                                            this project's deliveries, else an example of the shape
 *   aioson outcome:share [path] --on [--locale=pt-BR|en] [--base-url=<site>]
 *                                            consent to aioson.com (or the site named): this
 *                                            project's deliveries are queued and sent; outside a
 *                                            project nothing of the past goes, only the next deliveries
 *   aioson outcome:share [path] --off        stop sharing (nothing more is sent; the queue is cleared)
 *   aioson outcome:share [path] --link       link this install to the account of `aioson auth:login`
 *   aioson outcome:share [path] --forget     delete everything this install sent, then forget it here
 *   aioson outcome:share [path] --send       send the queue now (what the background sender runs)
 *
 * Every JSON answer carries `label`: the sentence a desktop client shows
 * next to the preview or the switch, in the language asked — the client
 * never writes its own claim about what is sent.
 */

const crypto = require('node:crypto');
const os = require('node:os');
const { resolveTargetDir, resolveProjectRootOrSelf, isProjectRoot } = require('../lib/project-root');
const share = require('../lib/outcomes/share');
const { readRecords } = require('../lib/outcomes/ledger');
const { buildPayload, toDelivery } = require('../lib/outcomes/share-payload');
const { previewOutbox, linkInstall, forgetInstall, siteToken } = require('../lib/outcomes/share-client');
const { queueRecord, sendWithLock, waitForSendLock, kickSender } = require('../lib/outcomes/share-flow');
const { projectLocale, projectNames, aiosonVersion } = require('../lib/outcomes/record');

function projectOf(args) {
  const dir = resolveProjectRootOrSelf(resolveTargetDir(args));
  return isProjectRoot(dir) ? dir : null;
}

function status(home) {
  const s = share.readSharing(home);
  return {
    state: s.state,
    site: s.state === 'on' ? s.site : null,
    install: s.install_id ? `${s.install_id.slice(0, 8)}…` : null,
    linked: Boolean(s.linked_at),
    queued: share.readOutbox(home).length,
    last_sent_at: s.last_sent_at
  };
}

const LABELS = {
  'pt-BR': {
    queue: (n) => `O próximo envio, exatamente como vai sair (${n} entrega(s) na fila).`,
    project: (n) => `As ${n} entrega(s) deste projeto, exatamente como seriam enviadas. Depois do sim, as próximas entregas de qualquer projeto aioson desta máquina vão também.`,
    project_empty: 'Exemplo do formato: este projeto ainda não tem entrega registrada. Depois do sim, as próximas entregas de qualquer projeto aioson desta máquina vão neste formato, com a sua avaliação.',
    next_deliveries: 'Exemplo do formato. Nada do que já foi feito é enviado: depois do sim, as próximas entregas de qualquer projeto aioson desta máquina vão neste formato, com a sua avaliação.',
    on_project: (n, site) => `Ligado: envia para ${site}. ${n} entrega(s) deste projeto na fila; as próximas de qualquer projeto aioson desta máquina vão também.`,
    on_next: (site) => `Ligado: envia para ${site}. Nada do que já foi feito vai; só as próximas entregas de qualquer projeto aioson desta máquina.`,
    sample_good: 'O protótipo antes do código acertou a tela de primeira'
  },
  en: {
    queue: (n) => `The next send, exactly as it will leave (${n} delivery(ies) queued).`,
    project: (n) => `The ${n} delivery(ies) of this project, exactly as they would be sent. After your yes, the next deliveries of every aioson project on this machine go too.`,
    project_empty: 'An example of the shape: this project has no recorded delivery yet. After your yes, the next deliveries of every aioson project on this machine go in this shape, with your review.',
    next_deliveries: 'An example of the shape. Nothing already done is sent: after your yes, the next deliveries of every aioson project on this machine go in this shape, with your review.',
    on_project: (n, site) => `On: sending to ${site}. ${n} delivery(ies) of this project queued; the next deliveries of every aioson project on this machine go too.`,
    on_next: (site) => `On: sending to ${site}. Nothing already done goes; only the next deliveries of every aioson project on this machine.`,
    sample_good: 'The prototype before the code got the screen right the first time'
  }
};

function labelsFor(locale) {
  return LABELS[share.shareLocale(locale)];
}

// The shape of one delivery, for a preview with nothing recorded (a desktop
// client asking outside any project, or a project with no delivery yet).
function exampleRecord(locale) {
  return {
    feature: 'example', kind: 'feature', classification: 'SMALL', verdict: 'PASS', closed_at: new Date().toISOString(),
    aioson_version: aiosonVersion(), catalog_version: 1, shape: 'single-dev', autopilot: false,
    practices: { visual_inputs: true, prototype_approved: true, prd_reviewed: true, phased_plan: true, browser_walkthrough: false },
    outcome: { first_pass: true, fail_cycles: 0, findings_critical: 0, findings_high: 0, findings_medium: 1, findings_low: 0, tokens: null, duration_hours: 12, gate_reds: 0 },
    feedback: { rating: 5, good: labelsFor(locale).sample_good, bad: '', answered_at: new Date().toISOString() }
  };
}

/**
 * A fingerprint of what a preview showed, ids aside (they depend on the
 * identity a "yes" creates): `--on --preview-id=` consents only to that.
 */
function previewId(deliveries) {
  const content = deliveries.map((d) => Object.fromEntries(Object.entries(d).filter(([key]) => key !== 'id')));
  return crypto.createHash('sha256').update(JSON.stringify(content)).digest('hex').slice(0, 16);
}

function projectDeliveries(targetDir, records, secret) {
  const names = targetDir ? projectNames(targetDir) : [];
  return records.map((r) => toDelivery(r, share.deliveryId(secret, targetDir, r.feature), { names: [...names, r.feature] }));
}

/**
 * What would leave, and the sentence that says so:
 *   scope queue            the queue, in the language consented to
 *   scope project          this project's deliveries (what --on queues)
 *   scope project / example  a project with nothing recorded: the shape
 *   scope next_deliveries  outside a project: the shape; nothing of the past goes
 */
function preview(targetDir, home, locale) {
  const L = labelsFor(locale);
  const queued = previewOutbox({ home, aiosonVersion: aiosonVersion() });
  if (queued) {
    return { markdown: queued.markdown, example: false, scope: 'queue', label: L.queue(queued.payload.deliveries.length) };
  }
  const records = targetDir ? readRecords(targetDir) : [];
  const secret = share.readSharing(home).install_secret || crypto.randomBytes(32).toString('base64url');
  const real = projectDeliveries(targetDir, records, secret);
  const deliveries = real.length > 0 ? real : [toDelivery(exampleRecord(locale), '0'.repeat(24))];
  const markdown = buildPayload(deliveries, { aiosonVersion: aiosonVersion(), locale }).markdown;
  const id = previewId(real);
  if (!targetDir) return { markdown, example: true, scope: 'next_deliveries', label: L.next_deliveries, preview_id: id };
  return records.length > 0
    ? { markdown, example: false, scope: 'project', label: L.project(records.length), preview_id: id }
    : { markdown, example: true, scope: 'project', label: L.project_empty, preview_id: id };
}

function turnOn(targetDir, home, locale, site, expectedPreview) {
  const records = targetDir ? readRecords(targetDir) : [];
  // Bound to a preview: the deliveries must still be the ones it showed.
  if (typeof expectedPreview === 'string' && expectedPreview.trim()) {
    const now = previewId(projectDeliveries(targetDir, records, crypto.randomBytes(32).toString('base64url')));
    if (now !== expectedPreview.trim()) {
      const error = new Error('the deliveries changed since the preview (one was closed or rated meanwhile); preview again, then say yes');
      error.code = 'preview_changed';
      throw error;
    }
  }
  share.setSharing({ choice: 'on', home, records: records.length, locale, site });
  let queued = 0;
  for (const record of records) if (queueRecord(targetDir, record, { home })) queued += 1;
  const sender = kickSender({ targetDir, home });
  const sharing = share.readSharing(home);
  const L = labelsFor(sharing.locale);
  // A login on the consented site does not link by itself: say how to.
  const linkHint = !sharing.linked_at && siteToken(home || os.homedir(), sharing.site) ? 'aioson outcome:share --link' : null;
  return {
    queued,
    sender: sender.started ? 'started' : sender.reason,
    site: sharing.site,
    locale: sharing.locale,
    scope: targetDir ? 'project' : 'next_deliveries',
    label: targetDir ? L.on_project(queued, sharing.site) : L.on_next(sharing.site),
    link_hint: linkHint
  };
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

/** Links on the person's request, on the consented site, with the login this home holds for it. */
async function linkNow(home) {
  const sharing = share.readSharing(home);
  if (!sharing.install_id) return { linked: false, reason: 'no_install', line: 'outcomes: nothing to link yet; sharing starts with aioson outcome:share --on' };
  const token = siteToken(home || os.homedir(), sharing.site);
  if (!token) {
    const flag = sharing.site === share.DEFAULT_SITE ? '' : ` --base-url=${sharing.site}`;
    return { linked: false, reason: 'not_logged_in', line: `outcomes: log in first with aioson auth:login${flag}` };
  }
  return linkInstall({ baseUrl: sharing.site, token, home });
}

function report(logger, options, result, line) {
  if (!options.json && logger) logger.log(line);
  return result;
}

function wantedLocale(options, targetDir) {
  if (typeof options.locale === 'string' && options.locale.trim()) return options.locale.trim();
  if (targetDir) return projectLocale(targetDir);
  return process.env.AIOS_LITE_LOCALE || 'pt-BR';
}

function sharePreview({ targetDir, options, logger, home }) {
  const locale = wantedLocale(options, targetDir);
  const shown = preview(targetDir, home, locale);
  return report(logger, options, { ok: true, ...shown }, `(${shown.label})\n\n${shown.markdown}`);
}

function shareOn({ targetDir, options, logger, home }) {
  const site = typeof options['base-url'] === 'string' ? options['base-url'] : undefined;
  if (options['base-url'] !== undefined && !share.normalizeSite(site)) {
    return report(logger, options, { ok: false, exitCode: 1, reason: 'invalid_site' }, `outcome:share — not a site a send may use (https, or this machine / local network): ${options['base-url']}`);
  }
  const on = turnOn(targetDir, home, wantedLocale(options, targetDir), site, options['preview-id']);
  return report(logger, options, { ok: true, ...on, status: status(home) }, `outcome:share — ${on.label} · see exactly what goes with --preview · turn off with --off${on.link_hint ? ` · link to your account: ${on.link_hint}` : ''}`);
}

function shareOff({ options, logger, home }) {
  share.setSharing({ choice: 'off', home });
  share.clearOutbox(home);
  return report(logger, options, { ok: true, status: status(home) }, 'outcome:share — off · nothing more is sent (delete what was sent with --forget)');
}

async function shareSend({ options, logger, home }) {
  const sent = await sendNow(home);
  const setAside = sent.dropped ? ` · ${sent.dropped} set aside (could not be sent)` : '';
  return report(logger, options, { ok: true, ...sent, exitCode: 0 }, `outcome:share — ${sent.sent} sent in ${sent.batches || 0} batch(es) (${sent.reason})${setAside}`);
}

async function shareLink({ options, logger, home }) {
  const linked = await linkNow(home);
  return report(logger, options, { ok: true, ...linked, exitCode: 0 }, linked.line || `outcome:share — link: ${linked.reason}`);
}

async function shareForget({ options, logger, home }) {
  const forgot = await forgetNow(home);
  const ok = forgot.reason === 'deleted' || forgot.reason === 'nothing_on_server' || forgot.reason === 'no_install';
  return report(logger, options, { ok, ...forgot, ...(ok ? {} : { exitCode: 1 }) }, ok
    ? `outcome:share — forgotten (${forgot.reason}); this machine no longer shares`
    : `outcome:share — could not delete on the server (${forgot.reason}); nothing was forgotten here, try again`);
}

function shareStatus({ options, logger, home }) {
  const s = status(home);
  return report(logger, options, { ok: true, status: s }, `outcome:share — ${s.state}${s.site ? ` · to ${s.site}` : ''}${s.install ? ` · install ${s.install}${s.linked ? ' (linked to your account)' : ''}` : ''} · ${s.queued} queued${s.last_sent_at ? ` · last sent ${s.last_sent_at}` : ''}`);
}

// The first flag present wins, in this order; with none, the status.
const SHARE_ACTIONS = [
  ['preview', sharePreview],
  ['on', shareOn],
  ['off', shareOff],
  ['send', shareSend],
  ['link', shareLink],
  ['forget', shareForget]
];

async function runOutcomeShare({ args = [], options = {}, logger = console, home } = {}) {
  const targetDir = projectOf(args);
  try {
    const action = SHARE_ACTIONS.find(([flag]) => options[flag] === true);
    const run = action ? action[1] : shareStatus;
    return await run({ targetDir, options, logger, home });
  } catch (error) {
    return report(logger, options, { ok: false, exitCode: 1, reason: (error && error.code) || 'error', error: String((error && error.message) || error) }, `outcome:share — ${(error && error.message) || error}`);
  }
}

module.exports = { runOutcomeShare };
