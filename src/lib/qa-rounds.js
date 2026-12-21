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
const path = require('node:path');
const fs = require('node:fs/promises');
const { readProjectFile, contentHash } = require('./plan-document');
const { extractSection, parseFirstMarkdownTable, normalizeLabel } = require('./feature-completeness-format');
const { validateFeatureSlug } = require('../verification/path-policy');
const { deliveryContent } = require('../harness/sibling-projects');

const MAX_ROUNDS = 40;
const PACKET_HEADINGS = ['correction-packet', 'pacote-de-correcao'];
const COLUMNS = {
  ac: ['ac', 'ac-rule', 'ac-regra', 'criterion', 'criterio'],
  origin: ['origin', 'origem'],
  severity: ['severity', 'severidade', 'gravidade'],
  paths: ['suspected-paths', 'suspected-files', 'paths', 'files', 'caminhos-suspeitos', 'arquivos-suspeitos', 'caminhos', 'arquivos']
};
const ORIGINS = [
  ['open', /^(open|still-open|aberto|continua-aberto|persiste)/],
  ['regression', /^(regression|regressao|correction|correcao)/],
  ['new', /^(new|novo|nova|pre-existing|preexistente|pre-existente|ja-existia)/]
];
const SERIOUS = /^(critical|critica|critico|high|alta|alto)\b/;

function roundsPath(slug) {
  const valid = validateFeatureSlug(slug);
  if (!valid.ok || valid.feature_slug !== slug) return null;
  return path.join('.aioson', 'runtime', 'review-cycles', slug, 'qa-rounds.json');
}

async function readRounds(root, slug) {
  const relative = roundsPath(slug);
  if (!relative) return { rounds: [], released: 0 };
  try {
    const stored = JSON.parse(await fs.readFile(path.join(root, relative), 'utf8'));
    return { rounds: Array.isArray(stored.rounds) ? stored.rounds : [], released: Number(stored.released) || 0 };
  } catch {
    return { rounds: [], released: 0 };
  }
}

async function writeRounds(root, slug, record) {
  const file = path.join(root, roundsPath(slug));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ version: 1, ...record }, null, 2) + '\n', 'utf8');
}

function acIds(text) {
  return [...new Set(String(text || '').toUpperCase().match(/\bAC-[\w-]+/g) || [])];
}

function tableOf(section) {
  const table = parseFirstMarkdownTable(section || '');
  return table && !table.malformed.length ? table : null;
}

