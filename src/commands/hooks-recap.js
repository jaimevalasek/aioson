'use strict';

/**
 * aioson hooks:recap [projectDir] --source=<tool> [--when=compact|always|startup] [--session=<id>] --json
 *
 * Claude Code SessionStart hook (matcher `compact`). After the conversation is
 * compacted, injects the session checkpoint rebuilt from the events the hooks
 * recorded before it (src/lib/compaction-recap.js): agent, feature, workflow
 * stage and the next step on record, files changed, commands still failing,
 * last test result, plan, continuity notes. A new conversation (startup,
 * resume, clear, fork — or `--when=startup`) gets one notice when other
 * sessions work in this folder (src/lib/open-fronts.js) or its agents and this
 * CLI know each other by different names (src/template-version-status.js), and
 * `{}` otherwise.
 * Its own chat is the payload's `session_id` when the hook's environment
 * lacks the host's variable; its host process keeps a pointer to it, so a
 * Claude Code `/clear` hands the cleared conversation's feature to the new
 * one (src/lib/chat-session.js) instead of naming it another session's.
 *
 * The checkpoint speaks for one harness session: the session_id of the
 * SessionStart payload (Claude Code, Codex), `--session` (the OpenCode
 * plugin), or — on demand with neither — the session that recorded last. The
 * per-agent hooks run is shared by every window, lane and day on the project;
 * reading it whole gave a new session yesterday's files and claims. Rows with
 * no session_id (written before 1.74, or by a harness that sends none) still
 * count on the session's own run, from the previous compaction on — a session
 * whose run carried on across `aioson update` gets its checkpoint back.
 *
 * Codex's SessionStart hook (matcher `compact`) speaks the same payload and
 * envelope. OpenCode has no shell hook: its AIOSON plugin calls
 * `--when=always --session=<id> --json` around a compaction and reads the bare
 * context. The same flag, as text, is the on-demand door a kernel uses right
 * after `/compact` when no hook is installed. The data layer is the same; only
 * the door differs.
 *
 * Like context:guard it answers on the hook's stdout channel, so every failure
 * is an empty injection, never a non-hook envelope — it must never block.
 */

const fs = require('node:fs');
const path = require('node:path');
const { resolveProjectRoot, resolveTargetDir } = require('../lib/project-root');
const { openRuntimeDb, resolveRuntimePaths, readAgentSession, withShortDbWait } = require('../runtime-store');

// A recap runs inside the harness's session start or compaction hook, which
// the session waits for: a db another writer holds costs the notice, never
// seconds of the session (same budget as hooks:emit).
const HOOK_DB_WAIT_MS = 750;
const { resolveLauncherLiveSession } = require('./live');
const { buildDevResumeData, listOpenDevThreads } = require('../lib/dev-resume');
const { featureNamedByCommands, readSessionFeature, ownSessionKey } = require('../lib/session-feature');
const { buildCompactionRecap, sessionAgent } = require('../lib/compaction-recap');
const { compactionPressure, pressureNotice } = require('../lib/compaction-pressure');
const { readStdin, hookAgentHandle } = require('./hooks-emit');
const { otherActiveFronts, frontsLine } = require('../lib/open-fronts');
const { TOOL_CAPS } = require('../lib/tool-capabilities');
const { resolveChatIdentity, noteChatWindow, inheritClearedChat } = require('../lib/chat-session');
const { laneFeature } = require('./feature-current');
const { inspectTemplateVersion, sessionTemplateWarning } = require('../template-version-status');

const MAX_EVENTS = 2000;
const WHEN_VALUES = ['compact', 'always', 'startup'];
// A new conversation (Claude Code: startup/resume/clear; Codex adds fork):
// nothing to restore, but another session working in this folder is said
// before the first edit — measured: a Play tab took the pulse's
// `active_feature`, another tab's front, for its own.
const STARTUP_SOURCES = new Set(['startup', 'resume', 'clear', 'fork']);
// A session's events may sit in more than one run (one window's SessionEnd
// closed the shared hooks run while another kept going): every live run still
// open, or opened within this span, is searched for the session.
const SESSION_LOOKBACK_MS = 3 * 24 * 60 * 60 * 1000;
const SESSION_ID_SQL = "CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.session_id') END";

