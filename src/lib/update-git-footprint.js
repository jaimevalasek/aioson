'use strict';

// What `aioson update` did to the project's git working tree, next to what
// was already pending there. An update that moved one committed file
// (project.context.md) left `git status` listing a dozen reports an earlier
// agent session had not committed, and the person read the whole list as the
// update's doing. The opposite case was silent: a pending edit the update did
// rewrite showed up only as a number in "Backups created". Both are measured
// here from two `git status` snapshots — never from what the update meant to do.

const path = require('node:path');
const { snapshotDirtyTree } = require('./implementation-fingerprint');

// Runtime state is gitignored; excluded so a busy runtime folder never trips the path cap.
const UPDATE_PATHSPEC = ['.', ':(exclude).aioson/runtime/**'];

/** The dirty paths before the update runs; null outside a git work tree. */
function snapshotUpdateTree(targetDir) {
  return snapshotDirtyTree(targetDir, UPDATE_PATHSPEC);
}

/**
 * A real run, measured: `changed` = paths that became dirty while the update
 * ran; `rewrittenPending` = paths already dirty whose file changed (or went
 * back to HEAD); `untouchedPending` = pending paths left exactly as they were.
 */
function describeUpdateFootprint(before, after) {
  if (!before || !after) return null;
  const rewrittenPending = [];
  let untouchedPending = 0;
  for (const [rel, identity] of before.paths) {
    if (after.paths.get(rel) === identity) untouchedPending += 1;
    else rewrittenPending.push(rel);
  }
  const changed = [...after.paths.keys()].filter((rel) => !before.paths.has(rel));
  return { dryRun: false, changed: changed.sort(), rewrittenPending: rewrittenPending.sort(), untouchedPending };
}

/**
 * A dry run, predicted: the pending paths among the files the update would
 * write or remove (`plannedRelPaths`, relative to the project folder).
 */
function previewUpdateFootprint(before, targetDir, plannedRelPaths) {
  if (!before) return null;
  const toRepoRel = (rel) => path.relative(before.repoRoot, path.resolve(targetDir, rel)).split(path.sep).join('/');
  const planned = new Set(plannedRelPaths.map(toRepoRel));
  const rewrittenPending = [...before.paths.keys()].filter((rel) => planned.has(rel)).sort();
  return { dryRun: true, changed: null, rewrittenPending, untouchedPending: before.paths.size - rewrittenPending.length };
}

/** Every project path a dry run says the update would write or remove. */
function plannedUpdatePaths(result, localeSync) {
  const migrations = result.migrations || {};
  const removed = (step) => (step && Array.isArray(step.removed) ? step.removed : []);
  const written = localeSync && Array.isArray(localeSync.written) ? localeSync.written.map((entry) => entry.target) : [];
  if (result.plannedContextPath) written.push(result.plannedContextPath);
  return [...(result.copied || []), ...removed(migrations.agentRename), ...removed(migrations.retiredFiles), ...written];
}

module.exports = {
  snapshotUpdateTree,
  describeUpdateFootprint,
  previewUpdateFootprint,
  plannedUpdatePaths
};
