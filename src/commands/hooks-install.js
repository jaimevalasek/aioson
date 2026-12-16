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
  scrubHookFile,
  readHookChoices,
  recordHookChoices
} = require('../lib/hook-settings-files');
// The command lines the hooks run (src/lib/hook-commands.js) and agy's named hooks (src/lib/antigravity-hooks.js).
const {
  normalizeHookAgentName,
  makeEmitCommand,
  makeRecapCommand,
  makeGuardCommand,
  makeReadGuardCommand,
  npmShimLauncher
} = require('../lib/hook-commands');
const {
  installAntigravityHooks,
  uninstallAntigravityHooks,
  installedAntigravityAgent
} = require('../lib/antigravity-hooks');

const HOOK_TIMEOUT_SECONDS = 30;
// Codex caps a SessionEnd hook at 3 s (it clamps a longer timeout and warns at
// every start), so the end of a session is recorded by the lean hooks:emit.
const SESSION_END_TIMEOUT_SECONDS = 3;

// Resolved per call, never at load: tests point the home at a temporary directory.
function homeDir() {
  return os.homedir();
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

// `launchers`: what npm's shims on PATH run (`{ aioson, 'aioson-read-guard' }`,
// src/lib/hook-commands.js npmShimLauncher) — Windows only; the bare name otherwise.
function buildClaudeHooks(agentName, includeGuard = true, guardAgent = agentName, includeReadGuard = true, { launchers = {} } = {}) {
  const safeAgentName = normalizeHookAgentName(agentName);
  const safeGuardAgent = normalizeHookAgentName(guardAgent);
  const launcher = launchers.aioson || null;
  const emitCmd = makeEmitCommand(safeAgentName, 'claude', { launcher });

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
    Stop: [commandGroup(null, makeEmitCommand(safeAgentName, 'claude', { then: 'agent:done', launcher }))],
    // Compaction keeps a model-written summary; the hooks keep the facts. The
    // marker bounds the stretch, and the next SessionStart (source `compact`)
    // gets the checkpoint rebuilt from it — no agent has to remember to write.
    PreCompact: [commandGroup(null, emitCmd)],
    // `compact`: the checkpoint comes back. A new conversation: one notice when
    // other sessions work in this folder (their features are theirs), else nothing.
    SessionStart: [
      commandGroup('compact', makeRecapCommand(safeAgentName, 'claude', { launcher })),
      commandGroup('startup|resume|clear', makeRecapCommand(safeAgentName, 'claude', { launcher }))
    ]
  };

  const preToolUse = [
    ...(includeGuard ? [commandGroup('Write|Edit|MultiEdit|NotebookEdit', makeGuardCommand(safeGuardAgent, { launcher }))] : []),
    ...(includeReadGuard ? [commandGroup('Read|Bash|PowerShell', makeReadGuardCommand(null, { launcher: launchers['aioson-read-guard'] || null }))] : [])
  ];
  if (preToolUse.length > 0) hooks.PreToolUse = preToolUse;

  return hooks;
}

async function installClaudeHooks(agentName, dryRun, logger, includeGuard = true, guardAgent = agentName, includeReadGuard = true) {
  const configPath = configPaths().claude;

  const read = await readJsonForMerge(configPath);
  const skipped = unusableConfig(read, 'Claude Code', configPath, logger);
  if (skipped) return { tool: 'claude', configPath, skipped };

  const launchers = { aioson: npmShimLauncher('aioson'), 'aioson-read-guard': npmShimLauncher('aioson-read-guard') };
  const newHooks = buildClaudeHooks(agentName, includeGuard, guardAgent, includeReadGuard, { launchers });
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

  return { tool: 'claude', configPath, hooks: newHooks, guard: includeGuard, readGuard: includeReadGuard };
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
    // Synchronous: its answer can ask for the message again in the project's
    // language (`decision: block`, src/lib/reply-language.js) — once per turn.
    Stop: [group(null, [handler(emit)])],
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
    logger.log('    Stop → hooks:emit (final message; asks a rewrite in the project language)');
    logger.log('    PreCompact → hooks:emit (compaction marker)');
    logger.log('    SessionStart (compact) → hooks:recap (session checkpoint)');
    logger.log('    SessionEnd → hooks:emit --event=SessionEnd (closes the hooks session)');
    logger.log('  After installing, trust the hooks once with /hooks inside Codex.');
  }

  return { tool: 'codex', configPath, hooks: newHooks, unchanged, readGuard: includeReadGuard };
}

