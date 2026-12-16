'use strict';

// What `aioson update` did to the project's git working tree, next to what
// was already pending there. An update that moved one committed file
// (project.context.md) left `git status` listing a dozen reports an earlier
// agent session had not committed, and the person read the whole list as the
// update's doing. The opposite case was silent: a pending edit the update did
// rewrite showed up only as a number in "Backups created". Both are measured
// here from two `git status` snapshots — never from what the update meant to do.

const fs = require('node:fs');
const path = require('node:path');
const { snapshotDirtyTree } = require('./implementation-fingerprint');

// Runtime state is gitignored; excluded so a busy runtime folder never trips the path cap.
const UPDATE_PATHSPEC = ['.', ':(exclude).aioson/runtime/**'];

// Framework bookkeeping every run rewrites by design (install.json's
// last_action_at): never the person's pending work, so never a warning. A
// project that tracks it hears about it from the tracked-but-ignored notice.
const BOOKKEEPING_PATHS = ['.aioson/install.json'];

/**
 * The dirty paths before the update runs; null outside a git work tree. Files
 * are identified by their bytes: a regenerated file equal to the one it
 * replaced (a permissions output rewritten only because the protocol is newer)
 * is no rewrite of the pending edit.
 */
function snapshotUpdateTree(targetDir) {
  return snapshotDirtyTree(targetDir, UPDATE_PATHSPEC, { contentIdentity: true });
}

// The real path: git answers with the repository's real root, while the
// project can be reached through a junction or a symlink (macOS /var is
// /private/var), and Windows hands out 8.3 short names for temp folders.
function realPath(value) {
  try {
    return fs.realpathSync.native(value);
  } catch {
    return path.resolve(value);
  }
}

/** Maps a project-relative path to the way git status names it (repo-relative, `/`-separated). */
function repoRelativeMapper(before, targetDir) {
  const root = realPath(before.repoRoot);
  const project = realPath(targetDir);
  return (rel) => path.relative(root, path.resolve(project, rel)).split(path.sep).join('/');
}

/**
 * Absolute paths a step writes, as project-relative `/` paths — only the
 * ones inside the project (the hooks step also writes machine-wide files).
 */
function projectPathsOf(files, targetDir) {
  const project = path.resolve(targetDir);
  return (Array.isArray(files) ? files : [])
    .map((file) => path.relative(project, path.resolve(project, String(file))))
    .filter((rel) => rel && !rel.startsWith('..') && !path.isAbsolute(rel))
    .map((rel) => rel.split(path.sep).join('/'));
}

/** The bookkeeping paths, repo-relative, for this project. */
function bookkeepingOf(toRepo) {
  return BOOKKEEPING_PATHS.map(toRepo);
}

// The pending paths sorted into bookkeeping and the person's own.
function splitPending(before, bookkeeping) {
  const own = [];
  const framework = [];
  for (const entry of before.paths) (bookkeeping.includes(entry[0]) ? framework : own).push(entry);
  return { own, framework };
}

// The shape both modes return; `bookkeeping` only when a pending one exists.
function footprint(dryRun, changed, rewrittenPending, untouchedPending, framework) {
  const out = { dryRun, changed, rewrittenPending: rewrittenPending.sort(), untouchedPending };
  if (framework.length > 0) out.bookkeeping = framework.map(([rel]) => rel).sort();
  return out;
}

/**
 * A real run, measured: `changed` = paths that became dirty while the update
 * ran; `rewrittenPending` = paths already dirty whose file changed (or went
 * back to HEAD); `untouchedPending` = pending paths left exactly as they were;
 * `bookkeeping` = pending framework bookkeeping (install.json), which every
 * run rewrites. Pass `targetDir` to tell the bookkeeping apart.
 */
function describeUpdateFootprint(before, after, targetDir = null) {
  if (!before || !after) return null;
  const { own, framework } = splitPending(before, targetDir ? bookkeepingOf(repoRelativeMapper(before, targetDir)) : []);
  const rewrittenPending = [];
  let untouchedPending = 0;
  for (const [rel, identity] of own) {
    if (after.paths.get(rel) === identity) untouchedPending += 1;
    else rewrittenPending.push(rel);
  }
  const changed = [...after.paths.keys()].filter((rel) => !before.paths.has(rel));
  return footprint(false, changed.sort(), rewrittenPending, untouchedPending, framework);
}

/**
 * A dry run, predicted: the pending paths among the files the update would
 * write or remove (`plannedRelPaths`, relative to the project folder; one
 * ending in `/` is a folder the update would remove whole).
 */
function previewUpdateFootprint(before, targetDir, plannedRelPaths) {
  if (!before) return null;
  const toRepo = repoRelativeMapper(before, targetDir);
  const planned = new Set();
  const folders = [];
  for (const rel of plannedRelPaths) {
    if (rel.endsWith('/')) folders.push(`${toRepo(rel)}/`);
    else planned.add(toRepo(rel));
  }
  const { own, framework } = splitPending(before, bookkeepingOf(toRepo));
  const hit = (rel) => planned.has(rel) || folders.some((folder) => rel.startsWith(folder));
  const rewrittenPending = own.map(([rel]) => rel).filter(hit);
  return footprint(true, null, rewrittenPending, own.length - rewrittenPending.length, framework);
}

// The update's one migration a dry run skips: `profile: beginner` in the
// context's frontmatter is rewritten to `creator` (migrations/profile-rename.js).
function plannedProfileRename(targetDir) {
  if (!targetDir) return [];
  const { FRONTMATTER_PROFILE_RE, PROJECT_CONTEXT_REL } = require('../migrations/profile-rename');
  try {
    const content = fs.readFileSync(path.join(targetDir, PROJECT_CONTEXT_REL), 'utf8');
    const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    return frontmatter && FRONTMATTER_PROFILE_RE.test(frontmatter[1]) ? [PROJECT_CONTEXT_REL] : [];
  } catch {
    return [];
  }
}

/**
 * Every project path a dry run says the update would write or remove: the
 * template copy, the migrations, the language step, the context stamp, and
 * what the run writes after the copy (`plannedFinish` — permissions outputs,
 * the ignore files, install.json, retired root seeds).
 */
function plannedUpdatePaths(result, localeSync, targetDir = null) {
  const migrations = result.migrations || {};
  const removed = (step) => (step && Array.isArray(step.removed) ? step.removed : []);
  const written = localeSync && Array.isArray(localeSync.written) ? localeSync.written.map((entry) => entry.target) : [];
  if (result.plannedContextPath) written.push(result.plannedContextPath);
  return [
    ...(result.copied || []),
    ...removed(migrations.agentRename),
    ...removed(migrations.retiredFiles),
    ...written,
    ...(Array.isArray(result.plannedFinish) ? result.plannedFinish : []),
    ...plannedProfileRename(targetDir)
  ];
}

module.exports = {
  snapshotUpdateTree,
  describeUpdateFootprint,
  previewUpdateFootprint,
  plannedUpdatePaths,
  projectPathsOf
};
