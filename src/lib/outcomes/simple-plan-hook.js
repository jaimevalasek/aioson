'use strict';

/**
 * A Simple Plan has no close command: @dev sets `status: done` in the plan's
 * frontmatter and ends its session with `agent:done`. That call is the close
 * of a simple plan for the outcome records: every finished plan without a
 * record gets one (kind simple-plan, verdict DONE), and the review screen may
 * open for the most recent of them (feedback.js decides; once a day at most).
 */

const fs = require('node:fs');
const path = require('node:path');
const { readRecordState } = require('./ledger');
const { SLUG } = require('./schema');
const { captureAtClose, finishAtClose } = require('./close-hook');

const DAY_MS = 24 * 60 * 60 * 1000;
// Only a plan finished in this window is a delivery that just closed; older
// finished plans (an update into a project with history) are never recorded
// or asked about late.
const RECENT_MS = 2 * DAY_MS;

const FINISH_FIELDS = ['completed_at', 'done_at', 'closed_at', 'updated_at', 'updated'];
// The statuses the previous scan saw, per plan: a plan that was open then
// and is done now just finished, whatever date it states.
const SNAPSHOT_FILE = path.join('.aioson', 'runtime', 'outcomes-simple-plans.json');

function unquote(value) {
  return String(value || '').trim().replace(/^["']|["']$/g, '');
}

/**
 * The plan's fields as the archiver (simple-plan-archive.js) reads them: the
 * YAML frontmatter, or — in older plans written without one — the
 * `key: value` lines (also `- **key:** value`) between the title and the
 * first section. Reading only the `---` block made a legacy plan fall back to
 * the file time, which a checkout rewrites.
 */
function planFields(text) {
  const { planFields: readAsArchiver } = require('../simple-plan-archive');
  try { return readAsArchiver(String(text)) || {}; } catch { return {}; }
}

function dateOf(value) {
  const m = /^(\d{4}-\d{2}-\d{2})(?:[T ][\d:.]+Z?)?/.exec(unquote(value));
  if (!m) return NaN;
  return Date.parse(m[0].length === 10 ? `${m[0]}T23:59:59Z` : m[0]);
}

/**
 * When the plan says it finished: its own date fields first (a clone, a
 * checkout or a branch switch rewrites every file's time), the file time
 * only for a plan that records none.
 */
function finishedAt(file, meta) {
  for (const field of FINISH_FIELDS) {
    const at = dateOf(meta[field]);
    if (Number.isFinite(at)) return at;
  }
  try { return fs.statSync(file).mtimeMs; } catch { return null; }
}

function readSnapshot(targetDir) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(targetDir, SNAPSHOT_FILE), 'utf8'));
    return data && typeof data.plans === 'object' && !Array.isArray(data.plans) ? data.plans : null;
  } catch {
    return null;
  }
}

/** slug → status of every plan in simple-plans/ (open ones too), read as the archiver reads. */
function planStatuses(ctxDir) {
  const dir = path.join(ctxDir, 'simple-plans');
  const out = {};
  let names;
  try { names = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.md')).map((e) => e.name); } catch { return out; }
  for (const name of names) {
    const slug = name.slice(0, -3);
    if (!SLUG.test(slug)) continue;
    let text;
    try { text = fs.readFileSync(path.join(dir, name), 'utf8'); } catch { continue; }
    const meta = planFields(text);
    out[slug] = { status: unquote(meta.status).toLowerCase(), meta, file: path.join(dir, name) };
  }
  return out;
}

/**
 * A finished plan just closed when (1) the previous scan saw it open — the
 * status changed to done since then, whatever date it states — or (2)
 * without that, the date it states (the file time only when it states none)
 * falls in the recent window.
 */
function justFinished(plan, previous, now) {
  const before = previous ? previous[plan.slug] : undefined;
  if (typeof before === 'string' && before && !/^done\b/i.test(before)) return true;
  // Done at the last scan too, or never seen: only its own recent date says it is new.
  const at = finishedAt(plan.file, plan.meta);
  return at !== null && now - at <= RECENT_MS;
}

async function finishedPlansWithoutRecord(targetDir, now = Date.now(), statuses = null) {
  const { listFinishedSimplePlans, GRACE_DAYS } = require('../simple-plan-archive');
  const ctxDir = path.join(targetDir, '.aioson', 'context');
  const current = statuses || planStatuses(ctxDir);
  const previous = readSnapshot(targetDir);
  // The archive waits GRACE_DAYS before moving a plan; the record must not:
  // asking the list as of GRACE_DAYS from now returns every finished plan.
  const finished = await listFinishedSimplePlans(ctxDir, { now: now + (GRACE_DAYS + 1) * DAY_MS });
  return finished
    .filter((p) => SLUG.test(p.slug) && /^done\b/i.test(p.status) && current[p.slug])
    .filter((p) => justFinished({ slug: p.slug, ...current[p.slug] }, previous, now))
    .map((p) => p.slug)
    // A record this version cannot read is still a record: never re-recorded
    // over (ledger.writeRecord refuses it, REPORT.md names it).
    .filter((slug) => readRecordState(targetDir, slug).state === 'missing');
}

function writeSnapshot(targetDir, statuses, now) {
  try {
    const { writeFileAtomic } = require('./ledger');
    const plans = Object.fromEntries(Object.entries(statuses).map(([slug, p]) => [slug, p.status]));
    writeFileAtomic(path.join(targetDir, SNAPSHOT_FILE), `${JSON.stringify({ schema: 1, scanned_at: new Date(now).toISOString(), plans }, null, 2)}\n`);
  } catch { /* the snapshot sharpens the next scan; it never fails this one */ }
}

/** → { recorded: string[], feedback, lines: string[] }; never throws. */
async function closeFinishedSimplePlans(targetDir, { options = {}, now = Date.now() } = {}) {
  const lines = [];
  const recorded = [];
  try {
    const statuses = planStatuses(path.join(targetDir, '.aioson', 'context'));
    const due = await finishedPlansWithoutRecord(targetDir, now, statuses);
    writeSnapshot(targetDir, statuses, now);
    for (const slug of due) {
      const capture = await captureAtClose({ targetDir, slug, kind: 'simple-plan', verdict: 'DONE' });
      lines.push(capture.line);
      if (capture.ok) recorded.push(slug);
    }
    if (recorded.length === 0) return { recorded, feedback: null, lines };
    const feedback = await finishAtClose({ targetDir, slug: recorded[recorded.length - 1], accepted: true, options });
    if (feedback.insight) lines.push(feedback.insight);
    if (feedback.line) lines.push(feedback.line);
    return { recorded, feedback: { invited: feedback.invited, reason: feedback.reason }, lines };
  } catch (error) {
    lines.push(`outcome: simple-plan record skipped (${(error && error.message) || error})`);
    return { recorded, feedback: null, lines };
  }
}

module.exports = { closeFinishedSimplePlans };
