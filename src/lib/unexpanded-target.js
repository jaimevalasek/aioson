'use strict';

/**
 * A command's folder that is a shell variable no shell expanded.
 *
 * cmd leaves "$PWD" as the literal text `$PWD` (agy runs hook lines with
 * `cmd /s /c` on Windows), and a command that takes it as its folder writes a
 * `$PWD/.aioson/` next to the hook file — measured live with agy 1.5.20: a
 * 684 KB aios.sqlite in `.agents/$PWD/` on every session start. No real folder
 * is named like a variable, so the CLI never runs on one: a hook ends silently
 * (a hook must not print or fail), any other command is refused.
 *
 * The field source of such calls: the Claude-shaped lines older versions wrote
 * into a project's `.agents/hooks.json` (`{"hooks":{...}}`). agy now loads that
 * `hooks` key as a named hook and runs it in the folder of hooks.json. Install
 * and update retire those lines, but a project that never updates keeps them —
 * so the call they make retires them too (only AIOSON's lines; the user's hooks
 * stay). Under sh, where $PWD expands to that `.agents/` folder, the same lines
 * are recognized by the folder.
 */

const fs = require('node:fs');
const path = require('node:path');

const UNEXPANDED = /^(?:\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|%[A-Za-z_][A-Za-z0-9_]*%)$/;

// The commands a hook line runs, in both spellings.
const HOOK_COMMANDS = new Set([
  'hooks:emit', 'hooks-emit',
  'hooks:recap', 'hooks-recap',
  'live:start', 'live-start',
  'agent:done', 'agent-done',
  'context:guard', 'context-guard'
]);

/** True for `$PWD`, `${PWD}`, `%CD%` — a variable passed on as its own name. */
function isUnexpandedVariable(value) {
  return typeof value === 'string' && UNEXPANDED.test(value);
}

/** The `.agents/hooks.json` whose old AIOSON lines made this call, or null. */
function legacyAgyHookFile(command, target, cwd) {
  if (!HOOK_COMMANDS.has(command) || typeof target !== 'string' || !target) return null;
  const folder = isUnexpandedVariable(target) ? cwd : path.resolve(cwd, target);
  if (path.basename(folder) !== '.agents') return null;
  const file = path.join(folder, 'hooks.json');
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
  const hooks = data && data.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return null;
  const { allHandlers, isAiosonHandler } = require('./hook-settings-files');
  return allHandlers({ hooks }).some(isAiosonHandler) ? file : null;
}

/**
 * Settles a call whose folder cannot be a project folder. Returns null when the
 * command runs as usual, `{ silent: true }` when it ends with no output and exit
 * code 0, or `{ refused: <value> }` when it must fail.
 */
async function settleUnusableTarget(command, args, cwd = process.cwd()) {
  const target = Array.isArray(args) ? args[0] : undefined;
  const legacy = legacyAgyHookFile(command, target, cwd);
  if (legacy) {
    try {
      const { retireLegacyAntigravityFile } = require('./antigravity-hooks');
      const quiet = { log() {}, error() {}, warn() {} };
      await retireLegacyAntigravityFile(legacy, false, quiet, 'Antigravity workspace (old lines)', { workspace: true });
    } catch {
      // A hook never fails its tool call; install/update retire the lines too.
    }
    return { silent: true };
  }
  if (!isUnexpandedVariable(target)) return null;
  return HOOK_COMMANDS.has(command) ? { silent: true } : { refused: target };
}

module.exports = { isUnexpandedVariable, legacyAgyHookFile, settleUnusableTarget };
