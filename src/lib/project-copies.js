'use strict';

// Every copy of the project aioson opens, written down until its folder is gone.
//
// A copy is a git worktree outside the project (lane-copies.js). Whoever opened
// it used to be the only one who knew: a chat that died left its copies on the
// disk, and a folder a process still held was named once and forgotten. Agents
// also made worktrees by hand, to compare with an older version, and of 43
// repositories measured four of those were still there weeks later.
//
// The record of a copy is written before the copy exists and erased only after
// its folder is gone, so nothing aioson opens is ever unknown. What a finished
// copy had changed is kept as a patch before it is closed. A worktree made by
// hand is listed beside them and removed only when its owner names it.
const fs = require('node:fs');
const path = require('node:path');
const copies = require('./lane-copies');
const { parseFeatureRegistry } = require('./feature-registry');

const FOLDER = '.aioson/runtime/copies';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
// A check is over in minutes; a correction left for a week belongs to a chat that is gone.
const CHECK_DAYS = 1;
const LANES_DAYS = 7;
// A hand-made worktree used this recently may belong to a chat still at work.
const HANDMADE_IDLE_DAYS = 2;
const CLOSED = new Set(['done', 'abandoned']);

function folderOf(root) {
  return path.join(root, FOLDER);
}

function recordFile(root, id) {
  return path.join(folderOf(root), `${id}.json`);
}

function save(root, record) {
  fs.mkdirSync(folderOf(root), { recursive: true });
  fs.writeFileSync(recordFile(root, record.id), JSON.stringify(record, null, 2) + '\n', 'utf8');
  return record;
}

/**
 * Writes down copies about to be opened. `kind`: `lanes` (a correction) or
 * `check` (a look at some version of the code). All of them sit in one folder,
 * whose name is the id of the record.
 */
function recordCopies(root, { kind, feature = null, why, top, snapshot, copies: opened }) {
  const id = path.basename(path.dirname(opened[0].copy));
  return save(root, {
    id, kind, feature, why, top, snapshot, opened_at: new Date().toISOString(),
    copies: opened.map(item => ({ name: path.basename(item.copy), copy: item.copy, folders: item.folders }))
  });
}

/** The copies written down and not yet gone, oldest first. */
function recordedCopies(root) {
  let names;
  try { names = fs.readdirSync(folderOf(root)).filter(name => name.endsWith('.json')); } catch { return []; }
  const records = [];
  for (const name of names) {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(folderOf(root), name), 'utf8'));
      if (record && Array.isArray(record.copies) && record.top) records.push({ ...record, id: path.basename(name, '.json') });
    } catch { /* a torn record names no folder */ }
  }
  return records.sort((a, b) => String(a.opened_at).localeCompare(String(b.opened_at)));
}

// What a copy changed, kept beside the records. `unread`: it holds something
// git cannot read, and closing it would throw that away.
function keepWork(root, record, item) {
  if (!fs.existsSync(item.copy)) return {};
  const relative = `${FOLDER}/work/${record.id}-${item.name}.patch`;
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    if (copies.copyChanges(item, record.snapshot, file).length) return { patch: relative };
  } catch {
    // A close that stopped halfway already kept the work and took the link away.
    return record.closing ? {} : { unread: true };
  }
  return {};
}

function closeOne(root, record, item, keep) {
  const { patch, unread } = keep ? keepWork(root, record, item) : {};
  if (unread) return { copy: item.copy, unread };
  return { copy: item.copy, patch, held: !copies.closeCopy(record.top, item) };
}

/**
 * Closes copies of a record (all of them, or `only` these paths). Its entry
 * goes with the last folder; a folder a process still holds stays written down
 * and the next cleanup tries it again.
 */
