'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const {
  resolveRuntimePaths,
  openRuntimeDb,
  runtimeStoreExists,
  startTask,
  updateTask,
  startRun,
  updateRun,
  appendRunEvent,
  readAgentSession,
  writeAgentSession,
  clearAgentSession
} = require('../runtime-store');
const { ensureDir, exists } = require('../utils');
const { withRegistryLock, writeAtomically } = require('../lib/feature-registry-storage');
const { SUPPORTED_PROMPT_TOOLS } = require('../prompt-tool');
const { isTmuxAvailable, launchTmuxSession, buildSessionName, hasSession, attachSession } = require('../lib/tmux-launcher');
const { getToolCapabilities, resolveResumeArgs, resolveLaunchPermission } = require('../lib/tool-capabilities');
const { resolveHookTrustArgs, isUnattendedPermission } = require('../lib/hook-trust');
const { resolveTargetDir } = require('../lib/project-root');
const { resolveNpmCmdShim } = require('../agent-execution/executable-resolver');
const {
  NO_LIVE_SESSION,
  liveSessionDir,
  findRunningLiveSession,
  readFeatureOfSessionDir,
  writeFeatureOfSessionDir
} = require('../lib/session-feature');

const LIVE_EVENTS_LIMIT = 10;
const LIVE_MESSAGE_LIMIT = 500;

function requireOption(options, key, t) {
  const value = options[key];
  if (value === undefined || value === null || String(value).trim() === '') {
    throw new Error(t('runtime.option_required', { option: `--${key}` }));
  }
  return String(value).trim();
}

function normalizeAgentHandle(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  return text.startsWith('@') ? text : `@${text}`;
}

// What a session is opened under when the launcher names no agent. Opening a
// session never loads an agent — the user activates one inside the tool
// (`/aioson:agent:dev`), and `hooks:emit` records that as `agent_activated`.
// A named default here (it was `@product`) read as "this session is the
// product agent's" for work that was entirely another agent's.
const NEUTRAL_LIVE_AGENT = '@aioson';

function isNeutralLiveAgent(value) {
  return normalizeAgentHandle(value) === NEUTRAL_LIVE_AGENT;
}

function makeDirectSessionKey(agentName) {
  return `direct-session:${Date.now()}:${String(agentName || '').replace(/^@/, '')}`;
}

// A flag with no value parses as `true`, and that is no key.
function sessionKeyOption(options) {
  const value = options.session;
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
}

// `--session=<key>` answers about that session and no other: the label and
// "the latest session of the folder" are never consulted, so with several
// sessions open each caller reads its own. Without a key, the label leads.
function liveContextQuery(options, agentName) {
  const sessionKey = sessionKeyOption(options);
  return sessionKey ? { sessionKey, limit: options.limit } : { agentName, limit: options.limit };
}

function contextSessionDir(context) {
  return context.paths ? context.paths.sessionDir : null;
}

// A session the caller owns (`live:start --own-session --session=<key>`): the
// key is the caller's, so it has to be safe as a directory name and as an
// argument, and it is never the reserved `none` (six characters at least).
const OWN_SESSION_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{5,127}$/;

function requireOwnSessionKey(options, t) {
  const key = sessionKeyOption(options);
  if (!key) throw new Error(t('live.own_session_requires_key'));
  if (!OWN_SESSION_KEY_RE.test(key)) throw new Error(t('live.own_session_invalid_key', { session: key }));
  return key;
}

function parseWatchSeconds(value) {
  if (value === undefined || value === null || value === false) return null;
  if (value === true || value === '') return 2;

  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 2;
  return parsed;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withRuntimeDb(targetDir, t) {
  const handle = await openRuntimeDb(targetDir, { mustExist: true });
  if (!handle) {
    throw new Error(t('runtime.store_missing', { path: resolveRuntimePaths(targetDir).dbPath }));
  }
  return handle;
}

// The directory of a session is named by src/lib/session-feature.js
// (`sessionKeyToDirName`: the key with its colons made safe for NTFS).
function resolveLivePaths(runtimeDir, sessionKey) {
  const sessionDir = liveSessionDir(runtimeDir, sessionKey);
  return {
    sessionDir,
    statePath: path.join(sessionDir, 'state.json'),
    eventsPath: path.join(sessionDir, 'events.ndjson'),
    summaryPath: path.join(sessionDir, 'summary.md')
  };
}

function truncateMessage(value, fallback = '') {
  const text = String(value || fallback || '').trim();
  if (!text) return '';
  if (text.length <= LIVE_MESSAGE_LIMIT) return text;
  return `${text.slice(0, LIVE_MESSAGE_LIMIT - 3).trimEnd()}...`;
}

function parseRefs(value) {
  const text = String(value || '').trim();
  if (!text) return [];
  return Array.from(new Set(text.split(',').map((entry) => entry.trim()).filter(Boolean)));
}

function parseJsonOption(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' ? parsed : { value: parsed };
  } catch {
    return { raw: String(value) };
  }
}

// Combine `--resume` (mapped per-tool via TOOL_CAPS) with user-provided `--tool-args`.
// Resume args go FIRST so that codex `resume --last` (subcommand) lands at argv[1].
// A session that names no permission mode runs unattended (the host's
// registered flag): a feature is developed end to end without a prompt, on
// any harness. `--permission-mode=default` is the explicit way to get prompts.
// The flag is the one of the binary actually launched (`--tool-bin`) and is
// never added over the caller's own permission flag in `--tool-args` — see
// resolveLaunchPermission for the two launches the blind append broke.
function resolveLaunch(options, tool) {
  const resumeOpt = options.resume !== undefined ? options.resume : options.Resume;
  const resumeArgs = resolveResumeArgs(tool, resumeOpt);
  const userArgs = parseToolArgs(options['tool-args'] || options.toolArgs);
  const permission = resolveLaunchPermission(tool, {
    permissionMode: options['permission-mode'] || options.permissionMode,
    binary: typeof options['tool-bin'] === 'string' ? options['tool-bin'] : null,
    userArgs
  });
  return { args: [...resumeArgs, ...permission.args, ...userArgs], permission };
}

function buildLaunchArgs(options, tool, { onWarning = null } = {}) {
  const launch = resolveLaunch(options, tool);
  if (launch.permission.warning && typeof onWarning === 'function') onWarning(launch.permission.warning);
  return launch.args;
}

/** What a launch decided, for the result (and so for --json). */
function describeLaunch(launch) {
  if (!launch) return null;
  const p = launch.permission;
  return { binary: p.binary, host: p.host, permission_mode: p.mode, permission_args: p.args, permission_source: p.source, permission_flag: p.flag, hook_trust: launch.hookTrust || null, warning: p.warning, args: launch.args };
}

function parseToolArgs(value) {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) return value.map((entry) => String(entry));
  const text = String(value).trim();
  if (!text) return [];

  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) {
        return parsed.map((entry) => String(entry));
      }
    } catch {
      // fallback to whitespace split below
    }
  }

  return text.split(/\s+/).filter(Boolean);
}

function normalizeLiveTool(value, t) {
  const tool = String(value || '').trim().toLowerCase();
  if (SUPPORTED_PROMPT_TOOLS.has(tool)) {
    return tool;
  }
  const supported = Array.from(SUPPORTED_PROMPT_TOOLS).join(', ');
  throw new Error(t ? t('live.unsupported_tool', { tool: value, supported }) : `Unsupported live tool: ${value}. Supported: ${supported}`);
}

// A tool name is a logical host id, not necessarily its executable name.
// In particular, `antigravity` on Windows resolves to the Electron editor
// launcher, while the registry deliberately maps that host to the `agy` CLI.
// Keep an explicit --tool-bin override, otherwise honor the registry.
function resolveLiveToolBinary(options, tool) {
  const explicit = typeof options?.['tool-bin'] === 'string' ? options['tool-bin'].trim() : '';
  return explicit || getToolCapabilities(tool)?.binary || tool;
}


function normalizePlanStepId(value) {
  return String(value || '').trim().replace(/\s+/g, ' ');
}

function collectPlanSteps(markdown) {
  const steps = [];
  const seen = new Set();

  function pushStep(id, title) {
    const normalizedId = normalizePlanStepId(id);
    const normalizedTitle = String(title || '').trim();
    if (!normalizedId || !normalizedTitle) return;
    const key = normalizedId.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    steps.push({ id: normalizedId, title: normalizedTitle, done: false });
  }

  const blockPattern = /<!--\s*aioson:steps([\s\S]*?)-->/gi;
  let blockMatch = blockPattern.exec(markdown);
  while (blockMatch) {
    const lines = String(blockMatch[1] || '').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const match = trimmed.match(/^([^:]+):\s*(.+)$/);
      if (match) {
        pushStep(match[1], match[2]);
      }
    }
    blockMatch = blockPattern.exec(markdown);
  }

  const headingPattern = /^#{3,6}\s+((?:[A-Z]{2,}(?:-[A-Z0-9]+)*-\d+(?:\.\d+)?)|(?:Fase\s+\d+(?:\.\d+)?))\s*[-:]\s+(.+)$/gim;
  let headingMatch = headingPattern.exec(markdown);
  while (headingMatch) {
    pushStep(headingMatch[1], headingMatch[2]);
    headingMatch = headingPattern.exec(markdown);
  }

  return steps;
}

async function loadPlanReference(targetDir, planRef) {
  if (!planRef) {
    return { planRef: null, planPath: null, planSteps: [] };
  }

  const planPath = path.isAbsolute(planRef) ? planRef : path.resolve(targetDir, planRef);
  let markdown = '';
  try {
    markdown = await fs.readFile(planPath, 'utf8');
  } catch {
    throw new Error(`Plan file not found: ${planRef}`); // technical message, i18n at caller level
  }

  return {
    planRef,
    planPath,
    planSteps: collectPlanSteps(markdown)
  };
}