// ─── OpenCode ────────────────────────────────────────────────────────────────

// OpenCode has no shell hooks: it loads JavaScript plugins from
// ~/.config/opencode/plugins/ at startup and calls the hooks they return. The
// plugin (src/lib/opencode-plugin.mjs) mirrors the Claude Code hooks on that
// API; rendering bakes the agent name and the read guard switch in.
function buildOpencodePlugin(agentName, includeReadGuard = true) {
  return renderOpencodePlugin(normalizeHookAgentName(agentName), { readGuard: includeReadGuard });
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

async function installOpencodeHooks(agentName, dryRun, logger, includeReadGuard = true) {
  const pluginPath = configPaths().opencode;
  const source = buildOpencodePlugin(agentName, includeReadGuard);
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
    logger.log(`  Plugin hooks: ${includeReadGuard ? 'tool.execute.before → aioson-read-guard, ' : ''}tool.execute.after → hooks:emit, chat.message → hooks:emit (agent activated), text.complete → hooks:emit (final message), session.compacting → hooks:emit (compaction marker) + hooks:recap into the compaction prompt, first turn after compaction → hooks:recap into the system prompt`);
  }
  return { tool: 'opencode', pluginPath, readGuard: includeReadGuard };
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
    // agy keeps one folder per interface (its hook reference: CLI
    // `antigravity-cli/`, Antigravity 2.0 `antigravity/`, IDE `antigravity-ide/`),
    // and all of them read the shared hooks file.
    { tool: 'antigravity', path: path.join(home, '.gemini', 'antigravity') },
    { tool: 'antigravity', path: path.join(home, '.gemini', 'antigravity-cli') },
    { tool: 'antigravity', path: path.join(home, '.gemini', 'antigravity-ide') },
    { tool: 'antigravity', path: paths.antigravity_shared },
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

/**
 * What the installed hooks do from now on — each line only for the tools the
 * hooks really went into (a skipped or failed tool installed nothing), and the
 * read guard only where it was installed.
 */
function logInstalledSummary(logger, results, agentName, { keptOff = [] } = {}) {
  const installed = results.filter((result) => result && result.tool && !result.skipped && !result.error);
  const tools = installed.map((result) => result.tool);
  logger.log('');
  if (tools.length === 0) {
    logger.log('No hooks were installed (see the warnings above).');
    return;
  }
  logger.log('Hooks installed. From now on:');
  if (installed.some((result) => result.tool === 'claude' && result.guard)) {
    logger.log('  • Before each file write/edit → context:guard injects salient project-rule constraints');
  }
  const guarded = installed.filter((result) => result.readGuard).map((result) => result.tool);
  if (guarded.length > 0) {
    logger.log(`  • Before each read of a large .aioson/ data file → refused with its outline; the agent reads the part it needs (${guarded.join(', ')}; AIOSON_READ_GUARD=off to stop)`);
  }
  const off = keptOff.filter((tool) => tools.includes(tool));
  if (off.length > 0) {
    logger.log(`  • Read guard off for ${off.join(', ')} (turned off with --no-read-guard; init/install/update keep it off) — back on with: aioson hooks:install --read-guard`);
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

/**
 * The guards one harness gets: an explicit flag of this call
 * (`--no-read-guard`/`--read-guard`, `--no-guard`/`--guard`), else what the
 * person chose before (`~/.aioson/hook-choices.json`), else on.
 */
function toolSwitches(tool, options, choices) {
  const chosen = choices[tool] || {};
  const pick = (off, on, key) => {
    if (options[off] || options[camel(off)]) return false;
    if (options[on] || options[camel(on)]) return true;
    return typeof chosen[key] === 'boolean' ? chosen[key] : true;
  };
  return { readGuard: pick('no-read-guard', 'read-guard', 'read_guard'), guard: pick('no-guard', 'guard', 'guard') };
}

function camel(flag) {
  return flag.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
}

/** The explicit switches of this call, as the choice they record (`{ read_guard: false }`). */
function explicitChoice(options) {
  const choice = {};
  if (options['no-read-guard'] || options.noReadGuard) choice.read_guard = false;
  else if (options['read-guard'] || options.readGuard) choice.read_guard = true;
  if (options['no-guard'] || options.noGuard) choice.guard = false;
  else if (options.guard === true) choice.guard = true;
  return choice;
}

/** The tools `--tool` names; `all` (the default) is every tool found on this machine, or null when none is. */
async function installTargets(options, logger) {
  const tool = options.tool ? String(options.tool).trim().toLowerCase() : 'all';
  if (tool !== 'all') return tool.split(',').map((t) => t.trim()).filter(Boolean);
  const detected = await detectInstalledTools();
  if (detected.length === 0) {
    logger.log('No supported AI tools detected. Install Claude Code, Antigravity, Codex or OpenCode first.');
    return null;
  }
  logger.log(`Detected tools: ${detected.join(', ')}`);
  return detected;
}

// What decides the Claude guard's agent: an explicit --agent or --guard-agent,
// else the guard agent this harness (or any) had installed, else `auto`.
function claudeGuardOptions(options, kept, keep) {
  if (options.agent || options['guard-agent']) return options;
  return { 'guard-agent': kept.guard || (keep.default && keep.default.guard) || 'auto' };
}

/**
 * Installs one harness's hooks with its own switches and agent; the result
 * goes to `run.results`, and a read guard a past choice keeps off to `run.keptOff`.
 */
async function installToolHooks(t, run) {
  const { options, keep, agentName, projectDir, dryRun, logger } = run;
  const { readGuard, guard } = toolSwitches(t, options, run.choices);
  if (!readGuard && !(options['no-read-guard'] || options.noReadGuard)) run.keptOff.push(t);
  // An explicit --agent wins; else the agent this harness already had, else the default.
  const kept = keep[t] || {};
  const toolAgent = options.agent || !kept.agent ? agentName : normalizeHookAgentName(kept.agent);
  if (t === 'claude') {
    run.results.push(await installClaudeHooks(toolAgent, dryRun, logger, guard, guardAgentFor(claudeGuardOptions(options, kept, keep), toolAgent), readGuard));
  } else if (t === 'antigravity') {
    run.results.push(await installAntigravityHooks(toolAgent, projectDir, dryRun, logger, readGuard));
  } else if (t === 'codex') {
    run.results.push(await installCodexHooks(toolAgent, dryRun, logger, readGuard));
  } else if (t === 'opencode') {
    run.results.push(await installOpencodeHooks(toolAgent, dryRun, logger, readGuard));
  } else {
    logger.log(`  ⚠ Unknown tool: ${t} — supported: claude, antigravity, codex, opencode`);
  }
}

async function runHooksInstall({ args, options = {}, logger, t = null }) {
  const projectDir = resolveTargetDir(args);
  // `keep` (from installDefaultHooks): the agents a previous install baked into
  // each harness, so a default reinstall keeps each one's own.
  const keep = options.keep && typeof options.keep === 'object' ? options.keep : {};
  let agentName;
  try {
    agentName = normalizeHookAgentName(options.agent || (keep.default && keep.default.agent) || 'dev');
  } catch (err) {
    logger.log(`Invalid agent name: ${err.message}`);
    return { ok: false, reason: 'invalid_agent_name', error: err.message };
  }
  const dryRun = options['dry-run'] || options.dryRun || false;
  const choices = await readHookChoices();
  const tools = await installTargets(options, logger);
  if (!tools) return { ok: false, reason: 'no_tools_detected' };
  const results = [];

  logger.log(`Hooks Install — agent: @${agentName}${dryRun ? ' [dry-run]' : ''}`);
  logger.log('─'.repeat(50));

  const run = { options, keep, agentName, projectDir, dryRun, logger, choices, results, keptOff: [] };
  for (const tool of tools) {
    try {
      await installToolHooks(tool, run);
    } catch (err) {
      logger.log(`  ✗ ${tool}: ${err.message}`);
      results.push({ tool, error: err.message });
    }
  }

  logger.log('─'.repeat(50));

  const failed = results.filter(installFailed).map((result) => result.tool);
  if (!dryRun) await closeInstall(run, failed, translatorOf(t));
  return { ok: failed.length === 0, results, agentName, dryRun, ...(failed.length ? { failed } : {}) };
}

// After a real run: the person's explicit switch outlives this call
// (init/install/update reinstall with none), then the summary and, when some
// harness failed, the closing line that names it.
async function closeInstall(run, failed, t) {
  const { options, results, agentName, logger, keptOff } = run;
  const choice = explicitChoice(options);
  const done = results.filter((result) => result && !result.skipped && !result.error).map((result) => result.tool);
  if (Object.keys(choice).length) await recordHookChoices(done, choice);
  logInstalledSummary(logger, results, agentName, { keptOff });
  logFailedClosing(logger, t, failed, results);
}

// The CLI, init, install and update hand their translator; a direct caller may not.
function translatorOf(t) {
  return typeof t === 'function' ? t : require('../i18n').createTranslator('en').t;
}

// A run where some harness failed never ends on the success summary (it
// covers only the harnesses written): the last line names what failed and
// what was written, so exit 1 is not read against "Hooks installed".
function logFailedClosing(logger, t, failed, results) {
  if (failed.length === 0) return;
  const written = results.filter((result) => result && result.tool && !result.skipped && !result.error).map((result) => result.tool);
  logger.log('');
  logger.log(written.length > 0
    ? t('hooks_install.partial_failure', { failed: failed.join(', '), written: written.join(', ') })
    : t('hooks_install.none_written', { failed: failed.join(', ') }));
}

/**
 * The files a hooks run writes or removes (or, on a dry run, would), as
 * absolute paths: each harness's settings or plugin, agy's shared file, and
 * the old AIOSON lines scrubbed from the global and the project's agy files.
 * `update --dry-run` keeps the project's ones in its git prediction.
 */
function hookWrites(results) {
  const out = [];
  for (const result of Array.isArray(results) ? results : []) {
    if (!result || result.error) continue;
    out.push(...legacyWrites(result), ...ownWrites(result));
  }
  return out;
}

function legacyWrites(result) {
  return (Array.isArray(result.legacy) ? result.legacy : []).filter((step) => step && step.removed).map((step) => step.path);
}

function ownWrites(result) {
  if (result.skipped) return [];
  const out = [];
  if (result.configPath && !result.unchanged) out.push(result.configPath);
  if (result.pluginPath) out.push(result.pluginPath);
  if (result.shared && (result.shared.written || result.shared.dryRun)) out.push(result.shared.file);
  return out;
}

// A harness whose hooks could not be written failed this command — and so did
// one whose settings could not be read (not valid JSON, locked): its hooks
// were left out, and reporting ok (exit 0) told automation they were in place,
// while hooks:uninstall already failed on the same file. A plugin path holding
// someone else's file (`foreign-file`) is a deliberate skip, not a failure.
const INSTALL_SKIP_FAILURES = new Set(['invalid-config', 'unreadable-config']);

function installFailed(result) {
  return Boolean(result && (result.error || INSTALL_SKIP_FAILURES.has(result.skipped)));
}

// "Nothing to remove" carries no reason; an unreadable or corrupted file does —
// the hooks in it may still be installed. A plugin path holding someone else's
// file held no AIOSON hook, and an unknown tool only warns, as on install.
const UNINSTALL_NOT_FAILURES = new Set(['foreign-file', 'unsupported']);

function uninstallOutcome(results) {
  const failed = results
    .filter((result) => result && (result.error || (result.reason && !UNINSTALL_NOT_FAILURES.has(result.reason))))
    .map((result) => result.tool);
  return { ok: failed.length === 0, results, ...(failed.length ? { failed } : {}) };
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
      // The old global and workspace lines, and the named hooks.
      results.push(...(await uninstallAntigravityHooks(projectDir, dryRun, logger)));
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

  return uninstallOutcome(results);
}

// ─── Default install for init/install/update ─────────────────────────────────

/** The agents AIOSON's handlers in one hooks file name: `{ agent, guard }`, each when present. */
function hookFileAgents(data) {
  const found = {};
  for (const handler of allHandlers(data).filter(isAiosonHandler)) {
    const match = /--agent='?([a-z][a-z0-9-]*)'?/.exec(handler.command);
    const key = /^(?:aioson|'[^']*' '[^']*\.js') context:guard /.test(handler.command) ? 'guard' : 'agent';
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

// The agent a previous install baked into each harness's hooks (and the guard
// agent of the Claude hooks), so a default reinstall keeps what the user chose
// for each one instead of resetting it to `dev` — which, for Codex, would also
// void the trust given in /hooks. A harness installed for the first time takes
// the first agent found (`default`). Best-effort: nothing found answers none.
async function installedHookAgents() {
  const paths = configPaths();
  const keep = {};
  const claude = hookFileAgents((await readJsonForMerge(paths.claude)).data);
  if (claude.agent || claude.guard) keep.claude = claude;
  const codex = hookFileAgents((await readJsonForMerge(paths.codex)).data);
  if (codex.agent) keep.codex = { agent: codex.agent };
  const agy = await installedAntigravityAgent();
  if (agy) keep.antigravity = { agent: agy };
  const opencode = await pluginAgent(paths.opencode);
  if (opencode) keep.opencode = { agent: opencode };
  const first = ['claude', 'codex', 'antigravity', 'opencode'].map((tool) => keep[tool] && keep[tool].agent).find(Boolean);
  if (first) keep.default = { agent: first, guard: claude.guard || null };
  return keep;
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
    // The guards a person turned off stay off on their own (~/.aioson/hook-choices.json).
    const keep = await installedHookAgents().catch(() => ({}));
    return await module.exports.runHooksInstall({
      args: [targetDir],
      options: {
        tool: DEFAULT_HOOK_TOOLS.has(requestedTool) ? requestedTool : 'all',
        'dry-run': Boolean(options['dry-run']),
        keep
      },
      logger,
      t
    });
  } catch (error) {
    logger.log(t('hooks_setup.failed', { message: error.message }));
    return { ok: false, error: error.message };
  }
}

// The settings-file layer (configPaths, isAiosonHandler, isAiosonHookEntry,
// readJsonForMerge, mergeHookEvents, writeFileAtomic) is exported by
// src/lib/hook-settings-files.js, agy's hooks by src/lib/antigravity-hooks.js,
// normalizeHookAgentName by src/lib/hook-commands.js, and
// OPENCODE_PLUGIN_SIGNATURE by src/lib/opencode-plugin.js — one owner each.
module.exports = {
  runHooksInstall,
  runHooksUninstall,
  installDefaultHooks,
  hookWrites,
  buildClaudeHooks,
  buildCodexHooks,
  buildOpencodePlugin,
  guardAgentFor
};
