'use strict';

/**
 * aioson session:guard [projectDir] --agent=<name> --tool=<tool>
 *
 * Background supervisor that keeps a live session alive.
 * - If no live session exists: auto-starts one (no-launch mode)
 * - Polls every 30s to verify the session is still open
 * - Detects inactivity (no events for --idle-minutes, default: 60) and closes gracefully
 * - Works alongside hooks:emit — guard handles session lifecycle, hooks handle events
 *
 * Run in background:
 *   aioson session:guard . --agent=dev --tool=claude &
 *
 * Or as a foreground check (--once):
 *   aioson session:guard . --agent=dev --tool=claude --once
 */

const path = require('node:path');
const fs = require('node:fs/promises');
const {
  openRuntimeDb,
  resolveRuntimePaths,
  readAgentSession,
  writeAgentSession,
  startTask,
  startRun,
  updateRun,
  updateTask,
  appendRunEvent,
  withAgentSessionLock
} = require('../runtime-store');
const { resolveTargetDir } = require('../lib/project-root');
const { writeAtomically } = require('../lib/feature-registry-storage');
const { resolveLivePaths, updateLiveState } = require('./live');

const POLL_INTERVAL_MS = 30_000;
const DEFAULT_IDLE_MINUTES = 60;

function nowIso() { return new Date().toISOString(); }
function log(msg) { process.stderr.write(`[session:guard] ${msg}\n`); }

async function getLastEventTime(runtimeDir, sessionKey) {
  const eventsPath = path.join(runtimeDir, 'live', sessionKey, 'events.ndjson');
  try {
    const content = await fs.readFile(eventsPath, 'utf8');
    const lines = content.trim().split('\n').filter(Boolean);
    if (lines.length === 0) return null;
    const last = JSON.parse(lines[lines.length - 1]);
    return last.ts ? new Date(last.ts) : null;
  } catch {
    return null;
  }
}

// The session file is keyed by the agent handle (`@dev`), the name hooks:emit
// and agent:done read — a bare `dev.json` was a second, unshared session.
const sessionHandle = (agentName) => `@${agentName}`;

async function startLiveSession(targetDir, runtimeDir, agentName, tool) {
  const now = nowIso();
  const sessionKey = `guard-${agentName}-${Date.now()}`;
  const title = `[guard] ${agentName} via ${tool}`;

  const { db } = await openRuntimeDb(targetDir);
  try {
    const taskKey = startTask(db, {
      sessionKey,
      title,
      status: 'running',
      createdBy: agentName,
      taskKind: 'live_session',
      metaJson: { tool_session: tool, path: targetDir, guarded: true }
    });

    const runKey = startRun(db, {
      taskKey,
      agentName,
      agentKind: 'official',
      sessionKey,
      source: 'live',
      title,
      eventType: 'session_started',
      phase: 'live',
      message: `Session auto-started by session:guard (${tool})`,
      payload: { tool_session: tool, path: targetDir, guarded: true }
    });

    // Create state.json for dashboard
    const stateDir = path.join(runtimeDir, 'live', sessionKey);
    await fs.mkdir(stateDir, { recursive: true });
    await writeAtomically(path.join(stateDir, 'state.json'), JSON.stringify({
      session_key: sessionKey, run_key: runKey, task_key: taskKey,
      agent_name: agentName, tool_session: tool,
      status: 'running', started_at: now, updated_at: now, guarded: true,
      last_events: [{ ts: now, type: 'session_started', summary: `Auto-started by session:guard (${tool})` }]
    }, null, 2));

    // Published last: a hook that reads the session file finds its state.json already there.
    await writeAgentSession(runtimeDir, sessionHandle(agentName), {
      runKey, taskKey, sessionKey,
      startedAt: now, finished: false, source: 'live'
    });

    log(`Session started: ${sessionKey} (run: ${runKey})`);
    return { runKey, taskKey, sessionKey };
  } finally {
    db.close();
  }
}

const sessionFilePath = (runtimeDir, agentName) => path.join(runtimeDir, '.sessions', `${sessionHandle(agentName)}.json`);

// Every other closer (agent:done, live:close, a handoff) finishes the run and
// then removes the session file, so a missing file means the session is
// already closed — and closing it again would overwrite that closer's status
// and summary. Only a missing file counts: an unreadable one still closes.
async function sessionFileGone(runtimeDir, agentName) {
  try {
    await fs.access(sessionFilePath(runtimeDir, agentName));
    return false;
  } catch (error) {
    return error.code === 'ENOENT';
  }
}

