'use strict';

/**
 * The fronts other sessions keep open in this folder.
 *
 * Each session already answers "which feature is mine?" for itself: a live
 * session (`live:start`, every AIOSON Play tab) from
 * `.aioson/runtime/live/<key>/feature.json`, a host chat from
 * `.aioson/runtime/chats/<key>.json`. What no command said was that ANOTHER
 * session is on a feature here: the "other chat" notice read only the chat
 * records, so two Play tabs never saw each other, and project-pulse.md — one
 * per project, rewritten by whoever ran `pulse:update` last — named the other
 * tab's feature to an agent that read it raw (measured: a phase session read
 * `active_feature: vps-server-setup` while it implemented ai-assisted-deploy).
 *
 * A front here is a live session whose run is still running in this project
 * and touched its state in the window, or a chat seen in the window, with a
 * feature of its own — never this process's own session or chat. Also never:
 *   - a live session whose recorded harness (`child_pid` in its state.json,
 *     set by a `live:start` that launched it) is no longer running: the run
 *     the database still calls running is a session that ended;
 *   - a front on a feature features.md closed (`done`, `abandoned`); a
 *     feature with no row there (a Simple Plan) is still a front;
 *   - the session that dispatched this process (AIOSON_PARENT_SESSION, set by
 *     the lane adapter for an orchestrated lane worker: adapters/base.js) —
 *     the worker is doing that session's work.
 */

const fs = require('node:fs/promises');
const path = require('node:path');
const { openRuntimeDb, resolveRuntimePaths } = require('../runtime-store');
const { readFileSafe, parseFeaturesMap, contextDir } = require('../preflight-engine');
const { resolveChatIdentity, otherActiveChats, describeChat, CHAT_ACTIVE_WINDOW_MS } = require('./chat-session');
const { ownSessionKey, liveSessionDir, readFeatureOfSessionDir } = require('./session-feature');

// What a lane worker's environment names its dispatching session by: a live
// session key, or `chat:<key>` for a host chat (adapters/base.js laneEnv).
const PARENT_SESSION_ENV = 'AIOSON_PARENT_SESSION';
const CLOSED_STATUSES = new Set(['done', 'abandoned']);

async function mtimeOf(file) {
  const stat = await fs.stat(file).catch(() => null);
  return stat ? stat.mtimeMs : 0;
}

/** The session that dispatched this process, or null (adapters/base.js laneEnv). */
function parentSession(env = process.env) {
  const value = String((env && env[PARENT_SESSION_ENV]) || '').trim();
  return value && value.length <= 256 ? value : null;
}

// A pid that names no running process. EPERM is a process of another user:
// running. Anything inconclusive counts as running — a front is never dropped on a guess.
function processGone(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return false;
  try {
    process.kill(value, 0);
    return false;
  } catch (error) {
    return Boolean(error && error.code === 'ESRCH');
  }
}

async function recordedHarnessPid(sessionDir) {
  try {
    const state = JSON.parse(await fs.readFile(path.join(sessionDir, 'state.json'), 'utf8'));
    return state && state.child_pid ? state.child_pid : null;
  } catch {
    return null;
  }
}

/** Running live sessions of this project other than `ownKey`: `[{ key, agent }]`. */
async function runningLiveSessions(targetDir, ownKey) {
  const handle = await openRuntimeDb(targetDir, { mustExist: true }).catch(() => null);
  if (!handle) return [];
  try {
    return handle.db.prepare(`
      SELECT session_key AS key, agent_name AS agent, MAX(started_at) AS started
      FROM agent_runs
      WHERE source = 'live' AND status = 'running' AND session_key IS NOT NULL
      GROUP BY session_key
    `).all().filter((row) => row.key && row.key !== ownKey);
  } catch {
    return [];
  } finally {
    try { handle.db.close(); } catch { /* already closed */ }
  }
}

/** A running live session as a front, or null: no open feature of its own, untouched in the window, or its harness gone. */
async function liveFront(session, { runtimeDir, closed, now, windowMs }) {
  const dir = liveSessionDir(runtimeDir, session.key);
  const feature = await readFeatureOfSessionDir(dir).catch(() => null);
  if (!feature || closed(feature)) return null;
  const seen = Math.max(await mtimeOf(path.join(dir, 'state.json')), await mtimeOf(path.join(dir, 'feature.json')));
  // A run the database still calls running but whose state nobody touched in the window is a session that died.
  if (!seen || now - seen > windowMs) return null;
  if (processGone(await recordedHarnessPid(dir))) return null;
  return { kind: 'live', key: session.key, feature, agent: session.agent || null, minutes_ago: Math.max(0, Math.round((now - seen) / 60000)) };
}

/**
 * `[{ kind: 'live'|'chat', key, feature, agent?, hosts?, minutes_ago }]`,
 * the most recent first. Best-effort: a missing or locked store is no front.
 */
async function otherActiveFronts(targetDir, { env = process.env, now = Date.now(), windowMs = CHAT_ACTIVE_WINDOW_MS } = {}) {
  const fronts = [];
  const { runtimeDir } = resolveRuntimePaths(targetDir);
  const parent = parentSession(env);
  const registry = parseFeaturesMap(await readFileSafe(path.join(contextDir(targetDir), 'features.md')));
  const closed = (feature) => CLOSED_STATUSES.has(String(registry.get(feature) || '').trim().toLowerCase());
  for (const session of await runningLiveSessions(targetDir, ownSessionKey(env))) {
    if (session.key === parent) continue;
    const front = await liveFront(session, { runtimeDir, closed, now, windowMs });
    if (front) fronts.push(front);
  }
  const chat = resolveChatIdentity(env);
  for (const other of await otherActiveChats(targetDir, chat ? chat.key : null, { now, windowMs }).catch(() => [])) {
    if (`chat:${other.chat}` === parent || closed(other.feature)) continue;
    fronts.push({ kind: 'chat', key: other.chat, feature: other.feature, hosts: other.hosts, minutes_ago: other.minutes_ago });
  }
  return fronts.sort((a, b) => a.minutes_ago - b.minutes_ago);
}

// The name a session opened without `--agent` runs under: it says nothing about who works there.
const GENERIC_AGENTS = new Set(['aioson', 'live', 'unknown']);

/** "another live session, @dev, 3 min ago" / "a codex chat, last seen 12 min ago" — the front as a person reads it. */
function describeFront(front) {
  if (!front) return 'another session';
  if (front.kind === 'chat') return describeChat({ hosts: front.hosts, minutes_ago: front.minutes_ago });
  const name = String(front.agent || '').replace(/^@/, '');
  const agent = name && !GENERIC_AGENTS.has(name.toLowerCase()) ? `, @${name}` : '';
  return `another live session${agent}, ${front.minutes_ago} min ago`;
}

/** One line naming every other front, or null: what a session must leave alone. */
function frontsLine(fronts) {
  if (!Array.isArray(fronts) || fronts.length === 0) return null;
  return fronts.map((front) => `${front.feature} (${describeFront(front)})`).join('; ');
}

module.exports = { otherActiveFronts, describeFront, frontsLine };