// Tools with a Claude-style SessionStart hook — Claude Code, Codex, and by
// default any harness that copies that format — get its envelope; the
// OpenCode plugin, which calls on demand, gets the bare context. `notice` is
// for the person, not the model: Claude Code shows a SessionStart hook's
// `systemMessage` to the user. No other harness is known to, so there the
// measurement travels only as a line of the context.
function formatForTool(tool, additionalContext, notice = null) {
  switch (tool) {
    case 'opencode':
      return { additionalContext };
    // agy's SessionStart injects steps; a systemMessage persists in the conversation.
    case 'antigravity':
    case 'agy':
      return { injectSteps: [{ systemMessage: { systemMessage: additionalContext } }] };
    case 'claude':
      return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext }, ...(notice ? { systemMessage: notice } : {}) };
    case 'codex':
    default:
      return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } };
  }
}

function contextOf(response) {
  if (!response) return null;
  if (response.hookSpecificOutput) return response.hookSpecificOutput.additionalContext || null;
  return response.additionalContext || null;
}

// The run the hooks write to: the launcher's live session, else the per-agent
// session `hooks:emit` auto-starts (`source: 'live'`). Same predicate as
// hooks-emit — an agent's own official run is a different run, and reading it
// here would rebuild the checkpoint from events the hooks never wrote there.
async function sessionRunKey(targetDir, runtimeDir, source, handle) {
  const live = await resolveLauncherLiveSession(targetDir, runtimeDir, { source });
  if (live) return live.runKey;
  const session = await readAgentSession(runtimeDir, handle);
  return session && !session.finished && session.source === 'live' && session.runKey ? session.runKey : null;
}

function sessionIdOf(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** The harness session that recorded last on the run: the on-demand door's best guess. */
function latestSessionId(handle, runKey) {
  if (!handle || !runKey) return null;
  const row = handle.db.prepare(`
    SELECT ${SESSION_ID_SQL} AS sid FROM agent_events
    WHERE run_key = ? AND ${SESSION_ID_SQL} IS NOT NULL
    ORDER BY id DESC LIMIT 1
  `).get(runKey);
  return row && row.sid ? String(row.sid) : null;
}

// A row with no session_id was written before 1.74 stamped one — a session that
// kept running across `aioson update` — or by a harness that sends none. It
// counts for the session only on the run the session writes to, and only from
// the previous compaction on: before that it could be any window's.
function readScopedRows(handle, runKey, sessionId) {
  const since = new Date(Date.now() - SESSION_LOOKBACK_MS).toISOString();
  return handle.db.prepare(`
    SELECT event_type, message, payload_json, sid FROM (
      SELECT id, event_type, message, payload_json, ${SESSION_ID_SQL} AS sid FROM agent_events
      WHERE (run_key IN (SELECT run_key FROM agent_runs WHERE source = 'live' AND (status = 'running' OR started_at >= ?))
          AND ${SESSION_ID_SQL} = ?)
        OR (run_key = ? AND ${SESSION_ID_SQL} IS NULL)
      ORDER BY id DESC LIMIT ?
    ) ORDER BY id ASC
  `).all(since, sessionId, runKey || null, MAX_EVENTS);
}

/** The session's own rows, and the unstamped ones from the previous compaction marker on. */
function withinStretch(rows) {
  const markers = rows.map((row, index) => (row.event_type === 'compaction' ? index : -1)).filter((index) => index !== -1);
  const start = markers.length > 1 ? markers[markers.length - 2] : 0;
  return rows.filter((row, index) => row.sid != null || index >= start);
}

function readSessionEvents(handle, { runKey, sessionId }) {
  if (!handle) return [];
  if (sessionId) return withinStretch(readScopedRows(handle, runKey, sessionId));
  if (!runKey) return [];
  return handle.db.prepare(`
    SELECT event_type, message, payload_json FROM (
      SELECT id, event_type, message, payload_json FROM agent_events
      WHERE run_key = ? ORDER BY id DESC LIMIT ?
    ) ORDER BY id ASC
  `).all(runKey, MAX_EVENTS);
}

// Every compaction the session recorded, with its time. Its own read: a session
// that compacts every few minutes is the one that outgrows MAX_EVENTS, and the
// count has to be the session's, not the window's. Only markers stamped with
// the session count — on a shared run the unstamped ones could be any window's.
function readCompactionMarkers(handle, sessionId) {
  if (!handle || !sessionId) return [];
  const since = new Date(Date.now() - SESSION_LOOKBACK_MS).toISOString();
  return handle.db.prepare(`
    SELECT event_type, payload_json, created_at FROM agent_events
    WHERE event_type = 'compaction'
      AND run_key IN (SELECT run_key FROM agent_runs WHERE source = 'live' AND (status = 'running' OR started_at >= ?))
      AND ${SESSION_ID_SQL} = ?
    ORDER BY id ASC
  `).all(since, sessionId);
}

function continuityFor(targetDir, resume) {
  if (!resume || !resume.feature_slug) return null;
  const relative = `.aioson/mappings/${resume.feature_slug}/continuity.md`;
  return fs.existsSync(path.join(targetDir, relative)) ? relative : null;
}

/** The stage the workflow engine has on record (`workflow.state.json` → `current`), or null. */
function workflowStage(targetDir) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(targetDir, '.aioson', 'context', 'workflow.state.json'), 'utf8'));
    if (!state || typeof state.current !== 'string' || !state.current.trim()) return null;
    return { stage: state.current.trim(), feature: state.featureSlug || null, mode: state.mode || null, classification: state.classification || null };
  } catch {
    return null;
  }
}

