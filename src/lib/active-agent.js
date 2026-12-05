'use strict';

// Which agent is acting right now — a runtime fact, never an install-time
// constant. The session guard used to be installed with `--agent='dev'` baked
// in by every `aioson install`/`update`, so a plan written by the planner was
// guarded with the dev's rules. `--agent=auto` (and an absent flag) resolves:
//
//   1. the harness event (`agent`, `agent_name`, `context.agent`);
//   2. `AIOSON_AGENT` in the environment — exact, set by whatever launched a
//      session for one agent;
//   3. THIS chat's activation — the agent's kernel (`.aioson/agents/<id>.md`)
//      every activation loads first, or the `context:brief` / `context:select
//      --agent=<name>` every agent kernel runs before acting:
//        a. the latest the read guard saw this chat (or this subagent) run,
//           kept in `.aioson/runtime/active-agents/<chat>.json`;
//        b. else the latest brief stamped with this chat (context:brief
//           writes the chat into its event) — the main thread only;
//      valid while the chat keeps working: ACTIVE_WINDOW_MS from its last
//      activity, not from the brief;
//   4. with no chat identity at all (a host that tells none), the project's
//      latest explicit activation in the window — best-effort, as before.
//
// The chat is the host's own id (TOOL_CAPS `chat_env`, src/lib/chat-session.js):
// a hook gets it in its payload (`session_id` for Claude Code and Codex,
// `conversationId` for Antigravity) and a command in its environment, mapped
// to the same key. Claude Code subagents share the parent's session id
// (measured in transcripts) but their hook payload carries `agent_id` and
// `agent_type` (measured live, 2.1.322; absent on the main thread) — the
// thread. The subagent's shell environment carries no such id (measured), so
// only the guard, which sees the subagent's own `context:brief` call, can
// tell which thread activated whom: a subagent owns only what it activated
// itself, and its brief never moves the main thread's agent.
//
// Returns `{ agent: null }` when nothing answers; the caller owns its fallback.

const fs = require('node:fs');
const path = require('node:path');
const { canonicalAgentId, normalizeAgentName } = require('../agents');

const ACTIVE_WINDOW_MS = 120 * 60 * 1000;
const AUTO = new Set(['', 'auto']);
const RECORDS_DIR = path.join('.aioson', 'runtime', 'active-agents');
const MAIN_THREAD = 'main';
const MAX_THREADS = 16;
// A chat's activity refreshes its record at most this often (one small write).
const TOUCH_EVERY_MS = 5 * 60 * 1000;
// A record nobody refreshed in this long is a chat that ended.
const RECORD_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
// A stamped brief older than this is never looked up.
const LOOKBACK_MS = 24 * 60 * 60 * 1000;
// A store held by a writer is waited on this long, never the 5 s a writer waits.
const DB_WAIT_MS = 200;
// How a subagent's brief row is matched to the thread the guard saw run it.
const SAME_ACTIVATION_MS = 2 * 60 * 1000;

// The variable through which each host names its chat to a shell command,
// for the hosts whose hook payload carries the same id (OpenCode's chat is
// its process, OPENCODE_PID — its payload id is not that).
const PAYLOAD_CHAT_VAR = { claude: 'CLAUDE_CODE_SESSION_ID', codex: 'CODEX_THREAD_ID', antigravity: 'ANTIGRAVITY_CONVERSATION_ID' };

function isAutoAgent(value) {
  return AUTO.has(normalizeAgentName(value || ''));
}

function agentFromEvent(event) {
  if (!event || typeof event !== 'object') return '';
  return event.agent || event.agent_name || (event.context && event.context.agent) || '';
}

function payloadChatId(event) {
  if (!event || typeof event !== 'object') return null;
  const value = event.session_id || event.sessionId || event.conversationId;
  return typeof value === 'string' && value.trim() && value.length <= 512 ? value.trim() : null;
}

function hostOfEvent(event, host) {
  const named = String(host || '').trim().toLowerCase();
  if (named) return named === 'agy' ? 'antigravity' : named;
  if (event && (event.toolCall || event.conversationId)) return 'antigravity';
  return 'claude';
}

function threadOf(event) {
  const value = event && typeof event === 'object' ? event.agent_id : null;
  return typeof value === 'string' && /^[\w.-]{1,64}$/.test(value) ? value : null;
}

/**
 * The chat a hook event or a command belongs to — `{ key, hosts, thread }`,
 * `thread` the subagent's id (null on the main thread) — or null when no
 * host names one. The environment answers first (the hook inherits it from
 * the same host as the command does); the payload's id fills the host's
 * variable when the environment lacks it.
 */
