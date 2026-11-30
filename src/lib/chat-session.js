'use strict';

/**
 * The chat a command runs in, when no live session launched it.
 *
 * Two plain chats on one folder shared every "which feature am I on?" answer:
 * `active_feature` in project-pulse.md, the project-level dev-state and the
 * last handoff are one per project, so whichever chat wrote last answered for
 * both — and the other chat continued that feature as its own. A live session
 * (`live:start`) keeps its own feature (session-feature.js); a chat opened
 * straight in its host had none.
 *
 * Every host measured tells a shell command its model runs which chat it
 * belongs to, through the environment (TOOL_CAPS `chat_env`). The CLI keeps
 * one small record per chat and per project:
 *
 *   .aioson/runtime/chats/<key>.json
 *     { chat, hosts, window?, feature, bound_at, bound_by, inherited_from?,
 *       seen_at, superseded_by? }
 *
 * written when a command of that chat names a feature, read back before the
 * project-wide pointers.
 *
 * Hosts nest: a Codex started from a Claude Code chat inherits
 * CLAUDE_CODE_SESSION_ID and adds its own CODEX_THREAD_ID (measured). The key
 * is therefore every host variable present, together: the inner chat never
 * takes the outer chat's record, and two inner chats under one outer chat
 * stay apart.
 *
 * `/clear` in Claude Code starts a new conversation inside the same process:
 * CLAUDE_CODE_SESSION_ID changes, CLAUDE_PID does not (measured on 2.1.322, in
 * the SessionStart hook and in the shell commands, before and after). The
 * conversation before the clear became "another chat" whose feature was not
 * this one's. A chat therefore also names its WINDOW — the host process, where
 * the host exports one (WINDOW_ENV) — and each window keeps a pointer to the
 * conversation that last spoke in it:
 *
 *   .aioson/runtime/chats/windows/<window>.json   { window, chat, at }
 *
 * set at every SessionStart (startup, resume) and at every record written. At
 * a SessionStart `clear` the new conversation takes the feature of the one the
 * pointer names, and that record is marked `superseded_by` (no other session
 * works there any more). Only the clear moves a feature, and only from the
 * conversation that ran in this very window right before: another process is
 * another window, and a later process that got a reused pid re-points the
 * window at its own startup.
 */

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { TOOL_CAPS } = require('./tool-capabilities');

const CHATS_DIR = path.join('.aioson', 'runtime', 'chats');
const WINDOWS_DIR = 'windows';

// The variable naming the host process a chat runs in, for a host where one
// process holds one conversation at a time and the conversation id changes
// inside it. Claude Code: CLAUDE_PID, equal before and after `/clear`
// (measured). Codex exports no process variable (none in the 0.172 binary,
// and its SessionStart payload names no previous thread), so a Codex clear or
// fork stays a chat of its own. OpenCode's chat already is its process.
const WINDOW_ENV = { claude: ['CLAUDE_PID'] };

// Another chat counts as working beside this one while its last command that
// named a feature is this recent: one working day. Past it, its pointer in the
// pulse is history, and the pulse answers as it always did.
const CHAT_ACTIVE_WINDOW_MS = 12 * 60 * 60 * 1000;

// A record nobody refreshed in two weeks is a chat that ended.
const CHAT_RECORD_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

const MAX_ENV_VALUE = 512;
const KEY_RE = /^[a-f0-9]{16}$/;

let sources = null;

// [{ host, names }], one variable belonging to one host: two registry entries
// of the same binary (agy, antigravity) declare the same one.
function chatEnvSources() {
  if (sources) return sources;
  const taken = new Set();
  sources = [];
  for (const [host, caps] of Object.entries(TOOL_CAPS)) {
    const names = (Array.isArray(caps.chat_env) ? caps.chat_env : []).filter((name) => !taken.has(name));
    if (names.length === 0) continue;
    for (const name of names) taken.add(name);
    sources.push({ host, names });
  }
  return sources;
}

function envValue(env, name) {
  const value = String((env && env[name]) || '').trim();
  return value && value.length <= MAX_ENV_VALUE ? value : null;
}

const hashOf = (parts) => crypto.createHash('sha256').update(parts.sort().join('\n')).digest('hex').slice(0, 16);

/**
 * The chat this process runs in: `{ key, hosts, window }`, or null when no
 * host told it (a terminal of its own, an unmeasured host). `key` is the
 * conversation (unchanged meaning: every host's chat id, together). `window`
 * is the host process holding it, or null where no host of the chat exports
 * its process: the same parts, with a host's process in place of its chat id.
 */
