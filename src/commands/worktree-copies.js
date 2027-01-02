'use strict';

/**
 * aioson worktree:copies [path] [--open --for="<why>" [--at=<ref>] [--feature=<slug>] | --close=<id> | --clean] [--json]
 *
 * The copies of the project (git worktrees) in one place. Without a flag it
 * lists the ones aioson opened, with what will close each, and the ones made by
 * hand. `--open` gives an agent a copy to look at some version of the code —
 * the last commit (`--at=HEAD`), an older one, or the code as it is now — with
 * the dependencies linked, written down before it exists. `--close` ends one.
 * `--clean` closes every copy with no more use: the feature closed, the
 * correction ended, the check is from yesterday. feature:close and the start of
 * a session do the same, so nobody has to remember.
 *
 * What a copy changed is kept as a patch under .aioson/runtime/copies/work/.
 * A worktree made by hand is never removed here: its owner names it in
 * `aioson storage:triage . --remove=<path>`.
 */

const path = require('node:path');
const { resolveTargetDir } = require('../lib/project-root');
const copies = require('../lib/lane-copies');
const registry = require('../lib/project-copies');

function firstLine(error) {
  return (String(error.stderr || '').trim() || String(error.message || error)).split(/\r?\n/)[0];
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function versionOf(top, ref) {
  return ref ? copies.git(top, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]).trim() : copies.snapshotCommit(top);
}

function openCheck(root, options) {
  const why = text(options.for);
  if (!why) return { ok: false, reason: 'missing_reason', message: 'Say what the copy is for: aioson worktree:copies . --open --for="compare with the last commit" --at=HEAD' };
  const repository = copies.repositoryOf(root);
  if (!repository) return { ok: false, reason: 'no_repository', message: 'A copy needs a git repository with a commit.' };
  const { top, prefix } = repository;
  let snapshot;
  try { snapshot = versionOf(top, text(options.at)); } catch { return { ok: false, reason: 'unknown_version', message: `"${options.at}" is no commit of this repository.` }; }
  const item = { copy: path.join(copies.newCopiesFolder(root, 'check'), '1'), folders: copies.dependencyFolders(repository) };
  const record = registry.recordCopies(root, { kind: 'check', feature: text(options.feature) || null, why, top, snapshot, copies: [item] });
  try {
    copies.openCopy(top, snapshot, item);
  } catch (error) {
    registry.closeCopies(root, record, { keep: false });
    return { ok: false, reason: 'copy_failed', message: `The copy could not be opened (${firstLine(error)}).` };
  }
  return {
    ok: true, id: record.id, dir: path.resolve(item.copy, prefix),
    message: `Copy open at ${path.resolve(item.copy, prefix)}. The installed dependencies are the project's own, linked there: never install or remove one. Done with it: aioson worktree:copies . --close=${record.id}`
  };
}

function closedMessage(result) {
  return [
    result.held.length ? `A process still holds ${result.held.join(', ')}; the next cleanup tries again.` : 'The copy is closed.',
    ...(result.unread.length ? [`${result.unread.join(', ')} could not be read and stays.`] : []),
    ...(result.patches.length ? [`What it had changed is kept in ${result.patches.join(', ')}.`] : [])
  ].join(' ');
}

function closeOne(root, id) {
  const record = registry.recordedCopies(root).find(item => item.id === id || item.copies.some(({ copy }) => registry.samePath(copy, id)));
  if (!record) return { ok: false, reason: 'unknown_copy', message: `No copy "${id}" is open. aioson worktree:copies . lists them.` };
  if (record.kind === 'lanes') return { ok: false, reason: 'correction_lanes', message: `These are the lanes of a correction: aioson correction:lanes . --feature=${record.feature} --collect (or --drop).` };
  const result = registry.closeCopies(root, record);
  return { ok: !result.held.length && !result.unread.length, ...result, message: closedMessage(result) };
}

function clean(root) {
  const results = registry.sweepCopies(root);
  return { ok: true, cleaned: results, message: results.length ? registry.describeSweep(results).join('\n') : 'No copy of the project is left over.' };
}

function list(root) {
  const finished = new Map(registry.finishedCopies(root).map(({ record, reason }) => [record.id, reason]));
  return {
    ok: true,
    copies: registry.recordedCopies(root).map(({ id, kind, feature, why, opened_at: openedAt, copies: items }) => ({
      id, kind, feature, why, opened_at: openedAt, folders: items.map(item => item.copy), finished: finished.get(id) || null
    })),
    handmade: registry.handmadeWorktrees(root)
  };
}

const ENDS = { lanes: 'closed by correction:lanes --collect, or when the feature closes', check: 'closed a day after it was opened, or when the feature closes' };

function handmadeLine(item) {
  if (item.gone) return `  ${item.path} — its folder is gone`;
  const facts = [item.branch ? `branch ${item.branch}` : 'no branch', item.merged ? 'nothing the project lacks' : 'has commits of its own', `${item.changed ?? '?'} changed file(s)`, `idle ${item.idle_days} day(s)`];
  return `  ${item.path} — ${facts.join(', ')}${item.leftover ? `. Left over: the owner removes it with aioson storage:triage . --remove=${item.path}` : ''}`;
}

function logList(logger, answer) {
  if (!answer.copies.length && !answer.handmade.length) return logger.log('No copy of the project is open.');
  for (const item of answer.copies) logger.log(`  ${item.id} — ${item.why}, ${item.folders.length} folder(s), since ${String(item.opened_at).slice(0, 10)}: ${item.finished ? `left over (${item.finished}); --clean closes it` : ENDS[item.kind]}`);
  if (answer.handmade.length) logger.log('Made by hand:');
  for (const item of answer.handmade) logger.log(handmadeLine(item));
  return null;
}

async function runWorktreeCopies({ args, options = {}, logger }) {
  const root = resolveTargetDir(args);
  const answer = options.open ? openCheck(root, options)
    : options.close ? closeOne(root, text(options.close))
      : options.clean ? clean(root) : list(root);
  if (!answer.ok) answer.exitCode = 1;
  if (options.json) return answer;
  if (answer.message) (answer.ok ? logger.log : logger.error).call(logger, answer.message);
  else logList(logger, answer);
  return answer;
}

module.exports = { runWorktreeCopies };