function failedCriteria(report) {
  const table = tableOf(extractSection(report, ['CAP/AC evidence table', 'Capability acceptance evidence', 'Evidencias CAP/AC']));
  return (table?.rows || []).filter(row => /^fail(ed)?$/i.test(String(row[2] || '').replace(/[`*_]/g, '').trim())).flatMap(row => acIds(row[1]));
}

// The first heading that names the packet: earlier rounds stay below it.
function packetSection(report) {
  const lines = String(report || '').split(/\r?\n/);
  const start = lines.findIndex(line => {
    const label = normalizeLabel((line.match(/^#{2,4}\s+(\S.*)$/) || [])[1]);
    return PACKET_HEADINGS.some(name => label.startsWith(name));
  });
  if (start === -1) return '';
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(line => /^#{1,4}\s+\S/.test(line));
  return (end === -1 ? rest : rest.slice(0, end)).join('\n');
}

function columnOf(headers, names) {
  return headers.findIndex(header => names.includes(header));
}

function originOf(cell) {
  const label = normalizeLabel(cell);
  return (ORIGINS.find(([, pattern]) => pattern.test(label)) || [null])[0];
}

// `src/a.ts:12, \`src/b.ts\`` → the files, without the line.
function pathsOf(cell) {
  return [...new Set(String(cell || '').replace(/`/g, ' ').split(/[\s,;]+/)
    .map(item => item.replace(/\\/g, '/').replace(/^\.\//, '').replace(/:\d+(?::\d+)?$/, ''))
    .filter(item => /[./]/.test(item) && !/^https?:/.test(item)))];
}

/** Every row of the packet, with its cells by heading and the files it suspects. */
function packetRows(report) {
  const table = tableOf(packetSection(report));
  if (!table) return [];
  const headers = table.headers.map(normalizeLabel);
  const at = Object.fromEntries(Object.entries(COLUMNS).map(([key, names]) => [key, columnOf(headers, names)]));
  return table.rows.map((row, index) => ({
    index: index + 1,
    cells: Object.fromEntries(table.headers.map((header, column) => [header, row[column]])),
    acs: at.ac === -1 ? acIds(row.join(' ')) : acIds(row[at.ac]),
    origin: at.origin === -1 ? null : originOf(row[at.origin]),
    serious: at.severity !== -1 && SERIOUS.test(normalizeLabel(row[at.severity])),
    paths: at.paths === -1 ? [] : pathsOf(row[at.paths])
  }));
}

/** One entry per finding of the packet; `origin` is null where it says none. */
function packetFindings(report) {
  return packetRows(report).map(({ acs, origin, serious }) => ({ acs, origin, serious }));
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
  record.rounds = [...(same ? record.rounds.slice(0, -1) : record.rounds), entry].slice(-MAX_ROUNDS);
  await writeRounds(root, slug, record);
  return record;
}

/** The owner paid for one more correction: the round on record may go to DEV. */
async function releaseRound(root, slug) {
  const record = await readRounds(root, slug);
  if (!record.rounds.length) return;
  await writeRounds(root, slug, { ...record, released: record.rounds.at(-1).round });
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

// On a re-review the packet's own table says every finding was already there
// and none is serious. Stated by QA, so no guess is involved; a missing or
// unknown origin never stops a round.
function onlyOldMinorFindings({ rounds, released }) {
  const last = rounds.at(-1);
  if (rounds.length < 2 || last.verdict !== 'fail' || last.round <= released || !last.findings.length) return false;
  return last.findings.every(item => item.origin === 'new' && !item.serious);
}

function recurringLine(rounds) {
  const items = recurring(rounds);
  if (!items.length) return null;
  return `${items.map(item => `${item.ac} failed ${item.times} rounds in a row`).join('; ')}. One more example will not close it: `
    + 'DEV covers the whole class with a test that enumerates every case of the rule against its source of truth, and QA replays that sweep instead of new samples.';
}

/** What the round on record rested on, for whoever decides the next step. */
function describeLastRound({ rounds }) {
  const last = rounds.at(-1);
  if (!last) return [];
  const lines = [`QA round ${last.round} (${last.verdict}).`];
  if (rounds.length > 1 && last.findings.length) {
    const count = originCounts(last.findings);
    lines.push(count.unstated === last.findings.length
      ? 'The correction packet does not say where each finding comes from: add an Origin column (open, regression or new).'
      : `Findings: ${count.open} still open, ${count.regression} caused by the last correction, ${count.new} already there before it.`);
  }
  return [...lines, recurringLine(rounds)].filter(Boolean);
}

/** The scope of the review about to start; empty on a first one. */
function reReviewLines({ rounds }) {
  const last = rounds.at(-1);
  if (!last) return [];
  return [
    `Re-review: this is QA round ${last.round + 1}; round ${last.round} ended in ${last.verdict}${last.failed.length ? ` on ${last.failed.join(', ')}` : ''}.`,
    'Replay previous findings first, then affected regressions and the production path. Do not restart the audit.',
    'State the Origin of each finding (open, regression, new). A defect that was already there and is not Critical/High is recorded with aioson observe and does not fail the round.',
    recurringLine(rounds)
  ].filter(Boolean);
}

module.exports = { readRounds, recordRound, releaseRound, onlyOldMinorFindings, describeLastRound, reReviewLines, recurringLine, packetFindings, packetRows };
