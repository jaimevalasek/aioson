'use strict';

// How many times QA has judged this feature, and what each verdict rested on.
//
// The correction budget (review-cycle) forgets everything when the owner
// releases one more round, so every round after a release opened as a first
// audit: a delivery went through twelve of them, and most failed on defects
// that were already there, one more found each time. This record survives the
// release. It tells the next QA what a re-review is for, names a criterion
// that keeps failing, and stops a round whose only findings are old and minor
// from buying another correction by itself.
//
// When the feature closes, the findings go with it to the archive: they are the
// only trace of what QA refused, since the report is rewritten at each round.
const path = require('node:path');
const { existsSync, readFileSync } = require('node:fs');
const fs = require('node:fs/promises');
const { readProjectFile, contentHash } = require('./plan-document');
const { extractSection, parseFirstMarkdownTable } = require('./feature-completeness-format');
const { packetRows, acIds } = require('./correction-packet');
const { validateFeatureSlug } = require('../verification/path-policy');
const { deliveryContent } = require('../harness/sibling-projects');

const MAX_ROUNDS = 40;
// `blocked` and an empty verdict judged nothing: a review after them is still the first.
const JUDGED = new Set(['fail', 'pass', 'accepted_with_followups', 'awaiting_validation']);

const ROUNDS_FILE = 'qa-rounds.json';

function isFeature(slug) {
  const valid = validateFeatureSlug(slug);
  return valid.ok && valid.feature_slug === slug;
}

function roundsPath(slug) {
  return isFeature(slug) ? path.join('.aioson', 'runtime', 'review-cycles', slug, ROUNDS_FILE) : null;
}

// Where a closed feature keeps them: its folder, which feature:archive moves.
function keptPath(root, slug) {
  const archived = path.join('.aioson', 'context', 'done', slug, 'dossier');
  return path.join(existsSync(path.join(root, archived)) ? archived : path.join('.aioson', 'context', 'features', slug), ROUNDS_FILE);
}

const NO_ROUNDS = { rounds: [], released: 0, sent: 0, granted: false };

function asRound(entry) {
  const list = value => (Array.isArray(value) ? value : []);
  return { ...entry, failed: list(entry.failed), findings: list(entry.findings) };
}

function roundsOf(stored) {
  return (Array.isArray(stored.rounds) ? stored.rounds : []).filter(entry => entry && typeof entry === 'object').map(asRound);
}

function roundsIn(file) {
  try { return roundsOf(JSON.parse(readFileSync(file, 'utf8'))); } catch { return []; }
}

/** Every round on record of a feature, open or closed, oldest first. */
function recordedRounds(root, slug) {
  if (!isFeature(slug)) return [];
  return [keptPath(root, slug), roundsPath(slug)].flatMap(relative => roundsIn(path.join(root, relative)));
}

async function readRounds(root, slug) {
  const relative = roundsPath(slug);
  if (!relative) return { ...NO_ROUNDS };
  try {
    const stored = JSON.parse(await fs.readFile(path.join(root, relative), 'utf8'));
    const rounds = roundsOf(stored);
    return { rounds, released: Number(stored.released) || 0, sent: Number(stored.sent) || 0, granted: stored.granted === true };
  } catch {
    return { ...NO_ROUNDS };
  }
}

async function writeRounds(root, slug, record) {
  const file = path.join(root, roundsPath(slug));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ version: 1, ...record }, null, 2) + '\n', 'utf8');
}

function tableOf(section) {
  const table = parseFirstMarkdownTable(section || '');
  return table && !table.malformed.length ? table : null;
}

