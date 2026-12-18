'use strict';

/**
 * What a security review is measured against, kept by the engine beside the
 * authored findings (`security-ledger-{slug}.json`). Two records no reviewer
 * keeps reliably by hand:
 *
 * - listings — the entries of the application as a command of the project
 *   itself prints them (its own route listing, `git ls-files` over the jobs
 *   folder, `git grep` over the schedule). The coverage gate proves categories
 *   and declared surfaces; nothing said which routes, jobs or commands the
 *   review never opened. Each captured line gets a stable id, the artifact
 *   answers each id in `entry_points[]` (reviewed under a coverage row, or not,
 *   with the reason), and the difference is computed here, never by reading.
 * - decisions — the content of the files a finding names, hashed when it was
 *   judged `accepted_risk` or `false_positive`. A later review used to carry
 *   that judgment as settled after the code it was about had changed.
 *
 * Both are advisory: they name what to look at and never block a handoff. A
 * stored listing command is a record of what ran; nothing here runs it again.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { redactSecrets } = require('../qa-secret-patterns');

const LEDGER_VERSION = 1;
const KIND_PATTERN = /^[a-z][a-z0-9-]{0,30}$/;
const MAX_ENTRIES = 2000;
const MAX_LINE = 400;
const LISTING_TIMEOUT_MS = 120000;
const MAX_HASHED_BYTES = 20 * 1024 * 1024;
const DECIDED = new Set(['accepted_risk', 'false_positive', 'accepted']);
const DISPOSITIONS = ['reviewed', 'not_applicable', 'not_tested'];
const SAMPLE = 4;
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, 'g');
// A line that only draws a table: borders, rules, separators.
const RULE_LINE = /^[\s\-+=|_:.·─━═│┃║┌┐└┘├┤┬┴┼╔╗╚╝╠╣╦╩╬]+$/u;

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const list = (value) => (Array.isArray(value) ? value : []);
const plain = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
const sha = (algorithm, value) => crypto.createHash(algorithm).update(value).digest('hex');

// A path-like reference names a file the reviewer can open; anything else may
// be an artifact id (`CAP-01`, a finding id) or a route (`GET /api/orders`),
// which the contract also allows.
function pathLike(value) {
  const raw = text(typeof value === 'string' ? value : value && (value.path || value.value));
  if (!raw || /[*?<>{}]/.test(raw) || /^[a-z]+:\/\//i.test(raw) || /^[A-Z]{3,7} \//.test(raw)) return null;
  const clean = raw.replace(/#L?\d+(?:-L?\d+)?$/i, '').replace(/:\d+(?::\d+)?(?:-\d+)?$/, '');
  if (!/[\\/]/.test(clean) && !/\.[a-z0-9]{1,8}$/i.test(clean)) return null;
  return clean;
}

function sample(items) {
  const head = items.slice(0, SAMPLE).join('; ');
  return items.length > SAMPLE ? `${head} (+${items.length - SAMPLE} more)` : head;
}

/** The ledger of a findings artifact sits beside it, so an archived review keeps its own. */
function ledgerFileFor(findingsFile) {
  return path.join(path.dirname(findingsFile), path.basename(findingsFile).replace(/^security-findings-/, 'security-ledger-'));
}

function readLedger(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { version: LEDGER_VERSION, listings: plain(plain(data).listings), decisions: plain(plain(data).decisions) };
  } catch {
    // Absent or unreadable: the engine owns this file and starts it again.
    return { version: LEDGER_VERSION, listings: {}, decisions: {} };
  }
}

function writeLedger(file, ledger) {
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(temp, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');
  fs.renameSync(temp, file);
}

// ─── Listings: the denominator ───────────────────────────────────────────────

function runListing(command, cwd) {
  const result = spawnSync(command, {
    cwd, shell: true, encoding: 'utf8', timeout: LISTING_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  });
  if (result.error) return { ok: false, detail: result.error.message };
  if (result.status !== 0) return { ok: false, detail: `exit ${result.status}: ${text(result.stderr).split(/\r?\n/).pop().slice(0, 200)}` };
  return { ok: true, output: result.stdout };
}

function jsonItems(output) {
  const trimmed = output.trim();
  if (!trimmed.startsWith('[')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))) : null;
  } catch {
    return null;
  }
}

