'use strict';

/**
 * aioson hooks:emit [projectDir] --agent=<name> --source=<tool> [--event=<HookEvent>] [--then=agent:done]
 *
 * Called by Claude Code / Antigravity / Codex hooks and the OpenCode plugin on
 * every tool use. Reads the hook payload from stdin (JSON), maps it to an
 * AIOSON runtime event, and writes it to the active live session in SQLite +
 * events.ndjson.
 *
 * The event goes to the live session that launched the tool (`live:start`
 * exports AIOSON_LIVE_SESSION_KEY), or else to the single open live session of
 * this project for this tool. Only without either does it fall back to the
 * per-agent hooks session, auto-starting one (--no-launch mode) if needed —
 * named the way agent:done reads it (`@dev`), so the two meet in one file.
 * Every event carries the harness session_id: the per-agent session is shared
 * by every window, lane worker and day on the project, and the checkpoint
 * after a compaction reads one harness session only (src/lib/compaction-recap.js).
 *
 * `--event=SessionEnd` (Codex) records the end of the harness session and
 * closes the hooks session it opened — never a launched one, which belongs to
 * live:*. `--then=agent:done` (Claude Code's Stop) closes the turn in-process
 * after the final message is recorded. Outside an AIOSON project every form is
 * a silent no-op that creates nothing, and no failure ever exits non-zero.
 */

const path = require('node:path');
const fs = require('node:fs/promises');
const { resolveProjectRoot, resolveTargetDir } = require('../lib/project-root');
const {
  openRuntimeDb,
  withShortDbWait,
  resolveRuntimePaths,
  readAgentSession,
  appendRunEvent,
  startTask,
  startRun,
  updateRun,
  updateTask,
  writeAgentSession,
  withAgentSessionLock
} = require('../runtime-store');
const { resolveLauncherLiveSession, resolveLivePaths, updateLiveState } = require('./live');
const { getAgentDefinition } = require('../agents');
const { recordAgentActivation } = require('../lib/agent-activation');
const { isOwnClaudeCommand } = require('../lib/agent-shortcuts');
const { redactTelemetryText } = require('../lib/telemetry-redaction');
const { redactCommandSecrets } = require('../lib/compaction-recap');
const { contextAtCompaction } = require('../lib/compaction-pressure');
const { readsCredentialSource } = require('../lib/credential-source-scan');
const { noteUserPrompt, stopHookReplyCheck } = require('../lib/reply-language');

const HOOKS_EMIT_VERSION = '1';
const SILENT = { log: () => {}, error: () => {} };
// How long a hook waits for a writer that holds the runtime db before it gives
// the event up: a write here takes milliseconds, and the harness waits for the
// hook (agy runs its hooks one after another, blocking the session).
const HOOK_DB_WAIT_MS = 750;

// Tool name → event_type mapping. `apply_patch` and `update_plan` are Codex's
// file-edit and plan tools (its hooks report them under those names); `exec_command`
// and `shell` are its other command tools and `exec` its code-mode script tool. Every
// tool the Codex matcher admits (hooks-install.js) must be read here: a name that is
// matched but not read is recorded as an empty note (tests/hooks-codex.test.js).
const TOOL_EVENT_MAP = {
  Write: 'artifact',
  Edit: 'artifact',
  MultiEdit: 'artifact',
  apply_patch: 'artifact',
  Bash: 'step_done',
  exec_command: 'step_done',
  shell: 'step_done',
  exec: 'step_done',
  Task: 'note',
  TodoWrite: 'note',
  update_plan: 'note',
  WebSearch: 'note',
  WebFetch: 'note'
};

// File headers of an apply_patch body, in order: `*** Add File:`, `*** Update
// File:` (a `*** Move to:` right after it renames that file) and `*** Delete File:`.
const PATCH_HEADER_RE = /^\*\*\* (Add File|Update File|Delete File|Move to): (.+?)\s*$/gm;

function patchText(input) {
  if (typeof input === 'string') return input.includes('*** Begin Patch') ? input : '';
  const source = input && typeof input === 'object' ? input : {};
  return [source.command, source.patch, source.input, source.content, ...Object.values(source)]
    .find((value) => typeof value === 'string' && value.includes('*** Begin Patch')) || '';
}

function addOnce(list, item) {
  if (!list.includes(item)) list.push(item);
}

function removeItem(list, item) {
  const at = item === null ? -1 : list.lastIndexOf(item);
  if (at !== -1) list.splice(at, 1);
}

/** Files an apply_patch call changes (a moved file under the path it went to) and the files it deletes. */
function patchFiles(input) {
  const files = [];
  const deleted = [];
  let last = null;
  for (const [, kind, file] of patchText(input).matchAll(PATCH_HEADER_RE)) {
    if (kind === 'Delete File') {
      addOnce(deleted, file);
      last = null;
      continue;
    }
    // A `*** Move to:` renames the file the header just before it named.
    if (kind === 'Move to') removeItem(files, last);
    addOnce(files, file);
    last = file;
  }
  return { files, deleted };
}

/** The exit code a harness reports inside tool_response, when it reports one. */
function responseExitCode(response) {
  if (!response || typeof response !== 'object') return undefined;
  return [response.exit_code, response.exitCode, response.exit].find((value) => Number.isInteger(value));
}

