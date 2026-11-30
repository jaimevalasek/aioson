'use strict';

/**
 * The only code that talks to aioson.com about outcomes.
 *
 *   POST   /api/outcomes/v1/reports                  the linted markdown, in batches
 *                                                    (X-Aioson-Install-Id + derived secret)
 *   POST   /api/outcomes/v1/link                     joins the install to the account
 *                                                    (Bearer token of `aioson auth:login`;
 *                                                    only when the person asks)
 *   DELETE /api/outcomes/v1/installations/{id}       deletes everything sent (LGPD)
 *
 * Every call goes to the site the person consented to (share.js `site`).
 * Nothing is sent unless sharing is `on` (share.js), and nothing that fails
 * lintPayload is sent. A queue of any size goes out in batches that fit the
 * limits; a delivery that cannot pass (locally, or refused by the server with
 * its index) is set aside instead of blocking the rest forever. A 410 means
 * the person deleted this install on the site: it is forgotten here too.
 * Every call is bounded by a timeout and returns a result; none throws.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const share = require('./share');
const { buildPayload, lintPayload, deliveryErrors, batchDeliveries, scrubDelivery } = require('./share-payload');

const TIMEOUT_MS = 15000;
const MAX_BATCHES = 50;

function disabledByEnv(env = process.env) {
  if (env.NODE_TEST_CONTEXT) return 'test_run';
  return ['0', 'false', 'off', 'no'].includes(String(env.AIOSON_OUTCOME_SHARE || '').trim().toLowerCase()) ? 'disabled_by_env' : null;
}

/**
 * The site every call about outcomes goes to: the one the person consented
 * to (share.js `site`). Never the CLI's configured site nor AIOSON_BASE_URL —
 * a site changed for the store or a session variable must not redirect
 * results already authorized for another address. A caller naming another
 * site is answered with null (the call does not happen).
 */
function consentedSite(home, requested) {
  const site = share.readSharing(home).site;
  if (requested === undefined || requested === null || requested === '') return site;
  return share.normalizeSite(requested) === site ? site : null;
}

/** The login token this home holds for `site` (`auth:login`), or null. Reads `home`, never the process home. */
function siteToken(home, site) {
  let config;
  try { config = JSON.parse(fs.readFileSync(path.join(home, '.aioson', 'config.json'), 'utf8')) || {}; } catch { return null; }
  const tokens = config.aiosonTokens && typeof config.aiosonTokens === 'object' ? config.aiosonTokens : {};
  if (typeof tokens[site] === 'string' && tokens[site]) return tokens[site];
  const defaultSite = share.normalizeSite(String(config.aiosonBaseUrl || share.DEFAULT_SITE)) || share.DEFAULT_SITE;
  return defaultSite === site && typeof config.aiosonToken === 'string' && config.aiosonToken ? config.aiosonToken : null;
}

async function readJson(response) {
  try { return await response.json(); } catch { return null; }
}

/** The queued deliveries as they would leave: comments scrubbed again by this version. */
function outgoing(entries) {
  return entries.map((entry) => ({ entry, delivery: scrubDelivery(entry) }));
}

/** The markdown that the next send would carry (first batch), or null when the outbox is empty. */
function previewOutbox({ home = os.homedir(), aiosonVersion = null, locale, now = Date.now() } = {}) {
  const deliveries = outgoing(share.readOutbox(home)).map((o) => o.delivery).filter((d) => deliveryErrors(d).length === 0);
  if (deliveries.length === 0) return null;
  const lang = locale || share.readSharing(home).locale;
  return batchDeliveries(deliveries, { aiosonVersion, locale: lang, now })[0] || buildPayload(deliveries, { aiosonVersion, locale: lang, now });
}

/**
 * Sets aside the deliveries that cannot be sent; returns the sendable ones
 * (as they leave) with the queue entry each came from, and how many were dropped.
 */
function sendableOutbox(home) {
  const all = outgoing(share.readOutbox(home));
  const bad = all.filter((o) => deliveryErrors(o.delivery).length > 0);
  share.dropSentFromOutbox(bad.map((o) => o.entry), home);
  const good = all.filter((o) => !bad.includes(o));
  return { deliveries: good.map((o) => o.delivery), entries: new Map(good.map((o) => [o.delivery.id, o.entry])), dropped: bad.length };
}