/**
 * One entry per line of the listing, or per element when the command printed a
 * JSON array. Column padding is collapsed so a longer neighbour that widens the
 * table does not rename every other entry.
 */
function listingLines(output) {
  const clean = String(output || '').replace(ANSI, '');
  const seen = new Set();
  for (const item of jsonItems(clean) || clean.split(/\r?\n/)) {
    const line = String(item).replace(/\s+/g, ' ').trim();
    if (line && !RULE_LINE.test(line)) seen.add(line);
  }
  return [...seen];
}

const entryId = (kind, line) => `${kind}:${sha('sha1', line).slice(0, 10)}`;

function refusedListing(kind, command, lines) {
  if (!KIND_PATTERN.test(String(kind || ''))) return { ok: false, reason: 'invalid_kind' };
  if (!text(command)) return { ok: false, reason: 'command_required' };
  if (lines && !lines.length) return { ok: false, reason: 'listing_empty' };
  if (lines && lines.length > MAX_ENTRIES) return { ok: false, reason: 'listing_too_large', count: lines.length, max: MAX_ENTRIES };
  return null;
}

/**
 * Runs the project's own listing command and stores what it printed as the
 * entries of `kind`. Returns which ids are new since the previous capture and
 * which are gone, so a second review starts from the difference. The ledger
 * travels with the branch, so a secret the listing or its command carries is
 * blanked before it is stored; the id still comes from the line as printed.
 */
function captureListing({ file, targetDir, kind, command, run = runListing, now = () => new Date() }) {
  const invalid = refusedListing(kind, command, null);
  if (invalid) return invalid;
  const ran = run(text(command), targetDir);
  if (!ran.ok) return { ok: false, reason: 'listing_failed', detail: ran.detail };
  const lines = listingLines(ran.output);
  const refused = refusedListing(kind, command, lines);
  if (refused) return refused;
  const entries = lines.map((line) => ({ id: entryId(kind, line), line: redactSecrets(line).slice(0, MAX_LINE) }));
  const ledger = readLedger(file);
  const before = new Set(list(plain(ledger.listings[kind]).entries).map((entry) => entry.id));
  const after = new Set(entries.map((entry) => entry.id));
  ledger.listings[kind] = { command: redactSecrets(text(command)), captured_at: now().toISOString(), entries };
  writeLedger(file, ledger);
  return {
    ok: true, kind, count: entries.length, entries, first: before.size === 0,
    added: entries.filter((entry) => !before.has(entry.id)).map((entry) => entry.id),
    removed: [...before].filter((id) => !after.has(id))
  };
}

function listedEntries(ledger) {
  const listed = new Map();
  for (const [kind, listing] of Object.entries(ledger.listings)) {
    for (const entry of list(plain(listing).entries)) if (text(entry && entry.id)) listed.set(entry.id, { id: entry.id, kind, line: text(entry.line) });
  }
  return listed;
}

function coverageIds(data) {
  const rows = data.coverage === undefined ? data.coverage_matrix : data.coverage;
  return new Set(list(rows).map((row) => text(row && (row.control_id || row.id || row.requirement_id)).toUpperCase()).filter(Boolean));
}

/** What is wrong with one `entry_points[]` row on its own, or null. */
function dispositionProblem(row, covered) {
  const status = text(row.status);
  if (!DISPOSITIONS.includes(status)) return `status outside ${DISPOSITIONS.join('|')}`;
  if (status === 'reviewed' && !list(row.coverage).some((id) => covered.has(text(id).toUpperCase()))) return 'reviewed under no coverage row that exists (`coverage: ["<control_id>"]`)';
  if (status !== 'reviewed' && !text(row.reason)) return `${status} with no \`reason\``;
  if (text(row.unlisted) && !text(row.reason)) return 'names an entry no listing shows and does not say why the listing misses it (`reason`)';
  return null;
}

function rowEntryIds(row) {
  return [...list(row.entries), row.entry].map(text).filter(Boolean);
}

/** One `entry_points[]` row: the ids it answers, or what makes it prove nothing. */
function readDisposition(row, index, covered) {
  const where = `entry_points[${index}]`;
  if (!row || typeof row !== 'object' || Array.isArray(row)) return { problem: `${where} is not an object` };
  const problem = dispositionProblem(row, covered);
  if (problem) return { problem: `${where} ${problem}` };
  const ids = rowEntryIds(row);
  const unlisted = Boolean(text(row.unlisted));
  if (!ids.length && !unlisted) return { problem: `${where} names no entry (\`entries\` or \`unlisted\`)` };
  return { ids, unlisted, status: text(row.status) };
}

