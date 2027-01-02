'use strict';

// Corrections that share no file, made at the same time.
//
// A correction packet with five findings went to one DEV, who fixed them one
// after the other. Findings whose suspected files do not meet can be fixed
// side by side, each in a copy of the project of its own (lane-copies.js), so
// one half-written file never breaks the tests of another; the copies come back
// as patches, and the contract runs once, on the whole.
//
// DEV is a lane too, in the project itself: the build there is warm and the app
// and the database are there. Of six packets with four findings or more, five
// could be split, and the split that took only the three largest groups left 21
// of 33 findings waiting; now every group has a lane.
//
// Here is what may go apart and what may come back. Both rest on the files a
// finding names, as QA wrote them: with a line, a comment in brackets, a
// folder, or the short name of a file beside the one before.
const fs = require('node:fs');
const path = require('node:path');

const MAX_LANES = 3;
// Under this, opening copies and briefing workers costs more than it saves.
const MIN_FINDINGS = 4;
// A copy has no build of its own, and these compile from zero in it: 6 GB and
// minutes each on a real Rust app. They stay where the build is warm.
const COMPILED = /\.(?:rs|c|cc|cpp|cxx|h|hpp|m|mm|swift)$/i;
// What a correction changes only when its finding names it: the record QA and
// the gates judge by, and what the project installs.
const PROTECTED = /(?:^|\/)\.aioson\/|(?:^|\/)(?:package(?:-lock)?\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|composer\.(?:json|lock)|Cargo\.(?:toml|lock)|pyproject\.toml|requirements[\w.-]*\.txt|poetry\.lock|uv\.lock|Gemfile(?:\.lock)?|go\.(?:mod|sum))$/;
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

function join(lane, { findings, places }) {
  lane.findings.push(...findings);
  lane.places.push(...places);
}

/**
 * Every finding in a lane: `home` is DEV in the project, `away` the copies, at
 * most `most`. Home takes what a copy cannot (a finding that names no file,
 * code that compiles from zero there), and each other group goes to the lane
 * with the fewest findings, home first.
 */
function packLanes({ groups, unplaced }, most) {
  const home = { findings: [...unplaced], places: [] };
  const away = Array.from({ length: most }, () => ({ findings: [], places: [] }));
  const stays = group => group.places.some(place => COMPILED.test(place.path));
  for (const group of groups.filter(stays)) join(home, group);
  for (const group of groups.filter(item => !stays(item))) {
    join([home, ...away].reduce((least, lane) => (lane.findings.length < least.findings.length ? lane : least)), group);
  }
  const inOrder = lane => ({ ...lane, findings: lane.findings.sort((a, b) => a.index - b.index) });
  return { home: inOrder(home), away: away.filter(lane => lane.findings.length).map(inOrder) };
}

/** Whether the packet is worth splitting, and why not. */
function laneVerdict({ groups, unplaced }, { away }) {
  const total = unplaced.length + groups.reduce((sum, group) => sum + group.findings.length, 0);
  const not = reason => ({ parallel: false, reason });
  if (!total) return not('the packet has no finding');
  if (!groups.length) return not('no finding names a suspected file');
  if (total < MIN_FINDINGS) return not(`${total} finding(s) are corrected faster in order`);
  if (groups.length < 2 && !unplaced.length) return not('every finding meets another in a file');
  const apart = away.reduce((sum, lane) => sum + lane.findings.length, 0);
  // A copy for one finding of eighteen only adds a collect to the same wait.
  if (apart * 4 < total) return not(`${total - apart} of ${total} findings have to be corrected here: they share files, or are in code a copy would compile from zero`);
  return { parallel: true, reason: null };
}

/**
 * Whether what a copy changed may come back. `beyond`: files no finding of the
 * lane names and no test, for DEV to read; the files every correction leaves
 * alone refuse the lane.
 */
function judgeLane(places, files) {
  const beyond = files.filter(file => !places.some(place => holds(place, file)) && !TEST_FILE.test(file) && !TEST_CLASS.test(file));
  const refused = beyond.filter(file => PROTECTED.test(file));
  if (refused.length) return { applied: false, reason: `changed what no finding of it names: ${refused.join(', ')}` };
  return { applied: true, ...(beyond.length ? { beyond } : {}) };
}

module.exports = { placeFindings, groupFindings, packLanes, laneVerdict, judgeLane, MAX_LANES };
