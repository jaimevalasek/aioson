'use strict';

/**
 * Runs the feedback screen for one delivery in the foreground: start the
 * loopback server, open the browser, wait for the answer, the skip or the
 * timeout. `outcome:feedback` calls it directly; the close of a delivery
 * calls it through a detached process (invite.js) so the close never waits.
 */

const os = require('node:os');
const { spawn } = require('node:child_process');
const { createFeedbackServer } = require('./feedback-server');
const { saveFeedback, applyChoice } = require('./feedback');
const { CHOICES } = require('./schema');
const { readRecord } = require('./ledger');
const { describeRecord } = require('./describe');
const { projectNames, projectLocale, refreshReport, aiosonVersion } = require('./record');
const { readSharing, markAsked } = require('./share');
const { consentView, answerConsent, queueRecord, sendWithLock } = require('./share-flow');
const { sendOutbox } = require('./share-client');
const { bestInsights, waitingHint } = require('./insights');

/** Opens an http(s) URL in the default browser; resolves false when it cannot. */
function openInBrowser(url, { spawnImpl = spawn, platform = process.platform } = {}) {
  return new Promise((resolve) => {
    let parsed;
    try { parsed = new URL(url); } catch { resolve(false); return; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') { resolve(false); return; }
    const target = parsed.toString();
    const command = platform === 'darwin' ? 'open' : platform === 'win32' ? 'cmd' : 'xdg-open';
    const args = platform === 'win32' ? ['/c', 'start', '', target] : [target];
    try {
      const child = spawnImpl(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
      child.once('error', () => resolve(false));
      child.once('spawn', () => { child.unref(); resolve(true); });
    } catch {
      resolve(false);
    }
  });
}

/**
 * openFeedbackScreen({ targetDir, slug, open, logger, timeoutMs, opener })
 * → { action: answered|skipped|timeout, url, opened, choice?, feedback? }
 */
function screenView(targetDir, slug, record, locale, home) {
  const consent = consentView(targetDir, { home, locale, aiosonVersion: aiosonVersion() });
  let found = { total: 0, scope: null, lines: [] };
  try { found = bestInsights(targetDir, { locale, home }); } catch { /* a view, never a failure */ }
  return {
    view: {
      locale,
      feature: slug,
      kind: record ? record.kind : 'feature',
      sharing: readSharing(home).state,
      insights: found.lines.length > 0
        ? { scope: found.scope, lines: found.lines }
        : { scope: null, lines: [], hint: waitingHint(found.total, locale) },
      ...(consent ? { consent: { markdown: consent.markdown, deliveries: consent.deliveries } } : {}),
      ...describeRecord(record, locale)
    },
    consent
  };
}

/**
 * openFeedbackScreen({ targetDir, slug, open, logger, timeoutMs, opener, home, send })
 * → { action: answered|skipped|timeout, url, opened, choice?, feedback?, consent?, shared? }
 * When sharing is on at the end, the outbox is sent before returning (bounded).
 */
async function openFeedbackScreen({ targetDir, slug, open = true, logger = null, timeoutMs, opener = openInBrowser, home = os.homedir(), send = sendOutbox }) {
  const record = readRecord(targetDir, slug);
  const locale = projectLocale(targetDir);
  const names = projectNames(targetDir);
  const { view, consent } = screenView(targetDir, slug, record, locale, home);
  if (consent) markAsked({ home, records: consent.deliveries });
  // The answer typed on this screen is an operation of its own: queued when
  // sharing is on, or as soon as the person says yes on this same screen.
  let answered = null;
  const screen = createFeedbackServer({
    view,
    names: [...names, slug],
    timeoutMs,
    onAnswer: ({ rating, good, bad }) => {
      const saved = saveFeedback({ targetDir, slug, rating, good, bad, names, aiosonVersion: aiosonVersion() });
      if (saved.ok) {
        answered = saved.record;
        refreshReport(targetDir, { locale });
        queueRecord(targetDir, saved.record, { home });
      }
      return saved;
    },
    onSkip: (choice) => {
      if (!CHOICES.includes(choice)) return { ok: false, reason: 'unknown_choice' };
      applyChoice({ choice, targetDir, slug, home });
      return { ok: true };
    },
    onConsent: (choice) => {
      if (!consent) return { ok: false, reason: 'not_asked' };
      const result = answerConsent(targetDir, choice, consent, { home, locale });
      if (result.ok && result.state === 'on' && answered) queueRecord(targetDir, answered, { home });
      return result;
    }
  });
  const { url } = await screen.start();
  const opened = open ? await opener(url) : false;
  if (logger) logger.log(opened ? `outcome:feedback — review screen open: ${url}` : `outcome:feedback — open this address to review the delivery: ${url}`);
  const outcome = await screen.done;
  // Under the send lock: a background sender may be running for the same queue.
  const shared = await sendWithLock({ home, aiosonVersion: aiosonVersion(), send }).catch(() => ({ sent: 0, reason: 'error' }));
  if (logger) logger.log(`outcome:feedback — ${outcome.action}${outcome.choice ? ` (${outcome.choice})` : ''}${outcome.consent ? ` · sharing: ${outcome.consent}` : ''}${shared.sent ? ` · sent ${shared.sent} to aioson.com` : ''}`);
  return { ...outcome, url, opened, shared };
}

module.exports = { openFeedbackScreen, openInBrowser };
