'use strict';

// `aioson update` moves a project to the running CLI's template, and the
// aioson_version in project.context.md is what op:profile and doctor read as the
// project's version. Setup wrote it once and nothing moved it after, so an
// updated project kept reading as outdated. Only that value changes: the other
// lines, the quote style and the line endings stay exactly as written.

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { compareSemver, compareStrictSemver } = require('../template-version-status');
const { writeAtomically } = require('./feature-registry-storage');

const CONTEXT_RELATIVE_PATH = '.aioson/context/project.context.md';
// The leading `---` block only: a key of the same name further down is prose.
const FRONTMATTER = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---[ \t]*(?=\r?\n|$)/;
// The shape the updater's own reader accepts: optional matching quotes, nothing after.
const VERSION_LINE = /^(aioson_version:[ \t]*)(["']?)([^"'\r\n]*?)\2[ \t]*$/m;

// Strict SemVer first, so `1.81.0-beta` counts as older than `1.81.0` (the lenient
// compare reads them as equal and the stamp would stay behind forever); the lenient
// compare only for a stamp strict SemVer cannot read, like `v1.80.0`. A stamp
// neither can read is left alone: no way to tell it would not be a downgrade.
function isNewer(cliVersion, recorded) {
  const strict = compareStrictSemver(cliVersion, recorded);
  return strict === null ? compareSemver(cliVersion, recorded) === 1 : strict === 1;
}

// The file split around its version value, or null when it records none.
function versionParts(raw) {
  const block = FRONTMATTER.exec(raw);
  const line = block && VERSION_LINE.exec(block[0]);
  if (!line) return null;
  const start = line.index + line[1].length + line[2].length;
  return { version: line[3], head: raw.slice(0, start), tail: raw.slice(start + line[3].length) };
}

const upTo = (max) => Array.from({ length: max + 1 }, (_, index) => String(index));
const MINORS = upTo(199);
const PATCHES = upTo(49);

// Every X.Y.Z of exactly `length` characters a stamp up to `major` could hold.
function versionsOfLength(length, major) {
  return upTo(major)
    .flatMap((x) => MINORS.map((y) => `${x}.${y}.`))
    .flatMap((prefix) => PATCHES.filter((z) => prefix.length + z.length === length).map((z) => prefix + z));
}

/**
 * Did this file, with another aioson_version and nothing else different, have
 * the recorded `{ sha256, bytes }`? `aioson update` moves only that value, so a
 * record bound to the file before the update is proved by putting the earlier
 * version back: a matching hash leaves no other byte free to differ.
 */
function matchesExceptVersion(buffer, { sha256, bytes }) {
  const raw = buffer.toString('utf8');
  const parts = versionParts(raw);
  if (!parts || !Buffer.from(raw, 'utf8').equals(buffer)) return false;
  const length = bytes - (buffer.length - Buffer.byteLength(parts.version));
  const major = Number.parseInt(parts.version.replace(/^v/i, ''), 10);
  if (!(major <= 99)) return false;
  const head = crypto.createHash('sha256').update(parts.head);
  return versionsOfLength(length, major)
    .some((version) => head.copy().update(version + parts.tail).digest('hex') === sha256);
}

/** The file with its aioson_version set to `version`, or null when it has none to raise. */
function withContextVersion(raw, version) {
  const parts = versionParts(raw);
  if (!parts || !isNewer(version, parts.version)) return null;
  return { from: parts.version, text: parts.head + version + parts.tail };
}

/** Raise project.context.md's aioson_version to `version`; never lowers it, never adds it. */
async function stampContextVersion(targetDir, version, { dryRun = false } = {}) {
  const file = path.join(targetDir, CONTEXT_RELATIVE_PATH);
  const raw = await fs.readFile(file, 'utf8').catch(() => null);
  const next = raw === null ? null : withContextVersion(raw, version);
  if (!next) return { changed: false };
  if (dryRun) return { changed: false, plannedPath: CONTEXT_RELATIVE_PATH };
  await writeAtomically(file, next.text);
  return { changed: true, from: next.from, to: version, path: CONTEXT_RELATIVE_PATH };
}

module.exports = { matchesExceptVersion, stampContextVersion, withContextVersion };
