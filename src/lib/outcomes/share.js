'use strict';

/**
 * Sharing outcomes with aioson.com — the person's consent, the install
 * identity, and the outbox. Opt-in: nothing exists and nothing is sent until
 * the person says yes (the review screen, or `aioson outcome:share --on`).
 *
 *   ~/.aioson/outcomes-sharing.json   (0600)
 *     state            unset | on | declined | never
 *     consent_version  what the person agreed to (CONSENT_VERSION)
 *     install_id       random UUID, created only when the person says yes
 *     install_secret   random 32 bytes (base64url) proving this install to
 *                      the server (trust on first use); never derived from an
 *                      e-mail, a name or the hardware
 *     site             the one address the person consented to; every send,
 *                      link and deletion goes there, never to the CLI's
 *                      configured site or AIOSON_BASE_URL
 *     linked_at        when the install was linked to an account (only by
 *                      `auth:login` or `outcome:share --link`, never by a send)
 *     link_requested_at  a link asked before the site knew the install; the
 *                      first send that makes it known completes it, once
 *     asked_at / declines   when the question was last shown, how many "not now"
 *   ~/.aioson/outbox/outcomes/{delivery id}.json
 *     one delivery each, already in the shape that is sent (share-payload.js);
 *     a later close of the same delivery replaces its file
 *
 * The delivery id is an HMAC of (project folder, slug) under the install
 * secret: stable for updates, meaningless to anyone without the secret.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeFileAtomic } = require('./ledger');

const SHARING_FILE = 'outcomes-sharing.json';
const OUTBOX_DIR = path.join('outbox', 'outcomes');
const CONSENT_VERSION = 1;
const STATES = ['unset', 'on', 'declined', 'never'];
// The first question waits for something worth showing; "not now" is asked
// again once, REASK_AFTER_MS later — a date, so the count of one project
// never decides for another; the second "not now" is the last question.
const ASK_AFTER_RECORDS = 3;
const REASK_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_DECLINES = 2;
const DEFAULT_SITE = 'https://aioson.com';
const INSTALL_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;
const DELIVERY_ID_RE = /^[a-f0-9]{24}$/;

/** A site address in canonical form, or null when it is not one a send may use (https, or this machine / local network). */
function normalizeSite(url) {
  if (typeof url !== 'string' || !url.trim()) return null;
  const { normalizeSiteUrl, isSecureSite } = require('../../commands/config');
  const site = normalizeSiteUrl(url);
  return site && isSecureSite(site) ? site : null;
}

function aiosonHome(home = os.homedir()) {
  return path.join(home, '.aioson');
}

function sharingPath(home) {
  return path.join(aiosonHome(home), SHARING_FILE);
}

function outboxDir(home) {
  return path.join(aiosonHome(home), OUTBOX_DIR);
}

/**
 * The local secret never leaves as such: two keys are derived from it.
 *   authSecret  what the server sees (X-Aioson-Install-Secret, link, delete)
 *   idKey       what makes delivery ids; never sent, so no one holding the
 *               auth secret (the server, a site the person logged into) can
 *               test guesses of project folder + slug against the ids
 */
function derive(installSecret, purpose) {
  return crypto.createHmac('sha256', String(installSecret)).update(`aioson-outcomes:${purpose}`).digest('base64url');
}

function authSecret(installSecret) {
  return derive(installSecret, 'auth');
}