/**
 * The listed entries against the answers of the artifact. `unanswered` is the
 * part of the denominator the review never accounted for; `stale` are answers
 * to an id no current listing has (the entry changed or is gone).
 */
function reconcileEntries(ledger, data) {
  const listed = listedEntries(ledger);
  const covered = coverageIds(data);
  const rows = list(data.entry_points).map((row, index) => readDisposition(row, index, covered));
  const valid = rows.filter((row) => !row.problem);
  const answered = new Map();
  const stale = new Set();
  for (const row of valid) {
    for (const id of row.ids) {
      if (listed.has(id)) answered.set(id, row.status);
      else stale.add(id);
    }
  }
  const count = (status) => [...answered.values()].filter((value) => value === status).length;
  return {
    listed: listed.size,
    kinds: Object.fromEntries(Object.entries(ledger.listings).map(([kind, listing]) => [kind, list(plain(listing).entries).length])),
    reviewed: count('reviewed'), not_applicable: count('not_applicable'), not_tested: count('not_tested'),
    unlisted: valid.filter((row) => row.unlisted).length,
    unanswered: [...listed.values()].filter((entry) => !answered.has(entry.id)),
    stale: [...stale],
    problems: rows.filter((row) => row.problem).map((row) => row.problem)
  };
}

function entryWarnings(entries, slug, contract) {
  const warnings = [];
  // Asked only of the review that claims the whole application: a focused one
  // names its own entries in its scope.
  if (!entries.listed && contract.target_mode === 'app_target' && contract.review_depth === 'comprehensive') {
    warnings.push(`no entry listing was captured: coverage is proven per category, and nothing shows which routes, jobs or commands the review never opened — capture one per kind with \`aioson pentester:ledger . --feature=${slug} --kind=routes --command="<the project's own listing command>"\``);
  }
  if (entries.unanswered.length) {
    warnings.push(`${entries.unanswered.length} of ${entries.listed} listed entr${entries.listed === 1 ? 'y' : 'ies'} carry no answer in \`entry_points[]\` — review each or write why not: ${sample(entries.unanswered.map((entry) => `${entry.id} ${entry.line.slice(0, 80)}`))} (all of them: \`aioson pentester:ledger . --feature=${slug} --json\`)`);
  }
  if (entries.stale.length) {
    warnings.push(`${entries.stale.length} id(s) in \`entry_points[]\` are in no current listing (the entry changed or is gone) — answer the current ids: ${sample(entries.stale)}`);
  }
  if (entries.problems.length) warnings.push(`${entries.problems.length} \`entry_points[]\` row(s) prove nothing: ${sample(entries.problems)}`);
  return warnings;
}

// ─── Decisions: the code a judgment was made on ──────────────────────────────

function contentHash(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_HASHED_BYTES) return null;
    // Line endings are a checkout setting, not a change to the code.
    return sha('sha256', fs.readFileSync(file).toString('latin1').replace(/\r\n/g, '\n'));
  } catch {
    return null;
  }
}

/** `{ <workspace path>: <content hash> }` for the files a finding names; other references are not hashable. */
function artifactHashes(targetDir, finding) {
  const hashes = {};
  for (const entry of list(finding.affected_artifacts)) {
    const rel = pathLike(entry);
    if (!rel || path.isAbsolute(rel)) continue;
    const file = path.resolve(targetDir, rel);
    if (path.relative(targetDir, file).startsWith('..')) continue;
    const hash = contentHash(file);
    if (hash) hashes[rel.replace(/\\/g, '/')] = hash;
  }
  return hashes;
}

const findingId = (finding) => text(finding && (finding.id || finding.finding_id));
const samePaths = (a, b) => JSON.stringify(Object.keys(a).sort()) === JSON.stringify(Object.keys(b).sort());

function changedPaths(recorded, current) {
  return [...new Set([...Object.keys(recorded), ...Object.keys(current)])].filter((file) => recorded[file] !== current[file]).sort();
}

/**
 * The record of a decided finding: its own id, or — when a rewrite of the
 * artifact renumbered it — the record nobody else claims with the same
 * surface over the same files.
 */
