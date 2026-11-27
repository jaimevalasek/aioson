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

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const share = require('./share');
const { readRecords } = require('./ledger');
const { analyze } = require('./report');
const { toDelivery, buildPayload } = require('./share-payload');
const { disabledByEnv, sendOutbox } = require('./share-client');

function deliveriesFor(targetDir, records, secret) {
  return records.map((record) => toDelivery(record, share.deliveryId(secret, targetDir, record.feature)));
}

/** Queues one record when sharing is on; returns true when queued. */
function queueRecord(targetDir, record, { home = os.homedir() } = {}) {
  const sharing = share.readSharing(home);
  if (sharing.state !== 'on' || !record) return false;
  share.enqueue(toDelivery(record, share.deliveryId(sharing.install_secret, targetDir, record.feature)), home);
  return true;
}

/**
 * consentView(targetDir, { home, locale, aiosonVersion }) → null, or
 * { ask, markdown, deliveries, pendingIdentity } for the screen.
 */
function consentView(targetDir, { home = os.homedir(), locale = 'pt-BR', aiosonVersion = null, now = Date.now() } = {}) {
  const sharing = share.readSharing(home);
  const records = readRecords(targetDir);
  const strong = analyze(records).best.length > 0;
  if (!share.shouldAskConsent({ sharing, recordCount: records.length, strongEvidence: strong }) || records.length === 0) return null;
  const pendingIdentity = sharing.install_id
    ? { install_id: sharing.install_id, install_secret: sharing.install_secret }
    : { install_id: crypto.randomUUID(), install_secret: crypto.randomBytes(32).toString('base64url') };
  const { markdown } = buildPayload(deliveriesFor(targetDir, records, pendingIdentity.install_secret), { aiosonVersion, locale, now });
  return { ask: true, markdown, deliveries: records.length, pendingIdentity };
}

/** The person's answer on the screen: share | declined | never. */
function answerConsent(targetDir, choice, view, { home = os.homedir(), now = Date.now(), locale = 'pt-BR' } = {}) {
  const records = readRecords(targetDir);
  if (choice === 'share') {
    const current = share.readSharing(home);
    const identity = current.install_id ? {} : view.pendingIdentity;
    const lang = String(locale).toLowerCase().startsWith('pt') ? 'pt-BR' : 'en';
    share.writeSharing({ ...current, ...identity, state: 'on', consent_version: share.CONSENT_VERSION, decided_at: new Date(now).toISOString(), locale: lang }, home);
    for (const record of records) queueRecord(targetDir, record, { home });
    return { ok: true, state: 'on', queued: records.length };
  }
  if (choice !== 'declined' && choice !== 'never') return { ok: false, reason: 'unknown_choice' };
  share.setSharing({ choice, home, now, records: records.length });
  return { ok: true, state: choice };
}

const LOCK_FILE = 'outcomes-send.lock';
const LOCK_STALE_MS = 2 * 60 * 1000;

/** One sender at a time; a lock older than LOCK_STALE_MS belonged to a crashed sender. */
function claimSendLock(home = os.homedir()) {
  const lock = path.join(home, '.aioson', LOCK_FILE);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx'));
      return () => { try { fs.unlinkSync(lock); } catch { /* gone */ } };
    } catch (error) {
      if (error.code !== 'EEXIST') return null;
      let age;
      try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { continue; }
      if (age < LOCK_STALE_MS) return null;
      try { fs.unlinkSync(lock); } catch { /* taken over */ }
    }
  }
  return null;
}

/** Sends the outbox under the send lock; another sender running means this one has nothing to do. */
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

module.exports = { queueRecord, consentView, answerConsent, claimSendLock, sendWithLock, waitForSendLock, kickSender };