function readSharing(home = os.homedir()) {
  let data;
  try { data = JSON.parse(fs.readFileSync(sharingPath(home), 'utf8')) || {}; } catch { data = {}; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) data = {};
  const identity = INSTALL_ID_RE.test(String(data.install_id || '')) && SECRET_RE.test(String(data.install_secret || ''))
    ? { install_id: data.install_id, install_secret: data.install_secret }
    : null;
  let state = STATES.includes(data.state) ? data.state : 'unset';
  // Consent given to an older description of what is sent is not consent.
  if (state === 'on' && (data.consent_version !== CONSENT_VERSION || !identity)) state = 'unset';
  // A "not now" written before declines were counted is one decline.
  const declines = Number.isInteger(data.declines) ? data.declines : (data.state === 'declined' ? 1 : 0);
  return {
    state,
    consent_version: Number.isInteger(data.consent_version) ? data.consent_version : null,
    decided_at: typeof data.decided_at === 'string' ? data.decided_at : null,
    asked_at: typeof data.asked_at === 'string' ? data.asked_at : null,
    asked_records: Number.isInteger(data.asked_records) ? data.asked_records : 0,
    declines,
    // Every consent so far was given on a screen naming aioson.com.
    site: normalizeSite(data.site) || DEFAULT_SITE,
    last_sent_at: typeof data.last_sent_at === 'string' ? data.last_sent_at : null,
    linked_at: typeof data.linked_at === 'string' ? data.linked_at : null,
    link_requested_at: typeof data.link_requested_at === 'string' ? data.link_requested_at : null,
    // The language the person read the preview in: every send is written in it.
    locale: data.locale === 'en' ? 'en' : 'pt-BR',
    ...(identity || {})
  };
}