/** Indices of deliveries the server named in a 400 (`deliveries.3.feedback.good`). */
function refusedIndices(issues) {
  const out = new Set();
  for (const issue of Array.isArray(issues) ? issues : []) {
    const m = /^deliveries[.[](\d+)/.exec(String(issue));
    if (m) out.add(Number(m[1]));
  }
  return [...out];
}

function postBatch({ base, sharing, markdown, fetchImpl }) {
  return fetchImpl(`${base}/api/outcomes/v1/reports`, {
    method: 'POST',
    headers: {
      'content-type': 'text/markdown; charset=utf-8',
      accept: 'application/json',
      'x-aioson-install-id': sharing.install_id,
      'x-aioson-install-secret': share.authSecret(sharing.install_secret)
    },
    body: markdown,
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
}

/**
 * One batch: { sent, dropped, stop, reason, linked? }. What leaves the queue
 * is the version that was read for this batch; a newer version of the same
 * delivery, queued while the batch was on its way, stays for the next send.
 */
async function sendOneBatch({ base, home, batch, entries, fetchImpl }) {
  // The person may have turned sharing off while this sender was running.
  const sharing = share.readSharing(home);
  if (sharing.state !== 'on') return { sent: 0, dropped: 0, stop: true, reason: 'not_shared' };
  if (sharing.site !== base) return { sent: 0, dropped: 0, stop: true, reason: 'site_not_consented' };
  const sentEntries = (ids) => ids.map((id) => entries.get(id)).filter(Boolean);
  const lint = lintPayload(batch.markdown);
  if (!lint.ok) {
    share.dropSentFromOutbox(sentEntries(batch.payload.deliveries.map((d) => d.id)), home);
    return { sent: 0, dropped: batch.payload.deliveries.length, stop: false, reason: 'lint_failed' };
  }
  let response;
  try {
    response = await postBatch({ base, sharing, markdown: batch.markdown, fetchImpl });
  } catch (error) {
    return { sent: 0, dropped: 0, stop: true, reason: 'offline', error: String((error && error.message) || error).slice(0, 200) };
  }
  const data = await readJson(response);
  return batchAnswer(response, data, batch.payload.deliveries.map((d) => d.id), { home, sentEntries });
}

/** What the server's answer to one batch means for the queue. */
function batchAnswer(response, data, ids, { home, sentEntries }) {
  if (response.ok && data && data.ok === true) {
    share.dropSentFromOutbox(sentEntries(ids), home);
    return { sent: ids.length, dropped: 0, stop: false, reason: data.duplicate ? 'duplicate' : 'sent', linked: data.linked };
  }
  if (response.status === 410) {
    share.forgetLocal({ home });
    return { sent: 0, dropped: 0, stop: true, reason: 'install_deleted' };
  }
  const refused = response.status === 400 ? refusedIndices(data && data.issues).map((i) => ids[i]).filter(Boolean) : [];
  if (refused.length > 0) {
    share.dropSentFromOutbox(sentEntries(refused), home);
    return { sent: 0, dropped: refused.length, stop: false, reason: 'refused_deliveries' };
  }
  return { sent: 0, dropped: 0, stop: true, reason: (data && data.error) || `http_${response.status}`, status: response.status };
}

/**
 * sendOutbox({ fetchImpl, home, env, aiosonVersion, locale, baseUrl })
 * → { sent, dropped, batches, reason }
 * The destination is the consented site; `baseUrl` (tests, a caller that
 * knows it) is accepted only when it is that same site.
 */
async function sendOutbox({ baseUrl, fetchImpl = fetch, home = os.homedir(), env = process.env, aiosonVersion = null, locale, now = Date.now() } = {}) {
  const blocked = disabledByEnv(env);
  if (blocked) return { sent: 0, dropped: 0, batches: 0, reason: blocked };
  if (share.readSharing(home).state !== 'on') return { sent: 0, dropped: 0, batches: 0, reason: 'not_shared' };
  const base = consentedSite(home, baseUrl);
  if (!base) return { sent: 0, dropped: 0, batches: 0, reason: 'site_not_consented' };
  const total = { sent: 0, dropped: 0, batches: 0, reason: 'empty', linked: undefined };
  for (let round = 0; round < MAX_BATCHES; round += 1) {
    const { deliveries, entries, dropped } = sendableOutbox(home);
    total.dropped += dropped;
    if (deliveries.length === 0) break;
    const lang = locale || share.readSharing(home).locale;
    const [batch] = batchDeliveries(deliveries, { aiosonVersion, locale: lang, now });
    const result = await sendOneBatch({ base, home, batch, entries, fetchImpl });
    addBatch(total, result);
    if (result.stop) return { ...total, ...(result.error ? { error: result.error } : {}), ...(result.status ? { status: result.status } : {}) };
  }
  await afterSend({ base, home, fetchImpl, now, sent: total.sent, linked: total.linked });
  return total;
}

function addBatch(total, result) {
  total.batches += 1;
  total.sent += result.sent;
  total.dropped += result.dropped;
  total.reason = result.reason;
  if (result.linked !== undefined) total.linked = result.linked;
}

/**
 * Keeps the local "linked" flag true to the server. A send never links by
 * itself: the server's `linked: false` after the member unlinked on the site
 * is respected here. The one exception is a link the person asked for
 * (auth:login, --link) before the site knew this install — completed once,
 * by the first send that makes the install known.
 */
async function afterSend({ base, home, fetchImpl, now, sent, linked }) {
  if (sent === 0) return;
  const current = share.readSharing(home);
  const next = { ...current, last_sent_at: new Date(now).toISOString() };
  if (linked === true && !current.linked_at) next.linked_at = next.last_sent_at;
  if (linked === false) next.linked_at = null;
  const pending = Boolean(current.link_requested_at) && linked !== true;
  if (current.link_requested_at) next.link_requested_at = null;
  share.writeSharing(next, home);
  if (pending) {
    const token = siteToken(home, base);
    if (token) await linkInstall({ baseUrl: base, token, fetchImpl, home, env: {} });
  }
}

/**
 * Joins this install to the account the token belongs to — only on the
 * person's request (auth:login, outcome:share --link). Quiet when there is
 * no install; a login on another site than the consented one never sees it.
 */
async function linkInstall({ baseUrl, token, fetchImpl = fetch, home = os.homedir(), env = process.env } = {}) {
  const sharing = share.readSharing(home);
  if (!sharing.install_id || !token) return { linked: false, reason: 'no_install', line: null };
  if (disabledByEnv(env)) return { linked: false, reason: disabledByEnv(env), line: null };
  if (share.normalizeSite(baseUrl) !== sharing.site) return { linked: false, reason: 'other_site', line: null };
  let response;
  try {
    response = await fetchImpl(`${sharing.site}/api/outcomes/v1/link`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ install_id: sharing.install_id, install_secret: share.authSecret(sharing.install_secret) }),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch {
    return { linked: false, reason: 'offline', line: 'outcomes: could not reach the site to link this install; aioson outcome:share --link retries' };
  }
  const data = await readJson(response);
  if (response.ok && data && data.ok === true) {
    share.writeSharing({ ...share.readSharing(home), linked_at: new Date().toISOString(), link_requested_at: null }, home);
    return { linked: true, reason: 'linked', line: 'outcomes: the results this machine shared are now linked to your account' };
  }
  if (response.status === 410) {
    share.forgetLocal({ home });
    return { linked: false, reason: 'install_deleted', line: 'outcomes: this install was deleted on the site; sharing is off here too' };
  }
  // An install that never sent anything is unknown to the server: the person
  // asked for the link, so the first send that makes it known completes it.
  if (response.status === 404) {
    share.writeSharing({ ...share.readSharing(home), link_requested_at: new Date().toISOString() }, home);
    return { linked: false, reason: 'not_sent_yet', line: 'outcomes: nothing was sent from this machine yet; the link happens after the first send' };
  }
  return { linked: false, reason: (data && data.error) || `http_${response.status}`, line: `outcomes: link refused (${(data && data.error) || response.status})` };
}

/** Deletes everything this install sent (on the consented site), then forgets the install locally. */
async function forgetInstall({ baseUrl, fetchImpl = fetch, home = os.homedir() } = {}) {
  const sharing = share.readSharing(home);
  if (!sharing.install_id) { share.forgetLocal({ home }); return { deleted: false, reason: 'no_install' }; }
  const base = consentedSite(home, baseUrl);
  if (!base) return { deleted: false, reason: 'site_not_consented' };
  let response;
  try {
    response = await fetchImpl(`${base}/api/outcomes/v1/installations/${sharing.install_id}`, {
      method: 'DELETE',
      headers: { accept: 'application/json', 'x-aioson-install-secret': share.authSecret(sharing.install_secret) },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch (error) {
    return { deleted: false, reason: 'offline', error: String((error && error.message) || error).slice(0, 200) };
  }
  const data = await readJson(response);
  if ((response.ok && data && data.ok === true) || response.status === 404) {
    share.forgetLocal({ home });
    return { deleted: response.status !== 404, reason: response.status === 404 ? 'nothing_on_server' : 'deleted' };
  }
  return { deleted: false, reason: (data && data.error) || `http_${response.status}`, status: response.status };
}

module.exports = { previewOutbox, sendOutbox, linkInstall, forgetInstall, disabledByEnv, siteToken };
