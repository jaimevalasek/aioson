'use strict';

/**
 * AIOSON's hooks in Antigravity (agy): the named hooks in its shared hooks
 * file, the read guard line checked the way agy runs it, and the retirement of
 * the Claude-shaped lines older versions wrote.
 */

const path = require('node:path');
const fs = require('node:fs/promises');
const { normalizeHookAgentName, makeReadGuardCommand } = require('./hook-commands');
const {
  configPaths,
  isAiosonHandler,
  allHandlers,
  readJsonForMerge,
  unusableConfig,
  writeFileAtomic,
  scrubHookFile
} = require('./hook-settings-files');

// agy (Antigravity CLI, app and IDE) reads ~/.gemini/config/hooks.json (and a
// project's `.agents/hooks.json`), where each top-level key is a NAMED hook —
// measured in agy's own hook reference and live:
//   - its own tool names. The CLI, measured live (agy 1.5.19, a matcher-"*"
//     probe): write_file (Path, Content) creates a file, edit_file (Path,
//     Target, Replacement) edits, read_file (Path) reads, run_command
//     (CommandLine) runs. The app agent in the same binary names them
//     write_to_file / replace_file_content / multi_replace_file_content
//     (TargetFile) and view_file (AbsolutePath) — its policy checks and system
//     prompt say so, and view_file was the CLI's own read tool before; matched
//     too. manage_task only lists, kills and feeds input to the background
//     tasks run_command started, so it is neither a command nor a read;
//   - events SessionStart (flat), PreToolUse/PostToolUse (grouped), Stop
//     (flat) — no SessionEnd, no compaction hook;
//   - the line runs with `cmd /s /c` on Windows (no `/d`: cmd's AutoRun runs
//     first) and `sh -c` elsewhere, in the folder of hooks.json: the agent's
//     folder is the payload's `cwd`, which hooks:emit and hooks:recap read;
//   - a PreToolUse `{}` is a deny; only an empty stdout lets the call run, and
//     an answer that is not JSON (or a timeout) fails the tool call itself.
// Earlier versions wrote Claude-shaped lines (`{"hooks":{…}}`, Bash/Write
// matchers, `"$PWD"` and `|| true` under cmd) to ~/.gemini/antigravity/ and the
// project's `.agents/`. agy loaded none of them when measured on 2026-11-28
// (its log: "loaded 0 named hooks"); agy 1.5.20 loads the project file's `hooks` key as a named
// hook and runs it, with "$PWD" literal under cmd. Install removes those lines
// and writes the named hooks instead; a project that never reinstalls has them
// retired by the first call they make (src/lib/unexpanded-target.js).
const ANTIGRAVITY_READ_GUARD = 'aioson-read-guard';
const ANTIGRAVITY_TELEMETRY = 'aioson';
const ANTIGRAVITY_RECORDED_TOOLS = 'run_command|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content';
const ANTIGRAVITY_GUARDED_TOOLS = 'read_file|view_file|run_command';

// One agy hook line: quiet and always exit 0 (a line that fails prints agy an error every call).
function antigravityLine(parts, { platform = process.platform, quiet = false } = {}) {
  const command = parts.join(' ');
  return platform === 'win32'
    ? `${command}${quiet ? ' >nul' : ''} 2>nul & exit /b 0`
    : `${command}${quiet ? ' >/dev/null' : ''} 2>/dev/null || true`;
}

function buildAntigravityReadGuard(platform = process.platform) {
  const command = platform === 'win32' ? 'aioson-read-guard . --host=antigravity 2>nul & exit /b 0' : makeReadGuardCommand('antigravity');
  return { PreToolUse: [{ matcher: ANTIGRAVITY_GUARDED_TOOLS, hooks: [{ type: 'command', command, timeout: 10 }] }] };
}

/**
 * Runs the read guard line once the way agy will (src/lib/hook-shell.js) and
 * says whether its pass answer is empty — the only one agy lets a tool run on.
 * Anything else (cmd's AutoRun printing first, a broken install, a timeout)
 * would fail every read_file and run_command, so the guard is not installed.
 */
async function checkAntigravityGuardLine(command, { cwd } = {}) {
  const { probeHookLine, cmdAutoRun } = require('./hook-shell');
  const verdict = await probeHookLine(command, { cwd });
  return verdict.clean ? verdict : { ...verdict, autorun: cmdAutoRun() };
}

function guardLineWarning(verdict) {
  const head = String(verdict.stdout || '').trim().split(/\r?\n/)[0].slice(0, 80);
  const what = verdict.timedOut ? 'took longer than the 10 s agy gives it' : `printed "${head}" where agy needs an empty answer`;
  const cause = verdict.autorun ? ` (cmd.exe AutoRun, ${verdict.autorun.scope}: ${verdict.autorun.value} — agy runs hook lines without /d, so it runs first)` : '';
  return `  ⚠ Antigravity — the read guard line ${what}${cause}. agy fails every read_file and run_command on such an answer, so the read guard is not installed (the telemetry is). Make that output go away, then re-run: aioson hooks:install --tool=antigravity`;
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
  // Only AIOSON's named hooks were in it: the file goes instead of staying as `{}`.
  const remove = Object.keys(next).length === 0;
  if (dryRun) {
    logger.log(`  [dry-run] Would update the named hooks in ${file} (${names})${remove ? ' and delete the file, left empty' : ''}`);
    return { file, dryRun: true };
  }
  if (remove) {
    await fs.rm(file, { force: true });
    logger.log(`  ✓ Antigravity — ${file} (${names}; it held only AIOSON's hooks, deleted)`);
    return { file, written: true, deleted: true };
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, JSON.stringify(next, null, 2));
  logger.log(`  ✓ Antigravity — ${file} (${names})`);
  return { file, written: true };
}