/** The artifact the session's agent owes, per the handoff contract (project-relative). */
async function canonicalArtifacts(agent, targetDir, workflow, resume) {
  if (!agent || agent === '@dev') return [];
  const featureSlug = (workflow && workflow.feature) || (resume && resume.feature_slug) || null;
  const { getCanonicalArtifactsForAgent } = require('../handoff-contract');
  const list = await getCanonicalArtifactsForAgent(agent, targetDir, {
    mode: (workflow && workflow.mode) || (featureSlug ? 'feature' : 'project'),
    featureSlug,
    classification: workflow && workflow.classification
  });
  return Array.isArray(list) ? list.map((file) => path.relative(targetDir, file).replace(/\\/g, '/')) : [];
}

/**
 * The front this session is on, and the fronts open in the folder.
 *
 * A plain chat (no `live:start`) names its front through its own recorded
 * commands (`dev:state:write --feature=…` and the like). The project-wide
 * pointers — the last handoff, the project-level dev-state — are the last chat
 * to write: with two fronts open, a resume read from them would hand this
 * session another chat's feature and next step, so it is dropped and the
 * checkpoint says to ask instead (measured: two chats on one folder, each
 * checkpoint named no feature while both sessions' commands named theirs).
 */
async function recapFront(targetDir, events, sessionScoped, env) {
  const open = (await listOpenDevThreads(targetDir).catch(() => [])).filter((thread) => !thread.stale);
  const openSlugs = open.map((thread) => thread.feature);
  const session = await readSessionFeature(targetDir, env).catch(() => null);
  const own = session?.feature || (sessionScoped
    ? featureNamedByCommands(events.filter((event) => event && event.event_type === 'step_done').map((event) => event.message), { targetDir })
    : null);
  if (own) {
    const thread = open.find((entry) => entry.feature === own);
    // A Simple Plan is no features.md row: its own dev-state is the resume.
    const resume = await buildDevResumeData(targetDir, { feature: own }).catch(() => null)
      || { feature_slug: own, current_phase: (thread && thread.phase) || 'unknown', next_step: thread ? thread.next_step : null };
    return { resume, fronts: { own, open: openSlugs } };
  }
  const resume = open.length >= 2 ? null : await buildDevResumeData(targetDir, { env }).catch(() => null);
  return { resume, fronts: { own: null, open: openSlugs } };
}

/** What a new conversation is told when other sessions work in this folder; null when none does. */
function startupNotice(fronts, own) {
  const line = frontsLine(fronts);
  if (!line) return null;
  return [
    `AIOSON: other sessions are working in this folder right now — ${line}.`,
    'An explicit feature request or phase kickoff selects the work for this conversation. Follow it here and preserve concurrent edits. Without a selection, leave those features alone.',
    `${own ? `This session is on ${own}. ` : ''}Your own feature comes from \`aioson feature:current . --json\`; project-pulse.md \`active_feature\` is whichever session wrote last.`
  ].join(' ');
}

// The hosts whose SessionStart payload `session_id` is the id their shell
// commands carry in TOOL_CAPS `chat_env`.
const PAYLOAD_CHAT_HOSTS = new Set(['claude', 'codex']);

/**
 * The environment that names the hook's own chat. A SessionStart payload
 * carries the conversation's id (Claude Code, Codex `session_id`); a hook
 * whose environment lacks it gets the payload's under that host's variable —
 * that host's only, so a Codex started from a Claude Code chat keeps the
 * outer id it inherited and stays the nested chat its commands are.
 * OpenCode's `--session` is a session id, not the window its chat is
 * (OPENCODE_PID, which OpenCode sets in its own process environment, so the
 * plugin's calls carry it): it never names a chat.
 */