function closeCopies(root, record, { only = null, keep = true } = {}) {
  const chosen = record.copies.filter(item => !only || only.includes(item.copy));
  const results = chosen.map(item => closeOne(root, record, item, keep));
  const gone = new Set(results.filter(result => !result.held && !result.unread).map(result => result.copy));
  const left = record.copies.filter(item => !gone.has(item.copy));
  if (left.length) save(root, { ...record, copies: left, closing: record.closing || results.some(result => result.held) });
  else fs.rmSync(recordFile(root, record.id), { force: true });
  const pick = field => results.filter(result => result[field]).map(result => (field === 'patch' ? result.patch : result.copy));
  return { id: record.id, closed: gone.size, held: pick('held'), unread: pick('unread'), patches: pick('patch') };
}

function closedFeatures(root) {
  try {
    const registry = parseFeatureRegistry(fs.readFileSync(path.join(root, '.aioson', 'context', 'features.md'), 'utf8'));
    return new Set(registry.rows.filter(row => CLOSED.has(row.status)).map(row => row.slug));
  } catch {
    return new Set();
  }
}

function lanesFile(root, record) {
  return path.join(root, '.aioson', 'runtime', 'review-cycles', String(record.feature), 'lanes', 'lanes.json');
}

/** Whether the correction of these copies is still the open one of its feature. */
function correctionOpen(root, record) {
  try {
    const { lanes } = JSON.parse(fs.readFileSync(lanesFile(root, record), 'utf8'));
    return record.copies.some(item => lanes.some(lane => lane.copy === item.copy));
  } catch {
    return false;
  }
}

/** Why a recorded copy has no more use, or null while it has. */
function whyFinished(root, record, { closed, closing = null, now }) {
  if (record.closing) return 'a process held it when it was closed';
  if (record.feature && (record.feature === closing || closed.has(record.feature))) return `${record.feature} is closed`;
  const age = now - Date.parse(record.opened_at);
  if (record.kind === 'check') return age < CHECK_DAYS * DAY ? null : 'it was opened for a check more than a day ago';
  if (age > HOUR && !correctionOpen(root, record)) return 'its correction ended';
  return age < LANES_DAYS * DAY ? null : `nobody brought it back in ${LANES_DAYS} days`;
}

/** The recorded copies with no more use, each with the reason. Reads files only. */
function finishedCopies(root, { closing = null, now = Date.now() } = {}) {
  const records = recordedCopies(root);
  if (!records.length) return [];
  const closed = closedFeatures(root);
  return records.map(record => ({ record, reason: whyFinished(root, record, { closed, closing, now }) })).filter(item => item.reason);
}

/**
 * Closes every copy with no more use, its work kept as a patch. Each one is on
 * its own: a folder that cannot go never keeps the others. Returns one result
 * per record, with the reason.
 */
function sweepCopies(root, options = {}) {
  return finishedCopies(root, options).map(({ record, reason }) => {
    try {
      const abandoned = record.kind === 'lanes' && correctionOpen(root, record);
      const result = closeCopies(root, record);
      // Lanes whose copies are gone would keep DEV from completing.
      if (abandoned && !result.held.length && !result.unread.length) fs.rmSync(lanesFile(root, record), { force: true });
      return { ...result, reason, feature: record.feature, why: record.why };
    } catch (error) {
      return { id: record.id, closed: 0, held: [], unread: [], patches: [], reason, feature: record.feature, error: String(error.message || error).split(/\r?\n/)[0] };
    }
  });
}

/** One line per result of a sweep, for whoever closes the feature or cleans the project. */
function describeSweep(results) {
  return results.map(result => {
    const parts = [`${result.closed} closed (${result.reason})`];
    if (result.patches.length) parts.push(`what they had changed is kept in ${result.patches.join(', ')}`);
    if (result.held.length) parts.push(`a process still holds ${result.held.join(', ')}; the next cleanup tries again`);
    if (result.unread.length) parts.push(`${result.unread.join(', ')} could not be read and stays`);
    if (result.error) parts.push(result.error);
    return `copies of the project: ${parts.join('; ')}`;
  });
}