function chatIdentityOf({ event = null, env = process.env, host = null } = {}) {
  const { resolveChatIdentity } = require('./chat-session');
  const harness = hostOfEvent(event, host);
  const id = payloadChatId(event);
  const name = PAYLOAD_CHAT_VAR[harness];
  let source = env || {};
  if (id && name && !String(source[name] || '').trim() && !(harness === 'codex' && String(source.CODEX_SESSION_ID || '').trim())) {
    source = { ...source, [name]: id };
  }
  const identity = resolveChatIdentity(source);
  return identity ? { key: identity.key, hosts: identity.hosts, thread: threadOf(event) } : null;
}

// ─── The chat's activation record ────────────────────────────────────────────

function recordPath(root, key) {
  return path.join(root, RECORDS_DIR, `${key}.json`);
}

function readRecord(root, key) {
  if (!/^[a-f0-9]{16}$/.test(String(key || ''))) return null;
  try {
    const record = JSON.parse(fs.readFileSync(recordPath(root, key), 'utf8'));
    return record && record.chat === key && record.threads && typeof record.threads === 'object' ? record : null;
  } catch {
    return null;
  }
}

function writeRecord(root, record) {
  try {
    if (!fs.statSync(path.join(root, '.aioson')).isDirectory()) return;
  } catch {
    return; // a folder aioson was never installed in gets nothing
  }
  const file = recordPath(root, record.chat);
  const text = `${JSON.stringify(record, null, 2)}\n`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, text, 'utf8');
    fs.renameSync(temporary, file);
  } catch {
    try { fs.rmSync(temporary, { force: true }); } catch { /* gone */ }
    fs.writeFileSync(file, text, 'utf8');
  }
}

const timeOf = (value) => { const time = Date.parse(value || ''); return Number.isFinite(time) ? time : 0; };

// Ended chats leave their record behind; whoever records an activation clears
// the ones nobody refreshed in two weeks (the retention of chat records).
function pruneRecords(root, now) {
  const dir = path.join(root, RECORDS_DIR);
  let names;
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    const key = name.endsWith('.json') ? name.slice(0, -5) : '';
    const record = key ? readRecord(root, key) : null;
    if (record && now - timeOf(record.seen_at) <= RECORD_RETENTION_MS) continue;
    if (key || name.endsWith('.tmp')) { try { fs.rmSync(path.join(dir, name), { force: true }); } catch { /* best-effort */ } }
  }
}

/** Records that this chat's thread took `agent` over (the guard saw its brief). Best-effort. */
function noteActivation(root, identity, agent, { now = Date.now(), via = 'context' } = {}) {
  if (!root || !identity || isAutoAgent(agent)) return null;
  const id = canonicalAgentId(agent);
  if (!id || isAutoAgent(id)) return null;
  try {
    const record = readRecord(root, identity.key) || { chat: identity.key, hosts: identity.hosts, threads: {} };
    const at = new Date(now).toISOString();
    record.threads[identity.thread || MAIN_THREAD] = { agent: id, at, via };
    const kept = Object.entries(record.threads).sort((a, b) => timeOf(b[1].at) - timeOf(a[1].at)).slice(0, MAX_THREADS);
    record.threads = Object.fromEntries(kept);
    record.seen_at = at;
    writeRecord(root, record);
    pruneRecords(root, now);
    return record;
  } catch {
    return null;
  }
}

function lastActivity(record, entry) {
  return Math.max(timeOf(record && record.seen_at), timeOf(entry && entry.at));
}

/**
 * The chat kept working in this project: its record stays current. Only a
 * record still inside its window is renewed — a chat back from a long pause
 * is not its old agent until it activates one again. Throttled.
 */
function noteActivity(root, identity, { now = Date.now() } = {}) {
  if (!root || !identity) return;
  try {
    const record = readRecord(root, identity.key);
    if (!record) return;
    const seen = timeOf(record.seen_at);
    if (now - seen > ACTIVE_WINDOW_MS || now - seen < TOUCH_EVERY_MS) return;
    record.seen_at = new Date(now).toISOString();
    writeRecord(root, record);
  } catch { /* best-effort */ }
}

// ─── The runtime store, read-only ────────────────────────────────────────────

function openStore(targetDir) {
  const file = path.join(targetDir, '.aioson', 'runtime', 'aios.sqlite');
  if (!fs.existsSync(file)) return null;
  const Database = require('better-sqlite3');
  // Read-only, no schema, no migration, a short wait: a hook never queues behind a writer.
  return new Database(file, { readonly: true, fileMustExist: true, timeout: DB_WAIT_MS });
}

