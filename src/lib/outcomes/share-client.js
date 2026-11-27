'use strict';

/**
 * The only code that talks to aioson.com about outcomes.
 *
 *   POST   /api/outcomes/v1/reports                  the linted markdown, in batches
 *                                                    (X-Aioson-Install-Id + derived secret)
 *   POST   /api/outcomes/v1/link                     joins the install to the account
 *                                                    (Bearer token of `aioson auth login`)
 *   DELETE /api/outcomes/v1/installations/{id}       deletes everything sent (LGPD)
 *
 * Nothing is sent unless sharing is `on` (share.js), and nothing that fails
 * lintPayload is sent. A queue of any size goes out in batches that fit the
 * limits; a delivery that cannot pass (locally, or refused by the server with
 * its index) is set aside instead of blocking the rest forever. A 410 means
 * the person deleted this install on the site: it is forgotten here too.
 * Every call is bounded by a timeout and returns a result; none throws.
 */

const os = require('node:os');
const share = require('./share');
const { buildPayload, lintPayload, deliveryErrors, batchDeliveries } = require('./share-payload');

const TIMEOUT_MS = 15000;
const MAX_BATCHES = 50;

function disabledByEnv(env = process.env) {
  if (env.NODE_TEST_CONTEXT) return 'test_run';
  return ['0', 'false', 'off', 'no'].includes(String(env.AIOSON_OUTCOME_SHARE || '').trim().toLowerCase()) ? 'disabled_by_env' : null;
}

/** The site `aioson auth login` uses (aioson.com unless configured); null when unusable. */
async function siteBase() {
  try {
    const { readConfig, resolveSite } = require('../../commands/config');
    return resolveSite(await readConfig(), {}, null).baseUrl;
  } catch {
    return null;
  }
}

async function siteToken(baseUrl) {
  try {
    const { readConfig, resolveSite } = require('../../commands/config');
    const site = resolveSite(await readConfig(), {}, null);
    return site.baseUrl === baseUrl ? site.token : null;
  } catch {
    return null;
  }
}

async function readJson(response) {
  try { return await response.json(); } catch { return null; }
}

/** The markdown that the next send would carry (first batch), or null when the outbox is empty. */
function previewOutbox({ home = os.homedir(), aiosonVersion = null, locale, now = Date.now() } = {}) {
  const deliveries = share.readOutbox(home).filter((d) => deliveryErrors(d).length === 0);
  if (deliveries.length === 0) return null;
  const lang = locale || share.readSharing(home).locale;
  return batchDeliveries(deliveries, { aiosonVersion, locale: lang, now })[0] || buildPayload(deliveries, { aiosonVersion, locale: lang, now });
}