function resolveChatIdentity(env = process.env) {
  const parts = [];
  const windowParts = [];
  const hosts = [];
  let anchored = false;
  for (const { host, names } of chatEnvSources()) {
    const name = names.find((candidate) => envValue(env, candidate));
    if (!name) continue;
    parts.push(`${host}=${envValue(env, name)}`);
    hosts.push(host);
    const anchor = (WINDOW_ENV[host] || []).map((candidate) => envValue(env, candidate)).find(Boolean);
    if (anchor) anchored = true;
    windowParts.push(anchor ? `${host}@process=${anchor}` : `${host}=${envValue(env, name)}`);
  }
  if (parts.length === 0) return null;
  return { key: hashOf(parts), hosts, window: anchored ? hashOf(windowParts) : null };
}

function chatsDir(targetDir) {
  return path.join(targetDir, CHATS_DIR);
}

function chatRecordPath(targetDir, key) {
  return path.join(chatsDir(targetDir), `${key}.json`);
}

function parseRecord(text, key) {
  try {
    const record = JSON.parse(text);
    if (!record || typeof record !== 'object' || record.chat !== key) return null;
    return record;
  } catch {
    return null;
  }
}

async function readChatRecord(targetDir, key) {
  if (!KEY_RE.test(String(key || ''))) return null;
  const text = await fs.readFile(chatRecordPath(targetDir, key), 'utf8').catch(() => null);
  return text ? parseRecord(text, key) : null;
}

async function listChatRecords(targetDir) {
  const entries = await fs.readdir(chatsDir(targetDir)).catch(() => []);
  const records = [];
  for (const entry of entries) {
    const key = entry.endsWith('.json') ? entry.slice(0, -5) : '';
    if (!KEY_RE.test(key)) continue;
    const record = await readChatRecord(targetDir, key);
    if (record) records.push(record);
  }
  return records;
}

function seenAt(record) {
  const time = Date.parse(record && record.seen_at);
  return Number.isFinite(time) ? time : 0;
}

function windowPointerPath(targetDir, windowKey) {
  return path.join(chatsDir(targetDir), WINDOWS_DIR, `${windowKey}.json`);
}

// Ended chats leave their record behind, and ended windows their pointer;
// whoever writes clears them.
async function pruneChatRecords(targetDir, now) {
  for (const record of await listChatRecords(targetDir)) {
    if (now - seenAt(record) <= CHAT_RECORD_RETENTION_MS) continue;
    await fs.rm(chatRecordPath(targetDir, record.chat), { force: true }).catch(() => {});
  }
  const windowsDir = path.join(chatsDir(targetDir), WINDOWS_DIR);
  for (const entry of await fs.readdir(windowsDir).catch(() => [])) {
    const file = path.join(windowsDir, entry);
    const pointer = await readJson(file);
    const at = Date.parse(pointer && pointer.at);
    if (!Number.isFinite(at) || now - at > CHAT_RECORD_RETENTION_MS) await fs.rm(file, { force: true }).catch(() => {});
  }
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

// Written whole and renamed into place, so a reader never sees half a file;
// the rename can lose to a reader holding the file on Windows, and the direct
// write that follows is still one small write.
async function writeRecord(targetDir, record) {
  await writeWhole(chatRecordPath(targetDir, record.chat), record);
}

async function writeWhole(target, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    await fs.writeFile(temporary, text, 'utf8');
    await fs.rename(temporary, target);
  } catch {
    await fs.rm(temporary, { force: true }).catch(() => {});
    await fs.writeFile(target, text, 'utf8');
  }
}

// A folder aioson was never installed in gets no `.aioson/` from a command
// that merely named a feature there, nor from a hook that merely started.
function installedIn(targetDir) {
  return fs.stat(path.join(targetDir, '.aioson')).then((stat) => stat.isDirectory()).catch(() => false);
}

/**
 * Records the feature this chat named. `feature` is an already validated
 * slug. Every call refreshes `seen_at`: it is how another chat knows this one
 * is still working. A record written again is current: a `superseded_by` it
 * carried (its window was cleared) goes.
 */
async function writeChatFeature(targetDir, identity, feature, { source = null, now = Date.now(), inheritedFrom = null, boundAt = null } = {}) {
  if (!identity || !KEY_RE.test(identity.key) || !feature) return null;
  if (!(await installedIn(targetDir))) return null;
  const previous = await readChatRecord(targetDir, identity.key);
  const at = new Date(now).toISOString();
  const record = {
    chat: identity.key,
    hosts: identity.hosts,
    ...(identity.window ? { window: identity.window } : {}),
    feature,
    bound_at: previous && previous.feature === feature && previous.bound_at ? previous.bound_at : (boundAt || at),
    bound_by: source || null,
    ...(inheritedFrom ? { inherited_from: inheritedFrom } : {}),
    seen_at: at
  };
  await writeRecord(targetDir, record);
  await noteChatWindow(targetDir, identity, { now }).catch(() => {});
  await pruneChatRecords(targetDir, now).catch(() => {});
  return { record, previous: previous ? previous.feature || null : null };
}