function samePath(a, b) {
  const norm = value => {
    const text = path.resolve(value).replace(/\\/g, '/');
    return process.platform === 'win32' ? text.toLowerCase() : text;
  };
  return norm(a) === norm(b);
}

// The worktrees git knows besides the main one: `{ path, head, branch, locked, gone }`.
function linkedWorktrees(top) {
  const blocks = copies.git(top, ['worktree', 'list', '--porcelain']).split(/\n\n/).filter(block => block.trim());
  return blocks.slice(1).map(block => {
    const field = name => (block.match(new RegExp(`^${name}(?: (.*))?$`, 'm')) || [])[1];
    const place = field('worktree');
    return { path: place, head: field('HEAD'), branch: (field('branch') || '').replace('refs/heads/', '') || null, locked: /^locked/m.test(block), gone: !fs.existsSync(place) };
  });
}

function answers(top, args) {
  try { copies.git(top, args); return true; } catch { return false; }
}

// The last time git wrote in the folder it keeps for a worktree.
function lastUse(place) {
  try {
    const admin = path.resolve(place, fs.readFileSync(path.join(place, '.git'), 'utf8').replace(/^gitdir:\s*/, '').trim());
    return Math.max(...['HEAD', 'index', 'logs/HEAD'].map(name => { try { return fs.statSync(path.join(admin, name)).mtimeMs; } catch { return 0; } }));
  } catch {
    return 0;
  }
}

function changedFiles(place) {
  try { return copies.git(place, ['status', '--porcelain', '--no-renames']).split('\n').filter(Boolean).length; } catch { return null; }
}

/**
 * The worktrees of this repository nobody wrote down. `leftover`: its commit is
 * already in the branch of the project and nobody used it for days; one with
 * commits of its own is somebody's parallel work, never a leftover.
 */
function handmadeWorktrees(root, { now = Date.now() } = {}) {
  const repository = copies.repositoryOf(root);
  if (!repository) return [];
  const { top } = repository;
  const known = recordedCopies(root).flatMap(record => record.copies.map(item => item.copy));
  return linkedWorktrees(top).filter(item => ![top, ...known].some(other => samePath(other, item.path))).map(item => {
    if (item.gone) return { ...item, merged: null, changed: null, idle_days: null, leftover: !item.locked };
    const merged = answers(top, ['merge-base', '--is-ancestor', item.head, 'HEAD']);
    const idle = Math.floor((now - lastUse(item.path)) / DAY);
    return { ...item, merged, changed: changedFiles(item.path), idle_days: idle, leftover: merged && !item.locked && idle >= HANDMADE_IDLE_DAYS };
  });
}

/**
 * Removes a worktree made by hand, once its owner named it. What it changed is
 * kept as a patch; one with commits no branch holds is refused.
 */
function removeHandmade(root, item) {
  const { top } = copies.repositoryOf(root);
  if (item.locked) return { ok: false, error: 'git has it locked: whoever locked it still needs it' };
  if (item.gone) { copies.git(top, ['worktree', 'prune']); return { ok: true }; }
  if (!item.merged && !item.branch) return { ok: false, error: 'it has commits no branch holds; give them a branch first' };
  const lane = { copy: item.path, folders: copies.dependencyFolders({ top: item.path, prefix: '' }) };
  const record = { id: `handmade-${path.basename(item.path)}`, snapshot: item.head };
  const { patch, unread } = keepWork(root, record, { ...lane, name: String(item.head).slice(0, 8) });
  if (unread) return { ok: false, error: 'what it holds could not be read, so it stays' };
  return { ok: copies.removeWorktree(top, lane), patch, error: fs.existsSync(item.path) ? 'a process still holds its folder' : undefined };
}

module.exports = { recordCopies, recordedCopies, closeCopies, finishedCopies, sweepCopies, describeSweep, handmadeWorktrees, removeHandmade, samePath };