function hookEnv(env, source, payload) {
  const id = sessionIdOf(payload && payload.session_id);
  if (!id || !PAYLOAD_CHAT_HOSTS.has(source)) return env;
  const names = (TOOL_CAPS[source] && TOOL_CAPS[source].chat_env) || [];
  if (names.length === 0 || names.some((name) => String((env && env[name]) || '').trim())) return env;
  return { ...env, [names[0]]: id };
}

// The window this conversation runs in holds it now; after a `/clear` the
// conversation takes the feature of the one the window held before
// (src/lib/chat-session.js). A live session keeps its feature in its own file.
async function rememberWindow(targetDir, env, payload) {
  if (ownSessionKey(env)) return null;
  const identity = resolveChatIdentity(env);
  if (!identity || !identity.window) return null;
  const source = payload && payload.source;
  if (source === 'clear') return inheritClearedChat(targetDir, identity);
  return noteChatWindow(targetDir, identity, { resumed: source === 'resume' });
}

// Copies of the project a dead chat left are closed beside the session, as a
// process of their own: a folder with thousands of files never delays it.
async function closeLeftCopies(targetDir, env) {
  if (!require('../lib/project-copies').finishedCopies(targetDir).length) return;
  const { launchDetached } = require('../agent-execution/execution-detach');
  await launchDetached({ projectDir: targetDir, relative: '.aioson/runtime/copies/cleanup', args: ['worktree:copies', targetDir, '--clean'], env });
}

async function startupResponse(targetDir, source, env = process.env, payload = null) {
  const hook = hookEnv(env, source, payload);
  await closeLeftCopies(targetDir, env).catch(() => null);
  await rememberWindow(targetDir, hook, payload).catch(() => null);
  const notices = [await frontsNotice(targetDir, hook), await templateNotice(targetDir)].filter(Boolean);
  return notices.length > 0 ? formatForTool(source, notices.join('\n')) : {};
}

async function frontsNotice(targetDir, env) {
  const fronts = await otherActiveFronts(targetDir, { env }).catch(() => []);
  if (fronts.length === 0) return null;
  const own = await readSessionFeature(targetDir, env).catch(() => null);
  return startupNotice(fronts, (own && own.feature) || laneFeature(env));
}

// Said by the hook, not only by context:digest: the gateway of a project whose
// agents are that old predates the digest and never calls it.
async function templateNotice(targetDir) {
  return inspectTemplateVersion(targetDir).then(sessionTemplateWarning, () => null);
}

/**
 * The recorded session a checkpoint is rebuilt from: its events, the
 * compaction pressure measured on them, and the session id that scoped them
 * (on demand with none given, the session that recorded last).
 */
async function readRecapSession(targetDir, { source, handle, sessionId: given, onDemand }) {
  const { runtimeDir } = resolveRuntimePaths(targetDir);
  const runKey = await sessionRunKey(targetDir, runtimeDir, source, handle).catch(() => null);
  let events;
  let pressure = null;
  let sessionId = given;
  const db = runKey || sessionId ? await openRuntimeDb(targetDir, { mustExist: true }).catch(() => null) : null;
  try {
    if (!sessionId && onDemand) sessionId = latestSessionId(db, runKey);
    events = readSessionEvents(db, { runKey, sessionId });
    try { pressure = compactionPressure(readCompactionMarkers(db, sessionId)); } catch { /* the checkpoint goes out without the measurement */ }
  } finally {
    if (db && db.db) db.db.close();
  }
  return { events, pressure, sessionId };
}

// The compacted conversation lost the rule lines context:guard injected, so
// the guard says each rule again from here on.
function forgetRuleReminders(payload) {
  if (!payload || payload.source !== 'compact') return;
  try { require('../context-guard').forgetSessionReminders(sessionIdOf(payload.session_id)); } catch { /* best-effort */ }
}