async function closeSession(targetDir, runtimeDir, agentName, runKey, taskKey, reason) {
  if (await sessionFileGone(runtimeDir, agentName)) return { closed: false, reason: 'session_gone' };
  const now = nowIso();
  const { db } = await openRuntimeDb(targetDir, { mustExist: true });
  try {
    appendRunEvent(db, {
      runKey, eventType: 'session_ended', phase: 'live',
      status: 'completed', message: `Session closed by session:guard: ${reason}`,
      createdAt: now
    });
    // The store takes one options object (it stamps finished_at itself).
    updateRun(db, { runKey, status: 'completed', summary: reason });
    if (taskKey) updateTask(db, { taskKey, status: 'completed' });

    // Update state.json. The read resolves null when the file is unreadable or
    // vanished since the check above: the run is closed, its live folder unknown.
    const session = await readAgentSession(runtimeDir, sessionHandle(agentName));
    const sessionKey = session && session.sessionKey;
    if (sessionKey) {
      // Under the session dir's lock, replaced by rename: a hook folding an event in at the same moment keeps "closed".
      await updateLiveState(resolveLivePaths(runtimeDir, sessionKey).sessionDir, (state) => ({ ...state, status: 'closed', updated_at: now }))
        .catch(() => { /* non-fatal */ });
    }

    // Clear session file
    try { await fs.unlink(sessionFilePath(runtimeDir, agentName)); } catch { /* already gone */ }

    log(`Session closed: ${runKey} (${reason})`);
    return { closed: true };
  } finally {
    db.close();
  }
}

// The holder (a hook or a guard) opens the db and writes two files; the guard runs in the background and can wait.
const SESSION_START_WAIT_MS = 10_000;

/**
 * Starts the guarded session, re-checked under the session file's lock that
 * hooks:emit takes for the same check-then-start: a guard and a hook (or two
 * guards) that both found no session opened two runs, one left running
 * forever. Null when another started one meanwhile — the guard watches that
 * session without owning it, as when it found one open.
 */
async function ensureGuardSession(targetDir, runtimeDir, agentName, tool) {
  return withAgentSessionLock(runtimeDir, sessionHandle(agentName), async () => {
    const current = await readAgentSession(runtimeDir, sessionHandle(agentName));
    if (current && !current.finished) return null;
    return startLiveSession(targetDir, runtimeDir, agentName, tool);
  }, { timeoutMs: SESSION_START_WAIT_MS });
}

async function tick(targetDir, runtimeDir, agentName, tool, idleMs, state) {
  const session = await readAgentSession(runtimeDir, sessionHandle(agentName));

  if (!session || session.finished) {
    // No session — start one, unless a hook or another guard just did
    const created = await ensureGuardSession(targetDir, runtimeDir, agentName, tool);
    if (!created) return;
    state.runKey = created.runKey;
    state.taskKey = created.taskKey;
    state.sessionKey = created.sessionKey;
    state.startedAt = Date.now();
    return;
  }

  // Session exists — check for idle timeout
  const sessionKey = session.sessionKey;
  const lastEvent = await getLastEventTime(runtimeDir, sessionKey);
  const now = Date.now();
  const lastActivity = lastEvent ? lastEvent.getTime() : state.startedAt;
  const idleFor = now - lastActivity;

  if (idleFor > idleMs) {
    const idleMin = Math.round(idleFor / 60000);
    log(`Idle for ${idleMin}m — closing session`);
    await closeSession(targetDir, runtimeDir, agentName, session.runKey, session.taskKey,
      `Idle for ${idleMin} minutes`);
    state.runKey = null;
    state.taskKey = null;
    state.sessionKey = null;
  }
}

async function runSessionGuard({ args, options = {}, logger }) {
  const targetDir = resolveTargetDir(args);
  const agentName = options.agent ? String(options.agent).replace(/^@/, '') : 'dev';
  const tool = options.tool ? String(options.tool).trim() : 'claude';
  const once = options.once || options['once'] || false;
  const idleMinutes = Number(options['idle-minutes'] || options.idleMinutes || DEFAULT_IDLE_MINUTES);
  const idleMs = idleMinutes * 60 * 1000;
  const intervalMs = Number(options.interval || POLL_INTERVAL_MS);

  const { runtimeDir } = resolveRuntimePaths(targetDir);
  const state = { runKey: null, taskKey: null, sessionKey: null, startedAt: Date.now() };

  if (!options.json) {
    logger.log(`[session:guard] Watching: ${targetDir}`);
    logger.log(`[session:guard] Agent: @${agentName} | Tool: ${tool} | Idle timeout: ${idleMinutes}m`);
    logger.log(`[session:guard] Press Ctrl+C to stop.`);
  }

  await tick(targetDir, runtimeDir, agentName, tool, idleMs, state);

  if (once) {
    return { ok: true, runKey: state.runKey, sessionKey: state.sessionKey };
  }

  return new Promise((resolve) => {
    const timer = setInterval(async () => {
      try {
        await tick(targetDir, runtimeDir, agentName, tool, idleMs, state);
      } catch (err) {
        log(`Error: ${err.message}`);
      }
    }, intervalMs);

    const shutdown = async () => {
      clearInterval(timer);
      if (state.runKey) {
        try {
          await closeSession(targetDir, runtimeDir, agentName, state.runKey, state.taskKey, 'session:guard stopped');
        } catch { /* best-effort */ }
      }
      if (!options.json) logger.log('[session:guard] Stopped.');
      resolve({ ok: true });
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });
}

module.exports = { runSessionGuard, closeSession };