function writeSharing(sharing, home = os.homedir()) {
  const file = sharingPath(home);
  // Created owner-only (0600 file, 0700 folder when new): the secret is never
  // readable by others, not even between the write and a chmod.
  writeFileAtomic(file, `${JSON.stringify(sharing, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
  try { fs.chmodSync(file, 0o600); } catch { /* not on every file system */ }
  return sharing;
}

function newIdentity() {
  return { install_id: crypto.randomUUID(), install_secret: crypto.randomBytes(32).toString('base64url') };
}

/**
 * The site a consent is for. A different site than the one this install
 * already sent to is a new destination: what went to the first one is
 * deleted there (--forget) before another is consented to, never orphaned.
 */
function consentSite(current, site) {
  const wanted = site === undefined || site === null ? DEFAULT_SITE : normalizeSite(site);
  if (!wanted) {
    const error = new Error(`not a site a send may use: ${site}`);
    error.code = 'OUTCOME_SITE_INVALID';
    throw error;
  }
  if (current.install_id && current.last_sent_at && current.site !== wanted) {
    const error = new Error(`this machine already sent results to ${current.site}; delete them there first (aioson outcome:share --forget), then consent to ${wanted}`);
    error.code = 'OUTCOME_SITE_CHANGE';
    throw error;
  }
  return wanted;
}

/**
 * setSharing({ choice: on|declined|never|off, home, now, records, locale, site })
 *   on        consent to `site` (aioson.com unless given): creates the identity
 *             if there is none
 *   declined  "not now": asked again once, REASK_AFTER_MS later
 *   never/off never asked again and nothing sent; the identity stays, so
 *             --forget can still delete the server copy
 */
function setSharing({ choice, home = os.homedir(), now = Date.now(), records = 0, locale = null, site }) {
  const current = readSharing(home);
  const at = new Date(now).toISOString();
  const next = { ...current };
  if (choice === 'on') {
    const destination = consentSite(current, site);
    Object.assign(next, current.install_id ? {} : newIdentity(), { state: 'on', consent_version: CONSENT_VERSION, decided_at: at, site: destination });
    if (locale) next.locale = shareLocale(locale);
  } else if (choice === 'declined') {
    Object.assign(next, { state: 'declined', decided_at: at, asked_at: at, asked_records: records, declines: current.declines + 1 });
  } else if (choice === 'never' || choice === 'off') {
    Object.assign(next, { state: 'never', decided_at: at });
  } else {
    throw new Error(`unknown sharing choice: ${choice}`);
  }
  return writeSharing(next, home);
}

/** The language a send is written in: pt-BR or en (the payload has no other). */
function shareLocale(locale) {
  return String(locale || '').toLowerCase().startsWith('pt') ? 'pt-BR' : 'en';
}

/** Should the review screen ask for consent now? */
function shouldAskConsent({ sharing, recordCount, strongEvidence = false, now = Date.now() }) {
  if (sharing.state === 'unset') return recordCount >= ASK_AFTER_RECORDS || strongEvidence;
  if (sharing.state === 'declined') {
    if (sharing.declines >= MAX_DECLINES) return false;
    const asked = Date.parse(sharing.asked_at || sharing.decided_at || '');
    return Number.isFinite(asked) && now - asked >= REASK_AFTER_MS;
  }
  return false;
}

function markAsked({ home = os.homedir(), now = Date.now(), records = 0 }) {
  const current = readSharing(home);
  return writeSharing({ ...current, asked_at: new Date(now).toISOString(), asked_records: records }, home);
}

/** Opaque, stable id of a delivery: HMAC(idKey, project folder + slug). */
function deliveryId(installSecret, projectDir, slug) {
  let real = path.resolve(projectDir);
  try { real = fs.realpathSync(projectDir); } catch { /* keep resolved */ }
  return crypto.createHmac('sha256', derive(installSecret, 'delivery-id')).update(`${real.toLowerCase()}\0${slug}`).digest('hex').slice(0, 24);
}

function enqueue(delivery, home = os.homedir()) {
  if (!DELIVERY_ID_RE.test(String(delivery && delivery.id))) throw new Error('invalid delivery id');
  const file = path.join(outboxDir(home), `${delivery.id}.json`);
  writeFileAtomic(file, `${JSON.stringify(delivery)}\n`);
  return file;
}

/**
 * The queued deliveries. An entry that is not an object, or whose id is not
 * its file name, is removed: kept, it would block or repeat every send.
 */
function readOutbox(home = os.homedir()) {
  let names;
  try { names = fs.readdirSync(outboxDir(home)).filter((n) => /^[a-f0-9]{24}\.json$/.test(n)).sort(); } catch { names = []; }
  const items = [];
  for (const name of names) {
    const file = path.join(outboxDir(home), name);
    let entry;
    try { entry = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { entry = null; }
    if (entry && typeof entry === 'object' && !Array.isArray(entry) && entry.id === name.slice(0, 24)) items.push(entry);
    else { try { fs.unlinkSync(file); } catch { /* already gone */ } }
  }
  return items;
}

function dropFromOutbox(ids, home = os.homedir()) {
  for (const id of ids) {
    if (!DELIVERY_ID_RE.test(String(id))) continue;
    try { fs.unlinkSync(path.join(outboxDir(home), `${id}.json`)); } catch { /* already gone */ }
  }
}

/**
 * Removes each entry only while its file still holds exactly that entry. A
 * newer version of the same delivery (a rating saved while the older one was
 * on its way) shares the id and the file; the answer about the older one
 * must never delete it.
 */
function dropSentFromOutbox(entries, home = os.homedir()) {
  for (const entry of entries || []) {
    if (!entry || !DELIVERY_ID_RE.test(String(entry.id))) continue;
    const file = path.join(outboxDir(home), `${entry.id}.json`);
    let current;
    try { current = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    if (JSON.stringify(current) !== JSON.stringify(entry)) continue;
    try { fs.unlinkSync(file); } catch { /* already gone */ }
  }
}

function clearOutbox(home = os.homedir()) {
  try { fs.rmSync(outboxDir(home), { recursive: true, force: true }); } catch { /* nothing to clear */ }
}

/** Removes the identity and the outbox; sharing ends declined-for-good. */
function forgetLocal({ home = os.homedir(), now = Date.now() } = {}) {
  const current = readSharing(home);
  const next = { state: 'never', consent_version: current.consent_version, decided_at: new Date(now).toISOString(), asked_at: current.asked_at, asked_records: current.asked_records };
  writeSharing(next, home);
  clearOutbox(home);
  return next;
}

module.exports = {
  authSecret,
  CONSENT_VERSION,
  ASK_AFTER_RECORDS,
  REASK_AFTER_MS,
  MAX_DECLINES,
  DEFAULT_SITE,
  normalizeSite,
  shareLocale,
  dropSentFromOutbox,
  sharingPath,
  outboxDir,
  readSharing,
  writeSharing,
  setSharing,
  shouldAskConsent,
  markAsked,
  deliveryId,
  enqueue,
  readOutbox,
  dropFromOutbox,
  clearOutbox,
  forgetLocal
};