/** Sets aside the deliveries that cannot be sent; returns the sendable ones and how many were dropped. */
function sendableOutbox(home) {
  const all = share.readOutbox(home);
  const bad = all.filter((d) => deliveryErrors(d).length > 0).map((d) => d.id);
  share.dropFromOutbox(bad, home);
  return { deliveries: all.filter((d) => !bad.includes(d.id)), dropped: bad.length };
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

/** One batch: { sent, dropped, stop, reason, linked? } */
async function sendOneBatch({ base, home, batch, fetchImpl }) {
  // The person may have turned sharing off while this sender was running.
  const sharing = share.readSharing(home);
  if (sharing.state !== 'on') return { sent: 0, dropped: 0, stop: true, reason: 'not_shared' };
  const lint = lintPayload(batch.markdown);
  if (!lint.ok) {
    share.dropFromOutbox(batch.payload.deliveries.map((d) => d.id), home);
    return { sent: 0, dropped: batch.payload.deliveries.length, stop: false, reason: 'lint_failed' };
  }
  let response;
  try {
    response = await postBatch({ base, sharing, markdown: batch.markdown, fetchImpl });
  } catch (error) {
    return { sent: 0, dropped: 0, stop: true, reason: 'offline', error: String((error && error.message) || error).slice(0, 200) };
  }
  const data = await readJson(response);
  const ids = batch.payload.deliveries.map((d) => d.id);
  if (response.ok && data && data.ok === true) {
    share.dropFromOutbox(ids, home);
    return { sent: ids.length, dropped: 0, stop: false, reason: data.duplicate ? 'duplicate' : 'sent', linked: data.linked };
  }
  if (response.status === 410) {
    share.forgetLocal({ home });
    return { sent: 0, dropped: 0, stop: true, reason: 'install_deleted' };
  }
  const refused = response.status === 400 ? refusedIndices(data && data.issues).map((i) => ids[i]).filter(Boolean) : [];
  if (refused.length > 0) {
    share.dropFromOutbox(refused, home);
    return { sent: 0, dropped: refused.length, stop: false, reason: 'refused_deliveries' };
  }
  return { sent: 0, dropped: 0, stop: true, reason: (data && data.error) || `http_${response.status}`, status: response.status };
}

/**
 * sendOutbox({ baseUrl, fetchImpl, home, env, aiosonVersion, locale })
 * → { sent, dropped, batches, reason }
 */
async function sendOutbox({ baseUrl, fetchImpl = fetch, home = os.homedir(), env = process.env, aiosonVersion = null, locale, now = Date.now() } = {}) {
  const blocked = disabledByEnv(env);
  if (blocked) return { sent: 0, dropped: 0, batches: 0, reason: blocked };
  if (share.readSharing(home).state !== 'on') return { sent: 0, dropped: 0, batches: 0, reason: 'not_shared' };
  const base = baseUrl || await siteBase();
  if (!base) return { sent: 0, dropped: 0, batches: 0, reason: 'no_site' };
  const total = { sent: 0, dropped: 0, batches: 0, reason: 'empty', linked: undefined };
  for (let round = 0; round < MAX_BATCHES; round += 1) {
    const { deliveries, dropped } = sendableOutbox(home);
    total.dropped += dropped;
    if (deliveries.length === 0) break;
    const lang = locale || share.readSharing(home).locale;
    const [batch] = batchDeliveries(deliveries, { aiosonVersion, locale: lang, now });
    const result = await sendOneBatch({ base, home, batch, fetchImpl });
    total.batches += 1;
    total.sent += result.sent;
    total.dropped += result.dropped;
    total.reason = result.reason;
    if (result.linked !== undefined) total.linked = result.linked;
    if (result.stop) return { ...total, ...(result.error ? { error: result.error } : {}), ...(result.status ? { status: result.status } : {}) };
  }
  await afterSend({ base, home, fetchImpl, now, sent: total.sent, linked: total.linked });
  return total;
}

/** Keeps the local "linked" flag true to the server, and links once the install exists there. */
async function afterSend({ base, home, fetchImpl, now, sent, linked }) {
  if (sent === 0) return;
  const current = share.readSharing(home);
  const next = { ...current, last_sent_at: new Date(now).toISOString() };
  if (linked === true && !current.linked_at) next.linked_at = next.last_sent_at;
  if (linked === false) next.linked_at = null;
  share.writeSharing(next, home);
  if (linked === false) {
    const token = await siteToken(base);
    if (token) await linkInstall({ baseUrl: base, token, fetchImpl, home, env: {}, sendSite: base });
  }
}

/** Joins this install to the account the token belongs to; quiet when there is no install. */
async function linkInstall({ baseUrl, token, fetchImpl = fetch, home = os.homedir(), env = process.env, sendSite } = {}) {
  const sharing = share.readSharing(home);
  if (!sharing.install_id || !token) return { linked: false, reason: 'no_install', line: null };
  if (disabledByEnv(env)) return { linked: false, reason: disabledByEnv(env), line: null };
  // The install belongs to the site the sends go to; a login elsewhere never sees it.
  const site = sendSite === undefined ? await siteBase() : sendSite;
  if (site && baseUrl !== site) return { linked: false, reason: 'other_site', line: null };
  let response;
  try {
    response = await fetchImpl(`${baseUrl}/api/outcomes/v1/link`, {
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
    share.writeSharing({ ...share.readSharing(home), linked_at: new Date().toISOString() }, home);
    return { linked: true, reason: 'linked', line: 'outcomes: the results this machine shared are now linked to your account' };
  }
  if (response.status === 410) {
    share.forgetLocal({ home });
    return { linked: false, reason: 'install_deleted', line: 'outcomes: this install was deleted on the site; sharing is off here too' };
  }
  // An install that never sent anything is unknown to the server: the first send links it.
  if (response.status === 404) return { linked: false, reason: 'not_sent_yet', line: null };
  return { linked: false, reason: (data && data.error) || `http_${response.status}`, line: `outcomes: link refused (${(data && data.error) || response.status})` };
}

/** Deletes everything this install sent, then forgets the install locally. */
async function forgetInstall({ baseUrl, fetchImpl = fetch, home = os.homedir() } = {}) {
  const sharing = share.readSharing(home);
  if (!sharing.install_id) { share.forgetLocal({ home }); return { deleted: false, reason: 'no_install' }; }
  const base = baseUrl || await siteBase();
  if (!base) return { deleted: false, reason: 'no_site' };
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

module.exports = { previewOutbox, sendOutbox, linkInstall, forgetInstall, disabledByEnv, siteBase, refusedIndices };
