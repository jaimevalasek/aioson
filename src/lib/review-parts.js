'use strict';

// The delivery split into parts that can be read at the same time.
//
// Every QA round read the whole delivery alone, stopped at the first defect
// and left the rest for the next round: one delivery took twelve of them, and
// most failed on what was already there. Reading shares nothing, so several
// readers can go at once, each over a part small enough to look at every case
// in it instead of a sample.
//
// A capability goes to the reader that already holds most of its files. What
// two parts share, and what changed under no capability, goes to one more
// reader, who looks at how the parts meet.
const fs = require('node:fs');
const path = require('node:path');
const { deliveredChangeSet } = require('../harness/review-payload');
const { matchGlob, validateGlobPattern } = require('../harness/glob-match');
const { plannedNames, hasPathPattern } = require('./planned-paths');

const MAX_PARTS = 3;
const PART_BYTES = 120 * 1024;
// The seams are read through their changes, so more of them fit.
const SEAM_BYTES = 2 * PART_BYTES;
const WORTH_FILES = 6;
const WORTH_BYTES = 30 * 1024;
const MAX_FILE_BYTES = 400 * 1024;
// Past this a file is read through its change, and weighs no more than that.
const LARGE_BYTES = 40 * 1024;
const READABLE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|py|rb|php|rs|go|java|kt|swift|cs|cpp|cc|c|h|hpp|sql|prisma|graphql|proto|html?|css|scss|less|blade\.php|json|ya?ml|toml|sh|ps1|md)$/i;
const NOT_READ = /(?:^|\/)(?:node_modules|dist|build|vendor|target|coverage)\/|(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|composer\.lock|Cargo\.lock)$|\.(?:min\.(?:js|css)|snap)$/i;

function bytesOf(root, file) {
  if (!READABLE.test(file) || NOT_READ.test(file)) return 0;
  try {
    const stat = fs.statSync(path.join(root, file));
    return stat.isFile() && stat.size <= MAX_FILE_BYTES ? stat.size : 0;
  } catch {
    return 0;
  }
}

// What a plan row names: a cell lists paths as text, or already split.
function namesOf(cap) {
  return [...new Set((cap.delivery || []).flatMap(row => (Array.isArray(row.files) ? row.files : [row.files])).flatMap(plannedNames)
    .map(name => name.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')))];
}

function isFolder(root, name) {
  try { return fs.statSync(path.join(root, name)).isDirectory(); } catch { return false; }
}

// A folder or a pattern (`src/orders/**`) stands for the files of it that this
// delivery changed; a file stands for itself.
function filesNamed(root, name, changed) {
  if (isFolder(root, name)) return changed.filter(file => file.startsWith(name + '/'));
  if (hasPathPattern(name) && validateGlobPattern(name).ok) return changed.filter(file => matchGlob(name, file));
  return [name];
}

// `fresh`: what the delivery created, which has no earlier version to compare.
function changeSet(root, slug) {
  const change = deliveredChangeSet(root, path.join(root, '.aioson', 'plans', slug), { slug });
  const changed = change.changedFiles.filter(item => item.status !== 'D');
  const product = names => [...new Set(names)].filter(file => !file.startsWith('.aioson/'));
  return {
    base: change.ok ? change.base : null,
    files: product([...changed.map(item => item.path), ...change.untracked]),
    fresh: new Set([...changed.filter(item => item.status === 'A').map(item => item.path), ...change.untracked])
  };
}

/**
 * What the review reads, with what each file weighs: the files the plan names,
 * and the ones changed beside them. What changed elsewhere in the same period
 * may be other work in the same tree; it is only counted (`outside`). `diffed`
 * are the files with a change since `base` to read them through, and `large`
 * those of them where the whole would be too much. `owned` has the files of
 * each capability.
 */
function readingSet(root, slug, caps) {
  const sized = names => [...new Set(names)].map(file => [file, bytesOf(root, file)]).filter(([, bytes]) => bytes);
  const change = changeSet(root, slug);
  const owned = caps.map(cap => ({ cap, files: sized(namesOf(cap).flatMap(name => filesNamed(root, name, change.files))).map(([file]) => file) }));
  const planned = new Map(sized(owned.flatMap(item => item.files)));
  const folders = new Set([...planned.keys()].map(file => path.posix.dirname(file)));
  const changed = change.files.filter(file => !planned.has(file));
  const read = [...planned, ...sized(changed.filter(file => folders.has(path.posix.dirname(file))))];
  const diffed = new Set(change.base ? change.files.filter(file => !change.fresh.has(file)) : []);
  const large = new Set(read.filter(([file, bytes]) => bytes > LARGE_BYTES && diffed.has(file)).map(([file]) => file));
  return {
    owned, diffed, large, base: change.base, changed: change.files.length,
    sizes: new Map(read.map(([file, bytes]) => [file, large.has(file) ? LARGE_BYTES : bytes])),
    outside: changed.length - (read.length - planned.size)
  };
}

const sum = (files, sizes) => [...files].reduce((total, file) => total + sizes.get(file), 0);

// The part where a capability costs least to add: what it already holds is free.
function cheapestPart(parts, files, sizes) {
  const cost = part => sum(part.files, sizes) + 2 * sum(files.filter(file => !part.files.has(file)), sizes);
  return parts.reduce((best, part) => (cost(part) < cost(best) ? part : best));
}

// What two parts share first, then what changed beside them, while it fits.
function seamsOf(parts, sizes) {
  const holders = file => parts.filter(part => part.files.has(file)).length;
  const files = [...sizes.keys()];
  const seams = [];
  let used = 0;
  for (const file of [...files.filter(name => holders(name) > 1), ...files.filter(name => !holders(name))]) {
    if (seams.length && used + sizes.get(file) > SEAM_BYTES) continue;
    seams.push(file);
    used += sizes.get(file);
  }
  return { seams, unread: files.filter(name => holders(name) !== 1).length - seams.length };
}

/**
 * `{ parts, seams, unread, bytes }`: at most three parts, each with its
 * capabilities and files, and what is left for whoever reads how they meet;
 * `unread` counts what did not fit. `owned` lists the files of each capability
 * and `sizes` is a Map of the files read. `most` is how many readers there may
 * be: the one of the seams is the first to go.
 */
function splitDelivery(owned, sizes, most = MAX_PARTS + 1) {
  const holding = owned.filter(item => item.files.length);
  const bytes = sum(sizes.keys(), sizes);
  const worth = sizes.size >= WORTH_FILES && bytes >= WORTH_BYTES && holding.length >= 2 && most >= 2;
  if (!worth) return { parts: [], seams: [], unread: 0, bytes };
  const count = Math.min(MAX_PARTS, holding.length, Math.max(2, most - 1), Math.max(2, Math.ceil(bytes / PART_BYTES)));
  const parts = Array.from({ length: count }, () => ({ caps: [], files: new Set() }));
  for (const item of holding.sort((a, b) => sum(b.files, sizes) - sum(a.files, sizes))) {
    const part = parts.find(candidate => !candidate.caps.length) || cheapestPart(parts, item.files, sizes);
    part.caps.push(item.cap);
    item.files.forEach(file => part.files.add(file));
  }
  return { parts, ...seamsOf(parts, sizes), bytes };
}

module.exports = { readingSet, splitDelivery };
