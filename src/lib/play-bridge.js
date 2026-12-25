'use strict';

/**
 * The way from an AI session of the AIOSON Play to the Play itself: the address and the access
 * the Play puts in the environment of every session it opens. The access is worth only for the
 * project of that session and dies with it, so it is never printed, stored or sent anywhere but
 * to this computer. `aioson play:db` is the first command to use it.
 */

const URL_ENV = 'AIOSON_PLAY_DB_URL';
const ACCESS_ENV = 'AIOSON_PLAY_DB_ACCESS';
// The list of the Play's databases, written again whenever the project gains or loses one.
const DATABASES_ENV = 'AIOSON_PLAY_DATABASES';
// A request waits for the engine, for another one of the same project and for the disk.
const ANSWER_LIMIT_MS = 240000;

function insidePlay(env = process.env) {
  const value = String((env && env.AIOSON_PLAY) || '').trim().toLowerCase();
  return Boolean(value) && value !== '0' && value !== 'false';
}

/** Only this computer: whatever the variable says, the access never leaves it. */
function localUrl(value) {
  let url;
  try { url = new URL(String(value || '')); } catch { return null; }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return null;
  return url.href.replace(/\/+$/, '');
}

/** `{ url, access }`, or `{ reason }` when this session cannot ask the Play. */
function databaseBridge(env = process.env) {
  if (!insidePlay(env)) return { reason: 'outside_play' };
  const url = localUrl(env[URL_ENV]);
  const access = String(env[ACCESS_ENV] || '').trim();
  return url && access ? { url, access } : { reason: 'play_without_bridge' };
}

/**
 * One request to the Play. Resolves with the Play's own answer, refusals included, or with
 * `{ ok: false, error }` when there was no answer to read.
 */
async function askPlay(bridge, route, { method = 'GET', body, limitMs = ANSWER_LIMIT_MS } = {}) {
  let response;
  let answer;
  try {
    response = await fetch(`${bridge.url}/${route}`, {
      method,
      headers: {
        authorization: `Bearer ${bridge.access}`,
        ...(body ? { 'content-type': 'application/json' } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(limitMs)
    });
    answer = await response.json();
  } catch (error) {
    if (error && error.name === 'TimeoutError') return { ok: false, error: 'play_timeout' };
    return { ok: false, error: response ? 'play_answer_unreadable' : 'play_unreachable' };
  }
  if (answer && typeof answer === 'object' && typeof answer.ok === 'boolean') return answer;
  // How a Play that does not have the route yet refuses it. Nothing was done.
  const missing = response.status === 404 && answer && answer.error === 'not_found';
  return { ok: false, error: missing ? 'play_outdated' : 'play_answer_unreadable' };
}

module.exports = { insidePlay, databaseBridge, askPlay, DATABASES_ENV };
