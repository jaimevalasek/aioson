'use strict';

/**
 * Where sharing meets the delivery lifecycle:
 *
 *   queueRecord      after a record is written (close, review saved): when
 *                    sharing is on, the delivery enters the outbox
 *   consentView      what the review screen shows when it should ask: the
 *                    exact markdown that would be sent for this project, built
 *                    with the identity that would be created on "yes"
 *   acceptConsent    "Compartilhar": persists that identity and queues this
 *                    project's deliveries (the ones the person just saw)
 *   kickSender       sends the outbox in a detached process (never in a test
 *                    run); one sender at a time through a lock under ~/.aioson
 */

const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const share = require('./share');
const { readRecords, claimLockFile } = require('./ledger');
const { analyze } = require('./report');
const { toDelivery, buildPayload } = require('./share-payload');
const { disabledByEnv, sendOutbox } = require('./share-client');
const { inTemporaryFolder } = require('./feedback');

/** The names no comment of this project may keep (scrub.js), the slug included. */
function scrubNames(targetDir, slug) {
  let names;
  try { names = require('./record').projectNames(targetDir); } catch { names = []; /* the slug still goes */ }
  return [...names, slug].filter(Boolean);
}

function deliveryOf(targetDir, record, secret) {
  return toDelivery(record, share.deliveryId(secret, targetDir, record.feature), { names: scrubNames(targetDir, record.feature) });
}

/**
 * Whether a fixture is about to enter the person's own outbox, to be sent as
 * one of their deliveries. A project in the temporary folder is one however it
 * runs: the test runner's variable is missing when a test file runs as a plain
 * process, and there the send went out too. Under the runner, no project
 * reaches the account's home (userInfo names it even when HOME points elsewhere).
 */
function fixtureInRealHome(targetDir, home, env = process.env) {
  if (inTemporaryFolder(targetDir, home)) return true;
  if (disabledByEnv(env) !== 'test_run') return false;
  const same = (dir) => (process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir));
  try { return same(home) === same(os.userInfo().homedir); } catch { return false; }
}

/** Queues one record when sharing is on; returns true when queued. */
function queueRecord(targetDir, record, { home = os.homedir() } = {}) {
  if (fixtureInRealHome(targetDir, home)) return false;
  const sharing = share.readSharing(home);
  if (sharing.state !== 'on' || !record) return false;
  share.enqueue(deliveryOf(targetDir, record, sharing.install_secret), home);
  return true;
}

/**
 * consentView(targetDir, { home, locale, aiosonVersion }) → null, or
 * { ask, markdown, deliveries, shown, pendingIdentity } for the screen.
 * `shown` are the deliveries the preview was generated from: the ones a
 * "yes" queues, never a re-read of the folder.
 */
function consentView(targetDir, { home = os.homedir(), locale = 'pt-BR', aiosonVersion = null, now = Date.now() } = {}) {
  const sharing = share.readSharing(home);
  const records = readRecords(targetDir);
  const strong = analyze(records).best.length > 0;
  if (!share.shouldAskConsent({ sharing, recordCount: records.length, strongEvidence: strong, now }) || records.length === 0) return null;
  const pendingIdentity = sharing.install_id
    ? { install_id: sharing.install_id, install_secret: sharing.install_secret }
    : { install_id: crypto.randomUUID(), install_secret: crypto.randomBytes(32).toString('base64url') };
  const shown = records.map((record) => deliveryOf(targetDir, record, pendingIdentity.install_secret));
  const { markdown } = buildPayload(shown, { aiosonVersion, locale, now });
  return { ask: true, markdown, deliveries: shown.length, shown, pendingIdentity };
}

/**
 * The person's answer on the screen: share | declined | never. "Share" is a
 * consent to aioson.com — the address the panel names — and queues exactly
 * the deliveries its preview showed; a delivery recorded after the preview
 * is shared only by a later operation under the consent now active.
 */
function answerConsent(targetDir, choice, view, { home = os.homedir(), now = Date.now(), locale = 'pt-BR' } = {}) {
  if (choice === 'share') {
    const current = share.readSharing(home);
    const identity = current.install_id ? {} : view.pendingIdentity;
    // Results already sent elsewhere are deleted there before a new address.
    if (current.install_id && current.last_sent_at && current.site !== share.DEFAULT_SITE) return { ok: false, reason: 'site_change' };
    share.writeSharing({ ...current, ...identity, state: 'on', consent_version: share.CONSENT_VERSION, decided_at: new Date(now).toISOString(), locale: share.shareLocale(locale), site: share.DEFAULT_SITE }, home);
    const shown = Array.isArray(view && view.shown) ? view.shown : [];
    for (const delivery of shown) share.enqueue(delivery, home);
    return { ok: true, state: 'on', queued: shown.length };
  }
  if (choice !== 'declined' && choice !== 'never') return { ok: false, reason: 'unknown_choice' };
  share.setSharing({ choice, home, now, records: readRecords(targetDir).length });
  return { ok: true, state: choice };
}

const LOCK_FILE = 'outcomes-send.lock';
const LOCK_STALE_MS = 2 * 60 * 1000;

/**
 * One sender at a time; a lock older than LOCK_STALE_MS belonged to a crashed
 * sender. Only an existing lock means another sender: any other failure to
 * create it (EPERM, EACCES) is thrown, so the caller fails at once instead of
 * waiting out a lock nobody holds.
 */
function claimSendLock(home = os.homedir()) {
  return claimLockFile(path.join(home, '.aioson', LOCK_FILE), LOCK_STALE_MS, (error) => { throw error; });
}

/**
 * Sends the outbox under the send lock; another sender running means this one
 * has nothing to do. A lock that cannot be created rejects with that error.
 */
async function sendWithLock({ home = os.homedir(), aiosonVersion = null, locale, send = sendOutbox, env } = {}) {
  const release = claimSendLock(home);
  if (!release) return { sent: 0, dropped: 0, batches: 0, reason: 'another_send_running' };
  try {
    return await send({ home, aiosonVersion, locale, ...(env ? { env } : {}) });
  } finally {
    release();
  }
}

/**
 * Waits (bounded) for a running sender to finish and holds the lock: --forget
 * must not race a send that would land after the deletion.
 */
async function waitForSendLock(home = os.homedir(), { timeoutMs = 20000, stepMs = 250 } = {}) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const release = claimSendLock(home);
    if (release || Date.now() >= until) return release;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

/** Sends the outbox in a detached `aioson outcome:share --send`; never waits, never in a test run. */
function kickSender({ targetDir, home = os.homedir(), env = process.env, spawnImpl = spawn } = {}) {
  try {
    if (disabledByEnv(env)) return { started: false, reason: disabledByEnv(env) };
    if (share.readSharing(home).state !== 'on' || share.readOutbox(home).length === 0) return { started: false, reason: 'nothing_to_send' };
    const cli = path.resolve(__dirname, '../../../bin/aioson.js');
    const child = spawnImpl(process.execPath, [cli, 'outcome:share', targetDir || '.', '--send', '--json'], { cwd: targetDir || process.cwd(), env, detached: true, windowsHide: true, stdio: 'ignore' });
    if (child && typeof child.unref === 'function') child.unref();
    return { started: true };
  } catch (error) {
    return { started: false, reason: 'spawn_failed', error: String((error && error.message) || error).slice(0, 200) };
  }
}

module.exports = { queueRecord, fixtureInRealHome, consentView, answerConsent, sendWithLock, waitForSendLock, kickSender };
