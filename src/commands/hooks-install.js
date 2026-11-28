'use strict';

/**
 * aioson hooks:install [projectDir] --agent=<name> --tool=<claude|antigravity|codex|opencode|all>
 *
 * Installs AIOSON event hooks into the AI tool's settings file.
 * After installation, every Write/Edit/Bash tool call and session stop
 * automatically emits a runtime event to SQLite — no manual aioson calls needed.
 *
 * Supported tools:
 *   --tool=claude      → ~/.claude/settings.json  ($CLAUDE_CONFIG_DIR when set)
 *   --tool=antigravity → ~/.gemini/config/hooks.json  (agy's named hooks `aioson` and `aioson-read-guard`)
 *   --tool=codex       → ~/.codex/hooks.json  ($CODEX_HOME when set; Codex asks you to trust them once via /hooks)
 *   --tool=opencode    → ~/.config/opencode/plugins/aioson.js  ($XDG_CONFIG_HOME when set; a plugin on OpenCode's hook API)
 *   --tool=all         → installs for all detected tools
 */

const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const { getAgentDefinition, normalizeAgentName } = require('../agents');
const { resolveTargetDir } = require('../lib/project-root');
const { renderOpencodePlugin, OPENCODE_PLUGIN_SIGNATURE } = require('../lib/opencode-plugin');
// Where each harness keeps its hooks, which handler is AIOSON's, and the safe
// read/merge/write of those files (src/lib/hook-settings-files.js).
const {
  configPaths,
  isAiosonHandler,
  allHandlers,
  readJsonForMerge,
  unusableConfig,
  writeFileAtomic,
  mergeHookEvents,
  aiosonDefinition,
  scrubHookFile
} = require('../lib/hook-settings-files');

const HOOK_AGENT_NAME_RE = /^[a-z][a-z0-9-]*$/;
const HOOK_TIMEOUT_SECONDS = 30;
// Codex caps a SessionEnd hook at 3 s (it clamps a longer timeout and warns at
// every start), so the end of a session is recorded by the lean hooks:emit.
const SESSION_END_TIMEOUT_SECONDS = 3;

// Resolved per call, never at load: tests point the home at a temporary directory.
function homeDir() {
  return os.homedir();
}

// ─── Hook command templates ───────────────────────────────────────────────────