const ACTIVATION_ROWS = "((source = 'context_brief' AND event_type = 'brief_built') OR (source = 'context_select' AND event_type = 'selection_built'))";
const STAMP = (field) => `CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.activation${field}') END`;

function queryStore(targetDir, sql, params) {
  let db = null;
  try {
    db = openStore(targetDir);
    return db ? db.prepare(sql).all(...params) : [];
  } catch {
    return []; // a missing or locked runtime store never breaks a hook
  } finally {
    if (db) { try { db.close(); } catch { /* closed */ } }
  }
}

/** The latest brief stamped with this chat that no subagent of it ran, `{ agent, at }`, or null. */
function latestChatBrief(targetDir, key, now, record) {
  const rows = queryStore(targetDir,
    `SELECT agent_name, created_at FROM execution_events WHERE created_at >= ? AND ${ACTIVATION_ROWS} AND ${STAMP('.chat')} = ? ORDER BY created_at DESC LIMIT 20`,
    [new Date(now - LOOKBACK_MS).toISOString(), key]);
  const subagents = Object.entries((record && record.threads) || {}).filter(([thread]) => thread !== MAIN_THREAD).map(([, entry]) => entry);
  for (const row of rows) {
    const agent = row.agent_name ? canonicalAgentId(row.agent_name) : null;
    if (!agent) continue;
    const at = timeOf(row.created_at);
    if (subagents.some((entry) => entry.agent === agent && Math.abs(at - timeOf(entry.at)) <= SAME_ACTIVATION_MS)) continue;
    return { agent, at };
  }
  return null;
}

/** The project's latest explicit activation in the window — for a caller no host identifies. */
function latestProjectBrief(targetDir, now) {
  const rows = queryStore(targetDir,
    `SELECT agent_name FROM execution_events WHERE created_at >= ? AND ${ACTIVATION_ROWS} AND ${STAMP('')} IS NOT NULL ORDER BY created_at DESC LIMIT 1`,
    [new Date(now - ACTIVE_WINDOW_MS).toISOString()]);
  return rows[0] && rows[0].agent_name ? canonicalAgentId(rows[0].agent_name) : null;
}

/**
 * The stamp context:brief writes into its event: `{ chat, hosts }` for an
 * explicit `--agent`, null for none (the default agent of a bare brief
 * proves nothing). A subagent cannot be told from its shell environment
 * (measured), so the stamp carries the chat only.
 */
function activationStamp(agent, env = process.env) {
  if (!agent || isAutoAgent(agent)) return null;
  const { resolveChatIdentity } = require('./chat-session');
  const identity = resolveChatIdentity(env);
  return { chat: identity ? identity.key : null, hosts: identity ? identity.hosts : [] };
}

/**
 * @param {string} targetDir project root
 * @param {{ event?: object, env?: object, now?: number, host?: string }} [options]
 * @returns {Promise<{ agent: string|null, source: 'event'|'env'|'chat'|'runtime'|'none' }>}
 */
async function resolveActiveAgent(targetDir, options = {}) {
  const { event = null, env = process.env, now = Date.now(), host = null } = options;
  const none = { agent: null, source: 'none' };
  const fromEvent = agentFromEvent(event);
  if (fromEvent && !isAutoAgent(fromEvent)) return { agent: canonicalAgentId(fromEvent), source: 'event' };
  if (env && env.AIOSON_AGENT && !isAutoAgent(env.AIOSON_AGENT)) {
    return { agent: canonicalAgentId(env.AIOSON_AGENT), source: 'env' };
  }
  const identity = chatIdentityOf({ event, env, host });
  if (!identity) {
    const agent = latestProjectBrief(targetDir, now);
    return agent ? { agent, source: 'runtime' } : none;
  }
  const record = readRecord(targetDir, identity.key);
  const entry = record && record.threads[identity.thread || MAIN_THREAD];
  if (entry) return now - lastActivity(record, entry) <= ACTIVE_WINDOW_MS ? { agent: entry.agent, source: 'chat' } : none;
  // A subagent owns only what it activated itself.
  if (identity.thread) return none;
  const brief = latestChatBrief(targetDir, identity.key, now, record);
  if (brief && now - Math.max(brief.at, timeOf(record && record.seen_at)) <= ACTIVE_WINDOW_MS) return { agent: brief.agent, source: 'runtime' };
  return none;
}

module.exports = {
  ACTIVE_WINDOW_MS,
  isAutoAgent,
  chatIdentityOf,
  noteActivation,
  noteActivity,
  activationStamp,
  resolveActiveAgent
};