async function buildRecapResponse(targetDir, payload, options = {}) {
  const onDemand = options.when === 'always';
  const env = options.env || process.env;
  if (options.when === 'startup' || (!onDemand && payload && STARTUP_SOURCES.has(payload.source))) {
    return startupResponse(targetDir, options.source || 'claude', env, payload);
  }
  if (!onDemand && (!payload || payload.source !== 'compact')) return {};
  forgetRuleReminders(payload);
  const source = options.source || 'claude';
  const handle = hookAgentHandle(options.agent || 'dev');
  const given = sessionIdOf(options.session) || sessionIdOf(payload && payload.session_id);
  const { events, pressure, sessionId } = await readRecapSession(targetDir, { source, handle, sessionId: given, onDemand });

  const sessionScoped = Boolean(sessionId);
  const hook = hookEnv(env, source, payload);
  // An explicitly selected transcript can belong to a different chat than
  // the caller. Use that transcript's commands for its historical front.
  const { resume, fronts } = await recapFront(targetDir, events, sessionScoped, onDemand && options.session ? {} : hook);
  fronts.sessions = frontsLine(await otherActiveFronts(targetDir, { env: hook }).catch(() => []));
  const workflow = workflowStage(targetDir);
  const artifacts = await canonicalArtifacts(sessionAgent(events, sessionScoped), targetDir, workflow, resume).catch(() => []);
  const observations = await require('../lib/observations').recentObservations(targetDir, { hours: 24 }).catch(() => []);
  const recap = buildCompactionRecap({
    events,
    pressure,
    sessionScoped,
    resume,
    workflow,
    artifacts,
    continuityPath: continuityFor(targetDir, resume),
    observations,
    fronts,
    targetDir,
    maxChars: options.maxChars
  });
  return recap ? formatForTool(source, recap, pressureNotice(pressure)) : {};
}

/** The response for one call inside a project: the hook payload only feeds the compaction gate; on demand nothing is read. */
async function recapFor(targetDir, when, options) {
  const payload = when === 'always' || when === 'startup'
    ? null
    : (options.payload !== undefined ? options.payload : await readStdin());
  return buildRecapResponse(targetDir, payload, {
    source: options.source ? String(options.source).trim() : 'claude',
    agent: options.agent,
    session: options.session,
    maxChars: options['max-chars'] ? Number(options['max-chars']) : undefined,
    when
  });
}

// agy runs every hook in the folder of its hooks.json and has only a start
// event (no compaction hook): the agent's folder and conversation come in the payload.
async function runAntigravityRecap(args, options, logger) {
  const payload = options.payload !== undefined ? options.payload : await readStdin();
  const event = payload && typeof payload === 'object' ? payload : {};
  const agentDir = event.cwd || (Array.isArray(event.workspacePaths) ? event.workspacePaths[0] : null);
  const targetDir = resolveProjectRoot(agentDir ? path.resolve(String(agentDir)) : resolveTargetDir(args));
  const env = event.conversationId && !process.env.ANTIGRAVITY_CONVERSATION_ID ? { ...process.env, ANTIGRAVITY_CONVERSATION_ID: String(event.conversationId) } : process.env;
  const response = targetDir
    ? await withShortDbWait(HOOK_DB_WAIT_MS, () => startupResponse(targetDir, 'antigravity', env)).catch(() => ({}))
    : {};
  if (options.json) return response;
  if (logger) logger.log(contextOf(response) || (response.injectSteps ? response.injectSteps[0].systemMessage.systemMessage : 'hooks:recap: nothing to say at this start'));
  return { ok: true, injected: Boolean(response.injectSteps) };
}

async function runHooksRecap({ args, options = {}, logger }) {
  const when = options.when == null ? 'compact' : String(options.when).trim();
  if (!WHEN_VALUES.includes(when)) {
    const error = `hooks:recap — invalid --when='${when}'. Must be one of: ${WHEN_VALUES.join(', ')}.`;
    if (options.json) return { ok: false, error };
    if (logger && logger.error) logger.error(error);
    return { ok: false, exitCode: 1, error };
  }
  const source = options.source ? String(options.source).trim() : 'claude';
  if (source === 'antigravity' || source === 'agy') return runAntigravityRecap(args, options, logger);
  const targetDir = resolveProjectRoot(resolveTargetDir(args));
  const response = targetDir
    ? await withShortDbWait(HOOK_DB_WAIT_MS, () => recapFor(targetDir, when, options)).catch(() => ({}))
    : {};
  if (options.json) return response;
  const context = contextOf(response);
  if (logger) logger.log(context || 'hooks:recap: nothing to restore (not a compaction, or no recorded session)');
  return { ok: true, injected: Boolean(context) };
}

module.exports = { runHooksRecap, buildRecapResponse, formatForTool, WHEN_VALUES };