function failedCriteria(report) {
  const table = tableOf(extractSection(report, ['CAP/AC evidence table', 'Capability acceptance evidence', 'Evidencias CAP/AC']));
  return (table?.rows || []).filter(row => /^fail(ed)?$/i.test(String(row[2] || '').replace(/[`*_]/g, '').trim())).flatMap(row => acIds(row[1]));
}

/** One entry per finding of the packet; what it does not say is null. */
function packetFindings(report) {
  return packetRows(report).map(({ acs, origin, minor, severity, missing }) => ({ acs, origin, minor, severity, missing }));
}

// A verdict rewritten over the same code is the same round: QA corrected its
// own report, nobody corrected the product. The report's text decides only
// where the code has no identity (no repository).
function isSameRound(last, report, tree) {
  if (!last) return false;
  return tree && last.tree ? last.tree === tree : last.report === report;
}

/** Files the verdict as a round, or revises the round it belongs to. */
async function recordRound(root, slug, verdict, { now = Date.now() } = {}) {
  const record = await readRounds(root, slug);
  if (!roundsPath(slug)) return record;
  const report = await readProjectFile(root, `.aioson/context/qa-report-${slug}.md`).catch(() => '');
  if (!report) return record;
  const hash = contentHash(report);
  const tree = deliveryContent(root, slug);
  const last = record.rounds.at(-1);
  const same = isSameRound(last, hash, tree);
  const findings = verdict === 'fail' ? packetFindings(report) : [];
  const entry = {
    round: same ? last.round : (last?.round || 0) + 1, at: new Date(now).toISOString(), verdict, report: hash, tree,
    failed: verdict === 'fail' ? [...new Set([...failedCriteria(report), ...findings.flatMap(item => item.acs)])].sort() : [],
    findings
  };
  if (['pass', 'accepted_with_followups'].includes(verdict)) record.granted = false;
  record.rounds = [...(same ? record.rounds.slice(0, -1) : record.rounds), entry].slice(-MAX_ROUNDS);
  await writeRounds(root, slug, record);
  return record;
}

/**
 * The owner paid for one more correction. Said about a round that stopped, it
 * stands until a correction uses it (`granted`): another chat may change a file
 * before QA completes again, and that round has another number. Said before the
 * next round is judged, it is only about the budget.
 */
async function releaseRound(root, slug) {
  const record = await readRounds(root, slug);
  const last = record.rounds.at(-1);
  if (last) await writeRounds(root, slug, { ...record, released: last.round, granted: last.round !== record.sent });
}

/** A correction starts on the round on record; the owner's word is spent on it. */
async function startCorrection(root, slug) {
  const record = await readRounds(root, slug);
  if (record.rounds.length) await writeRounds(root, slug, { ...record, granted: false, sent: record.rounds.at(-1).round });
}

/** How the correction of the round on record was split between copies, for whoever measures it later. */
async function recordLanes(root, slug, lanes) {
  const record = await readRounds(root, slug);
  const last = record.rounds.at(-1);
  if (last) await writeRounds(root, slug, { ...record, rounds: [...record.rounds.slice(0, -1), { ...last, lanes }] });
}

async function archiveFindings(root, slug) {
  const rounds = roundsIn(path.join(root, roundsPath(slug)));
  if (!rounds.some(entry => entry.findings.length)) return;
  const file = path.join(root, keptPath(root, slug));
  const kept = [...roundsIn(file), ...rounds].map(({ round, at, verdict, findings, lanes }) => ({ round, at, verdict, findings, ...(lanes ? { lanes } : {}) }));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ version: 1, rounds: kept }, null, 2) + '\n', 'utf8');
}

/**
 * The delivery closed: the next one under this slug starts from a first review,
 * and what QA found stays with the feature. A delivery QA never refused leaves
 * no file.
 */
async function closeRounds(root, slug) {
  if (!isFeature(slug)) return;
  try { await archiveFindings(root, slug); } finally { await fs.rm(path.join(root, roundsPath(slug)), { force: true }); }
}

function failStreak(rounds) {
  let start = rounds.length;
  while (start > 0 && rounds[start - 1].verdict === 'fail') start -= 1;
  return rounds.slice(start);
}

// Criteria that failed in this round and in the ones right before it.
function recurring(rounds) {
  const streak = failStreak(rounds);
  return (streak.at(-1)?.failed || []).map(ac => {
    let times = 0;
    for (let index = streak.length - 1; index >= 0 && streak[index].failed.includes(ac); index -= 1) times += 1;
    return { ac, times };
  }).filter(item => item.times > 1);
}

function originCounts(findings) {
  const count = origin => findings.filter(item => item.origin === origin).length;
  return { open: count('open'), regression: count('regression'), new: count('new'), unstated: count(null) };
}

// On a re-review the packet itself says every finding was already there and is
// minor. Stated by QA, so no guess is involved; a missing or unknown origin or
// severity never stops a round.
function onlyOldMinorFindings({ rounds, released, granted }) {
  const last = rounds.at(-1);
  if (granted || rounds.length < 2 || last.verdict !== 'fail' || last.round <= released || !last.findings.length) return false;
  return last.findings.every(item => item.origin === 'new' && item.minor === true);
}

function recurringLine(rounds) {
  const items = recurring(rounds);
  if (!items.length) return null;
  return `${items.map(item => `${item.ac} failed ${item.times} rounds in a row`).join('; ')}. One more example will not close it: `
    + 'DEV covers the whole class with a test that enumerates every case of the rule against its source of truth, and QA replays that sweep instead of new samples.';
}

const UNREADABLE = 'No finding could be read from the correction packet: write it as the table of .aioson/docs/qa/evidence-shape.md, one row per finding.';

/** What the round on record rested on, for whoever decides the next step. */
function describeLastRound({ rounds }) {
  const last = rounds.at(-1);
  if (!last) return [];
  const lines = [`QA round ${last.round} (${last.verdict}).`];
  if (last.verdict === 'fail' && !last.findings.length) lines.push(UNREADABLE);
  if (rounds.length > 1 && last.findings.length) {
    const count = originCounts(last.findings);
    lines.push(count.unstated === last.findings.length
      ? 'The correction packet does not say where each finding comes from: add an Origin column (open, regression or new).'
      : `Findings: ${count.open} still open, ${count.regression} caused by the last correction, ${count.new} already there before it.`);
  }
  return [...lines, recurringLine(rounds)].filter(Boolean);
}

/** Whether some round judged the delivery, so the next one has findings to replay. */
function isReReview({ rounds }) {
  return rounds.some(entry => JUDGED.has(entry.verdict));
}

/** The scope of the review about to start; empty on a first one. */
function reReviewLines({ rounds }) {
  if (!isReReview({ rounds })) return [];
  const last = rounds.at(-1);
  return [
    `Re-review: this is QA round ${last.round + 1}; round ${last.round} ended in ${last.verdict}${last.failed.length ? ` on ${last.failed.join(', ')}` : ''}.`,
    'Replay previous findings first, then affected regressions and the production path. Do not restart the audit.',
    'State the Origin of each finding (open, regression, new). A defect that was already there and is not Critical/High is recorded with aioson observe and does not fail the round.',
    last.verdict === 'fail' && !last.findings.length ? UNREADABLE : null,
    recurringLine(rounds)
  ].filter(Boolean);
}

module.exports = { readRounds, recordedRounds, recordRound, releaseRound, startCorrection, recordLanes, closeRounds, isReReview, onlyOldMinorFindings, describeLastRound, reReviewLines, recurringLine, packetFindings };
