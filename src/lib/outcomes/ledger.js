'use strict';

/**
 * Where outcome records live, and the only code that writes them.
 *
 *   .aioson/outcomes/{slug}.json   one record per closed feature or simple plan
 *   .aioson/outcomes/REPORT.md     what the records show (report.js)
 *
 * One file per delivery, never one shared ledger: two chats on the same
 * folder, or a merge between branches, each touch their own file. Writes are
 * atomic (temporary file + rename) so a reader never sees half a record.
 */

const fs = require('node:fs');
const path = require('node:path');
const { validateRecord, readTolerant, SLUG: SLUG_RE } = require('./schema');
const { renewWhileHeld } = require('../feature-registry-storage');

const OUTCOMES_DIR = path.join('.aioson', 'outcomes');
const REPORT_FILE = 'REPORT.md';

/** A file's text, or null when it cannot be read. */
function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function outcomesDir(targetDir) {
  return path.join(targetDir, OUTCOMES_DIR);
}

function recordPath(targetDir, slug) {
  if (!SLUG_RE.test(String(slug || ''))) throw new Error(`invalid slug: ${slug}`);
  return path.join(outcomesDir(targetDir), `${slug}.json`);
}

/** `mode` applies to the file from its creation; `dirMode` to folders it creates. */
function writeFileAtomic(file, content, { mode, dirMode } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true, ...(dirMode ? { mode: dirMode } : {}) });
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', ...(mode ? { mode } : {}) });
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw err;
  }
}

function touchSync(file) {
  const now = new Date();
  fs.utimesSync(file, now, now);
}

/**
 * Release of a held lock file. The holder renews its mtime while it holds it
 * (a send of many batches outlasts the stale threshold, and a contender then
 * sent the same batches again); a crashed holder stops renewing and its lock
 * ages out. The renewal is synchronous, so stopping it leaves none in flight.
 */
function heldLock(lock, staleMs) {
  const stopRenewing = renewWhileHeld(lock, staleMs, touchSync);
  return () => {
    stopRenewing();
    try { fs.unlinkSync(lock); } catch { /* already gone */ }
  };
}

/**
 * An exclusively created lock file. Returns a release function, or null while
 * another process holds it; a lock not renewed for `staleMs` belonged to a
 * crashed holder and is taken over. `onError` answers any other failure to create it.
 */
function claimLockFile(lock, staleMs, onError) {
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx'));
      return heldLock(lock, staleMs);
    } catch (error) {
      if (error.code !== 'EEXIST') return onError(error);
      let age;
      try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { continue; }
      if (age < staleMs) return null;
      try { fs.unlinkSync(lock); } catch { /* another process took it over */ }
    }
  }
  return null;
}

/**
 * What is on disk for `slug`:
 *   missing     no file
 *   ok          a record of this version
 *   newer       a record with keys this version does not know (a newer
 *               aioson wrote it); read with those keys dropped
 *   unreadable  a file that is not a record this version can read (a merge
 *               conflict, a truncated write, a newer schema)
 * → { state, record?, file }
 */
function readRecordState(targetDir, slug) {
  const file = recordPath(targetDir, slug);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    return error && error.code === 'ENOENT' ? { state: 'missing', file } : { state: 'unreadable', file };
  }
  let parsed;
  try { parsed = JSON.parse(text); } catch { return { state: 'unreadable', file }; }
  const read = readTolerant(parsed);
  if (!read) return { state: 'unreadable', file };
  return { state: read.newer ? 'newer' : 'ok', record: read.record, file };
}

/**
 * The record of `slug` (keys this version does not know dropped), or null
 * when it does not exist, is unreadable, or fails the schema.
 */
function readRecord(targetDir, slug) {
  try {
    return readRecordState(targetDir, slug).record || null;
  } catch {
    return null;
  }
}

/**
 * Writes `record` after validating it against the closed schema. A record
 * that fails validation is never written: the schema is the promise that the
 * file holds numbers and enumerations only. A file this version could not
 * fully read (unreadable, or written by a newer aioson) is never replaced:
 * it may hold the person's rating; it stays as it is and the caller says so.
 */
function writeRecord(targetDir, record) {
  const check = validateRecord(record);
  if (!check.ok) {
    const error = new Error(`outcome record refused: ${check.errors.join('; ')}`);
    error.code = 'OUTCOME_SCHEMA';
    error.errors = check.errors;
    throw error;
  }
  const file = recordPath(targetDir, record.feature);
  const existing = readRecordState(targetDir, record.feature);
  if (existing.state === 'unreadable' || existing.state === 'newer') {
    const rel = path.join(OUTCOMES_DIR, `${record.feature}.json`).replace(/\\/g, '/');
    const why = existing.state === 'newer'
      ? `${rel} was written by a newer aioson; it was left as it is (update aioson to record here)`
      : `${rel} could not be read (a merge conflict?); it was left as it is — fix or remove it, then run aioson outcome:record . --feature=${record.feature}`;
    const error = new Error(why);
    error.code = 'OUTCOME_KEPT';
    error.state = existing.state;
    throw error;
  }
  writeFileAtomic(file, `${JSON.stringify(record, null, 2)}\n`);
  return file;
}

/**
 * Every readable record of the project, oldest close first, and the files
 * that could not be read (left as they are; REPORT.md names them).
 */
function readRecordsDetailed(targetDir) {
  let entries;
  try { entries = fs.readdirSync(outcomesDir(targetDir), { withFileTypes: true }); } catch { return { records: [], unreadable: [] }; }
  const records = [];
  const unreadable = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const slug = entry.name.slice(0, -'.json'.length);
    if (!SLUG_RE.test(slug)) continue;
    let read;
    try { read = readRecordState(targetDir, slug); } catch { read = { state: 'unreadable' }; }
    if (read.record) records.push(read.record);
    else if (read.state === 'unreadable') unreadable.push(entry.name);
  }
  records.sort((a, b) => String(a.closed_at || '').localeCompare(String(b.closed_at || '')));
  return { records, unreadable: unreadable.sort() };
}

/** Every readable, schema-valid record of the project, oldest close first. */
function readRecords(targetDir) {
  return readRecordsDetailed(targetDir).records;
}

module.exports = {
  REPORT_FILE,
  outcomesDir,
  readRecord,
  readRecordState,
  writeRecord,
  readRecords,
  readRecordsDetailed,
  readText,
  writeFileAtomic,
  claimLockFile
};