// The exit line a harness may write into the model-facing output (Codex's
// unified exec: "Process exited with code N"; its classic shell: "Exit code: N").
const EXIT_LINE = /^(?:Process exited with code|Exit code:?)\s+(\d+)\b/im;
// A runner's own failure marker: a FAIL line (jest, vitest, go) or a TAP `not ok`.
const RUNNER_MARKER = /^\s*(?:FAIL\b|not ok\b)/m;
// A runner summary that says something failed: a non-zero failed/failing/error
// count (pytest counts a broken fixture as an error), a FAIL or `not ok` line,
// node:test's `ℹ fail N`.
const FAILED_SUMMARY = /\b[1-9]\d*\s+(?:failed|failing|failures?|errors?)\b|^\s*(?:FAIL\b|not ok\b)|^[#ℹ]\s*fail\s+[1-9]/m;
// A TAP test marked `# TODO` or `# SKIP` is reported `not ok` and fails nothing.
const TAP_DIRECTIVE_LINE = /^\s*not ok\b[^\n]*#\s*(?:TODO|SKIP)\b[^\n]*$/gim;
// The runners whose summaries RESULT_LINE reads (cargo, vitest/jest, pytest,
// node --test, go, rspec…) and the package scripts that start them, at the
// start of one command of the line. Their summary is a verdict; any other
// command (`git log`, `grep`, a `cat` of a log) can print "3 failing" and fail nothing.
const RUNNER_COMMAND = /^(?:(?:pnpm|yarn|bun)\s+)?(?:jest|vitest|mocha|ava|pytest|py\.test|rspec|phpunit|pest|tox|nox|ctest|playwright\s+test)\b|^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|^node\s+(?:\S+\s+)*--test\b|^(?:go|deno|dotnet|mix)\s+test\b|^cargo\s+(?:test|nextest)\b|^python[\d.]*\s+-m\s+(?:pytest|unittest)\b|^make\s+(?:test|check)\b|^(?:\.\/)?(?:mvnw?|gradlew?)\b.*\b(?:test|verify|check)\b|^bundle\s+exec\s+rspec\b/i;
// What may stand before the runner in its own command: variables, `time`, a
// package runner, the shell a harness wraps the line in.
const COMMAND_PREFIX = /^(?:[A-Za-z_]\w*=\S*\s+|time\s+|npx\s+(?:-\S+\s+)*|pnpm\s+(?:exec|dlx)\s+|bunx\s+|bun\s+x\s+|(?:ba|z)?sh\s+-\w*c\s+["']?|(?:pwsh|powershell)(?:\.exe)?\s+(?:-\w+\s+)*?-c(?:ommand)?\s+["']?)+/i;

/** Whether one of the commands of a shell line starts a test runner. */
function isRunnerCommand(command) {
  return String(command || '').split(/&&|\|\||[;|]/).some((part) => RUNNER_COMMAND.test(part.trim().replace(COMMAND_PREFIX, '')));
}

function exitVerdict(code, line) {
  return code === 0 ? { outcome: 'passed', result: line } : { outcome: 'failed', result: line || `Exit code ${code}` };
}

/** A test runner's verdict from its own summary or failure marker; none when it printed neither. */
function summaryVerdict(text) {
  const line = resultLine(text);
  if (!line && !RUNNER_MARKER.test(text)) return {};
  return { outcome: FAILED_SUMMARY.test(text) ? 'failed' : 'passed', result: line };
}

/**
 * Outcome and summary line from a command's raw output alone — what Codex
 * hands over (the model-facing text, no exit code). An exit line decides when
 * present; otherwise only a test runner's own summary does. Any other command,
 * or no output at all, gets no verdict: a build that printed an error and no
 * summary is not called passed, and a `git log` naming "3 failing tests" fails nothing.
 */
function outputVerdict(output, command) {
  const text = stripAnsi(output).replace(TAP_DIRECTIVE_LINE, '');
  const exit = EXIT_LINE.exec(text);
  if (exit) return exitVerdict(Number(exit[1]), resultLine(text));
  return isRunnerCommand(command) ? summaryVerdict(text) : {};
}

/** Claude Code: a non-zero exit fires PostToolUseFailure with `error` ("Exit code N\n…"). */
function failureOutcome(payload) {
  if (payload.is_interrupt) return {};
  const exit = /^Exit code \d+/.exec(String(payload.error || ''));
  return { outcome: 'failed', result: resultLine(payload.error) || (exit ? exit[0] : null) };
}

/** A harness that reports the exit code in an object; its output may sit under `output`, not `stdout`. */
function objectOutcome(response) {
  if (response.interrupted) return {};
  const exitCode = responseExitCode(response);
  const line = resultLine(response.stdout != null ? response.stdout : response.output, response.stderr);
  return Number.isInteger(exitCode) && exitCode !== 0
    ? { outcome: 'failed', result: line || `Exit code ${exitCode}` }
    : { outcome: 'passed', result: line };
}

/** Outcome and summary line of a shell command, from the hook that reported it. */
function bashOutcome(hookEvent, payload, command) {
  const response = payload.tool_response == null ? {} : payload.tool_response;
  let extra = {};
  if (hookEvent === 'PostToolUseFailure') extra = failureOutcome(payload);
  // Codex has no PostToolUseFailure and sends the command's model-facing
  // output as one string, without the exit code: the text has to say.
  else if (typeof response === 'string') extra = outputVerdict(response, command);
  else if (response && typeof response === 'object') extra = objectOutcome(response);
  if (!extra.result) delete extra.result;
  if (!extra.outcome) delete extra.outcome;
  return extra;
}

/** Codex edits files through one patch tool; the files are in the patch text. */
function patchArtifact(input) {
  const { files, deleted } = patchFiles(input);
  const names = (list) => list.map((file) => path.basename(file)).join(', ');
  const parts = [];
  if (files.length) parts.push(names(files));
  if (deleted.length) parts.push(`(deleted: ${names(deleted)})`);
  const extra = {};
  if (files.length > 1) extra.files = files;
  if (deleted.length) extra.deleted = deleted;
  return { filePath: files[0] || null, message: parts.length ? `apply_patch: ${parts.join(' ')}` : 'apply_patch', extra };
}

/** Codex's update_plan steps, summarized like a TodoWrite list. */
function planUpdate(input) {
  const steps = Array.isArray(input.plan) ? input.plan : [];
  const summary = taskListMessage(steps.map((step) => ({ content: step && step.step, status: step && step.status })));
  return { message: summary || 'Plan updated', eventTypeOverride: summary ? 'plan_updated' : null };
}

// Tools to skip — too noisy, no meaningful event
const SKIP_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'mcp__']);

function nowIso() {
  return new Date().toISOString();
}

const MAX_COMMAND_CHARS = 200;
const MAX_RESULT_CHARS = 200;
const MAX_TASK_LIST_CHARS = 300;
const MAX_REPLY_CHARS = 600;

// Summary lines test runners print (cargo, vitest/jest, pytest, node --test,
// go, rspec…). Only these lines are kept — never the rest of the output, which
// can hold anything.
const RESULT_LINE = /(test result:|^\s*tests?:?\s+\d|test files\s+\d|\b\d+\s+(passed|failed|passing|failing|pending|skipped)\b|^[#ℹ]\s*(pass|fail|tests)\s+\d|^(ok|fail|FAIL|PASS)\s+\S|\b\d+\s+examples?,\s+\d+\s+failures?)/i;

function oneLine(text, max) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function stripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return String(text || '').replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
}

/** Last summary lines of a runner's output, or null when it printed none. */
function resultLine(...outputs) {
  const lines = stripAnsi(outputs.filter(Boolean).join('\n'))
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && RESULT_LINE.test(line));
  return lines.length ? oneLine(lines.slice(-2).join(' · '), MAX_RESULT_CHARS) : null;
}

/** "Tarefas: 2 de 4 feitas · em andamento: … · próximas: …" from TodoWrite. */
function taskListMessage(todos) {
  if (!Array.isArray(todos) || todos.length === 0) return null;
  const done = todos.filter((todo) => todo && todo.status === 'completed').length;
  const doing = todos.filter((todo) => todo && todo.status === 'in_progress').map((todo) => oneLine(todo.content, 80));
  const next = todos.filter((todo) => todo && todo.status === 'pending').map((todo) => oneLine(todo.content, 60));
  const parts = [`Tarefas: ${done} de ${todos.length} feitas`];
  if (doing.length) parts.push(`em andamento: ${doing.join('; ')}`);
  if (next.length) parts.push(`próximas: ${next.slice(0, 3).join('; ')}${next.length > 3 ? '…' : ''}`);
  return oneLine(parts.join(' · '), MAX_TASK_LIST_CHARS);
}

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    if (process.stdin.isTTY) { resolve(null); return; }

    let settled = false;
    const onData = (chunk) => { data += chunk; };

    // Settle once, then stop holding the event loop open: a flowing stdin with
    // live listeners keeps the process alive after the hook is done, which
    // strands the harness (and hangs any in-process caller, such as a test).
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.pause();
      resolve(value);
    };

    function onEnd() {
      try { finish(JSON.parse(data)); }
      catch { finish(null); }
    }

    // Timeout: don't block if stdin is empty
    const timer = setTimeout(() => finish(null), 500);
    if (typeof timer.unref === 'function') timer.unref();

    process.stdin.setEncoding('utf8');
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
  });
}