function recordFor(decisions, finding, id, current, claimed) {
  if (decisions[id]) return id;
  return Object.keys(decisions).find((key) => !claimed.has(key)
    && decisions[key].surface === text(finding.surface)
    && samePaths(plain(decisions[key].artifacts), current)) || null;
}

/** One decided finding against the record of its decision: carried, recorded now, or to revalidate. */
function judgeDecision(previous, current, finding, { revalidated, stamp }) {
  const differs = previous ? changedPaths(plain(previous.artifacts), current) : [];
  if (previous && !differs.length) return { state: 'carried', record: previous };
  if (previous && !revalidated.includes(findingId(finding))) return { state: 'revalidate', record: previous, changed: differs };
  return { state: 'recorded', record: { status: text(finding.status), surface: text(finding.surface), artifacts: current, recorded_at: stamp } };
}

/**
 * Compares every decided finding with the record of its decision, and records
 * the decisions seen for the first time. `revalidated` re-records the named
 * findings on the current code: the answer to a flag, given after re-probing.
 * A decision that is no longer one (reopened, removed) loses its record.
 */
function reviewDecisions({ targetDir, findings, ledger, now = () => new Date(), revalidated = [] }) {
  const decided = list(findings).filter((finding) => finding && DECIDED.has(text(finding.status)) && findingId(finding));
  const claimed = new Set(decided.map(findingId).filter((id) => ledger.decisions[id]));
  const options = { revalidated, stamp: now().toISOString() };
  const next = {};
  const result = { carried: [], recorded: [], revalidate: [], unbound: [] };
  for (const finding of decided) {
    const id = findingId(finding);
    const current = artifactHashes(targetDir, finding);
    const key = Object.keys(current).length ? recordFor(ledger.decisions, finding, id, current, claimed) : null;
    if (key) claimed.add(key);
    const verdict = Object.keys(current).length ? judgeDecision(key ? plain(ledger.decisions[key]) : null, current, finding, options) : { state: 'unbound' };
    if (verdict.record) next[id] = verdict.record;
    result[verdict.state].push(verdict.state === 'revalidate' ? { id, status: text(finding.status), changed: verdict.changed, recorded_at: verdict.record.recorded_at || null } : id);
  }
  result.changed = JSON.stringify(next) !== JSON.stringify(ledger.decisions);
  ledger.decisions = next;
  return result;
}

function decisionWarnings(decisions, slug) {
  if (!decisions.revalidate.length) return [];
  const named = decisions.revalidate.map((item) => `${item.id} (${item.status}; ${item.changed.slice(0, 3).join(', ')})`);
  return [`${decisions.revalidate.length} decision(s) were made on code that changed since: ${sample(named)} — probe each again, then keep it (\`aioson pentester:ledger . --feature=${slug} --revalidated=<id>\`) or reopen the finding`];
}

/**
 * One reading of a findings file against its ledger: the entry denominator and
 * the decisions. Writes the ledger only when a decision was recorded, renamed
 * or dropped, and never beside an archived artifact.
 */
function reviewLedger({ targetDir, file, data, now, revalidated, write = true }) {
  const ledgerFile = ledgerFileFor(file);
  const ledger = readLedger(ledgerFile);
  const slug = path.basename(file).replace(/^security-findings-/, '').replace(/\.json$/i, '');
  const decisions = reviewDecisions({ targetDir, findings: data.findings, ledger, now, revalidated });
  const archived = path.dirname(file).split(/[\\/]/).includes('done');
  if (decisions.changed && write && !archived) writeLedger(ledgerFile, ledger);
  const entries = reconcileEntries(ledger, data);
  return { slug, entries, decisions, warnings: [...entryWarnings(entries, slug, plain(data.review_contract)), ...decisionWarnings(decisions, slug)] };
}

/** The advisory lines of a findings file against its ledger, for a gate that only reads; never throws. */
function ledgerWarnings(targetDir, file) {
  try {
    return reviewLedger({ targetDir, file, data: plain(JSON.parse(fs.readFileSync(file, 'utf8'))), write: false }).warnings;
  } catch {
    return [];
  }
}

module.exports = {
  MAX_ENTRIES,
  pathLike,
  ledgerWarnings,
  ledgerFileFor,
  readLedger,
  listingLines,
  captureListing,
  reconcileEntries,
  reviewLedger
};