/** Removes a folder AIOSON's file was the last thing in (a project's `.agents/`); anything else stays. */
async function removeIfEmptyDir(dir) {
  try {
    if ((await fs.readdir(dir)).length === 0) await fs.rmdir(dir);
  } catch { /* not there, not empty, not ours to force */ }
}

// Scrub AIOSON's handlers from one Antigravity hooks file, handler by handler,
// the way the merge works on install: a user's hook that merely calls aioson
// stays, and ours sitting beside the user's in a group goes. A file left with
// nothing is deleted — a `{}` in a project's `.agents/` shows up as a diff —
// and so is the project's `.agents/` folder when nothing else is in it.
async function scrubAntigravityHookFile(filePath, dryRun, logger, label, { workspace = false } = {}) {
  const result = await scrubHookFile('antigravity', filePath, dryRun, logger, label, { deleteWhenEmpty: true });
  if (result.deleted && workspace) await removeIfEmptyDir(path.dirname(filePath));
  return result;
}

/** Removes the Claude-shaped AIOSON lines older versions left in an agy hooks file; a user's hooks stay. */
async function retireLegacyAntigravityFile(filePath, dryRun, logger, label, options = {}) {
  const read = await readJsonForMerge(filePath);
  if (!read.data || read.corrupted || read.unreadable) return { path: filePath, removed: false };
  if (!allHandlers(read.data).some(isAiosonHandler)) return { path: filePath, removed: false };
  return scrubAntigravityHookFile(filePath, dryRun, logger, label, options);
}

async function installAntigravityHooks(agentName, projectDir, dryRun, logger, includeReadGuard = true) {
  const globalPath = configPaths().antigravity;
  const sharedPath = configPaths().antigravity_shared;
  const workspacePath = path.join(projectDir, configPaths().antigravity_workspace);
  const hooks = buildAntigravityHooks(agentName);
  const guard = includeReadGuard ? buildAntigravityReadGuard() : null;
  let readGuard = Boolean(guard);
  if (guard && !dryRun) {
    // agy runs the line in the folder of hooks.json.
    const cwd = await fs.stat(path.dirname(sharedPath)).then((stat) => (stat.isDirectory() ? path.dirname(sharedPath) : undefined), () => undefined);
    const verdict = await checkAntigravityGuardLine(guard.PreToolUse[0].hooks[0].command, { cwd });
    if (!verdict.clean) {
      logger.log(guardLineWarning(verdict));
      readGuard = false;
    }
  }
  const shared = await syncAntigravityNamedHooks(dryRun, logger, {
    [ANTIGRAVITY_TELEMETRY]: hooks,
    [ANTIGRAVITY_READ_GUARD]: readGuard ? guard : null
  });
  const legacy = [
    await retireLegacyAntigravityFile(globalPath, dryRun, logger, 'Antigravity (old file, never read)'),
    await retireLegacyAntigravityFile(workspacePath, dryRun, logger, 'Antigravity workspace (old lines)', { workspace: true })
  ];
  return {
    tool: 'antigravity', sharedPath: shared.file, globalPath, workspacePath, hooks, shared, legacy,
    readGuard: readGuard && !shared.skipped,
    ...(shared.skipped ? { skipped: shared.skipped } : {})
  };
}

/** Removes AIOSON's agy hooks: the old Claude-shaped lines (global and the project's) and the named hooks. */
async function uninstallAntigravityHooks(projectDir, dryRun, logger) {
  const paths = configPaths();
  return [
    await scrubAntigravityHookFile(paths.antigravity, dryRun, logger, 'Antigravity global'),
    await scrubAntigravityHookFile(path.join(projectDir, paths.antigravity_workspace), dryRun, logger, 'Antigravity workspace', { workspace: true }),
    { tool: 'antigravity', ...(await syncAntigravityNamedHooks(dryRun, logger, { [ANTIGRAVITY_TELEMETRY]: null, [ANTIGRAVITY_READ_GUARD]: null })) }
  ];
}

/** The agent AIOSON's named agy hook was installed with, or null — a default reinstall keeps it. */
async function installedAntigravityAgent() {
  const read = await readJsonForMerge(configPaths().antigravity_shared);
  const spec = read.data && typeof read.data === 'object' ? read.data[ANTIGRAVITY_TELEMETRY] : null;
  const handler = allHandlers({ hooks: spec }).find((entry) => isAiosonHandler(entry) && /--agent=/.test(entry.command));
  const match = handler && /--agent='?([a-z][a-z0-9-]*)'?/.exec(handler.command);
  return match ? match[1] : null;
}

module.exports = {
  buildAntigravityHooks,
  buildAntigravityReadGuard,
  scrubAntigravityHookFile,
  retireLegacyAntigravityFile,
  installAntigravityHooks,
  uninstallAntigravityHooks,
  installedAntigravityAgent
};