function normalizeHookAgentName(input = 'dev') {
  const raw = normalizeAgentName(input || 'dev').replace(/^\//, '');
  const definition = getAgentDefinition(raw);
  const agentName = definition ? definition.id : raw;

  if (!HOOK_AGENT_NAME_RE.test(agentName)) {
    throw new Error(
      `invalid agent name "${String(input)}"; use a known agent id or kebab-case identifier`
    );
  }

  return agentName;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// `$PWD` is the SHELL's working directory when the hook fires — NOT the project
// directory. Any `cd` during the session moves it, so every command below treats
// it as a starting point and walks up to the nearest `.aioson/` (see
// `src/lib/project-root.js`). Commands that write refuse to run outside a
// project rather than scaffolding a store in whatever directory was current.
// `then` closes the turn in-process after the event (`--then=agent:done`);
// `extra` carries further flags (`--event=SessionEnd`).
function makeEmitCommand(agentName, source, { then = null, extra = [] } = {}) {
  const thenFlag = then ? ` --then=${then}` : '';
  const extraFlags = extra.length ? ` ${extra.join(' ')}` : '';
  return `aioson hooks:emit "$PWD"${thenFlag} --agent=${shellQuote(agentName)} --source=${shellQuote(source)}${extraFlags} 2>/dev/null || true`;
}

// SessionStart after a compaction: re-inject the checkpoint rebuilt from the
// events recorded before it. Other session starts answer `{}`.
function makeRecapCommand(agentName, source) {
  return `aioson hooks:recap "$PWD" --agent=${shellQuote(agentName)} --source=${shellQuote(source)} --json 2>/dev/null || true`;
}

function makeGuardCommand(agentName) {
  // PreToolUse: the harness pipes the pending edit event (JSON on stdin); the
  // guard derives a query from the artifact itself, runs context:brief, and
  // injects salient project-rule constraints before the write lands. Advisory —
  // always exits 0, never blocks the tool.
  return `aioson context:guard "$PWD" --tool=claude --agent=${shellQuote(agentName)} --json 2>/dev/null || true`;
}

// PreToolUse on Read, Bash and PowerShell: a read that would print more than
// 12k chars of a data file under `.aioson/` is refused with the file's outline,
// so the agent reads the lines it needs (src/lib/read-guard.js). Its own light
// entry point — it runs before every read — and it never fails the tool call.
function makeReadGuardCommand(host = null) {
  return `aioson-read-guard "$PWD"${host ? ` --host=${host}` : ''} 2>/dev/null || true`;
}

// The guard judges a write with the rules of the agent acting at that moment.
// A default install (no `--agent`) bakes `auto`, and the guard resolves the
// active agent at runtime; telemetry hooks keep the install-time agent. A
// default reinstall (init/install/update) passes the guard agent it found
// installed (`guard-agent`), so it keeps what the user chose.
function guardAgentFor(options, agentName) {
  if (options && options['guard-agent']) return String(options['guard-agent']);
  return options && options.agent ? agentName : 'auto';
}

// ─── Claude Code ─────────────────────────────────────────────────────────────

// One matcher group with one command handler — the shape every Claude Code hook here takes.
function commandGroup(matcher, command) {
  const hooks = [{ type: 'command', command }];
  return matcher ? { matcher, hooks } : { hooks };
}

function buildClaudeHooks(agentName, includeGuard = true, guardAgent = agentName, includeReadGuard = true) {
  const safeAgentName = normalizeHookAgentName(agentName);
  const safeGuardAgent = normalizeHookAgentName(guardAgent);
  const emitCmd = makeEmitCommand(safeAgentName, 'claude');

  const hooks = {
    PostToolUse: [
      commandGroup('Write|Edit|MultiEdit', emitCmd),
      commandGroup('Bash', emitCmd),
      // `Skill`: an AIOSON agent the model activates itself (`aioson:agent:<id>`,
      // an autopilot handoff) is recorded as the agent now working.
      commandGroup('Task|TodoWrite|Skill', emitCmd)
    ],
    // A failing command (non-zero exit) fires this instead of PostToolUse:
    // hooks:emit records it as a failed test step.
    PostToolUseFailure: [commandGroup('Bash', emitCmd)],
    // `/aioson:agent:dev` typed inside the session: records which agent the
    // user activated (the session itself opens without one).
    UserPromptSubmit: [commandGroup(null, emitCmd)],
    // The agent's final message is recorded first, then the turn is closed —
    // agent:done in the same process, and only inside an AIOSON project.
    Stop: [commandGroup(null, makeEmitCommand(safeAgentName, 'claude', { then: 'agent:done' }))],
    // Compaction keeps a model-written summary; the hooks keep the facts. The
    // marker bounds the stretch, and the next SessionStart (source `compact`)
    // gets the checkpoint rebuilt from it — no agent has to remember to write.
    PreCompact: [commandGroup(null, emitCmd)],
    // `compact`: the checkpoint comes back. A new conversation: one notice when
    // other sessions work in this folder (their features are theirs), else nothing.
    SessionStart: [
      commandGroup('compact', makeRecapCommand(safeAgentName, 'claude')),
      commandGroup('startup|resume|clear', makeRecapCommand(safeAgentName, 'claude'))
    ]
  };

  const preToolUse = [
    ...(includeGuard ? [commandGroup('Write|Edit|MultiEdit|NotebookEdit', makeGuardCommand(safeGuardAgent))] : []),
    ...(includeReadGuard ? [commandGroup('Read|Bash|PowerShell', makeReadGuardCommand())] : [])
  ];
  if (preToolUse.length > 0) hooks.PreToolUse = preToolUse;

  return hooks;
}

async function installClaudeHooks(agentName, dryRun, logger, includeGuard = true, guardAgent = agentName, includeReadGuard = true) {
  const configPath = configPaths().claude;

  const read = await readJsonForMerge(configPath);
  const skipped = unusableConfig(read, 'Claude Code', configPath, logger);
  if (skipped) return { tool: 'claude', configPath, skipped };

  const newHooks = buildClaudeHooks(agentName, includeGuard, guardAgent, includeReadGuard);
  // Merge: add AIOSON hooks without removing the user's own. A previously
  // installed guard hook is scrubbed too, so a reinstall with --no-guard
  // actually removes it.
  const merged = mergeHookEvents(read.data, newHooks);

  if (!dryRun) {
    await writeFileAtomic(configPath, JSON.stringify(merged, null, 2));
    logger.log(`  ✓ Claude Code — ${configPath}`);
  } else {
    logger.log(`  [dry-run] Would write: ${configPath}`);
    logger.log(`  Hooks to add:`);
    if (includeGuard) {
      logger.log(`    PreToolUse (Write|Edit|MultiEdit|NotebookEdit) → context:guard`);
    }
    if (includeReadGuard) {
      logger.log(`    PreToolUse (Read|Bash|PowerShell) → aioson-read-guard`);
    }
    logger.log(`    PostToolUse (Write|Edit|MultiEdit|Bash|Task|TodoWrite|Skill) → hooks:emit`);
    logger.log(`    PostToolUseFailure (Bash) → hooks:emit`);
    logger.log(`    UserPromptSubmit → hooks:emit (agent activated in the session)`);
    logger.log(`    Stop → hooks:emit (final message) + agent:done`);
    logger.log(`    PreCompact → hooks:emit (compaction marker)`);
    logger.log(`    SessionStart (compact) → hooks:recap (session checkpoint)`);
  }

  return { tool: 'claude', configPath, hooks: newHooks };
}

// ─── Antigravity ─────────────────────────────────────────────────────────────

// agy (Antigravity CLI, app and IDE) reads ~/.gemini/config/hooks.json (and a
// project's `.agents/hooks.json`), where each top-level key is a NAMED hook —
// measured in agy's own hook reference and live:
//   - its own tool names: run_command (CommandLine), write_to_file /
//     replace_file_content / multi_replace_file_content (TargetFile),
//     read_file / view_file (Path / AbsolutePath, StartLine, EndLine);
//   - events SessionStart (flat), PreToolUse/PostToolUse (grouped), Stop
//     (flat) — no SessionEnd, no compaction hook;
//   - the line runs with `cmd /c` on Windows and `sh -c` elsewhere, in the
//     folder of hooks.json: the agent's folder is the payload's `cwd`, which
//     hooks:emit and hooks:recap read;
//   - a PreToolUse `{}` is a deny; only an empty stdout lets the call run.
// Earlier versions wrote Claude-shaped lines (`{"hooks":{…}}`, Bash/Write
// matchers, `"$PWD"` and `|| true` under cmd) to ~/.gemini/antigravity/ and the
// project's `.agents/`: agy loaded none of them (its log: "loaded 0 named
// hooks"). Install removes those lines and writes the named hooks instead.
const ANTIGRAVITY_READ_GUARD = 'aioson-read-guard';
const ANTIGRAVITY_TELEMETRY = 'aioson';
const ANTIGRAVITY_RECORDED_TOOLS = 'run_command|run_shell_command|write_to_file|replace_file_content|multi_replace_file_content|edit_file';

// One agy hook line: quiet and always exit 0 (a line that fails prints agy an error every call).
function antigravityLine(parts, { platform = process.platform, quiet = false } = {}) {
  const command = parts.join(' ');
  return platform === 'win32'
    ? `${command}${quiet ? ' >nul' : ''} 2>nul & exit /b 0`
    : `${command}${quiet ? ' >/dev/null' : ''} 2>/dev/null || true`;
}

function buildAntigravityReadGuard(platform = process.platform) {
  const command = platform === 'win32' ? 'aioson-read-guard . --host=antigravity 2>nul & exit /b 0' : makeReadGuardCommand('antigravity');
  return { PreToolUse: [{ matcher: 'view_file|read_file|run_command|run_shell_command', hooks: [{ type: 'command', command, timeout: 10 }] }] };
}

/** The named telemetry hook: commands and edits recorded, the turn closed, the other sessions said at start. */
function buildAntigravityHooks(agentName, platform = process.platform) {
  const safeAgentName = normalizeHookAgentName(agentName);
  const emit = (extra = []) => antigravityLine(['aioson hooks:emit .', `--agent=${safeAgentName}`, '--source=antigravity', ...extra], { platform, quiet: true });
  return {
    PostToolUse: [{ matcher: ANTIGRAVITY_RECORDED_TOOLS, hooks: [{ type: 'command', command: emit(), timeout: 30 }] }],
    // agy's Stop has no decision to give back here: the line prints nothing.
    Stop: [{ type: 'command', command: emit(['--then=agent:done']), timeout: 30 }],
    // `{ injectSteps }` when other sessions work in this folder, `{}` otherwise.
    SessionStart: [{ type: 'command', command: antigravityLine(['aioson hooks:recap .', `--agent=${safeAgentName}`, '--source=antigravity', '--json'], { platform }), timeout: 30 }]
  };
}

/** Sets (or removes, with `null`) AIOSON's named hooks in agy's shared hooks file; every other named hook stays. */
async function syncAntigravityNamedHooks(dryRun, logger, wanted) {
  const file = configPaths().antigravity_shared;
  const read = await readJsonForMerge(file);
  if (unusableConfig(read, 'Antigravity hooks', file, logger)) return { file, skipped: 'invalid-config' };
  const data = read.data && typeof read.data === 'object' && !Array.isArray(read.data) ? read.data : {};
  const next = { ...data };
  for (const [name, spec] of Object.entries(wanted)) {
    if (spec) next[name] = spec;
    else delete next[name];
  }
  if (JSON.stringify(data) === JSON.stringify(next)) return { file, unchanged: true };
  const names = Object.entries(wanted).map(([name, spec]) => `${spec ? '+' : '-'}${name}`).join(' ');
  if (dryRun) {
    logger.log(`  [dry-run] Would update the named hooks in ${file} (${names})`);
    return { file, dryRun: true };
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, JSON.stringify(next, null, 2));
  logger.log(`  ✓ Antigravity — ${file} (${names})`);
  return { file, written: true };
}

/** Removes the Claude-shaped AIOSON lines older versions left in a file agy never read them from; a user's hooks stay. */
async function retireLegacyAntigravityFile(filePath, dryRun, logger, label) {
  const read = await readJsonForMerge(filePath);
  if (!read.data || read.corrupted || read.unreadable) return { path: filePath, removed: false };
  if (!allHandlers(read.data).some(isAiosonHandler)) return { path: filePath, removed: false };
  return scrubHookFile('antigravity', filePath, dryRun, logger, label);
}

async function installAntigravityHooks(agentName, projectDir, dryRun, logger, includeReadGuard = true) {
  const globalPath = configPaths().antigravity;
  const workspacePath = path.join(projectDir, configPaths().antigravity_workspace);
  const hooks = buildAntigravityHooks(agentName);
  const shared = await syncAntigravityNamedHooks(dryRun, logger, {
    [ANTIGRAVITY_TELEMETRY]: hooks,
    [ANTIGRAVITY_READ_GUARD]: includeReadGuard ? buildAntigravityReadGuard() : null
  });
  const legacy = [
    await retireLegacyAntigravityFile(globalPath, dryRun, logger, 'Antigravity (old file, never read)'),
    await retireLegacyAntigravityFile(workspacePath, dryRun, logger, 'Antigravity workspace (old lines, never run)')
  ];
  return { tool: 'antigravity', sharedPath: shared.file, globalPath, workspacePath, hooks, shared, legacy, ...(shared.skipped ? { skipped: shared.skipped } : {}) };
}

// Scrub AIOSON's handlers from one Antigravity hooks file, handler by handler,
// the way the merge works on install: a user's hook that merely calls aioson
// stays, and ours sitting beside the user's in a group goes.
async function scrubAntigravityHookFile(filePath, dryRun, logger, label) {
  return scrubHookFile('antigravity', filePath, dryRun, logger, label);
}

// ─── Codex (OpenAI) ───────────────────────────────────────────────────────────

// Codex hooks (stable, on by default) read Claude's shape — `~/.codex/hooks.json`
// with the events under `hooks`, matcher groups and command handlers — and send
// the same stdin fields, so the emit/recap commands are shared. Differences:
// a failing command still arrives as PostToolUse (no PostToolUseFailure, and the
// output text carries no exit code), file edits are the `apply_patch` tool and
// the plan tool is `update_plan` (hooks:emit reads both), and the session end
// has its own SessionEnd event. On Windows Codex runs `commandWindows`, and
// 0.172 runs it through PowerShell — measured live: `$env:USERNAME` expanded,
// `%COMSPEC%` did not — where the earlier cmd-only `2>nul & exit /b 0` tail is a
// parse error, so every one of those lines failed. The line is now the bare
// command on the npm `.cmd` shim: the same text runs under PowerShell (with no
// script execution policy involved) and under cmd, and a missing `aioson` is a
// failed hook Codex steps past (a PreToolUse that fails lets the call run). The
// agent name is validated kebab-case, so it needs no quoting there.
//
// Telemetry handlers run `async` (Codex keeps going while they record); the
// compaction marker and the checkpoint stay synchronous, so the marker lands
// before the summary and the checkpoint before the next model request. A new or
// changed hook runs only after the user trusts it (`/hooks` inside Codex) — by
// design, not ours to grant — so every handler change ships in one release.
// The Codex tools whose use AIOSON records. `exec` is the code-mode tool of codex 0.171+.
const CODEX_TOOL_MATCHER = 'apply_patch|Bash|update_plan|exec|exec_command|shell';

// The Codex tools a file can be printed through: its shell (`Bash`, and the
// command tools beside it) and the code-mode `exec` script that calls them.
const CODEX_READ_MATCHER = 'Bash|exec|exec_command|shell|local_shell|unified_exec';

function buildCodexHooks(agentName, includeReadGuard = true) {
  const safeAgentName = normalizeHookAgentName(agentName);
  const windows = (parts) => parts.join(' ').replace(/^(aioson(?:-read-guard)?) /, '$1.cmd ');
  const handler = (spec, extra = {}) => ({ type: 'command', timeout: HOOK_TIMEOUT_SECONDS, ...spec, ...extra });
  const group = (matcher, hooks) => (matcher ? { matcher, hooks } : { hooks });
  const emit = {
    command: makeEmitCommand(safeAgentName, 'codex'),
    commandWindows: windows(['aioson hooks:emit .', `--agent=${safeAgentName}`, '--source=codex'])
  };
  // Synchronous: Codex waits for the answer, and a deny stops the command (0.172+).
  const readGuard = includeReadGuard
    ? { PreToolUse: [group(CODEX_READ_MATCHER, [handler({ command: makeReadGuardCommand('codex'), commandWindows: windows(['aioson-read-guard .', '--host=codex']) })])] }
    : {};

  return {
    ...readGuard,
    // Codex 0.171 runs commands and edits through its code-mode `exec` tool (a script calling
    // tools.exec_command / tools.apply_patch), so `exec` and the inner names are matched too.
    PostToolUse: [group(CODEX_TOOL_MATCHER, [handler(emit, { async: true })])],
    UserPromptSubmit: [group(null, [handler(emit, { async: true })])],
    // The final message of a turn; the session itself closes at SessionEnd.
    Stop: [group(null, [handler(emit, { async: true })])],
    PreCompact: [group(null, [handler(emit)])],
    SessionStart: [
      group('compact', [handler({
        command: makeRecapCommand(safeAgentName, 'codex'),
        commandWindows: windows(['aioson hooks:recap .', `--agent=${safeAgentName}`, '--source=codex', '--json'])
      }, { statusMessage: 'AIOSON: restoring the session checkpoint' })]),
      // A new, resumed, cleared or forked conversation: the other sessions working here, when there are any.
      group('startup|resume|clear|fork', [handler({
        command: makeRecapCommand(safeAgentName, 'codex'),
        commandWindows: windows(['aioson hooks:recap .', `--agent=${safeAgentName}`, '--source=codex', '--json'])
      })])
    ],
    // Records the end and closes the hooks session — no done-gates within Codex's 3 s.
    SessionEnd: [group(null, [handler({
      command: makeEmitCommand(safeAgentName, 'codex', { extra: ['--event=SessionEnd'] }),
      commandWindows: windows(['aioson hooks:emit .', `--agent=${safeAgentName}`, '--source=codex', '--event=SessionEnd'])
    }, { timeout: SESSION_END_TIMEOUT_SECONDS })])]
  };
}

const LEGACY_WRAPPER_SIGNATURE = '# AIOSON session wrapper for Codex CLI';
const CODEX_WRAPPER_PASSTHROUGH = [
  '#!/bin/bash',
  '# AIOSON: retired Codex wrapper. Codex runs the native hooks in hooks.json now;',
  '# this file only passes through, so a shell alias that still points here keeps',
  '# opening Codex. Drop the `alias codex=...` line from your shell rc, then delete it.',
  'echo "aioson: $0 is deprecated (Codex runs the native AIOSON hooks); remove its alias from your shell rc." >&2',
  'if command -v codex-bin >/dev/null 2>&1; then exec codex-bin "$@"; fi',
  'exec codex "$@"',
  ''
].join('\n');

// The pre-native-hooks wrapper becomes a pass-through instead of disappearing:
// the old installer told users to alias `codex` to it, and deleting it left
// that alias pointing at nothing. A file that is not that wrapper is left alone.
async function retireLegacyCodexWrapper(wrapperPath) {
  let content;
  try {
    content = await fs.readFile(wrapperPath, 'utf8');
  } catch {
    return false;
  }
  if (!content.includes(LEGACY_WRAPPER_SIGNATURE)) return false;
  await writeFileAtomic(wrapperPath, CODEX_WRAPPER_PASSTHROUGH);
  await fs.chmod(wrapperPath, 0o755).catch(() => {});
  return true;
}

async function installCodexHooks(agentName, dryRun, logger, includeReadGuard = true) {
  const paths = configPaths();
  const configPath = paths.codex;
  const read = await readJsonForMerge(configPath);
  const skipped = unusableConfig(read, 'Codex', configPath, logger);
  if (skipped) return { tool: 'codex', configPath, skipped };

  const newHooks = buildCodexHooks(agentName, includeReadGuard);
  const merged = mergeHookEvents(read.data, newHooks);
  // Codex keeps trust by each hook's definition and position: an unchanged set
  // is left byte for byte, so the review the user gave in /hooks still holds.
  const unchanged = aiosonDefinition(read.data) === aiosonDefinition(merged);

  if (!dryRun) {
    if (unchanged) {
      logger.log(`  ✓ Codex — ${configPath} (AIOSON hooks unchanged; the trust given in /hooks still holds)`);
    } else {
      await writeFileAtomic(configPath, JSON.stringify(merged, null, 2));
      logger.log(`  ✓ Codex — ${configPath}`);
      logger.log('  ⚠ Codex runs a new or changed hook only after you trust it: open Codex and run /hooks once — one review covers every AIOSON hook this version changed (automation may pass --dangerously-bypass-hook-trust).');
    }
    if (await retireLegacyCodexWrapper(paths.codex_wrapper)) {
      logger.log(`  ✓ Legacy Codex wrapper retired — ${paths.codex_wrapper} now only passes through to codex (drop its alias from your shell rc)`);
    }
  } else {
    logger.log(`  [dry-run] Would write: ${configPath}${unchanged ? ' (unchanged)' : ''}`);
    logger.log('  Hooks to add:');
    if (includeReadGuard) logger.log(`    PreToolUse (${CODEX_READ_MATCHER}) → aioson-read-guard (a whole print of a large .aioson/ data file is refused with its outline)`);
    logger.log(`    PostToolUse (${CODEX_TOOL_MATCHER}) → hooks:emit (async)`);
    logger.log('    UserPromptSubmit → hooks:emit (agent activated in the session, async)');
    logger.log('    Stop → hooks:emit (final message, async)');
    logger.log('    PreCompact → hooks:emit (compaction marker)');
    logger.log('    SessionStart (compact) → hooks:recap (session checkpoint)');
    logger.log('    SessionEnd → hooks:emit --event=SessionEnd (closes the hooks session)');
    logger.log('  After installing, trust the hooks once with /hooks inside Codex.');
  }

  return { tool: 'codex', configPath, hooks: newHooks, unchanged };
}

// ─── OpenCode ────────────────────────────────────────────────────────────────

// OpenCode has no shell hooks: it loads JavaScript plugins from
// ~/.config/opencode/plugins/ at startup and calls the hooks they return. The
// plugin (src/lib/opencode-plugin.mjs) mirrors the Claude Code hooks on that
// API; rendering bakes the agent name in.
function buildOpencodePlugin(agentName) {
  return renderOpencodePlugin(normalizeHookAgentName(agentName));
}

async function readOwnedFile(filePath) {
  try {
    const content = await fs.readFile(filePath, 'utf8');
    return { exists: true, ours: content.startsWith(OPENCODE_PLUGIN_SIGNATURE) };
  } catch (error) {
    // Only a missing file is "no plugin": one that cannot be read right now
    // (EACCES, EBUSY) may be someone else's, and is never written over or removed.
    return { exists: (error && error.code) !== 'ENOENT', ours: false };
  }
}

async function installOpencodeHooks(agentName, dryRun, logger) {
  const pluginPath = configPaths().opencode;
  const source = buildOpencodePlugin(agentName);
  const current = await readOwnedFile(pluginPath);
  if (current.exists && !current.ours) {
    logger.log(`  ⚠ OpenCode — ${pluginPath} exists and is not the AIOSON plugin; leaving it untouched. Move it and re-run: aioson hooks:install --tool=opencode`);
    return { tool: 'opencode', pluginPath, skipped: 'foreign-file' };
  }
  if (!dryRun) {
    await writeFileAtomic(pluginPath, source);
    logger.log(`  ✓ OpenCode plugin — ${pluginPath}`);
    logger.log('  ⚠ OpenCode loads plugins at startup: restart it to pick the plugin up.');
  } else {
    logger.log(`  [dry-run] Would write: ${pluginPath}`);
    logger.log('  Plugin hooks: tool.execute.after → hooks:emit, chat.message → hooks:emit (agent activated), text.complete → hooks:emit (final message), session.compacting → hooks:emit (compaction marker) + hooks:recap into the compaction prompt, first turn after compaction → hooks:recap into the system prompt');
  }
  return { tool: 'opencode', pluginPath };
}

async function removeOpencodePlugin(pluginPath, dryRun, logger) {
  const current = await readOwnedFile(pluginPath);
  if (!current.exists) {
    logger.log('  OpenCode plugin not found — nothing to remove');
    return { tool: 'opencode', path: pluginPath, removed: false };
  }
  if (!current.ours) {
    logger.log(`  ⚠ OpenCode — ${pluginPath} is not the AIOSON plugin; leaving it untouched`);
    return { tool: 'opencode', path: pluginPath, removed: false, reason: 'foreign-file' };
  }
  if (!dryRun) {
    await fs.unlink(pluginPath);
    logger.log(`  ✓ OpenCode plugin removed — ${pluginPath}`);
  } else {
    logger.log(`  [dry-run] Would remove: ${pluginPath}`);
  }
  return { tool: 'opencode', path: pluginPath, removed: true };
}

// ─── Detection ───────────────────────────────────────────────────────────────

async function detectInstalledTools() {
  const detected = [];
  const home = homeDir();
  const paths = configPaths();
  const checks = [
    { tool: 'claude', path: path.dirname(paths.claude) },
    { tool: 'antigravity', path: path.join(home, '.gemini', 'antigravity') },
    // The agy CLI alone keeps only its own folder.
    { tool: 'antigravity', path: path.join(home, '.gemini', 'antigravity-cli') },
    { tool: 'codex', path: path.dirname(paths.codex) },
    { tool: 'opencode', path: path.dirname(path.dirname(paths.opencode)) }
  ];

  for (const { tool, path: p } of checks) {
    if (detected.includes(tool)) continue;
    try {
      await fs.access(p);
      detected.push(tool);
    } catch { /* not installed */ }
  }

  return detected;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

// The tools whose hooks run agent:done: at the end of each turn (Stop). Codex's
// SessionEnd only closes the hooks session (its 3 s cap), and OpenCode has no
// session-end hook.
const TURN_END_DONE_TOOLS = ['claude', 'antigravity'];

/** What the installed hooks do from now on — each line only for the tools that do it. */
function logInstalledSummary(logger, tools, includeGuard, agentName, includeReadGuard = false) {
  logger.log('');
  logger.log('Hooks installed. From now on:');
  if (includeGuard && tools.includes('claude')) {
    logger.log('  • Before each file write/edit → context:guard injects salient project-rule constraints');
  }
  const guarded = tools.filter((name) => ['claude', 'codex', 'antigravity', 'opencode'].includes(name));
  if (includeReadGuard && guarded.length > 0) {
    logger.log(`  • Before each read of a large .aioson/ data file → refused with its outline; the agent reads the part it needs (${guarded.join(', ')}; AIOSON_READ_GUARD=off to stop)`);
  }
  logger.log('  • Every file write/edit → logged as artifact event');
  logger.log('  • Every bash command → logged as step_done event');
  logger.log('  • /aioson:agent:<name> typed in a session → logged as agent_activated');
  const closing = tools.filter((name) => TURN_END_DONE_TOOLS.includes(name));
  if (closing.length > 0) logger.log(`  • End of each turn → logged as agent:done (${closing.join(', ')})`);
  if (tools.some((name) => ['claude', 'codex', 'opencode'].includes(name))) {
    logger.log('  • After a compaction → the session checkpoint comes back from the recorded events');
  }
  logger.log('');
  logger.log('To verify: aioson live:status . --agent=' + agentName);
  logger.log('To uninstall: aioson hooks:uninstall --tool=' + tools.join(','));
}

async function runHooksInstall({ args, options = {}, logger }) {
  const projectDir = resolveTargetDir(args);
  let agentName;
  try {
    agentName = normalizeHookAgentName(options.agent || 'dev');
  } catch (err) {
    logger.log(`Invalid agent name: ${err.message}`);
    return { ok: false, reason: 'invalid_agent_name', error: err.message };
  }
  const dryRun = options['dry-run'] || options.dryRun || false;
  const includeGuard = !(options['no-guard'] || options.noGuard);
  const includeReadGuard = !(options['no-read-guard'] || options.noReadGuard);
  let tool = options.tool ? String(options.tool).trim().toLowerCase() : 'all';

  if (tool === 'all') {
    const detected = await detectInstalledTools();
    if (detected.length === 0) {
      logger.log('No supported AI tools detected. Install Claude Code, Antigravity, Codex or OpenCode first.');
      return { ok: false, reason: 'no_tools_detected' };
    }
    logger.log(`Detected tools: ${detected.join(', ')}`);
    tool = detected.join(',');
  }

  const tools = tool.split(',').map((t) => t.trim()).filter(Boolean);
  const results = [];

  logger.log(`Hooks Install — agent: @${agentName}${dryRun ? ' [dry-run]' : ''}`);
  logger.log('─'.repeat(50));

  for (const t of tools) {
    try {
      if (t === 'claude') {
        results.push(await installClaudeHooks(agentName, dryRun, logger, includeGuard, guardAgentFor(options, agentName), includeReadGuard));
      } else if (t === 'antigravity') {
        results.push(await installAntigravityHooks(agentName, projectDir, dryRun, logger, includeReadGuard));
      } else if (t === 'codex') {
        results.push(await installCodexHooks(agentName, dryRun, logger, includeReadGuard));
      } else if (t === 'opencode') {
        results.push(await installOpencodeHooks(agentName, dryRun, logger));
      } else {
        logger.log(`  ⚠ Unknown tool: ${t} — supported: claude, antigravity, codex, opencode`);
      }
    } catch (err) {
      logger.log(`  ✗ ${t}: ${err.message}`);
      results.push({ tool: t, error: err.message });
    }
  }

  logger.log('─'.repeat(50));

  if (!dryRun) logInstalledSummary(logger, tools, includeGuard, agentName, includeReadGuard);

  if (options.json) {
    return { ok: true, results, agentName, dryRun };
  }

  return { ok: true, results, agentName, dryRun };
}

async function runHooksUninstall({ args, options = {}, logger }) {
  let agentName;
  try {
    agentName = normalizeHookAgentName(options.agent || 'dev');
  } catch (err) {
    logger.log(`Invalid agent name: ${err.message}`);
    return { ok: false, reason: 'invalid_agent_name', error: err.message };
  }
  const projectDir = resolveTargetDir(args);
  const dryRun = options['dry-run'] || options.dryRun || false;
  const tool = options.tool ? String(options.tool).trim().toLowerCase() : 'claude';
  const tools = tool.split(',').map((t) => t.trim()).filter(Boolean);

  logger.log(`Hooks Uninstall — agent: @${agentName}${dryRun ? ' [dry-run]' : ''}`);
  logger.log('─'.repeat(50));

  const results = [];

  const paths = configPaths();
  for (const t of tools) {
    if (t === 'claude') {
      results.push(await scrubHookFile('claude', paths.claude, dryRun, logger, 'Claude Code'));
    } else if (t === 'antigravity') {
      // Install writes both a global and a workspace hooks file — scrub both.
      results.push(await scrubAntigravityHookFile(paths.antigravity, dryRun, logger, 'Antigravity global'));
      results.push(await scrubAntigravityHookFile(
        path.join(projectDir, paths.antigravity_workspace), dryRun, logger, 'Antigravity workspace'
      ));
      results.push({ tool: 'antigravity', ...(await syncAntigravityNamedHooks(dryRun, logger, { [ANTIGRAVITY_TELEMETRY]: null, [ANTIGRAVITY_READ_GUARD]: null })) });
    } else if (t === 'codex') {
      results.push(await scrubHookFile('codex', paths.codex, dryRun, logger, 'Codex'));
      if (!dryRun && await retireLegacyCodexWrapper(paths.codex_wrapper)) {
        logger.log(`  ✓ Legacy Codex wrapper retired — ${paths.codex_wrapper} now only passes through to codex (drop its alias from your shell rc)`);
      }
    } else if (t === 'opencode') {
      results.push(await removeOpencodePlugin(paths.opencode, dryRun, logger));
    } else {
      logger.log(`  ⚠ Unknown tool: ${t} — supported: claude, antigravity, codex, opencode`);
      results.push({ tool: t, removed: false, reason: 'unsupported' });
    }
  }

  return { ok: true, results };
}

// ─── Default install for init/install/update ─────────────────────────────────

/** The agents AIOSON's handlers in one hooks file name: `{ agent, guard }`, each when present. */
function hookFileAgents(data) {
  const found = {};
  for (const handler of allHandlers(data).filter(isAiosonHandler)) {
    const match = /--agent='?([a-z][a-z0-9-]*)'?/.exec(handler.command);
    const key = /^aioson context:guard /.test(handler.command) ? 'guard' : 'agent';
    if (match && !found[key]) found[key] = match[1];
  }
  return found;
}

/** The agent the installed OpenCode plugin bakes in, or null. */
async function pluginAgent(pluginPath) {
  try {
    const plugin = await fs.readFile(pluginPath, 'utf8');
    const match = plugin.startsWith(OPENCODE_PLUGIN_SIGNATURE) && /const AGENT = "([a-z][a-z0-9-]*)";/.exec(plugin);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

// The agent a previous install baked into the hooks (and the guard agent of the
// Claude hooks), so a default reinstall keeps what the user chose instead of
// resetting it to `dev` — which, for Codex, would also void the trust given in
// /hooks. Best-effort: nothing found answers no agent.
async function installedHookAgents() {
  const paths = configPaths();
  const found = {};
  for (const file of [paths.claude, paths.codex]) {
    const agents = hookFileAgents((await readJsonForMerge(file)).data);
    found.agent = found.agent || agents.agent;
    found.guard = found.guard || agents.guard;
  }
  if (!found.agent) found.agent = await pluginAgent(paths.opencode);
  return found;
}

// Best-effort hooks install the lifecycle commands run by default: honors
// --no-hooks and dry-run, resolves the hooks target from the command's --tool
// flag (falling back to machine auto-detection for prompt-only tools), keeps
// the agent already installed, and never throws — a hooks failure must not fail
// the surrounding command. Calls runHooksInstall through module.exports so
// tests can stub it.
const DEFAULT_HOOK_TOOLS = new Set(['claude', 'antigravity', 'codex', 'opencode']);

async function installDefaultHooks({ targetDir, options = {}, logger, t }) {
  if (options['no-hooks']) {
    logger.log(t('hooks_setup.skipped'));
    return null;
  }
  const requestedTool = String(options.tool || '').trim().toLowerCase();
  logger.log('');
  logger.log(t('hooks_setup.installing'));
  try {
    const kept = await installedHookAgents().catch(() => ({}));
    return await module.exports.runHooksInstall({
      args: [targetDir],
      options: {
        tool: DEFAULT_HOOK_TOOLS.has(requestedTool) ? requestedTool : 'all',
        'dry-run': Boolean(options['dry-run']),
        ...(kept.agent ? { agent: kept.agent, 'guard-agent': kept.guard || 'auto' } : {})
      },
      logger
    });
  } catch (error) {
    logger.log(t('hooks_setup.failed', { message: error.message }));
    return { ok: false, error: error.message };
  }
}

// The settings-file layer (configPaths, isAiosonHandler, isAiosonHookEntry,
// readJsonForMerge, mergeHookEvents, writeFileAtomic) is exported by
// src/lib/hook-settings-files.js, and OPENCODE_PLUGIN_SIGNATURE by
// src/lib/opencode-plugin.js — one owner each.
module.exports = {
  runHooksInstall,
  runHooksUninstall,
  installDefaultHooks,
  buildClaudeHooks,
  buildCodexHooks,
  buildOpencodePlugin,
  guardAgentFor,
  buildAntigravityHooks,
  buildAntigravityReadGuard,
  scrubAntigravityHookFile,
  normalizeHookAgentName
};
