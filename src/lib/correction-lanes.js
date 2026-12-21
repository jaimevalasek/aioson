'use strict';

// Corrections that share no file, made at the same time.
//
// A correction packet with five findings went to one DEV, who fixed them one
// after the other. Findings whose suspected files do not meet can be fixed
// side by side, each in a copy of the project of its own (lane-copies.js), so
// one half-written file never breaks the tests of another; the copies come back
// as patches, and the contract runs once, on the whole.
//
// Here is what may go apart and what may come back. Both rest on the files a
// finding names, as QA wrote them: with a line, a comment in brackets, a
// folder, or the short name of a file beside the one before.
const fs = require('node:fs');
const path = require('node:path');

const MAX_LANES = 3;
// A worker may add or change the tests of its own findings.
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|__snapshots__|specs?|e2e|[\w.]+\.tests?)\/|[._](?:test|spec)\.[^/]+$|(?:^|\/)(?:test_[^/]+|conftest)\.py$|(?:^|\/)tests\.rs$/i;
const TEST_CLASS = /[a-z\d](?:Tests?|Spec)\.[a-z]+$/;
const EDGES = /^[([{"'<]+|[)\]}"'>.,;:]+$/g;
// A name that is not in the tree yet still counts when it is written as a file is.
const FILE_SHAPE = /\/[^/]*\.\w+$/;

// `src/**/*.js` is what is under `src`; a cell read as text has lost its stars.
function withoutPattern(name) {
  const cut = name.search(/\/\/|[*?{]/);
  return cut === -1 ? name : name.slice(0, Math.max(0, name.lastIndexOf('/', cut)));
}

// As the disk writes it: Windows and macOS take `Src/A.js` for `src/a.js`, git does not.
function trueName(top, file) {
  try {
    const real = path.relative(top, fs.realpathSync.native(path.join(top, file))).replace(/\\/g, '/');
    return real.toLowerCase() === file.toLowerCase() ? real : file;
  } catch {
    return file;
  }
}

function placeAt(top, base, name) {
  const file = path.posix.join(base, name).replace(/\/+$/, '');
  if (file.startsWith('..')) return null;
  try { return { path: trueName(top, file), folder: fs.statSync(path.join(top, file)).isDirectory() }; } catch { return null; }
}

/** One name of a finding as a place in the repository, or null when it names none. */
function placeOf({ top, prefix }, name, beside = []) {
  const written = withoutPattern(name);
  for (const candidate of [written, written.replace(EDGES, '')].filter(Boolean)) {
    for (const base of [prefix, '', ...beside]) {
      const place = placeAt(top, base, candidate);
      if (place) return place;
    }
  }
  const fresh = written.replace(EDGES, '');
  return FILE_SHAPE.test(fresh) && !fresh.startsWith('..') ? { path: path.posix.join(prefix, fresh), folder: false } : null;
}

/** The findings with the places they name; a name that is no file (`session.connected`) is left out. */
function placeFindings(repository, findings) {
  return findings.map(finding => {
    const places = [];
    for (const name of finding.paths) {
      const place = placeOf(repository, name, places.map(item => (item.folder ? item.path : path.posix.dirname(item.path))));
      if (place && !places.some(item => item.path === place.path)) places.push(place);
    }
    return { ...finding, places };
  });
}

function holds(place, file) {
  return place.path === file || (place.folder && (place.path === '.' || file.startsWith(place.path + '/')));
}

function meets(one, other) {
  return one.places.some(a => other.places.some(b => holds(a, b.path) || holds(b, a.path)));
}

/**
 * The findings in groups that share no place, largest first. A finding that
 * names none cannot be put anywhere: `unplaced`.
 */
function groupFindings(findings) {
  const groups = [];
  for (const finding of findings.filter(item => item.places.length)) {
    const meeting = groups.filter(group => meets(group, finding));
    for (const group of meeting) groups.splice(groups.indexOf(group), 1);
    groups.push({ findings: [finding, ...meeting.flatMap(group => group.findings)], places: [...finding.places, ...meeting.flatMap(group => group.places)] });
  }
  return {
    groups: groups.map(group => ({
      findings: group.findings.sort((a, b) => a.index - b.index),
      places: [...new Map(group.places.map(place => [place.path, place])).values()].sort((a, b) => (a.path < b.path ? -1 : 1))
    })).sort((a, b) => b.findings.length - a.findings.length || a.findings[0].index - b.findings[0].index),
    unplaced: findings.filter(item => !item.places.length)
  };
}

/** Whether the packet is worth splitting, and why not. */
function laneVerdict({ groups, unplaced }) {
  if (unplaced.length) return { parallel: false, reason: `${unplaced.length} finding(s) name no suspected file (${unplaced.map(item => item.index).join(', ')}); correct the packet in order` };
  if (groups.length < 2) return { parallel: false, reason: groups.length ? 'every finding meets another in a file' : 'the packet has no finding' };
  return { parallel: true, reason: null };
}

/**
 * Whether the files a copy changed may come back: those its findings name and
 * their tests, and none that changed `elsewhere` (in the project meanwhile, or
 * by a lane that came back before).
 */
function judgeLane(places, files, elsewhere) {
  const outside = files.filter(file => !places.some(place => holds(place, file)) && !TEST_FILE.test(file) && !TEST_CLASS.test(file));
  if (outside.length) return { applied: false, reason: `changed files outside its findings: ${outside.join(', ')}` };
  const clash = files.filter(file => elsewhere.has(file));
  if (clash.length) return { applied: false, reason: `changed files that changed elsewhere meanwhile: ${clash.join(', ')}` };
  return { applied: true };
}

module.exports = { placeFindings, groupFindings, laneVerdict, judgeLane, MAX_LANES };