/**
 * The window of `identity` now holds this conversation. Called at every
 * SessionStart and every record written; a no-op for a chat with no window.
 * `resumed`: a conversation brought back (SessionStart `resume`) works again,
 * so a `superseded_by` its record carried from an earlier clear goes.
 */
async function noteChatWindow(targetDir, identity, { now = Date.now(), resumed = false } = {}) {
  if (!identity || !KEY_RE.test(String(identity.window || '')) || !KEY_RE.test(identity.key)) return false;
  if (!(await installedIn(targetDir))) return false;
  await writeWhole(windowPointerPath(targetDir, identity.window), { window: identity.window, chat: identity.key, at: new Date(now).toISOString() });
  const own = resumed ? await readChatRecord(targetDir, identity.key) : null;
  if (own && own.superseded_by) {
    const { superseded_by: _cleared, ...current } = own;
    await writeRecord(targetDir, current);
  }
  return true;
}

/** The conversation a window held last: `{ window, chat, at }`, or null. */
async function readWindowPointer(targetDir, windowKey) {
  if (!KEY_RE.test(String(windowKey || ''))) return null;
  const pointer = await readJson(windowPointerPath(targetDir, windowKey));
  return pointer && pointer.window === windowKey && KEY_RE.test(String(pointer.chat || '')) ? pointer : null;
}

/**
 * A SessionStart `clear`: the conversation that just started takes the
 * feature of the one its window held before, which is marked
 * `superseded_by` — it no longer works anywhere. Nothing moves when the
 * window pointer names no other conversation of this very window, when that
 * one named no feature in the active window, or when this conversation
 * already has one. `{ feature, from }`, or null.
 */
async function inheritClearedChat(targetDir, identity, { now = Date.now(), windowMs = CHAT_ACTIVE_WINDOW_MS } = {}) {
  if (!identity || !identity.window || !(await installedIn(targetDir))) return null;
  const pointer = await readWindowPointer(targetDir, identity.window);
  const previous = pointer && pointer.chat !== identity.key ? await readChatRecord(targetDir, pointer.chat) : null;
  const own = await readChatRecord(targetDir, identity.key);
  let inherited = null;
  if (previous && previous.feature && previous.window === identity.window && !previous.superseded_by
    && now - seenAt(previous) <= windowMs && !(own && own.feature)) {
    await writeChatFeature(targetDir, identity, previous.feature, { source: 'clear', now, inheritedFrom: previous.chat, boundAt: previous.bound_at });
    await writeRecord(targetDir, { ...previous, superseded_by: identity.key });
    inherited = { feature: previous.feature, from: previous.chat };
  }
  await noteChatWindow(targetDir, identity, { now });
  return inherited;
}

/**
 * The other chats of this folder that named a feature within the window,
 * newest first: `[{ chat, hosts, feature, seen_at, minutes_ago }]`. A chat
 * whose window was cleared since (`superseded_by`) works nowhere.
 */
async function otherActiveChats(targetDir, ownKey, { now = Date.now(), windowMs = CHAT_ACTIVE_WINDOW_MS } = {}) {
  return (await listChatRecords(targetDir))
    .filter((record) => record.chat !== ownKey && record.feature && !record.superseded_by && now - seenAt(record) <= windowMs)
    .sort((a, b) => seenAt(b) - seenAt(a))
    .map((record) => ({
      chat: record.chat,
      hosts: Array.isArray(record.hosts) ? record.hosts : [],
      feature: record.feature,
      seen_at: record.seen_at,
      minutes_ago: Math.max(0, Math.round((now - seenAt(record)) / 60000))
    }));
}

/** "a Codex chat, 12 min ago" — the other chat as a person reads it. */
function describeChat(chat) {
  const hosts = chat && chat.hosts && chat.hosts.length ? chat.hosts.join('+') : 'another';
  const ago = chat && Number.isFinite(chat.minutes_ago) ? `, last seen ${chat.minutes_ago} min ago` : '';
  return `a ${hosts} chat${ago}`;
}

module.exports = {
  CHATS_DIR,
  CHAT_ACTIVE_WINDOW_MS,
  CHAT_RECORD_RETENTION_MS,
  WINDOW_ENV,
  chatEnvSources,
  resolveChatIdentity,
  readChatRecord,
  listChatRecords,
  writeChatFeature,
  noteChatWindow,
  readWindowPointer,
  inheritClearedChat,
  otherActiveChats,
  describeChat,
  // A live session's feature file is written the same way (session-feature.js).
  writeWhole
};