async function resolveExecutablePath(command) {
  const binary = String(command || '').trim();
  if (!binary) return null;

  if (path.isAbsolute(binary) || binary.includes(path.sep)) {
    const absolutePath = path.isAbsolute(binary) ? binary : path.resolve(binary);
    return (await exists(absolutePath)) ? absolutePath : null;
  }

  const pathEntries = String(process.env.PATH || '')
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);

  // No Windows NUNCA testamos o arquivo sem extensão: o npm instala um shim
  // extensionless (script sh) ao lado do .cmd, e ele não é executável via
  // CreateProcess — spawná-lo dá ENOENT mesmo com o arquivo existindo.
  // filter(Boolean) descarta segmentos vazios de um PATHEXT malformado
  // (";.COM;..."), que viravam candidato sem extensão.
  let extensions;
  if (process.platform === 'win32') {
    extensions = Array.from(new Set(
      String(process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM')
        .split(';')
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean)
    ));
    if (extensions.length === 0) {
      extensions = ['.exe', '.cmd', '.bat', '.com'];
    }
  } else {
    extensions = [''];
  }

  for (const dir of pathEntries) {
    for (const ext of extensions) {
      const candidate = process.platform === 'win32'
        ? (binary.toLowerCase().endsWith(ext) ? path.join(dir, binary) : path.join(dir, `${binary}${ext}`))
        : path.join(dir, binary);
      if (await exists(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

// No Windows a ferramenta abre sem `shell: true`. Com shell, o Node só junta os
// argumentos com espaço, sem proteger nenhum — um `--tool-args` com espaço, `&`
// ou `%` quebrava a linha — e o Node 24 imprime o aviso DEP0190 no terminal de
// quem abriu a sessão. O atalho `.cmd` do npm vira `node <script>` (ou o `.exe`
// que ele chama) pelo mesmo resolvedor da orquestração; `.exe` e `.com` abrem
// direto; um `.cmd`/`.bat` que não é do npm vai pelo `cmd.exe`, com o comando e
// cada argumento protegidos (mesmo algoritmo do `cross-spawn`), inclusive
// caminho com espaço como "C:\Program Files\nodejs\codex.cmd".
const CMD_META_CHARS = /([()\][%!^"`<>&|;, *?])/g;

function escapeCmdCommand(file) {
  return path.normalize(file).replace(CMD_META_CHARS, '^$1');
}

function escapeCmdArgument(arg) {
  let text = `${arg}`;
  // Barras antes de aspas dobram, e a aspa vira \" (regra do CommandLineToArgvW).
  text = text.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"');
  // Barras no fim dobram, pra não escaparem a aspa que fecha.
  text = text.replace(/(?=(\\+?)?)\1$/, '$1$1');
  return `"${text}"`.replace(CMD_META_CHARS, '^$1');
}

async function resolveToolSpawn(binaryPath, args, platform = process.platform) {
  if (platform !== 'win32') return { command: binaryPath, args, options: {} };
  const ext = path.extname(binaryPath).toLowerCase();
  if (ext === '.cmd') {
    try {
      const shim = await resolveNpmCmdShim(binaryPath);
      return { command: shim.executable, args: [...shim.prefixArgs, ...args], options: {} };
    } catch {
      // `.cmd` escrito à mão, não gerado pelo npm: segue pelo cmd.exe abaixo.
    }
  }
  if (ext === '.cmd' || ext === '.bat') {
    const line = [escapeCmdCommand(binaryPath), ...args.map(escapeCmdArgument)].join(' ');
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', `"${line}"`],
      options: { windowsVerbatimArguments: true }
    };
  }
  return { command: binaryPath, args, options: {} };
}

// The session key travels in the tool's environment: the tool's hooks inherit
// it, so `hooks:emit` records each tool use in THIS live session — the one
// `live:status` and the Play's activity view follow — instead of guessing.
// It goes under two names: codex strips variables whose name holds KEY,
// SECRET or TOKEN from the commands it runs (its default
// shell_environment_policy), so `AIOSON_LIVE_SESSION` is the one a command
// run by the agent still sees there.
async function spawnTool(binaryPath, args, cwd, sessionKey) {
  const target = await resolveToolSpawn(binaryPath, args);
  const env = sessionKey
    ? { ...process.env, AIOSON_LIVE_SESSION_KEY: String(sessionKey), AIOSON_LIVE_SESSION: String(sessionKey) }
    : process.env;
  return spawn(target.command, target.args, {
    cwd,
    env,
    stdio: 'inherit',
    ...target.options
  });
}

function isWindowsPidAlive(pid) {
  // process.kill(pid, 0) is not authoritative on Windows: it throws EPERM both
  // for "process exists but no access" AND (commonly) for PIDs that are already
  // gone. Probe the real process table so a dead PID reconciles instead of
  // looking 'unknown' forever (which blocks live:start with "session already
  // active"). Returns true/false when known, null when the probe itself failed.
  try {
    const out = require('node:child_process').execFileSync(
      'tasklist',
      ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'],
      { encoding: 'utf8', windowsHide: true, timeout: 3000 }
    );
    return out.includes(`"${pid}"`);
  } catch {
    return null;
  }
}

function detectProcessState(pid) {
  if (!pid) return 'not_tracked';
  try {
    process.kill(Number(pid), 0);
    return 'alive';
  } catch (error) {
    if (error && error.code === 'ESRCH') {
      return 'dead';
    }
    if (process.platform === 'win32') {
      const alive = isWindowsPidAlive(Number(pid));
      if (alive === true) return 'alive';
      if (alive === false) return 'dead';
      // probe inconclusive → fall through to 'unknown'
    }
    return 'unknown';
  }
}

function normalizeLiveStats(stats, fallback = {}) {
  return {
    tasks_completed: Number(stats?.tasks_completed || 0),
    events_total: Number(stats?.events_total || 0),
    plan_steps_done: Number(stats?.plan_steps_done ?? fallback.plan_steps_done ?? 0),
    plan_steps_total: Number(stats?.plan_steps_total ?? fallback.plan_steps_total ?? 0),
    events_by_type: stats?.events_by_type && typeof stats.events_by_type === 'object'
      ? { ...stats.events_by_type }
      : {}
  };
}

function parseTaskMeta(task) {
  if (!task || !task.meta_json) return {};
  try {
    const parsed = JSON.parse(task.meta_json);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function getPlanStats(meta) {
  const steps = Array.isArray(meta?.plan_steps) ? meta.plan_steps : [];
  const done = steps.filter((step) => step && step.done).length;
  return {
    plan_steps_done: done,
    plan_steps_total: steps.length
  };
}

async function readJsonIfExists(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function readLiveState(runtimeDir, sessionKey) {
  if (!sessionKey) return null;
  return readJsonIfExists(resolveLivePaths(runtimeDir, sessionKey).statePath);
}

// Hooks, live:* commands and session:guard each rewrite a session's
// state.json. Every write takes the session dir's lock and replaces the file
// by rename: an in-place rewrite let a reader parse a half-written file (and
// live:* then rebuilt the state from scratch), and a write landing inside a
// hook's read-modify-write was overwritten by the hook's older copy.
const LIVE_STATE_LOCK = '.state.lock';
// Holders read and replace one small file; a live:* write waits longer than a hook would.
const LIVE_STATE_WRITE_WAIT_MS = 5_000;

function withLiveStateLock(sessionDir, action, timeoutMs) {
  return withRegistryLock(sessionDir, action, { name: LIVE_STATE_LOCK, timeoutMs, pollMs: 10 });
}

/** Replaces state.json with `mutate(current)` under the session dir's lock; rejects when it cannot read or lock. */
async function updateLiveState(sessionDir, mutate, timeoutMs = LIVE_STATE_WRITE_WAIT_MS) {
  const statePath = path.join(sessionDir, 'state.json');
  await withLiveStateLock(sessionDir, async () => {
    const state = JSON.parse(await fs.readFile(statePath, 'utf8'));
    await writeAtomically(statePath, JSON.stringify(mutate(state), null, 2));
  }, timeoutMs);
}

async function writeLiveState(runtimeDir, sessionKey, state) {
  try {
    const { sessionDir, statePath } = resolveLivePaths(runtimeDir, sessionKey);
    await withLiveStateLock(sessionDir, () => writeAtomically(statePath, JSON.stringify(state, null, 2)), LIVE_STATE_WRITE_WAIT_MS);
  } catch {
    // filesystem is auxiliary — SQLite is source of truth
  }
}

async function appendLiveEvent(runtimeDir, sessionKey, record) {
  try {
    const { eventsPath } = resolveLivePaths(runtimeDir, sessionKey);
    await ensureDir(path.dirname(eventsPath));
    await fs.appendFile(eventsPath, `${JSON.stringify(record)}\n`, 'utf8');
  } catch {
    // filesystem is auxiliary — SQLite is source of truth
  }
}

async function writeLiveSummary(runtimeDir, sessionKey, markdown) {
  try {
    const { summaryPath } = resolveLivePaths(runtimeDir, sessionKey);
    await ensureDir(path.dirname(summaryPath));
    await fs.writeFile(summaryPath, markdown, 'utf8');
    return summaryPath;
  } catch {
    return null;
  }
}

async function listLiveStates(runtimeDir) {
  const liveRoot = path.join(runtimeDir, 'live');
  if (!(await exists(liveRoot))) {
    return [];
  }

  const entries = await fs.readdir(liveRoot, { withFileTypes: true });
  const states = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const state = await readJsonIfExists(path.join(liveRoot, entry.name, 'state.json'));
    if (state) {
      states.push(state);
    }
  }

  states.sort((left, right) => {
    const leftStamp = Date.parse(left.updated_at || left.closed_at || left.started_at || 0);
    const rightStamp = Date.parse(right.updated_at || right.closed_at || right.started_at || 0);
    return rightStamp - leftStamp;
  });

  return states;
}

function createLiveState(targetDir, run, task, options = {}) {
  const taskMeta = parseTaskMeta(task);
  const planStats = getPlanStats(taskMeta);
  return withOwnSessionMark(taskMeta, {
    session_key: run.session_key || task?.session_key || options.sessionKey || null,
    session_task_key: task?.task_key || options.taskKey || null,
    tool_session: options.tool || taskMeta.tool_session || null,
    active_agent: options.activeAgent || run.agent_name || null,
    plan_ref: options.planRef ?? taskMeta.plan_ref ?? null,
    phase: options.phase || (run.status === 'running' || run.status === 'queued' ? 'active' : 'closed'),
    title: options.title || task?.title || run.title || null,
    path: options.projectPath || targetDir,
    child_pid: options.childPid ?? taskMeta.child_pid ?? null,
    started_at: options.startedAt || run.started_at || task?.created_at || null,
    updated_at: options.updatedAt || run.updated_at || task?.updated_at || null,
    closed_at: options.closedAt || (run.status === 'completed' || run.status === 'failed' ? run.finished_at || task?.finished_at || null : null),
    current_task: options.currentTask ?? null,
    current_run_key: options.currentRunKey || run.run_key,
    stats: normalizeLiveStats(options.stats, planStats),
    last_events: Array.isArray(options.lastEvents) ? options.lastEvents.slice(-LIVE_EVENTS_LIMIT) : []
  });
}

// An own session is found by its key alone (see NOT_OWN_SESSION_RUN): a state
// rebuilt from the database keeps the mark.
function withOwnSessionMark(taskMeta, state) {
  return taskMeta.own_session ? { ...state, own_session: true } : state;
}

function selectLiveRunByKey(db, runKey) {
  if (!runKey) return null;
  return db.prepare(`
    SELECT
      run_key, task_key, agent_name, agent_kind, squad_slug, session_key, source,
      title, status, summary, output_path, started_at, updated_at, finished_at
    FROM agent_runs
    WHERE run_key = ? AND source = 'live'
    LIMIT 1
  `).get(String(runKey));
}

// A session opened with `--own-session` answers to its key alone. Looked up by
// label, or as "the latest of the folder", it would be reused or closed by a
// caller that never opened it (a launcher on the one-session-per-label path
// sharing the folder). The mark is in the session task's metadata, written by
// JSON.stringify — no spaces.
const NOT_OWN_SESSION_RUN = `
  task_key NOT IN (
    SELECT task_key FROM tasks
    WHERE task_kind = 'live_session' AND meta_json LIKE '%"own_session":true%'
  )`;

function selectLatestLiveRun(db, options = {}) {
  if (options.sessionKey) {
    return db.prepare(`
      SELECT
        run_key, task_key, agent_name, agent_kind, squad_slug, session_key, source,
        title, status, summary, output_path, started_at, updated_at, finished_at
      FROM agent_runs
      WHERE source = 'live' AND session_key = ?
      ORDER BY updated_at DESC, started_at DESC
      LIMIT 1
    `).get(String(options.sessionKey));
  }

  if (options.agentName) {
    return db.prepare(`
      SELECT
        run_key, task_key, agent_name, agent_kind, squad_slug, session_key, source,
        title, status, summary, output_path, started_at, updated_at, finished_at
      FROM agent_runs
      WHERE source = 'live' AND agent_name = ? AND ${NOT_OWN_SESSION_RUN}
      ORDER BY updated_at DESC, started_at DESC
      LIMIT 1
    `).get(String(options.agentName));
  }

  return db.prepare(`
    SELECT
      run_key, task_key, agent_name, agent_kind, squad_slug, session_key, source,
      title, status, summary, output_path, started_at, updated_at, finished_at
    FROM agent_runs
    WHERE source = 'live' AND ${NOT_OWN_SESSION_RUN}
    ORDER BY updated_at DESC, started_at DESC
    LIMIT 1
  `).get();
}

function selectTaskByKey(db, taskKey) {
  if (!taskKey) return null;
  return db.prepare(`
    SELECT
      task_key, squad_slug, session_key, task_kind, parent_task_key,
      title, goal, meta_json, status, created_by, created_at, updated_at, finished_at
    FROM tasks
    WHERE task_key = ?
    LIMIT 1
  `).get(String(taskKey));
}

function mapRecentDbEvent(event) {
  return {
    ts: event.created_at,
    type: event.event_type,
    summary: event.message || '-'
  };
}

// Closing a session bumps its updated_at, so the newest state is often a
// closed one: live:status reported it and live:close refused it as "already
// closed" while another session was still open. The newest OPEN one wins.
function newestOpenState(liveStates) {
  return liveStates.find((entry) => entry.phase !== 'closed' && !entry.closed_at) || liveStates[0];
}

async function resolveLiveContext(targetDir, db, runtimeDir, options = {}) {
  let agentName = options.agentName ? normalizeAgentHandle(options.agentName) : null;
  let sessionRef = agentName ? await readAgentSession(runtimeDir, agentName) : null;
  let sessionKey = options.sessionKey ? String(options.sessionKey).trim() : null;
  let state = null;

  if (!sessionKey && sessionRef?.sessionKey) {
    sessionKey = String(sessionRef.sessionKey).trim();
  }

  if (!sessionKey && !agentName) {
    const liveStates = (await listLiveStates(runtimeDir)).filter((entry) => !entry.own_session);
    if (liveStates.length > 0) {
      state = newestOpenState(liveStates);
      sessionKey = state.session_key || null;
      if (state.active_agent) {
        agentName = normalizeAgentHandle(state.active_agent);
      }
    }
  }

  if (!state && sessionKey) {
    state = await readLiveState(runtimeDir, sessionKey);
  }

  if (!agentName && state?.active_agent) {
    agentName = normalizeAgentHandle(state.active_agent);
  }

  let run = sessionRef?.runKey ? selectLiveRunByKey(db, sessionRef.runKey) : null;
  if (!run && state?.current_run_key) {
    run = selectLiveRunByKey(db, state.current_run_key);
  }
  if (!run && sessionKey) {
    run = selectLatestLiveRun(db, { sessionKey });
  }
  if (!run && agentName) {
    run = selectLatestLiveRun(db, { agentName });
  }
  if (!run && !agentName && !sessionKey) {
    run = selectLatestLiveRun(db);
  }

  let task = null;
  if (run?.task_key) {
    task = selectTaskByKey(db, run.task_key);
  }
  if (!task && sessionRef?.taskKey) {
    task = selectTaskByKey(db, sessionRef.taskKey);
  }
  if (!task && state?.session_task_key) {
    task = selectTaskByKey(db, state.session_task_key);
  }

  if (!sessionKey) {
    sessionKey = run?.session_key || task?.session_key || state?.session_key || sessionRef?.sessionKey || null;
  }

  if (!state && sessionKey) {
    state = await readLiveState(runtimeDir, sessionKey);
  }

  if (run && !state) {
    state = createLiveState(targetDir, run, task, {
      sessionKey,
      activeAgent: agentName || run.agent_name,
      projectPath: targetDir
    });
  }

  const recentEvents = run
    ? db.prepare(`
        SELECT event_type, message, created_at
        FROM execution_events
        WHERE run_key = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `).all(run.run_key, Math.max(1, Math.min(Number(options.limit) || 8, 20))).reverse().map(mapRecentDbEvent)
    : [];

  const processState = detectProcessState(state?.child_pid);
  const phase = state?.phase || (run && (run.status === 'running' || run.status === 'queued') ? 'active' : run ? 'closed' : 'idle');
  const open = phase === 'active' && Boolean(run && (run.status === 'running' || run.status === 'queued'));

  return {
    agentName: agentName || state?.active_agent || run?.agent_name || null,
    sessionRef,
    sessionKey,
    run,
    task,
    state,
    recentEvents,
    processState,
    phase,
    open,
    paths: sessionKey ? resolveLivePaths(runtimeDir, sessionKey) : null
  };
}

function isOpenLaunchedState(state) {
  return Boolean(state && state.current_run_key && !state.closed_at && state.phase !== 'closed');
}

function isPidAlive(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return false;
  try {
    process.kill(value, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function sameDir(a, b) {
  if (!a || !b) return false;
  const left = path.resolve(String(a));
  const right = path.resolve(String(b));
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/**
 * The open live session that launched the current tool, or null.
 *
 * With AIOSON_LIVE_SESSION_KEY or AIOSON_LIVE_SESSION (both exported by
 * `live:start`) the answer is exact:
 * the session's running run, read from the database — a handoff swaps it for
 * the next agent's. A key with no running run here (the tool moved to another
 * project, or the session was closed) returns null — never a guess.
 *
 * Without the key (a session started before the launcher exported it), an open
 * session of this project with a live process counts only when it is the only
 * one (`source` narrows it to one tool): two tabs on one project would
 * otherwise swap each other's activity.
 *
 * `NO_LIVE_SESSION` (what a lane worker carries) belongs to no launched
 * session, never even to the only open one — that one is the parent's.
 */
async function resolveLauncherLiveSession(targetDir, runtimeDir, { source } = {}) {
  const envKey = String(process.env.AIOSON_LIVE_SESSION_KEY || process.env.AIOSON_LIVE_SESSION || '').trim();
  if (envKey === NO_LIVE_SESSION) return null;
  if (envKey) return findRunningLiveSession(targetDir, runtimeDir, envKey);

  const liveRoot = path.join(runtimeDir, 'live');
  const entries = await fs.readdir(liveRoot, { withFileTypes: true }).catch(() => []);
  const candidates = await Promise.all(entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('hooks-'))
    .map(async (entry) => {
      const sessionDir = path.join(liveRoot, entry.name);
      const state = await fs.readFile(path.join(sessionDir, 'state.json'), 'utf8')
        .then((raw) => JSON.parse(raw))
        .catch(() => null);
      if (!isOpenLaunchedState(state) || state.auto_started || !state.session_key) return null;
      if (source && state.tool_session !== source) return null;
      if (!sameDir(state.path, targetDir) || !isPidAlive(state.child_pid)) return null;
      return { sessionKey: state.session_key, runKey: state.current_run_key, sessionDir };
    }));
  const open = candidates.filter(Boolean);
  return open.length === 1 ? open[0] : null;
}

/**
 * Live context of the session that launched the current tool. Agents report
 * milestones with their own name (`--agent=dev`) while the Play opened the
 * session under another; matching by name sent those events to a stale
 * per-agent session or to a standalone run nobody follows.
 */
async function resolveLauncherLiveContext(targetDir, t, options = {}) {
  const { db, dbPath, runtimeDir } = await withRuntimeDb(targetDir, t);
  const launcher = await resolveLauncherLiveSession(targetDir, runtimeDir).catch(() => null);
  if (!launcher) {
    db.close();
    return null;
  }
  const context = await resolveLiveContext(targetDir, db, runtimeDir, {
    sessionKey: launcher.sessionKey,
    limit: options.limit
  });
  if (!context.run || context.run.source !== 'live' || !context.task || context.phase !== 'active') {
    db.close();
    return null;
  }
  return { db, dbPath, runtimeDir, context };
}

async function requireActiveLiveContext(targetDir, agentName, t, options = {}) {
  const { db, dbPath, runtimeDir } = await withRuntimeDb(targetDir, t);
  // By key the session is that one and no other; the label is not even read,
  // since it may point at another session of the folder.
  const context = await resolveLiveContext(targetDir, db, runtimeDir, options.sessionKey
    ? { sessionKey: options.sessionKey, limit: options.limit }
    : { agentName, limit: options.limit });

  if (!context.run || context.run.source !== 'live' || !context.sessionKey || !context.task) {
    db.close();
    throw new Error(options.sessionKey
      ? t('live.no_session_for_key', { session: options.sessionKey })
      : t('live.no_active_session', { agent: normalizeAgentHandle(agentName) }));
  }

  if (context.phase !== 'active') {
    db.close();
    throw new Error(t('live.session_not_active', { agent: normalizeAgentHandle(agentName) }));
  }

  return { db, dbPath, runtimeDir, context };
}

function applyEventToState(state, event, updates = {}) {
  const next = {
    ...state,
    updated_at: event.ts,
    stats: normalizeLiveStats(state?.stats)
  };

  next.last_events = [...(Array.isArray(state?.last_events) ? state.last_events : []), {
    ts: event.ts,
    type: event.type,
    summary: event.summary
  }].slice(-LIVE_EVENTS_LIMIT);
  next.stats.events_total += 1;
  if (event.type) {
    next.stats.events_by_type[event.type] = (next.stats.events_by_type[event.type] || 0) + 1;
  }

  if (event.type === 'task_completed') {
    next.stats.tasks_completed += 1;
  }

  if (Object.prototype.hasOwnProperty.call(updates, 'currentTask')) {
    next.current_task = updates.currentTask;
  }
  if (Object.prototype.hasOwnProperty.call(updates, 'phase')) {
    next.phase = updates.phase;
  }
  if (Object.prototype.hasOwnProperty.call(updates, 'closedAt')) {
    next.closed_at = updates.closedAt;
  }
  if (Object.prototype.hasOwnProperty.call(updates, 'activeAgent')) {
    next.active_agent = updates.activeAgent;
  }
  if (Object.prototype.hasOwnProperty.call(updates, 'currentRunKey')) {
    next.current_run_key = updates.currentRunKey;
  }
  if (Object.prototype.hasOwnProperty.call(updates, 'childPid')) {
    next.child_pid = updates.childPid;
  }
  if (updates.planStats) {
    next.stats.plan_steps_done = Number(updates.planStats.plan_steps_done || 0);
    next.stats.plan_steps_total = Number(updates.planStats.plan_steps_total || 0);
  }

  return next;
}

function createLiveEventRecord(context, options = {}) {
  return {
    ts: options.ts,
    type: options.type,
    summary: options.summary,
    agent: context.agentName,
    task_key: options.taskKey || context.task?.task_key || null,
    run_key: context.run?.run_key || null,
    session_key: context.sessionKey,
    refs: options.refs || [],
    plan_step: options.planStep || null,
    status: options.status || null,
    meta: options.meta || null
  };
}

// Latch de spawn: entre o spawn() e o await de waitForChild existem awaits
// (writeLiveState etc.). Se o spawn falhar nessa janela, o 'error' emitia sem
// listener e DERRUBAVA o node ("Unhandled 'error' event"). Guardamos o
// desfecho no próprio child pra waitForChild resolver/rejeitar mesmo quando o
// evento já passou.
function trackChild(child) {
  child.aiosonSpawnError = null;
  child.aiosonExit = null;
  child.on('error', (err) => {
    if (!child.aiosonSpawnError) child.aiosonSpawnError = err;
  });
  child.on('close', (code, signal) => {
    child.aiosonExit = { code: Number(code || 0), signal: signal || null };
  });
  return child;
}

function waitForChild(child) {
  return new Promise((resolve, reject) => {
    if (child.aiosonSpawnError) return reject(child.aiosonSpawnError);
    if (child.aiosonExit) return resolve(child.aiosonExit);
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (child.aiosonSpawnError) return reject(child.aiosonSpawnError);
      resolve({ code: Number(code || 0), signal: signal || null });
    });
  });
}

async function runLocalProcess(command, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args.map((entry) => String(entry)), {
      cwd: options.cwd || process.cwd(),
      env: { ...process.env, ...(options.env || {}) },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', () => {
      resolve({ code: 1, stdout, stderr });
    });
    child.on('close', (code) => {
      resolve({ code: Number(code || 0), stdout, stderr });
    });
  });
}

async function collectGitSnapshot(targetDir) {
  if (!(await exists(path.join(targetDir, '.git')))) {
    return null;
  }

  const [branch, commit, diffStat, status] = await Promise.all([
    runLocalProcess('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: targetDir }),
    runLocalProcess('git', ['rev-parse', '--short', 'HEAD'], { cwd: targetDir }),
    runLocalProcess('git', ['diff', '--stat'], { cwd: targetDir }),
    runLocalProcess('git', ['status', '--short'], { cwd: targetDir })
  ]);

  if (branch.code !== 0 && commit.code !== 0 && diffStat.code !== 0 && status.code !== 0) {
    return null;
  }

  return {
    branch: branch.code === 0 ? branch.stdout.trim() : null,
    commit: commit.code === 0 ? commit.stdout.trim() : null,
    diff_stat: diffStat.code === 0 ? diffStat.stdout.trim() : null,
    changed_files: status.code === 0
      ? status.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => line.slice(3).trim() || line)
      : []
  };
}

function formatDuration(startedAt, closedAt) {
  if (!startedAt || !closedAt) return null;
  const ms = Date.parse(closedAt) - Date.parse(startedAt);
  if (!Number.isFinite(ms)) return null;
  // A clock stepped back between start and close (NTP, a VM resync) is a
  // zero-length session, not a session without a duration.
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${secs}s`;
  return `${secs}s`;
}

function renderLiveSummary(snapshot) {
  const duration = formatDuration(snapshot.startedAt, snapshot.closedAt);
  const lines = [
    '# Live Session Summary',
    '',
    `- Session: ${snapshot.sessionKey}`,
    `- Agent: ${snapshot.agent}`,
    `- Tool: ${snapshot.tool || 'unknown'}`,
    `- Status: ${snapshot.status}`,
    `- Started: ${snapshot.startedAt || 'unknown'}`,
    `- Closed: ${snapshot.closedAt || 'unknown'}`,
    ...(duration ? [`- Duration: ${duration}`] : []),
    `- Summary: ${snapshot.summary || 'n/a'}`
  ];

  if (snapshot.git) {
    lines.push('');
    lines.push('## Git');
    lines.push(`- Branch: ${snapshot.git.branch || 'unknown'}`);
    lines.push(`- Commit: ${snapshot.git.commit || 'unknown'}`);
    if (snapshot.git.diff_stat) {
      lines.push('');
      lines.push('```text');
      lines.push(snapshot.git.diff_stat);
      lines.push('```');
    }
    if (snapshot.git.changed_files.length > 0) {
      lines.push('');
      lines.push('## Changed Files');
      for (const file of snapshot.git.changed_files) {
        lines.push(`- ${file}`);
      }
    }
  }

  if (Array.isArray(snapshot.recentEvents) && snapshot.recentEvents.length > 0) {
    lines.push('');
    lines.push('## Recent Events');
    for (const event of snapshot.recentEvents) {
      lines.push(`- ${event.ts} | ${event.type} | ${event.summary}`);
    }
  }

  lines.push('');
  return lines.join('\n');
}

// ANSI color helpers (no external deps)
const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
  magenta: '\x1b[35m',
  blue: '\x1b[34m',
  gray: '\x1b[90m'
};

function colorForContext(pct) {
  if (pct >= 90) return ANSI.red;
  if (pct >= 70) return ANSI.yellow;
  return ANSI.green;
}

function colorForPhase(phase) {
  if (phase === 'active') return ANSI.green;
  if (phase === 'closed') return ANSI.gray;
  return ANSI.yellow;
}

function colorForProcess(state) {
  if (state === 'alive') return ANSI.green;
  if (state === 'dead') return ANSI.red;
  return ANSI.gray;
}

function formatDurationCompact(startedAt) {
  if (!startedAt) return '';
  const ms = Date.now() - Date.parse(startedAt);
  if (!Number.isFinite(ms) || ms < 0) return '';
  const m = Math.floor(ms / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  if (m > 60) {
    const h = Math.floor(m / 60);
    return `${h}h${m % 60}m`;
  }
  return `${m}m${s}s`;
}

/**
 * Print a one-line compact status bar with ANSI colors.
 * Designed for small tmux panes (~4 lines).
 */
function printCompactStatus(snapshot, logger) {
  const agent = snapshot.agent || '-';
  const tool = snapshot.tool || '-';
  const phase = snapshot.phase || 'idle';
  const proc = snapshot.processState || 'not_tracked';
  const pid = snapshot.pid || null;

  // Context percentage if available
  let ctxStr = '';
  if (snapshot.run && snapshot.run.context_pct != null) {
    const pct = Number(snapshot.run.context_pct) || 0;
    ctxStr = `${colorForContext(pct)}ctx:${pct}%${ANSI.reset}`;
  }

  // Token / cost if available
  let costStr = '';
  if (snapshot.stats && snapshot.stats.tokens_total) {
    const tokens = snapshot.stats.tokens_total;
    const cost = snapshot.stats.cost_usd;
    costStr = `${ANSI.cyan}${tokens >= 1000 ? (tokens / 1000).toFixed(1) + 'k' : tokens}tk${ANSI.reset}`;
    if (cost != null) {
      costStr += `${ANSI.gray}/${ANSI.reset}${ANSI.cyan}$${cost.toFixed(3)}${ANSI.reset}`;
    }
  }

  // Plan progress
  let planStr = '';
  const planDone = snapshot.stats?.plan_steps_done ?? 0;
  const planTotal = snapshot.stats?.plan_steps_total ?? 0;
  if (planTotal > 0) {
    planStr = `${ANSI.magenta}plan:${planDone}/${planTotal}${ANSI.reset}`;
  }

  // Duration
  const dur = formatDurationCompact(snapshot.startedAt);
  const durStr = dur ? `${ANSI.blue}${dur}${ANSI.reset}` : '';

  // Recent event
  let eventStr = '';
  if (snapshot.recentEvents && snapshot.recentEvents.length > 0) {
    const ev = snapshot.recentEvents[snapshot.recentEvents.length - 1];
    eventStr = `${ANSI.gray}${ev.type}${ANSI.reset}`;
    if (ev.summary) {
      const short = String(ev.summary).slice(0, 35);
      eventStr += `:${ANSI.gray}${short}${ANSI.reset}`;
    }
  }

  // Warning
  let warnStr = '';
  if (snapshot.warning) {
    warnStr = `${ANSI.red}⚠ ${snapshot.warning}${ANSI.reset}`;
  }

  // Build line 1
  const parts = [
    `${colorForPhase(phase)}●${ANSI.reset}`,
    `${ANSI.bold}${agent}${ANSI.reset}`,
    `|`,
    `${ANSI.blue}${tool}${ANSI.reset}`,
    `|`,
    `${colorForProcess(proc)}${proc}${ANSI.reset}`,
    pid ? `${ANSI.gray}(pid:${pid})${ANSI.reset}` : '',
    ctxStr,
    costStr,
    planStr,
    durStr,
    eventStr,
    warnStr
  ].filter(Boolean);

  logger.log(parts.join(' '));
}

/**
 * Print two plain-text lines optimized for tmux status-bar.
 * No ANSI colors — tmux handles its own styling.
 * Designed for a 2-line pane.
 */
function renderMiniBar(pct, width = 10, usedLabel = '', totalLabel = '') {
  const filled = Math.round((pct / 100) * width);
  const empty = width - filled;
  const bar = '█'.repeat(filled) + '░'.repeat(empty);
  const color = pct > 80 ? '\x1b[31m' : pct > 50 ? '\x1b[33m' : '\x1b[32m';
  const reset = '\x1b[0m';
  const abs = usedLabel && totalLabel ? ` ${usedLabel}/${totalLabel}` : '';
  return `${color}[${bar}]${reset}${abs} ${pct}%`;
}

function formatProjectPath(targetDir) {
  if (!targetDir) return '-';
  const home = process.env.HOME || process.env.USERPROFILE || '';
  let path = String(targetDir).replace(/\\/g, '/');
  if (home && path.startsWith(home.replace(/\\/g, '/'))) {
    path = '~' + path.slice(home.length);
  }
  if (path.length <= 28) return path;
  // Too long: keep last 2 segments with ellipsis
  const segments = path.split('/').filter(Boolean);
  if (segments.length <= 2) return path;
  const lastTwo = segments.slice(-2).join('/');
  return `~/.../${lastTwo}`;
}

function printTmuxBar(snapshot) {
  const agent = snapshot.agent || '-';
  const tool = snapshot.tool || '-';
  const phase = snapshot.phase || 'idle';
  const projectDir = formatProjectPath(snapshot.targetDir);
  const dur = formatDurationCompact(snapshot.startedAt);

  // Build core info
  const parts = [];
  parts.push(`\x1b[1;36m${projectDir}\x1b[0m`);
  parts.push(`\x1b[1;35m${agent}\x1b[0m`);
  parts.push(`\x1b[90m${tool}\x1b[0m`);

  if (phase === 'active') {
    parts.push(`\x1b[32m●\x1b[0m`);
  } else if (phase === 'closed') {
    parts.push(`\x1b[31m○\x1b[0m`);
  } else {
    parts.push(`\x1b[33m${phase}\x1b[0m`);
  }

  if (dur) {
    parts.push(dur);
  }

  // Plan progress
  const planDone = snapshot.stats?.plan_steps_done ?? 0;
  const planTotal = snapshot.stats?.plan_steps_total ?? 0;
  if (planTotal > 0) {
    parts.push(`step ${planDone}/${planTotal}`);
  }

  // Context bar with absolute numbers
  if (snapshot.run && snapshot.run.context_pct != null) {
    const pct = Number(snapshot.run.context_pct) || 0;
    parts.push(`ctx ${renderMiniBar(pct)}`);
  } else if (snapshot.contextEstimated) {
    const est = snapshot.contextEstimated;
    const pct = est.pct ?? 0;
    const used = est.estimatedTokens >= 1000 ? (est.estimatedTokens / 1000).toFixed(1) + 'k' : String(est.estimatedTokens);
    const total = est.windowSize >= 1000 ? (est.windowSize / 1000).toFixed(1) + 'k' : String(est.windowSize);
    parts.push(`ctx ${renderMiniBar(pct, 10, used, total)}`);
  }

  // Cost
  if (snapshot.stats && snapshot.stats.tokens_total) {
    const tokens = snapshot.stats.tokens_total;
    const cost = snapshot.stats.cost_usd;
    const tk = tokens >= 1000 ? (tokens / 1000).toFixed(1) + 'k' : tokens;
    if (cost != null) {
      parts.push(`$${cost.toFixed(2)} (${tk}tk)`);
    } else {
      parts.push(`${tk}tk`);
    }
  }

  // Recent useful event (skip session_started boilerplate)
  let lastEvent = null;
  if (snapshot.recentEvents && snapshot.recentEvents.length > 0) {
    for (let i = snapshot.recentEvents.length - 1; i >= 0; i--) {
      const ev = snapshot.recentEvents[i];
      const type = String(ev.type || '');
      if (type !== 'session_started' && type !== 'session_closed') {
        lastEvent = ev;
        break;
      }
    }
  }
  if (lastEvent) {
    const short = String(lastEvent.summary || lastEvent.type || '').slice(0, 40);
    if (short) {
      parts.push(`\x1b[90m${short}\x1b[0m`);
    }
  }

  // Warning
  if (snapshot.warning) {
    parts.push(`\x1b[1;31m! ${snapshot.warning}\x1b[0m`);
  }

  // When running inside the tmux updater, omit newline so the line can be overwritten.
  // When called directly by a user, append newline for clean shell prompt.
  const suffix = process.env.AIOSON_TMUX_BAR ? '' : '\n';
  process.stdout.write(parts.join(' │ ') + suffix);
}

function printLiveStatusSnapshot(snapshot, logger) {
  logger.log(`Live session: ${snapshot.sessionKey || 'none'}`);
  logger.log(`Phase: ${snapshot.phase}`);
  logger.log(`Tool: ${snapshot.tool || '-'}`);
  logger.log(`Active agent: ${snapshot.agent || '-'}`);
  if (snapshot.stats && Number(snapshot.stats.plan_steps_total || 0) > 0) {
    logger.log(`Plan: ${snapshot.stats.plan_steps_done || 0}/${snapshot.stats.plan_steps_total || 0}`);
  }
  logger.log(`Process: ${snapshot.processState}${snapshot.pid ? ` (pid ${snapshot.pid})` : ''}`);

  if (snapshot.task) {
    logger.log(`Task: ${snapshot.task.task_key} | status: ${snapshot.task.status} | work: ${snapshot.task.title || '-'}`);
  }
  if (snapshot.run) {
    logger.log(`Run: ${snapshot.run.run_key} | status: ${snapshot.run.status} | work: ${snapshot.run.title || snapshot.run.summary || '-'}`);
  }
  if (snapshot.startedAt) {
    logger.log(`Started: ${snapshot.startedAt}`);
  }
  if (snapshot.updatedAt) {
    logger.log(`Updated: ${snapshot.updatedAt}`);
  }
  if (snapshot.closedAt) {
    logger.log(`Closed: ${snapshot.closedAt}`);
  }
  if (snapshot.warning) {
    logger.log(`Warning: ${snapshot.warning}`);
  }

  if (snapshot.recentEvents.length === 0) {
    logger.log('Recent events: none');
    return;
  }

  logger.log('Recent events:');
  for (const event of snapshot.recentEvents) {
    logger.log(`- ${event.ts} | ${event.type} | ${event.summary || '-'}`);
  }
}

async function getLiveStatusSnapshot(targetDir, t, options = {}) {
  const { dbPath } = resolveRuntimePaths(targetDir);

  if (!(await runtimeStoreExists(targetDir))) {
    throw new Error(t('runtime.store_missing', { path: dbPath }));
  }

  const { db, runtimeDir } = await openRuntimeDb(targetDir, { mustExist: true });
  try {
    const query = liveContextQuery(options, options.agent);
    const context = await resolveLiveContext(targetDir, db, runtimeDir, query);

    if (!context.run && !context.state) {
      return {
        ok: true,
        targetDir,
        dbPath,
        agent: context.agentName,
        tool: null,
        phase: 'idle',
        open: false,
        processState: 'not_tracked',
        pid: null,
        sessionKey: null,
        startedAt: null,
        updatedAt: null,
        closedAt: null,
        title: null,
        currentTask: null,
        run: null,
        task: null,
        stats: normalizeLiveStats(null),
        recentEvents: []
      };
    }

    const taskMeta = parseTaskMeta(context.task);
    const planStats = getPlanStats(taskMeta);
    const state = context.state || createLiveState(targetDir, context.run, context.task, {
      sessionKey: context.sessionKey,
      activeAgent: context.agentName,
      projectPath: targetDir
    });
    state.stats = normalizeLiveStats(state.stats, planStats);

    // Prefer run.agent_name unless the session was asked for by --agent;
    // this lets events emitted by other agents update the bar dynamically.
    const effectiveAgent = query.agentName
      ? context.agentName
      : (context.run?.agent_name || context.agentName);

    const snapshot = {
      ok: true,
      targetDir,
      dbPath,
      agent: effectiveAgent,
      tool: state.tool_session || null,
      phase: context.phase,
      open: context.open,
      processState: context.processState,
      pid: state.child_pid || null,
      sessionKey: context.sessionKey,
      ownSession: Boolean(state.own_session),
      feature: await readFeatureOfSessionDir(contextSessionDir(context)),
      startedAt: state.started_at || null,
      updatedAt: state.updated_at || null,
      closedAt: state.closed_at || null,
      title: state.title || null,
      currentTask: state.current_task || null,
      run: context.run,
      task: context.task,
      stats: state.stats,
      recentEvents: Array.isArray(state.last_events) && state.last_events.length > 0 ? state.last_events : context.recentEvents,
      contextEstimated: state.context_estimated || null,
      warning: context.processState === 'dead' && context.phase === 'active'
        ? t('live.process_dead_warning')
        : null
    };

    // Fallback: estimate context on-the-fly if not recorded at session start
    if (!snapshot.contextEstimated && snapshot.phase !== 'idle') {
      try {
        snapshot.contextEstimated = await estimateContextSize(targetDir);
      } catch {
        // non-fatal
      }
    }

    return snapshot;
  } finally {
    db.close();
  }
}

// `--own-session --session=<key>`: the caller owns this session. It is
// created under exactly that key and never looked up, reused or closed by
// label, so several sessions — same tool or not, same launcher or not —
// live in one folder. The label pointer (`sessions/<agent>.json`, one per
// folder) is left as it was: it belongs to whoever opened by label.
// The key, or null without --own-session.
function ownSessionKeyOption(options, t) {
  const ownSession = Boolean(options['own-session'] || options.ownSession);
  return ownSession ? requireOwnSessionKey(options, t) : null;
}

// A tmux session is named after the folder and the label: two own sessions
// would be the same tmux session.
function liveUsesTmux(options, ownSession, t) {
  const useTmux = Boolean(options.tmux) || process.env.AIOSON_TMUX === '1';
  if (ownSession && useTmux) {
    throw new Error(t('live.own_session_no_tmux'));
  }
  return useTmux;
}

// The open live session of this label that a start may reuse, or null. An own
// session is never looked up by label, and its key names one session for good:
// a reopened session gets a new one.
async function findReusableLiveSession(targetDir, db, runtimeDir, { ownSessionKey, agentName, limit }, t) {
  if (ownSessionKey) {
    if (selectLatestLiveRun(db, { sessionKey: ownSessionKey })) {
      throw new Error(t('live.own_session_key_in_use', { session: ownSessionKey }));
    }
    return null;
  }
  const existing = await resolveLiveContext(targetDir, db, runtimeDir, { agentName, limit });
  return existing.run && existing.run.source === 'live' && existing.open ? existing : null;
}

// The label pointer of a session opened by label; an own session leaves it as
// it was.
async function writeLabelPointer(runtimeDir, agentName, ownSession, { runKey, taskKey, sessionKey, startedAt }) {
  if (ownSession) return;
  await writeAgentSession(runtimeDir, agentName, {
    runKey,
    taskKey,
    sessionKey,
    startedAt,
    finished: false,
    source: 'live'
  });
}

// `--feature=<slug>`: the session is born on that feature (a session reopened
// for the next stage of the same feature keeps it). Best-effort.
function writeStartFeature(runtimeDir, sessionKey, feature) {
  return writeFeatureOfSessionDir(
    resolveLivePaths(runtimeDir, sessionKey).sessionDir, sessionKey, feature, 'live:start'
  ).catch(() => null);
}

async function runLiveStart({ args, options = {}, logger, t }) {
  const targetDir = resolveTargetDir(args);
  // --agent é OPCIONAL: serve só pra tagueamento/tracking da sessão (session
  // key, run, runtime emit). live:start NÃO invoca/injeta o agente — isso é
  // feito DENTRO do harness (o usuário roda /aioson:agent:dev etc. na própria
  // CLI). Sem a flag a sessão abre neutra (`@aioson`); o agente que o usuário
  // ativar depois entra como `agent_activated`.
  const agentName = normalizeAgentHandle(options.agent || NEUTRAL_LIVE_AGENT);
  const tool = normalizeLiveTool(requireOption(options, 'tool', t), t);
  const noLaunch = Boolean(options['no-launch']);
  const ownSessionKey = ownSessionKeyOption(options, t);
  const ownSession = Boolean(ownSessionKey);

  if (options.json && !noLaunch && !options.attach) {
    throw new Error(t('live.json_requires_no_launch'));
  }

  // ── 5.3 Ambient Intelligence health check alert ────────────────────────────
  if (!options.json && !options['no-health-check']) {
    try {
      const { runHealthCheck, formatHealthAlert } = require('../lib/health-check');
      const health = await runHealthCheck(targetDir);
      const alert = formatHealthAlert(health.items);
      if (alert) {
        logger.log('');
        logger.log(alert);
        logger.log('');
      }
    } catch { /* health check is non-fatal */ }
  }

  const toolBinary = resolveLiveToolBinary(options, tool);
  const binaryPath = await resolveExecutablePath(toolBinary);
  if (!binaryPath) {
    throw new Error(t('live.tool_binary_not_found', { binary: toolBinary }));
  }

  // The launch argv is decided once, when a launch path first needs it (the
  // tmux reattach never does): every path launches the same argv, and a flag
  // AIOSON could not add (a binary the registry does not know) is said here
  // and in the result's `launch` block instead of the session silently asking.
  // The hooks AIOSON installed run in an unattended session only under the
  // host's hook-trust flag (src/lib/hook-trust.js): added here for the binary
  // actually launched, and reported as `launch.hook_trust`. Unattended means
  // by the host's own bypass flag — `--tool-args "-a on-request"` keeps a
  // human at the terminal, who trusts hooks through `/hooks`.
  let launch = null;
  const launchArgs = async () => {
    if (!launch) {
      launch = resolveLaunch(options, tool);
      if (launch.permission.warning && !options.json) logger.log(`⚠ ${launch.permission.warning}`);
      const trust = await resolveHookTrustArgs(launch.permission.host, {
        unattended: isUnattendedPermission(launch.permission),
        existingArgs: launch.args, cwd: targetDir,
        probe: await resolveToolSpawn(binaryPath, ['--help'])
      });
      launch.hookTrust = trust.reason;
      if (trust.args.length > 0) launch.args = [...launch.args, ...trust.args];
    }
    return launch.args;
  };

  const useTmux = liveUsesTmux(options, ownSession, t);

  // Pre-check tmux availability so we can warn early
  if (useTmux && !noLaunch) {
    const tmuxOk = await isTmuxAvailable();
    if (!tmuxOk && !options.json) {
      logger.log(t('live.tmux_not_found', { tool }));
    }
  }

  const { db, dbPath, runtimeDir } = await openRuntimeDb(targetDir);

  try {
    const existing = await findReusableLiveSession(targetDir, db, runtimeDir, { ownSessionKey, agentName, limit: options.limit }, t);

    if (existing) {
      const state = existing.state || createLiveState(targetDir, existing.run, existing.task, {
        sessionKey: existing.sessionKey,
        activeAgent: existing.agentName,
        projectPath: targetDir
      });

      // ── Tmux session recovery: if tmux was killed, close the stale live session ──
      if (useTmux) {
        const sessionName = buildSessionName(targetDir, agentName);
        const tmuxAlive = await hasSession(sessionName);
        if (!tmuxAlive) {
          // Tmux is gone — close the stale live session in DB and continue to create new
          const now = new Date().toISOString();
          updateRun(db, {
            runKey: existing.run.run_key,
            status: 'completed',
            summary: 'Closed because tmux session was terminated',
            eventType: 'session_closed',
            phase: 'live',
            message: 'Tmux session ended — live session auto-closed'
          });
          if (existing.task?.task_key) {
            updateTask(db, {
              taskKey: existing.task.task_key,
              status: 'completed',
              goal: 'Auto-closed after tmux termination'
            });
          }
          await clearAgentSession(runtimeDir, agentName);
          if (!options.json) {
            logger.log(t('live.tmux_recreate', { agent: agentName, session: existing.sessionKey }));
          }
          // Fall through to create a new session below
        } else {
          // Tmux still alive — reattach instead of creating new
          if (!options.json) {
            logger.log(t('live.tmux_reattach', { agent: agentName, session: existing.sessionKey }));
          }
          const sessionName = buildSessionName(targetDir, agentName);
          await attachSession(sessionName);
          return {
            ok: true,
            targetDir,
            dbPath,
            tmux: true,
            reused: true,
            agent: existing.agentName,
            tool: state.tool_session || tool,
            taskKey: existing.task?.task_key || existing.sessionRef?.taskKey || null,
            runKey: existing.run.run_key,
            sessionKey: existing.sessionKey,
            open: true
          };
        }
      } else {
        // Non-tmux reuse logic
        const existingTool = state.tool_session || null;
        // Reconcilia sessão órfã: se o processo da sessão "ativa" já morreu
        // (Play/terminal fechado sem close limpo, ou o tool crashou DEPOIS de
        // gravar o registro), NÃO reusar — senão o start novo só loga "session
        // already active", o tool nunca sobe e a órfã trava todo restart. Morto
        // é tratado igual a troca de tool: auto-close + cria sessão nova abaixo.
        const existingProcessDead = detectProcessState(state.child_pid) === 'dead';
        const toolChanged = Boolean(existingTool && existingTool !== tool);
        if (toolChanged || existingProcessDead) {
          const closeReason = toolChanged
            ? `tool changed from ${existingTool} to ${tool}`
            : 'previous process is no longer running';
          updateRun(db, {
            runKey: existing.run.run_key,
            status: 'completed',
            summary: `Auto-closed: ${closeReason}`,
            eventType: 'session_closed',
            phase: 'live',
            message: `Auto-closed previous session — ${closeReason}`
          });
          if (existing.task?.task_key) {
            updateTask(db, {
              taskKey: existing.task.task_key,
              status: 'completed',
              goal: `Auto-closed (${closeReason})`
            });
          }
          await clearAgentSession(runtimeDir, agentName);
          if (!options.json) {
            const msg = toolChanged
              ? (t('live.tool_mismatch_auto_closed', { existing: existingTool, requested: tool }) ||
                 `Previous session (${existingTool}) auto-closed — starting new with ${tool}`)
              : `Previous ${tool} session was dead — auto-closed, starting fresh`;
            logger.log(msg);
          }
          // Fall through to create a new session below
        } else {
          // Tools match (or no previous tool) — reuse existing session
          const attach = Boolean(options.attach);
          let attachChild = null;
          let attachResult = null;

          if (attach && !noLaunch) {
            attachChild = trackChild(await spawnTool(binaryPath, await launchArgs(), targetDir, existing.sessionKey));
            state.child_pid = attachChild.pid || null;
            if (existing.task?.task_key) {
              const taskMeta = parseTaskMeta(existing.task);
              taskMeta.child_pid = state.child_pid;
              updateTask(db, { taskKey: existing.task.task_key, metaJson: taskMeta });
            }
          }

          await writeLiveState(runtimeDir, existing.sessionKey, state);

          if (!options.json) {
            logger.log(t('live.session_already_active', { agent: agentName, session: existing.sessionKey, runKey: existing.run.run_key, dbPath }));
          }

          if (attachChild) {
            attachResult = await waitForChild(attachChild);
          }

          return {
            ok: true,
            targetDir,
            dbPath,
            agent: existing.agentName,
            tool: state.tool_session || tool,
            taskKey: existing.task?.task_key || existing.sessionRef?.taskKey || null,
            runKey: existing.run.run_key,
            sessionKey: existing.sessionKey,
            pid: state.child_pid || null,
            processState: detectProcessState(state.child_pid),
            reused: true,
            open: true,
            attached: attach,
            launch: describeLaunch(launch),
            childExitCode: attachResult?.code ?? null,
            childSignal: attachResult?.signal ?? null
          };
        }
      }
    }

    const now = new Date().toISOString();
    const sessionKey = options.session ? String(options.session).trim() : makeDirectSessionKey(agentName);
    const title = options.title ? String(options.title).trim() : `live-${tool}-${Date.now()}`;
    const goal = options.goal ? String(options.goal).trim() : null;
    const planRef = options.plan ? String(options.plan).trim() : null;
    const plan = await loadPlanReference(targetDir, planRef);
    const startMessage = truncateMessage(
      options.message,
      isNeutralLiveAgent(agentName)
        ? `Live session started with ${tool}`
        : `Live session started for ${agentName} with ${tool}`
    );
    const taskMeta = {
      tool_session: tool,
      plan_ref: plan.planRef,
      path: targetDir,
      child_pid: null
    };
    if (ownSession) taskMeta.own_session = true;
    if (plan.planSteps.length > 0) {
      taskMeta.plan_steps = plan.planSteps;
    }

    const taskKey = startTask(db, {
      sessionKey,
      title,
      goal,
      status: 'running',
      createdBy: agentName,
      taskKind: 'live_session',
      metaJson: taskMeta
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
      message: startMessage,
      payload: {
        tool_session: tool,
        plan_ref: plan.planRef,
        plan_steps_total: plan.planSteps.length,
        path: targetDir
      }
    });

    let child = null;
    let childResult = null;
    let tmuxResult = null;
    if (!noLaunch) {
      if (useTmux) {
        const tmuxOk = await isTmuxAvailable();
        if (tmuxOk) {
          if (!options.json) {
            logger.log(t('live.tmux_starting', { agent: agentName, tool }));
          }
          tmuxResult = await launchTmuxSession({
            targetDir,
            agentName,
            tool,
            binaryPath,
            toolArgs: await launchArgs()
          });
        } else {
          // Fallback to normal spawn if tmux not available
          child = trackChild(await spawnTool(binaryPath, await launchArgs(), targetDir, sessionKey));
          taskMeta.child_pid = child.pid || null;
          updateTask(db, {
            taskKey,
            metaJson: taskMeta
          });
        }
      } else {
        child = trackChild(await spawnTool(binaryPath, await launchArgs(), targetDir, sessionKey));
        taskMeta.child_pid = child.pid || null;
        updateTask(db, {
          taskKey,
          metaJson: taskMeta
        });
      }
    }

    await writeLabelPointer(runtimeDir, agentName, ownSession, { runKey, taskKey, sessionKey, startedAt: now });

    const state = createLiveState(targetDir, {
      run_key: runKey,
      session_key: sessionKey,
      agent_name: agentName,
      title,
      status: 'running',
      started_at: now,
      updated_at: now
    }, {
      task_key: taskKey,
      session_key: sessionKey,
      title,
      meta_json: JSON.stringify(taskMeta),
      created_at: now,
      updated_at: now
    }, {
      tool,
      planRef: plan.planRef,
      activeAgent: agentName,
      currentRunKey: runKey,
      projectPath: targetDir,
      childPid: taskMeta.child_pid,
      stats: {
        tasks_completed: 0,
        events_total: 1,
        plan_steps_done: 0,
        plan_steps_total: plan.planSteps.length
      },
      lastEvents: [{
        ts: now,
        type: 'session_started',
        summary: startMessage
      }]
    });

    // Estimate context size for observability
    try {
      const ctxEst = await estimateContextSize(targetDir);
      state.context_estimated = ctxEst;
    } catch {
      // non-fatal
    }

    await writeLiveState(runtimeDir, sessionKey, state);
    const sessionFeature = await writeStartFeature(runtimeDir, sessionKey, options.feature);
    await appendLiveEvent(runtimeDir, sessionKey, {
      ts: now,
      type: 'session_started',
      summary: startMessage,
      agent: agentName,
      task_key: taskKey,
      run_key: runKey,
      session_key: sessionKey,
      refs: [],
      plan_step: null,
      status: 'running',
      meta: {
        tool_session: tool,
        child_pid: taskMeta.child_pid,
        path: targetDir,
        plan_ref: plan.planRef,
        plan_steps_total: plan.planSteps.length
      }
    });

    if (!options.json) {
      logger.log(t('live.session_started', { agent: agentName, tool, session: sessionKey, dbPath }));
    }

    // Ambient Intelligence: exibe digest de saúde ao iniciar sessão
    if (!options.json && !options['no-health']) {
      try {
        const { getHealthDigest } = require('./health');
        const items = await getHealthDigest(targetDir);
        if (items && items.length > 0) {
          logger.log('');
          logger.log('AIOSON Health — itens pendentes:');
          for (const item of items) {
            logger.log(`  ● ${item}`);
          }
          logger.log('  → aioson health . para detalhes');
          logger.log('');
        }
      } catch { /* não bloqueia o start */ }
    }

    let closedOnExit = null;
    if (child) {
      childResult = await waitForChild(child);
      closedOnExit = await closeAfterHarnessExit(targetDir, sessionKey, childResult, t);
    }

    if (tmuxResult) {
      return {
        ok: true,
        targetDir,
        dbPath,
        tmux: true,
        sessionName: tmuxResult.sessionName,
        agent: agentName,
        tool,
        taskKey,
        runKey,
        sessionKey,
        feature: sessionFeature,
        pid: null,
        processState: 'tmux',
        reused: false,
        open: true,
        launch: describeLaunch(launch)
      };
    }

    return {
      ok: true,
      targetDir,
      dbPath,
      agent: agentName,
      tool,
      taskKey,
      runKey,
      sessionKey,
      ownSession,
      feature: sessionFeature,
      pid: taskMeta.child_pid,
      processState: detectProcessState(taskMeta.child_pid),
      reused: false,
      open: !closedOnExit,
      ...(closedOnExit ? { closedOnExit } : {}),
      launch: describeLaunch(launch),
      childExitCode: childResult?.code ?? null,
      childSignal: childResult?.signal ?? null
    };
  } finally {
    db.close();
  }
}

/**
 * The harness a `live:start` launched has exited: its session ends with it.
 * The run stayed `running` for good — nothing else closes it (agent:recover is
 * manual and waits 24 h) — and every other session of the folder was told for
 * 12 h that this one still worked on its feature. Closed by key, so a session
 * handed over meanwhile closes its current run; one already closed (by a
 * `live:close` inside the harness) is left as it is. Best-effort: the exit is
 * reported either way. A clean exit is `completed`, a signal or a failing
 * code `failed`.
 */
async function closeAfterHarnessExit(targetDir, sessionKey, exit, t) {
  const failed = Boolean(exit && (exit.signal || exit.code));
  const how = exit && exit.signal ? `signal ${exit.signal}` : `code ${exit ? exit.code : 'unknown'}`;
  try {
    const closed = await runLiveClose({
      args: [targetDir],
      options: { session: sessionKey, json: true, 'no-health': true, status: failed ? 'failed' : 'completed', summary: `Harness exited (${how}): live session closed with it` },
      logger: { log() {}, error() {} },
      t
    });
    return closed && closed.closed ? { status: closed.status, reason: `harness exited (${how})` } : null;
  } catch {
    return null;
  }
}

async function runRuntimeEmit({ args, options = {}, logger, t }) {
  const targetDir = resolveTargetDir(args);
  const agentName = normalizeAgentHandle(requireOption(options, 'agent', t));
  const eventType = String(options.type || 'note').trim() || 'note';
  const now = new Date().toISOString();
  const refs = parseRefs(options.refs);
  const usedSkills = parseRefs(options['used-skills'] || options.skill)
    .map((skill) => skill.replace(/^\$/, '').trim())
    .filter(Boolean);
  const planStep = options['plan-step'] ? String(options['plan-step']).trim() : null;
  const summary = truncateMessage(
    options.summary || options.message || options.title || `${eventType} emitted by ${agentName}`
  );
  const meta = parseJsonOption(options.meta);
  const payload = meta && typeof meta === 'object' ? { ...meta } : {};
  if (refs.length > 0) payload.refs = refs;
  if (usedSkills.length > 0) payload.used_skills = usedSkills;
  if (planStep) payload.plan_step = planStep;

  let liveHandle;
  if (await runtimeStoreExists(targetDir)) {
    liveHandle = await resolveLauncherLiveContext(targetDir, t, { limit: options.limit });
  }
  if (!liveHandle && await runtimeStoreExists(targetDir)) {
    try {
      liveHandle = await requireActiveLiveContext(targetDir, agentName, t, {
        limit: options.limit
      });
    } catch (err) {
      const noActive = t('live.no_active_session', { agent: agentName });
      const notActive = t('live.session_not_active', { agent: agentName });
      if (err && !(err.message === noActive || err.message === notActive)) {
        throw err;
      }
    }
  }

  if (!liveHandle) {
    const standalone = await emitStandaloneRuntimeEvent({
      targetDir,
      agentName,
      eventType,
      summary,
      payload,
      usedSkills,
      options,
      now
    });
    if (!options.json) {
      logger.log(t('live.standalone_event_recorded', {
        agent: agentName,
        eventType,
        runKey: standalone.runKey,
        dbPath: standalone.dbPath
      }));
    }
    return standalone;
  }

  const { db, dbPath, runtimeDir, context } = liveHandle;
  // The session may belong to another agent (the Play opens it as one, the
  // agent reports as itself): keep who actually said it.
  if (context.agentName && normalizeAgentHandle(context.agentName) !== agentName) {
    payload.emitted_by = agentName;
  }

  try {
    const state = context.state || createLiveState(targetDir, context.run, context.task, {
      sessionKey: context.sessionKey,
      activeAgent: context.agentName,
      projectPath: targetDir
    });

    let currentTaskKey = state.current_task || null;
    let nextCurrentTask = currentTaskKey;

    if (eventType === 'task_started') {
      if (currentTaskKey) {
        throw new Error(t('live.micro_task_already_open', { agent: agentName }));
      }

      currentTaskKey = startTask(db, {
        sessionKey: context.sessionKey,
        title: options.title ? String(options.title).trim() : summary,
        goal: summary,
        status: 'running',
        createdBy: agentName,
        taskKind: 'micro_task',
        parentTaskKey: context.task.task_key,
        metaJson: {
          refs,
          plan_step: planStep
        }
      });
      nextCurrentTask = currentTaskKey;
      payload.micro_task_key = currentTaskKey;
    } else if (eventType === 'task_completed') {
      if (currentTaskKey) {
        updateTask(db, {
          taskKey: currentTaskKey,
          status: 'completed',
          goal: summary,
          metaJson: {
            refs,
            plan_step: planStep
          }
        });
      } else {
        currentTaskKey = startTask(db, {
          sessionKey: context.sessionKey,
          title: options.title ? String(options.title).trim() : summary,
          goal: summary,
          status: 'completed',
          createdBy: agentName,
          taskKind: 'micro_task',
          parentTaskKey: context.task.task_key,
          metaJson: {
            refs,
            plan_step: planStep,
            implicit: true
          }
        });
      }
      nextCurrentTask = null;
      payload.micro_task_key = currentTaskKey;
    }

    let planStats = null;
    if (eventType === 'plan_checkpoint' && planStep) {
      const sessionMeta = parseTaskMeta(context.task);
      if (Array.isArray(sessionMeta.plan_steps)) {
        const normalizedPlanStep = normalizePlanStepId(planStep).toLowerCase();
        let changed = false;
        sessionMeta.plan_steps = sessionMeta.plan_steps.map((step) => {
          if (!step || normalizePlanStepId(step.id).toLowerCase() !== normalizedPlanStep) return step;
          if (step.done) return step;
          changed = true;
          return { ...step, done: true };
        });
        if (changed) {
          updateTask(db, {
            taskKey: context.task.task_key,
            metaJson: sessionMeta
          });
          planStats = getPlanStats(sessionMeta);
        }
      }
    }

    const workerStatus = options['worker-status'] ? String(options['worker-status']).trim() : null;
    const verdict = options.verdict ? String(options.verdict).trim().toUpperCase() : null;
    const tokenCount = options['token-count'] != null ? Number(options['token-count']) || null : null;
    const progressPct = options['progress-pct'] != null ? Number(options['progress-pct']) || null : null;

    if (usedSkills.length > 0) {
      updateRun(db, {
        runKey: context.run.run_key,
        status: context.run.status || 'running',
        usedSkills,
        eventType,
        phase: 'live',
        message: summary,
        payload: Object.keys(payload).length > 0 ? payload : null,
        planStepId: planStep || null,
        workerStatus,
        verdict,
        tokenCount,
        progressPct
      });
    } else {
      appendRunEvent(db, {
        runKey: context.run.run_key,
        eventType,
        phase: 'live',
        status: context.run.status || 'running',
        message: summary,
        payload: Object.keys(payload).length > 0 ? payload : null,
        createdAt: now,
        planStepId: planStep || null,
        workerStatus,
        verdict,
        tokenCount,
        progressPct
      });
    }

    const eventRecord = createLiveEventRecord(context, {
      ts: now,
      type: eventType,
      summary,
      refs,
      planStep,
      taskKey: currentTaskKey,
      meta: meta && Object.keys(meta).length > 0 ? meta : null
    });

    await appendLiveEvent(runtimeDir, context.sessionKey, eventRecord);

    const nextState = applyEventToState(state, eventRecord, {
      currentTask: nextCurrentTask,
      planStats,
      activeAgent: context.agentName,
      currentRunKey: context.run.run_key
    });
    await writeLiveState(runtimeDir, context.sessionKey, nextState);

    if (!options.json) {
      logger.log(t('live.event_recorded', { agent: agentName, eventType, session: context.sessionKey, dbPath }));
    }

    return {
      ok: true,
      targetDir,
      dbPath,
      agent: context.agentName,
      eventType,
      sessionKey: context.sessionKey,
      runKey: context.run.run_key,
      taskKey: currentTaskKey || context.task.task_key,
      currentTask: nextCurrentTask,
      usedSkills,
      open: true
    };
  } finally {
    db.close();
  }
}

async function emitStandaloneRuntimeEvent({
  targetDir,
  agentName,
  eventType,
  summary,
  payload,
  usedSkills = [],
  options = {},
  now
}) {
  const { db, dbPath } = await openRuntimeDb(targetDir);
  try {
    const taskKey = startTask(db, {
      title: options.title ? String(options.title).trim() : `runtime:emit ${agentName}`,
      goal: summary,
      status: 'completed',
      createdBy: agentName,
      taskKind: 'runtime_event',
      metaJson: {
        mode: 'standalone',
        reason: 'no_active_live_session'
      }
    });
    const runKey = startRun(db, {
      taskKey,
      agentName,
      agentKind: 'official',
      source: 'direct',
      title: options.title ? String(options.title).trim() : `runtime:emit ${agentName}`,
      status: 'completed',
      summary,
      usedSkills,
      eventType,
      phase: 'direct',
      message: summary,
      payload: Object.keys(payload).length > 0 ? {
        ...payload,
        standalone: true,
        reason: 'no_active_live_session'
      } : {
        standalone: true,
        reason: 'no_active_live_session'
      }
    });

    return {
      ok: true,
      targetDir,
      dbPath,
      agent: agentName,
      eventType,
      sessionKey: null,
      runKey,
      taskKey,
      currentTask: null,
      usedSkills,
      open: false,
      standalone: true
    };
  } finally {
    db.close();
  }
}


/**
 * The session a handoff reaches by key instead of by label: `--session=<key>`,
 * or the own session that launched this tool (its key is in the environment).
 * An own session has no label pointer, so the agent inside it could not hand
 * it over by `--agent` — and a session found under that label would be
 * another one of the folder. Empty = today's lookup by label.
 */
async function handoffSessionKey(targetDir, options) {
  const requested = sessionKeyOption(options);
  if (requested) return requested;
  // Only the key in the environment: with none, a session is never guessed.
  const envKey = String(process.env.AIOSON_LIVE_SESSION_KEY || process.env.AIOSON_LIVE_SESSION || '').trim();
  if (!envKey || envKey === NO_LIVE_SESSION) return '';
  const { runtimeDir } = resolveRuntimePaths(targetDir);
  const launcher = await findRunningLiveSession(targetDir, runtimeDir, envKey).catch(() => null);
  if (!launcher) return '';
  const state = await readLiveState(runtimeDir, envKey);
  return state && state.own_session ? envKey : '';
}

// The label pointer follows the handoff to the next agent. An own session
// never had one, and the one of this label may be another session's: it is
// left as it is.
async function handOverLabelPointer(runtimeDir, context, { agentName, nextAgent, nextRunKey, now }) {
  if (context.state && context.state.own_session) return;
  await clearAgentSession(runtimeDir, agentName);
  await writeAgentSession(runtimeDir, nextAgent, {
    runKey: nextRunKey,
    taskKey: context.task.task_key,
    sessionKey: context.sessionKey,
    startedAt: now,
    finished: false,
    source: 'live'
  });
}

async function runLiveHandoff({ args, options = {}, logger, t }) {
  const targetDir = resolveTargetDir(args);
  const agentName = normalizeAgentHandle(requireOption(options, 'agent', t));
  const nextAgent = normalizeAgentHandle(requireOption(options, 'to', t));

  if (agentName === nextAgent) {
    throw new Error(t('live.handoff_same_agent'));
  }

  const reason = truncateMessage(
    options.reason || options.summary || options.message,
    `Handoff from ${agentName} to ${nextAgent}`
  );

  const { db, dbPath, runtimeDir, context } = await requireActiveLiveContext(targetDir, agentName, t, {
    limit: options.limit,
    sessionKey: await handoffSessionKey(targetDir, options)
  });

  try {
    if (!context.run || context.run.agent_name !== agentName) {
      throw new Error(t('live.handoff_agent_mismatch', { agent: agentName }));
    }

    const now = new Date().toISOString();
    const state = context.state || createLiveState(targetDir, context.run, context.task, {
      sessionKey: context.sessionKey,
      activeAgent: context.agentName,
      projectPath: targetDir
    });

    const handoffSummary = truncateMessage(`Handoff to ${nextAgent}: ${reason}`);
    let currentTaskClosed = false;
    if (state.current_task) {
      updateTask(db, {
        taskKey: state.current_task,
        status: 'completed',
        goal: truncateMessage(`Closed on handoff to ${nextAgent}: ${reason}`)
      });
      currentTaskClosed = true;
    }

    updateRun(db, {
      runKey: context.run.run_key,
      status: 'completed',
      summary: reason,
      eventType: 'handoff',
      phase: 'live',
      message: handoffSummary,
      payload: {
        from: agentName,
        to: nextAgent,
        reason,
        previous_run_key: context.run.run_key,
        micro_task_key: state.current_task || null,
        closed_by: 'live:handoff'
      }
    });

    const nextRunKey = startRun(db, {
      taskKey: context.task.task_key,
      agentName: nextAgent,
      agentKind: 'official',
      sessionKey: context.sessionKey,
      source: 'live',
      parentRunKey: context.run.run_key,
      title: nextAgent,
      phase: 'live',
      message: truncateMessage(`Live handoff from ${agentName}`),
      payload: {
        handoff_from: agentName,
        reason
      }
    });

    await handOverLabelPointer(runtimeDir, context, { agentName, nextAgent, nextRunKey, now });

    const eventRecord = createLiveEventRecord(context, {
      ts: now,
      type: 'handoff',
      summary: handoffSummary,
      taskKey: context.task.task_key,
      status: 'completed',
      meta: {
        from: agentName,
        to: nextAgent,
        reason,
        previous_run_key: context.run.run_key,
        current_run_key: nextRunKey,
        micro_task_key: state.current_task || null
      }
    });
    await appendLiveEvent(runtimeDir, context.sessionKey, eventRecord);

    const nextState = applyEventToState(state, eventRecord, {
      currentTask: null,
      activeAgent: nextAgent,
      currentRunKey: nextRunKey
    });
    if (currentTaskClosed) {
      nextState.stats.tasks_completed += 1;
    }
    await writeLiveState(runtimeDir, context.sessionKey, nextState);

    if (!options.json) {
      logger.log(t('live.handoff_recorded', { from: agentName, to: nextAgent, session: context.sessionKey, dbPath }));
    }

    return {
      ok: true,
      targetDir,
      dbPath,
      agent: agentName,
      nextAgent,
      taskKey: context.task.task_key,
      previousRunKey: context.run.run_key,
      runKey: nextRunKey,
      sessionKey: context.sessionKey,
      open: true
    };
  } finally {
    db.close();
  }
}

async function runLiveStatus({ args, options = {}, logger, t }) {
  const targetDir = resolveTargetDir(args);
  const watchSeconds = parseWatchSeconds(options.watch);

  if (watchSeconds && options.json) {
    throw new Error(t('live.watch_json_conflict'));
  }

  if (!watchSeconds) {
    const snapshot = await getLiveStatusSnapshot(targetDir, t, options);
    if (!options.json) {
      if (options.format === 'compact') {
        printCompactStatus(snapshot, logger);
      } else if (options.format === 'tmux-bar') {
        printTmuxBar(snapshot, logger);
      } else {
        printLiveStatusSnapshot(snapshot, logger);
      }
    }
    return snapshot;
  }

  let stopped = false;
  const onSignal = () => { stopped = true; };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    while (!stopped) {
      const snapshot = await getLiveStatusSnapshot(targetDir, t, options);
      if (process.stdout && process.stdout.isTTY) {
        process.stdout.write('\x1Bc');
      }
      if (options.format === 'compact') {
        printCompactStatus(snapshot, logger);
      } else if (options.format === 'tmux-bar') {
        printTmuxBar(snapshot, logger);
      } else {
        printLiveStatusSnapshot(snapshot, logger);
      }
      if (stopped) break;
      await sleep(Math.round(watchSeconds * 1000));
    }
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
}

function noSessionToCloseError(t, sessionKey, requestedAgent) {
  if (sessionKey) return new Error(t('live.no_session_for_key', { session: sessionKey }));
  return new Error(requestedAgent
    ? t('live.no_session_for_agent', { agent: requestedAgent })
    : t('live.no_session_found'));
}

// The label pointer is one per folder. Closing by key clears it only when it
// points at this very session: another session opened under the same label
// keeps its own.
async function releaseLabelPointer(runtimeDir, context, closedByKey) {
  if (closedByKey) {
    const labelPointer = await readAgentSession(runtimeDir, context.agentName);
    if (!labelPointer || labelPointer.sessionKey !== context.sessionKey) return;
  }
  await clearAgentSession(runtimeDir, context.agentName);
}

async function runLiveClose({ args, options = {}, logger, t }) {
  const targetDir = resolveTargetDir(args);
  const requestedAgent = options.agent ? normalizeAgentHandle(options.agent) : null;
  // Without --session the session is found by label, else it is the latest
  // of the folder — which with several sessions open is somebody else's.
  const query = liveContextQuery(options, requestedAgent);
  const { db, dbPath, runtimeDir } = await withRuntimeDb(targetDir, t);

  try {
    const context = await resolveLiveContext(targetDir, db, runtimeDir, query);

    if (!context.run || context.run.source !== 'live' || !context.sessionKey || !context.task) {
      throw noSessionToCloseError(t, query.sessionKey, requestedAgent);
    }

    if (context.phase !== 'active') {
      throw new Error(t('live.session_already_closed', { session: context.sessionKey }));
    }

    const status = String(options.status || 'completed').trim().toLowerCase() === 'failed' ? 'failed' : 'completed';
    const now = new Date().toISOString();
    const summary = truncateMessage(options.summary || options.message || `Live session closed for ${context.agentName}`);
    const state = context.state || createLiveState(targetDir, context.run, context.task, {
      sessionKey: context.sessionKey,
      activeAgent: context.agentName,
      projectPath: targetDir
    });

    let currentTaskClosed = false;
    if (state.current_task) {
      updateTask(db, {
        taskKey: state.current_task,
        status,
        goal: summary
      });
      currentTaskClosed = true;
    }

    updateRun(db, {
      runKey: context.run.run_key,
      status,
      summary,
      eventType: 'session_closed',
      message: summary,
      payload: {
        closed_by: 'live:close'
      }
    });

    updateTask(db, {
      taskKey: context.task.task_key,
      status,
      goal: summary
    });

    const eventRecord = createLiveEventRecord(context, {
      ts: now,
      type: 'session_closed',
      summary,
      taskKey: context.task.task_key,
      status
    });
    await appendLiveEvent(runtimeDir, context.sessionKey, eventRecord);

    const nextState = applyEventToState(state, eventRecord, {
      currentTask: null,
      phase: 'closed',
      closedAt: now,
      activeAgent: context.agentName,
      currentRunKey: context.run.run_key
    });
    if (currentTaskClosed && status === 'completed') {
      nextState.stats.tasks_completed += 1;
    }

    const git = await collectGitSnapshot(targetDir);
    await writeLiveState(runtimeDir, context.sessionKey, nextState);
    const summaryPath = await writeLiveSummary(runtimeDir, context.sessionKey, renderLiveSummary({
      sessionKey: context.sessionKey,
      agent: context.agentName,
      tool: nextState.tool_session,
      status,
      startedAt: nextState.started_at,
      closedAt: now,
      summary,
      git,
      recentEvents: nextState.last_events
    }));

    await releaseLabelPointer(runtimeDir, context, Boolean(query.sessionKey));

    if (!options.json) {
      logger.log(t('live.session_closed', { agent: context.agentName, session: context.sessionKey, dbPath }));
    }

    // Ambient Intelligence: sugere evolução se há learnings acumulados
    if (!options.json && !options['no-health']) {
      try {
        const { getHealthDigest } = require('./health');
        const items = await getHealthDigest(targetDir);
        if (items && items.length > 0) {
          logger.log('');
          logger.log('AIOSON Health — itens após sessão:');
          for (const item of items) {
            logger.log(`  ● ${item}`);
          }
          logger.log('  → aioson health . para detalhes e ações');
          logger.log('');
        }
      } catch { /* não bloqueia o close */ }
    }

    return {
      ok: true,
      targetDir,
      dbPath,
      agent: context.agentName,
      taskKey: context.task.task_key,
      runKey: context.run.run_key,
      sessionKey: context.sessionKey,
      status,
      closed: true,
      summaryPath,
      git
    };
  } finally {
    db.close();
  }
}

async function runLiveList({ args, options = {}, logger, t }) {
  const targetDir = resolveTargetDir(args);
  const { dbPath } = resolveRuntimePaths(targetDir);

  if (!(await runtimeStoreExists(targetDir))) {
    throw new Error(t('runtime.store_missing', { path: dbPath }));
  }

  const { db, runtimeDir } = await openRuntimeDb(targetDir, { mustExist: true });
  db.close();
  const states = await listLiveStates(runtimeDir);

  if (!options.json) {
    if (states.length === 0) {
      logger.log(t('live.list_empty'));
    } else {
      logger.log(t('live.list_title', { count: states.length }));
      for (const state of states) {
        logger.log(t('live.list_line', {
          session: state.session_key || '-',
          agent: state.active_agent || '-',
          tool: state.tool_session || '-',
          phase: state.phase || '-',
          updatedAt: state.updated_at || state.started_at || '-'
        }));
      }
    }
  }

  return {
    ok: true,
    targetDir,
    dbPath,
    count: states.length,
    sessions: states.map((state) => ({
      sessionKey: state.session_key,
      agent: state.active_agent,
      tool: state.tool_session,
      phase: state.phase,
      title: state.title,
      startedAt: state.started_at,
      updatedAt: state.updated_at,
      closedAt: state.closed_at
    }))
  };
}

module.exports = {
  buildLaunchArgs,
  resolveLiveToolBinary,
  resolveToolSpawn,
  runLiveStart,
  runRuntimeEmit,
  runLiveHandoff,
  runLiveStatus,
  runLiveClose,
  runLiveList,
  // The --watch reading and pause are shared with runtime:session-status.
  parseWatchSeconds,
  sleep,
  resolveLivePaths,
  resolveLauncherLiveSession,
  updateLiveState,
  NEUTRAL_LIVE_AGENT
};

// ── Context estimation helpers ──

const CONTEXT_FILES = [
  '.aioson/context/project.context.md',
  '.aioson/context/spec.md',
  '.aioson/context/features.md',
  '.aioson/context/context-pack.md',
  '.aioson/context/discovery.md',
  '.aioson/context/architecture.md',
  '.aioson/context/readiness.md',
  '.aioson/context/design-doc.md',
  '.aioson/context/skeleton-system.md'
];

async function estimateContextSize(projectDir) {
  let totalBytes = 0;
  const foundFiles = [];

  for (const rel of CONTEXT_FILES) {
    const filePath = path.join(projectDir, rel);
    try {
      const stat = await fs.stat(filePath);
      if (stat.isFile()) {
        totalBytes += stat.size;
        foundFiles.push(rel);
      }
    } catch {
      // ignore missing files
    }
  }

  // Heuristic: ~4 chars per token (english-ish text)
  const estimatedTokens = Math.round(totalBytes / 4);
  // Default window size assumption (200k for Sonnet-class)
  const windowSize = 200000;

  return {
    totalBytes,
    estimatedTokens,
    windowSize,
    pct: Math.min(100, Math.round((estimatedTokens / windowSize) * 100)),
    files: foundFiles
  };
}