const HOOK_AGENT_RE = /^[a-z][a-z0-9-]*$/i;

/** The bare agent id a hook names (`dev`); anything that is not a kebab-case id falls back to `dev`. */
function hookAgentId(input) {
  const bare = String(input || '').trim().replace(/^['"]+|['"]+$/g, '').replace(/^@/, '');
  return HOOK_AGENT_RE.test(bare) ? bare.toLowerCase() : 'dev';
}

/** The handle agent:done reads the per-agent session file under (`@dev`). */
function hookAgentHandle(input) {
  return `@${hookAgentId(input)}`;
}

// The commands that activate an agent inside the tool: `/aioson:agent:dev`,
// `/aioson-dev` and the short `/dev` (src/lib/agent-shortcuts.js), `@dev`.
// Only a known agent counts — anything else the user types is not an activation.
const AGENT_COMMAND = /^(\/aioson:agent:|\/aioson-|\/|@)([a-z][a-z0-9-]*)(?=\s|$)/i;

// Claude Code may hand over a slash command already expanded.
const EXPANDED_COMMAND = /<command-name>\s*(\/aioson:agent:|\/aioson-|\/)([a-z][a-z0-9-]*)\s*<\/command-name>/i;

// An AIOSON agent the model activates itself (an autopilot handoff) runs
// through Claude Code's Skill tool as `aioson:agent:<id>`.
const SKILL_AGENT = /^aioson:agent:([a-z][a-z0-9-]*)$/i;

/**
 * `@dev` when the prompt activates a known agent, otherwise null. With
 * `claudeDir` (a prompt typed in Claude Code, in that project), a bare `/dev`
 * the project or the person defined for themselves is theirs, not the agent.
 */
function agentFromPrompt(prompt, claudeDir = null) {
  const text = String(prompt || '').trim();
  const match = AGENT_COMMAND.exec(text) || EXPANDED_COMMAND.exec(text);
  if (!match) return null;
  const definition = getAgentDefinition(match[2]);
  if (!definition) return null;
  // A bare `/help` is the tool's own help, not the AIOSON agent.
  if (match[1] === '/' && definition.id === 'help') return null;
  if (match[1] === '/' && claudeDir && isOwnClaudeCommand(claudeDir, match[2])) return null;
  return `@${definition.id}`;
}

/** The agent a submitted prompt activates; only Claude Code has short commands a project may own. */
function promptedAgent(payload, source, targetDir) {
  return agentFromPrompt(payload.prompt, source === 'claude' ? targetDir : null);
}

/** `@sheldon` when a Skill call runs an AIOSON agent, otherwise null. */
function agentFromSkill(input) {
  const name = String((input && (input.skill || input.command || input.name)) || '').trim();
  const match = SKILL_AGENT.exec(name);
  const definition = match ? getAgentDefinition(match[1]) : null;
  return definition ? `@${definition.id}` : null;
}

/** Events that are not tool uses; `undefined` when `hookEvent` is a tool event. */
function lifecycleEvent(hookEvent, payload, source, targetDir) {
  const base = { filePath: null, toolName: null, sessionId: payload.session_id || null };
  // The user activated an agent inside the session. The session was opened
  // under the launcher's label; this is who actually works from here on.
  if (hookEvent === 'UserPromptSubmit') {
    const agent = promptedAgent(payload, source, targetDir);
    return agent ? { ...base, eventType: 'agent_activated', message: agent, extra: { agent, source } } : null;
  }
  // The conversation is about to be compacted: the marker bounds the stretch
  // `hooks:recap` restores after it (src/lib/compaction-recap.js). It also
  // keeps how full the context was, so a session that compacts every few
  // minutes says so with a number (src/lib/compaction-pressure.js).
  if (hookEvent === 'PreCompact') {
    const trigger = payload.trigger === 'manual' || payload.trigger === 'auto' ? payload.trigger : 'unknown';
    return { ...base, eventType: 'compaction', message: `Context compaction (${trigger})`, extra: { trigger, ...contextAtCompaction(payload.transcript_path) } };
  }
  // End of a turn: the agent's own final message is the best account of what
  // it did — kept as its claim, never as verified fact.
  if (hookEvent === 'Stop') {
    const reply = oneLine(payload.last_assistant_message, MAX_REPLY_CHARS);
    return reply ? { ...base, eventType: 'agent_reply', message: reply, extra: {} } : null;
  }
  // The harness session ended (Codex's SessionEnd): recorded, and the hooks
  // session it opened is closed.
  if (hookEvent === 'SessionEnd') {
    const reason = typeof payload.reason === 'string' && payload.reason ? payload.reason : 'other';
    return { ...base, eventType: 'session_ended', message: `Session ended (${reason})`, extra: { reason, source } };
  }
  return undefined;
}

function buildEventFromPayload(payload, source, targetDir = null) {
  if (!payload) return null;

  const hookEvent = payload.hook_event_name || payload.hookEventName || null;
  const lifecycle = lifecycleEvent(hookEvent, payload, source, targetDir);
  if (lifecycle !== undefined) return lifecycle;

  const toolName = payload.tool_name || payload.toolName || null;
  if (!toolName) return null;

  // Skip noisy read-only tools
  if (SKIP_TOOLS.has(toolName) || [...SKIP_TOOLS].some((p) => toolName.startsWith(p))) {
    return null;
  }

  const input = payload.tool_input || payload.toolInput || {};
  const sessionId = payload.session_id || payload.sessionId || null;

  if (toolName === 'Skill') {
    const agent = agentFromSkill(input);
    return agent ? { eventType: 'agent_activated', message: agent, filePath: null, toolName: null, extra: { agent, source }, sessionId } : null;
  }

  const details = toolEventDetails(toolName, input, hookEvent, payload, source);
  return {
    eventType: details.eventTypeOverride || TOOL_EVENT_MAP[toolName] || 'note',
    message: details.message,
    filePath: details.filePath || null,
    toolName,
    extra: details.extra || {},
    sessionId
  };
}

function fileEditDetails(toolName, input) {
  const filePath = input.file_path || input.path || null;
  return { filePath, message: filePath ? `${toolName}: ${path.basename(filePath)}` : `${toolName}` };
}

/** The shell line a tool call ran: `command` (or `cmd`); an argv array reads as one line. */
function shellLine(input) {
  const raw = input.command || input.cmd || '';
  return Array.isArray(raw) ? raw.join(' ') : String(raw);
}

function commandDetails(toolName, input, hookEvent, payload) {
  const cmd = shellLine(input).trim().slice(0, MAX_COMMAND_CHARS);
  const credentialRead = readsCredentialSource(shellLine(input)) ? { credential_read: true } : {};
  return { message: cmd ? `$ ${cmd}` : toolName, extra: { ...bashOutcome(hookEvent, payload, shellLine(input)), ...credentialRead } };
}

/** The script a code-mode call ran: the freeform text itself, or the first text field of its input. */
function scriptText(input) {
  if (typeof input === 'string') return input;
  const source = input && typeof input === 'object' ? input : {};
  return [source.command, source.cmd, source.input, source.code, source.source, source.script].find((value) => typeof value === 'string') || '';
}

/**
 * Codex's code-mode `exec`: one freeform script that runs commands and edits through its
 * own tool calls. The script is recorded as one step (its first characters, never all of
 * it) with the credential-read mark when it opens a credential file by name (a command
 * line inside one of its strings stays unseen, like a file named through a variable).
 * It gets no verdict: the recap keeps a failure until the same command passes, and a
 * script has no identity to pass again, so a failure of one command it ran would stay
 * "still failing" after the model handled it. The files it edits are not itemised.
 */
function scriptDetails(toolName, input) {
  const script = scriptText(input);
  const head = oneLine(script, MAX_COMMAND_CHARS);
  return { message: head ? `${toolName}: ${head}` : toolName, extra: readsCredentialSource(script) ? { credential_read: true } : {} };
}

function todoDetails(toolName, input) {
  const summary = taskListMessage(input.todos);
  return { message: summary || 'Task list updated', eventTypeOverride: summary ? 'plan_updated' : null };
}

// What each recorded tool's event says: its message, file, extra fields and event type.
const TOOL_DETAILS = new Map([
  ['Write', fileEditDetails],
  ['Edit', fileEditDetails],
  ['MultiEdit', fileEditDetails],
  ['Bash', commandDetails],
  ['exec_command', commandDetails],
  ['shell', commandDetails],
  ['exec', scriptDetails],
  ['apply_patch', (toolName, input) => patchArtifact(input)],
  ['update_plan', (toolName, input) => planUpdate(input)],
  ['Task', (toolName, input) => ({ message: String(input.description || input.prompt || '').slice(0, 80) || 'Task launched' })],
  ['TodoWrite', todoDetails]
]);

/** The message, file, extra fields and event type one recorded tool use gets. */
function toolEventDetails(toolName, input, hookEvent, payload, source) {
  const details = TOOL_DETAILS.get(toolName);
  return details ? details(toolName, input, hookEvent, payload) : { message: `[${source}] ${toolName}` };
}

function openHooksSession(session) {
  return Boolean(session && !session.finished && session.source === 'live' && session.runKey);
}

/**
 * Starts the per-agent hooks session (--no-launch mode): its task and run in
 * SQLite, the session file agent:done and the next hook read, and state.json
 * for the dashboard's live view.
 */
async function startHooksSession(targetDir, agentName, handle, source, runtimeDir) {
  const now = nowIso();
  const sessionKey = `hooks-${agentName}-${Date.now()}`;
  const title = `[hooks] ${agentName} via ${source}`;
  const started = `Auto-started by hooks:emit (${source})`;
  let record;
  const { db } = await openRuntimeDb(targetDir);
  try {
    const taskKey = startTask(db, {
      sessionKey,
      title,
      status: 'running',
      createdBy: handle,
      taskKind: 'live_session',
      metaJson: { tool_session: source, path: targetDir, auto_started: true }
    });
    const runKey = startRun(db, {
      taskKey,
      agentName: handle,
      agentKind: 'official',
      sessionKey,
      source: 'live',
      title,
      eventType: 'session_started',
      phase: 'live',
      message: started,
      payload: { tool_session: source, path: targetDir, hooks_version: HOOKS_EMIT_VERSION }
    });
    record = { runKey, taskKey, sessionKey, startedAt: now, finished: false, source: 'live' };
  } finally {
    db.close();
  }
  const sessionDir = path.join(runtimeDir, 'live', sessionKey);
  const state = {
    session_key: sessionKey, run_key: record.runKey, task_key: record.taskKey, agent_name: handle, tool_session: source,
    status: 'running', started_at: now, updated_at: now, auto_started: true,
    last_events: [{ ts: now, type: 'session_started', summary: started }]
  };
  await fs.mkdir(sessionDir, { recursive: true });
  await fs.writeFile(path.join(sessionDir, 'state.json'), JSON.stringify(state, null, 2), 'utf8');
  // Published last: a hook that reads the session file finds its state.json already there.
  await writeAgentSession(runtimeDir, handle, record);
  return { runKey: record.runKey, sessionDir, launched: false };
}

function joinHooksSession(runtimeDir, session) {
  return { runKey: session.runKey, sessionDir: session.sessionKey ? resolveLivePaths(runtimeDir, session.sessionKey).sessionDir : null, launched: false };
}

// The holder opens the db (HOOK_DB_WAIT_MS at most) and writes two files.
const SESSION_START_WAIT_MS = 2_000;

/**
 * The per-agent hooks session: the open one, else a new one started here.
 * Parallel tool calls fire concurrent hooks that each found no session; each
 * started one and all but the last stayed running forever. The start is
 * re-checked under the session file's lock, so the others join that one. A
 * lock not taken in SESSION_START_WAIT_MS rejects: this event is lost (the
 * caller never fails the hook), never a second run.
 */
async function ensureHooksSession(targetDir, agentName, handle, source, runtimeDir) {
  const session = await readAgentSession(runtimeDir, handle);
  if (openHooksSession(session)) return joinHooksSession(runtimeDir, session);
  return withAgentSessionLock(runtimeDir, handle, async () => {
    const current = await readAgentSession(runtimeDir, handle);
    return openHooksSession(current)
      ? joinHooksSession(runtimeDir, current)
      : startHooksSession(targetDir, agentName, handle, source, runtimeDir);
  }, { timeoutMs: SESSION_START_WAIT_MS });
}

/** Appends one event to a session dir's events.ndjson and refreshes its state.json; false when the dir holds another run. */
async function appendToSessionDir(sessionDir, runKey, event) {
  const state = JSON.parse(await fs.readFile(path.join(sessionDir, 'state.json'), 'utf8'));
  if (state.run_key !== runKey) return false;
  await fs.appendFile(path.join(sessionDir, 'events.ndjson'), JSON.stringify(event) + '\n', 'utf8');
  await refreshLiveState(sessionDir, event).catch(() => {});
  return true;
}

// A busy lock costs only the summary below.
const LIVE_STATE_WAIT_MS = 1_000;

/**
 * Folds one event into a hooks session's state.json. Parallel tool calls run
 * concurrent hooks: an in-place rewrite let a reader open the file half
 * written, and two writers that read the same version kept one event of the
 * two. The read-modify-write now holds the session dir's lock and replaces
 * the file by rename (updateLiveState, shared with live:* and session:guard).
 * A lock not taken in LIVE_STATE_WAIT_MS skips the refresh: events.ndjson
 * already has the event.
 */
async function refreshLiveState(sessionDir, event) {
  await updateLiveState(sessionDir, (state) => {
    state.updated_at = event.ts;
    if (event.type === 'session_ended') state.status = 'completed';
    const lastEvents = state.last_events || [];
    lastEvents.push({ ts: event.ts, type: event.type, summary: event.summary || event.message });
    state.last_events = lastEvents.slice(-10); // keep last 10
    return state;
  }, LIVE_STATE_WAIT_MS);
}

/**
 * The real-time files of the hooks session a run belongs to: the session dir
 * the session file already names — never a read of every state.json under
 * live/, which grows with each session closed there — else the one whose
 * state.json names the run.
 */
async function appendLiveEventFile(runtimeDir, run, event) {
  try {
    if (run.sessionDir && await appendToSessionDir(run.sessionDir, run.runKey, event).catch(() => false)) return;
    const liveRoot = path.join(runtimeDir, 'live');
    const entries = await fs.readdir(liveRoot).catch(() => []);
    for (const entry of entries) {
      if (await appendToSessionDir(path.join(liveRoot, entry), run.runKey, event).catch(() => false)) break;
    }
  } catch { /* non-fatal */ }
}

/**
 * The harness session ended. A hooks session this command opened is closed
 * (the run and its task completed, the session file finished), so the next
 * session starts its own; a launched session only gets the record — live:*
 * owns its lifecycle. A session end never opens a session to close it.
 */
/** events.ndjson for the real-time view of the session the event went to. */
async function appendLiveRecord(runtimeDir, run, liveEvent) {
  if (!run.launched) {
    await appendLiveEventFile(runtimeDir, run, liveEvent);
    return;
  }
  // Append only. state.json of a launched session belongs to `live:*`;
  // parallel tool uses fire concurrent hooks, and a read-modify-write here
  // would race and corrupt it.
  await fs.appendFile(path.join(run.sessionDir, 'events.ndjson'), JSON.stringify(liveEvent) + '\n', 'utf8')
    .catch(() => {});
}

/** The hooks session this command opened, still open — never a launched one, which belongs to live:*. */
async function openedHooksSession(runtimeDir, handle) {
  const session = await readAgentSession(runtimeDir, handle);
  return openHooksSession(session) && String(session.sessionKey || '').startsWith('hooks-') ? session : null;
}

/** Closes a hooks session's run and task (completed); the session file is marked finished by the caller. */
function closeHooksRun(db, session, message, payload) {
  updateRun(db, { runKey: session.runKey, status: 'completed', summary: message, eventType: 'session_ended', phase: 'live', message, payload });
  if (session.taskKey) updateTask(db, { taskKey: session.taskKey, status: 'completed' });
}

async function endSession(targetDir, runtimeDir, event, message, { handle, liveRun, now }) {
  const hooksSession = liveRun ? null : await openedHooksSession(runtimeDir, handle);
  const runKey = liveRun ? liveRun.runKey : (hooksSession && hooksSession.runKey);
  if (!runKey) return { ok: true, skipped: true, reason: 'no-session' };
  const opened = await openRuntimeDb(targetDir, { mustExist: true });
  if (!opened) return { ok: true, skipped: true, reason: 'no-runtime' };
  const payload = { ...event.extra, ...(event.sessionId ? { session_id: event.sessionId } : {}) };
  try {
    if (hooksSession) closeHooksRun(opened.db, hooksSession, message, payload);
    else appendRunEvent(opened.db, { runKey, eventType: 'session_ended', phase: 'live', status: 'running', message, payload, createdAt: now });
  } finally {
    opened.db.close();
  }
  if (hooksSession) await writeAgentSession(runtimeDir, handle, { ...hooksSession, finished: true, finishedAt: now });
  const run = liveRun ? { sessionDir: liveRun.sessionDir, launched: true } : { runKey, sessionDir: resolveLivePaths(runtimeDir, hooksSession.sessionKey).sessionDir, launched: false };
  await appendLiveRecord(runtimeDir, run, { ts: now, type: 'session_ended', message, source: event.extra.source });
  return { ok: true, runKey, event: 'session_ended', closed: Boolean(hooksSession) };
}

/** Writes one event: SQLite, the source of truth, then events.ndjson for the real-time view. */
async function appendHookEvent(targetDir, runtimeDir, run, event, message, { agentName, source, now }) {
  const { db } = await openRuntimeDb(targetDir, { mustExist: true });
  try {
    appendRunEvent(db, {
      runKey: run.runKey,
      eventType: event.eventType,
      phase: 'live',
      status: 'running',
      message,
      payload: {
        ...(event.filePath ? { file: event.filePath } : {}),
        ...(event.toolName ? { tool: event.toolName } : {}),
        ...event.extra,
        ...(event.sessionId ? { session_id: event.sessionId } : {})
      },
      createdAt: now
    });
  } finally {
    db.close();
  }
  await appendLiveRecord(runtimeDir, run, { ts: now, type: event.eventType, message, tool: event.toolName, file: event.filePath || undefined, source, agent: agentName });
  return { ok: true, runKey: run.runKey, event: event.eventType, message };
}

async function recordEvent(targetDir, runtimeDir, event, { agentName, handle, source }) {
  const now = nowIso();
  // The same text reaches SQLite and events.ndjson, which the SQLite redaction never saw.
  const message = redactCommandSecrets(redactTelemetryText(event.message));

  // The live session that launched this tool wins; the per-agent hooks
  // session (auto-started when missing) is only the fallback.
  const liveRun = await resolveLauncherLiveSession(targetDir, runtimeDir, { source });
  if (event.eventType === 'session_ended') return endSession(targetDir, runtimeDir, event, message, { handle, liveRun, now });

  const run = liveRun
    ? { runKey: liveRun.runKey, sessionDir: liveRun.sessionDir, launched: true }
    : await ensureHooksSession(targetDir, agentName, handle, source, runtimeDir);
  if (event.eventType !== 'agent_activated') return appendHookEvent(targetDir, runtimeDir, run, event, message, { agentName, source, now });

  // An activation is recorded once per change, for the harness session it happened in.
  const activation = await recordAgentActivation(targetDir, event.extra.agent, { via: 'prompt', source, sessionId: event.sessionId, run });
  return activation.recorded
    ? { ok: true, runKey: activation.runKey, event: event.eventType, message: event.message }
    : { ok: true, skipped: true, reason: activation.reason };
}

// Claude Code's Stop closes the turn (`--then=agent:done`): agent:done runs
// in-process once the final message is recorded, and only inside a project —
// the separate `aioson agent:done "$PWD"` this replaces created `.aioson/`
// wherever the harness happened to stop.
async function closeTurn(targetDir, agentName) {
  const { runAgentDone } = require('./runtime');
  const { createTranslator } = require('../i18n');
  await runAgentDone({
    args: [targetDir],
    options: { agent: agentName, summary: `Session ended via ${agentName} hook` },
    logger: SILENT,
    t: createTranslator('en').t
  });
}

/**
 * The reply language (src/lib/reply-language.js): a prompt notes the person's
 * own language; a final message is checked (language, next step, internal
 * IDs), its issues ride on the event, and on Claude Code and Codex a wrong
 * language returns the host answer that asks for a rewrite.
 */
function checkReplyLanguage(targetDir, payload, event, source) {
  if (payload && payload.hook_event_name === 'UserPromptSubmit') noteUserPrompt(targetDir, payload.session_id, payload.prompt);
  if (!event || event.eventType !== 'agent_reply') return null;
  const reply = stopHookReplyCheck(targetDir, payload, source);
  if (!reply) return null;
  if (reply.check.issues.length > 0) event.extra = { ...event.extra, reply_check: { detected: reply.check.detected, issues: reply.check.issues } };
  return reply.hookOutput;
}

/** Prints the answer a Stop hook gives its host (stdout JSON), once, and keeps it on the result. */
function answerHost(result, hookOutput, options) {
  if (!hookOutput) return result;
  if (!options.json) process.stdout.write(`${JSON.stringify(hookOutput)}\n`);
  return { ...result, hook_output: hookOutput };
}

// Antigravity (agy) speaks its own hook payload — camelCase, `toolCall:
// { name, args }`, its own tool names — and runs the hook in the folder of its
// hooks.json, not the project: the agent's folder is the payload's `cwd`.
// Translated here to the Claude shape every other line of this file reads.
// Measured live (agy 1.5.19 CLI, a matcher-"*" probe): `write_file` (Path,
// Content) creates, `edit_file` (Path, Target, Replacement) edits, `run_command`
// (CommandLine) runs. `write_to_file`/`replace_file_content`/
// `multi_replace_file_content` (TargetFile) are the names the same binary's app
// agent and its policy checks use; never seen from the CLI. Every name the
// installed matcher admits (hooks-install.js) is read here (tests/hooks-antigravity.test.js).
const ANTIGRAVITY_TOOLS = {
  run_command: 'Bash',
  write_file: 'Write',
  edit_file: 'Edit',
  write_to_file: 'Write',
  replace_file_content: 'Edit',
  multi_replace_file_content: 'MultiEdit'
};

function isAntigravityPayload(payload) {
  return Boolean(payload && typeof payload === 'object' && (payload.toolCall || (payload.hookEventName && !payload.hook_event_name)));
}

/** One agy tool call in the Claude shape (`base` + tool name and input), failed or not. */
function antigravityToolEvent(payload, base) {
  const tool = ANTIGRAVITY_TOOLS[String(payload.toolCall.name || '').toLowerCase()];
  if (!tool) return { ...base, hook_event_name: 'PostToolUse', tool_name: String(payload.toolCall.name || ''), tool_input: {} };
  const args = payload.toolCall.args && typeof payload.toolCall.args === 'object' ? payload.toolCall.args : {};
  const input = tool === 'Bash'
    ? { command: String(args.CommandLine || args.Command || args.command || '') }
    : { file_path: args.TargetFile || args.AbsolutePath || args.Path || args.FilePath || null };
  return payload.error
    ? { ...base, hook_event_name: 'PostToolUseFailure', tool_name: tool, tool_input: input, error: String(payload.error) }
    : { ...base, hook_event_name: 'PostToolUse', tool_name: tool, tool_input: input };
}

function fromAntigravity(payload) {
  if (!isAntigravityPayload(payload)) return payload;
  const workspace = Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : null;
  const base = { session_id: payload.conversationId || null, cwd: payload.cwd || workspace || null, transcript_path: payload.transcriptPath || null };
  const event = String(payload.hookEventName || '');
  if (event === 'PostToolUse' && payload.toolCall) return antigravityToolEvent(payload, base);
  if (event === 'Stop') return { ...base, hook_event_name: 'Stop', last_assistant_message: '' };
  return { ...base, hook_event_name: event };
}

/**
 * agy has no prompt hook, but every one of its payloads carries the person's
 * latest message (`lastUserInput`): one that activates an agent (`/qa …`) is
 * the activation the other harnesses record at UserPromptSubmit. Recorded once
 * per change for the conversation (src/lib/agent-activation.js), so the tool
 * calls that follow the same prompt add nothing.
 */
function antigravityActivation(payload, source) {
  if (!isAntigravityPayload(payload) || typeof payload.lastUserInput !== 'string') return null;
  const agent = agentFromPrompt(payload.lastUserInput);
  return agent
    ? { eventType: 'agent_activated', message: agent, filePath: null, toolName: null, extra: { agent, source }, sessionId: payload.conversationId || null }
    : null;
}

async function runHooksEmit({ args, options = {} }) {
  const source = options.source ? String(options.source).trim() : 'claude';
  // The hook fires with the SHELL's cwd, which any `cd` during the session
  // moves — it is a starting point for discovery, never the project root
  // itself. Walk up to the real root so telemetry lands in one store.
  // Antigravity runs the hook in its own config folder: the payload says where the agent is.
  const antigravity = source === 'antigravity' || source === 'agy';
  const rawPayload = antigravity ? await readStdin() : undefined;
  const agentCwd = antigravity && rawPayload && typeof rawPayload === 'object'
    ? (rawPayload.cwd || (Array.isArray(rawPayload.workspacePaths) ? rawPayload.workspacePaths[0] : null))
    : null;
  const startDir = agentCwd ? path.resolve(String(agentCwd)) : resolveTargetDir(args);
  const targetDir = resolveProjectRoot(startDir);

  // Hooks attach to an existing project; they never scaffold one. Outside any
  // AIOSON project this is a silent no-op instead of a new `.aioson/runtime/`
  // in whatever directory happened to be current.
  if (!targetDir) return { ok: true, skipped: true, reason: 'no-project-root' };

  const agentName = hookAgentId(options.agent || 'dev');
  const handle = `@${agentName}`;

  // Never fail: a hook must not block the agent, and Codex reports any
  // non-zero exit as a failed hook on every tool call. Every db this call
  // opens (agent:done's too) waits a moment for a lock, not 5 s.
  return withShortDbWait(HOOK_DB_WAIT_MS, async () => {
    let result = { ok: false, exitCode: 0 };
    try {
      const { runtimeDir } = resolveRuntimePaths(targetDir);
      const payload = antigravity ? fromAntigravity(rawPayload) : await readStdin();
      const hookPayload = options.event ? { ...(payload || {}), hook_event_name: String(options.event) } : payload;
      const activation = antigravity ? antigravityActivation(rawPayload, source) : null;
      if (activation) await recordEvent(targetDir, runtimeDir, activation, { agentName, handle, source }).catch(() => {});
      const event = buildEventFromPayload(hookPayload, source, targetDir);
      const pending = event?.eventType === 'agent_reply'
        ? await require('../harness/validation-recovery').pendingValidatorHandoff(targetDir, hookPayload, source).catch(() => null)
        : null;
      const hookOutput = pending || checkReplyLanguage(targetDir, hookPayload, event, source);
      // Skip if no meaningful event (read-only tools, etc.)
      result = event ? await recordEvent(targetDir, runtimeDir, event, { agentName, handle, source }) : { ok: true, skipped: true };
      result = answerHost(result, hookOutput, options);
    } catch { /* the event is lost, the agent is not blocked */ }
    if (options.then === 'agent:done') await closeTurn(targetDir, agentName).catch(() => {});
    return result;
  });
}

module.exports = {
  runHooksEmit,
  buildEventFromPayload,
  agentFromPrompt,
  resultLine,
  taskListMessage,
  readStdin,
  hookAgentId,
  hookAgentHandle,
  fromAntigravity
};
