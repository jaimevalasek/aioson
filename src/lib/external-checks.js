'use strict';

// Checks that need a person or an external environment stay open until the
// independent reviewer gives each one an observed result. Never edit the PRD.
const { readProjectFile, contentHash } = require('./plan-document');
const { extractSection, parseFirstMarkdownTable, normalizeLabel } = require('./feature-completeness-format');
const { parseFrontmatterText: parseFrontmatter } = require('./frontmatter');
const { SAFE_SLUG } = require('./feature-registry');

const WAITING = 'awaiting_validation';
function folder(slug) {
  if (!SAFE_SLUG.test(slug)) throw new Error('Invalid feature slug');
  return '.aioson/context/features/' + slug;
}

async function optionalJson(root, file, fallback) {
  let text;
  try { text = await readProjectFile(root, file); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
  try { return JSON.parse(text); }
  catch (error) { throw new Error('Unreadable ' + file + ': ' + error.message, { cause: error }); }
}

function table(text, heading) {
  const aliases = {
    'Acceptance Criteria': ['Criterios de Aceite'],
    'CAP/AC evidence table': ['Capability acceptance evidence', 'Evidencias CAP/AC']
  };
  const section = extractSection(text, [heading, ...(aliases[heading] || [])]);
  if (section === null) return [];
  const parsed = parseFirstMarkdownTable(section);
  if (!parsed || parsed.malformed.length) throw new Error('Invalid table: ' + heading);
  return parsed.rows;
}

// Only the canonical heading: "External checks and integrations" is another section.
const EXTERNAL_HEADINGS = ['External checks', 'Verificacoes externas'].map(normalizeLabel);
const CHECK_HEADERS = new Set(['check', 'checks', 'id', 'check-id', 'verificacao', 'verificacoes']);
const NO_CHECK = /^(n-?a|none|nenhuma?|nada)?$/;

function externalSection(text) {
  const lines = String(text || '').split(/\r?\n/);
  const level = line => (line.match(/^(#{1,6})\s+\S/)?.[1] || '').length;
  const start = lines.findIndex(line => level(line) && EXTERNAL_HEADINGS.includes(normalizeLabel(line.replace(/^#+\s+/, ''))));
  if (start === -1) return null;
  const end = lines.findIndex((line, index) => index > start && level(line) && level(line) <= level(lines[start]));
  return lines.slice(start + 1, end === -1 ? lines.length : end).join('\n');
}

function checkTable(parsed) {
  return parsed.headers.length >= 4 && (parsed.normalizedHeaders[1] === 'ac' || CHECK_HEADERS.has(parsed.normalizedHeaders[0]));
}

// With nothing recorded, prose, an empty table, a placeholder row or a table
// of something else under the heading never blocks. A malformed table blocks
// only while recorded checks still need its evidence; then any header wording
// is read by position, as QA may translate it.
function externalRows(qa, queued) {
  const section = externalSection(qa);
  const parsed = section === null ? null : parseFirstMarkdownTable(section);
  if (!parsed || (!queued.length && !checkTable(parsed))) return [];
  if (parsed.malformed.length && queued.length) throw new Error('Invalid table: External checks');
  const ids = new Set(queued.map(check => check.id));
  const placeholder = row => !ids.has(row[0]) && NO_CHECK.test(normalizeLabel(row[0])) && !['PENDING', 'FAIL'].includes(row[2]);
  return parsed.rows.filter(row => !placeholder(row));
}

function concrete(value) {
  return typeof value === 'string' && value.trim().length >= 10 && !/\b(TODO|TBD)\b/i.test(value);
}

function criteria(prd) {
  return new Set(table(prd, 'Acceptance Criteria').flatMap(row => row[0].toUpperCase().match(/\bAC-[\w-]+/g) || []));
}

function inputCheck(entry, declared, phase) {
  const { id, ac, reason, steps, expected } = entry || {};
  if (typeof id !== 'string' || !SAFE_SLUG.test(id) || !declared.has(String(ac).toUpperCase())
    || ![reason, steps, expected].every(concrete)) throw new Error('Supply id, declared ac, reason, steps and expected for each external check');
  return { id, ac: ac.toUpperCase(), reason, steps, expected, phase };
}

const CONTENT = ['ac', 'reason', 'steps', 'expected'];

// The same content is idempotent whatever phase sends it again. A corrected
// entry replaces the old one and keeps it in `history`, until the check was
// handed to the customer: then the report already promised that text.
function mergeEntry(checks, check, handedOff) {
  const index = checks.findIndex(item => item.id === check.id);
  const { history = [], ...prior } = index === -1 ? {} : checks[index];
  if (index !== -1 && CONTENT.every(key => prior[key] === check[key])) return;
  if (handedOff.has(check.id)) throw new Error('External check ' + check.id + ' was already handed off for validation; record the corrected check under a new id');
  if (index === -1) checks.push(check);
  else checks[index] = { ...check, history: [...history, prior] };
}

// Called under the workflow lock. A retry may add checks, repeat or correct
// the same entries, but never discard another phase's checks.
async function mergeChecks(root, slug, input, phase) {
  const file = folder(slug) + '/external-checks.json';
  const entries = JSON.parse(await readProjectFile(root, input));
  if (!Array.isArray(entries) || !entries.length) throw new Error('Supply an array of external checks');
  const declared = criteria(await readProjectFile(root, '.aioson/context/prd-' + slug + '.md'));
  const checks = await optionalJson(root, file, []);
  const validation = await optionalJson(root, folder(slug) + '/validation.json', {});
  const handedOff = new Set((validation.pending || []).map(item => item.id));
  const seen = new Set();
  for (const entry of entries) {
    const check = inputCheck(entry, declared, phase);
    if (seen.has(check.id)) throw new Error('Duplicate external check in one input: ' + check.id);
    seen.add(check.id);
    mergeEntry(checks, check, handedOff);
  }
  return { file, checks };
}

function findingText(finding) {
  return finding.text || finding.summary || finding.message || finding.description;
}

function routedKey(unit, text) {
  return JSON.stringify([unit, String(text).slice(0, 600)]);
}

const ENVIRONMENT_KINDS = ['verification_not_run', 'manual_verification_deferred'];

function stageFindings(unit, stage, routed) {
  return (stage?.findings || [])
    .filter(finding => ENVIRONMENT_KINDS.includes(finding?.kind) && findingText(finding) && !routed.has(routedKey(unit, findingText(finding))))
    .map(finding => ({ unit, check: 'verification_deferred', message: String(findingText(finding)).slice(0, 600) }));
}

// PASS unit reports may carry unexecuted checks only inside the stage.
// A stage that sent its unrunnable checks to integration (`deferred_verification`)
// handed them over there; they are not owner checks.
function stageChecks(units, routed) {
  const stages = Object.entries(units || {}).flatMap(([unit, record]) => [[unit, record?.dev], [unit, record?.qa]]);
  for (const [unit, stage] of stages) {
    for (const item of stage?.deferred_verification || []) routed.add(routedKey(unit, findingText(item || {})));
  }
  return stages.flatMap(([unit, stage]) => stageFindings(unit, stage, routed));
}

// The runner routes a check this environment could not run `to: integration`:
// that stage owns it and its PASS requires the executable checks to run. It
// never asked final QA to account for it, so it is not an owner check — also
// for runs recorded before external checks existed.
function ownerFindings(state) {
  const findings = (Array.isArray(state.findings) ? state.findings : []).filter(Boolean);
  const routed = new Set(findings.filter(finding => finding.to === 'integration').map(finding => routedKey(finding.unit, finding.message)));
  return [...findings.filter(finding => finding.to !== 'integration'), ...stageChecks(state.units, routed)];
}

function executionChecks(state) {
  const items = [];
  for (const finding of ownerFindings(state || {})) {
    if (!['verification_deferred', 'manual_verification_deferred'].includes(finding.check)) continue;
    for (const text of finding.checks?.length ? finding.checks : [finding.message]) {
      const reason = typeof text === 'string' ? text : JSON.stringify(text);
      const id = 'run-' + contentHash(JSON.stringify([finding.unit, reason])).slice(0, 16);
      items.push({ id, reason, unit: finding.unit });
    }
  }
  return items;
}

async function newHandoff(root, slug, report) {
  const previous = await optionalJson(root, folder(slug) + '/validation.json', {});
  return previous.qa_sha256 !== contentHash(report);
}

async function externalChecks(root, slug) {
  const dir = folder(slug);
  const [checks, run, previous] = await Promise.all([
    optionalJson(root, dir + '/external-checks.json', []),
    optionalJson(root, '.aioson/context/execution-state-' + slug + '.json', {}),
    optionalJson(root, dir + '/validation.json', { pending: [] })
  ]);
  return [...new Map([...(previous.pending || []), ...executionChecks(run), ...checks].map(item => [item.id, item])).values()];
}

// "run-1a2b… (save: npm test could not run here)": the ID and what to check.
function describeCheck(check) {
  const what = String(check.reason || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  const where = [check.unit, check.ac].filter(Boolean).join(', ');
  return what ? check.id + ' (' + (where ? where + ': ' : '') + what + ')' : check.id;
}

function reviewChecks(qa, queued, allowPending) {
  const remaining = new Map(queued.map(check => [check.id, check]));
  const seen = new Set();
  const pending = [];
  for (const [id, ac, result, evidence, steps, expected] of externalRows(qa, queued)) {
    const prior = remaining.get(id);
    if (!SAFE_SLUG.test(id) || seen.has(id) || !ac || (prior?.ac && prior.ac.toUpperCase() !== ac.toUpperCase())
        || !concrete(evidence)) throw new Error('Invalid or duplicate external check: ' + id);
    seen.add(id);
    remaining.delete(id);
    if (result === 'PASS') continue;
    if (!allowPending || result !== 'PENDING') throw new Error('Unverified external check: ' + id);
    const item = { id, ac: ac.toUpperCase(), reason: evidence, steps: steps || prior?.steps, expected: expected || prior?.expected };
    if (![item.steps, item.expected].every(concrete)) throw new Error('Missing test steps or expected result: ' + id);
    pending.push(item);
  }
  if (remaining.size) {
    throw new Error('Missing QA evidence in External checks: ' + [...remaining.values()].map(describeCheck).join('; ')
      + '. Add one row per ID under ## External checks.');
  }
  return pending;
}

async function approvalBlocker(root, slug, qa) {
  try {
    const meta = parseFrontmatter(qa || '');
    const verdict = String(meta.verdict || meta.status || '').toLowerCase();
    if ([WAITING, 'blocked'].includes(verdict)) return 'QA has not approved delivery: ' + verdict;
    reviewChecks(qa || '', await externalChecks(root, slug), false);
    return null;
  } catch (error) { return error.message; }
}

// One row per AC, or one per (CAP, AC) as Gate D reads it: every row needs
// evidence and the AC is verified only when all of its rows pass.
function evidenceByCriterion(qa, declared) {
  const rows = new Map();
  for (const [, raw, result, evidence] of table(qa, 'CAP/AC evidence table')) {
    const ac = String(raw).toUpperCase();
    if (!declared.has(ac) || !concrete(evidence)) throw new Error('Missing or contradictory evidence: ' + ac);
    rows.set(ac, [...(rows.get(ac) || []), { result, evidence }]);
  }
  const missing = [...declared].filter(ac => !rows.has(ac));
  if (missing.length) throw new Error('Missing acceptance evidence: ' + missing.join(', '));
  return rows;
}

function reviewedCriteria(qa, declared, pending) {
  const untested = new Set(pending.map(check => check.ac));
  for (const ac of untested) if (!declared.has(ac)) throw new Error('Unknown pending AC: ' + ac);
  const verified = [];
  for (const [ac, rows] of evidenceByCriterion(qa, declared)) {
    if (rows.some(row => row.result !== 'PASS' && (row.result !== 'PENDING' || !untested.has(ac)))) throw new Error('Unresolved QA finding: ' + ac);
    if (rows.every(row => row.result === 'PASS')) verified.push({ ac, evidence: [...new Set(rows.map(row => row.evidence))].join('; ') });
  }
  return verified;
}

async function validationReview(root, slug, qa) {
  const meta = parseFrontmatter(qa);
  if (meta.feature !== slug || meta.verdict !== WAITING || String(meta.safe_to_test) !== 'true'
    || String(meta.blocking_findings) !== '0' || !concrete(meta.local_evidence)) {
    throw new Error('Validation requires matching feature, safe_to_test: true, blocking_findings: 0 and local_evidence');
  }
  const pending = reviewChecks(qa, await externalChecks(root, slug), true);
  if (!pending.length) throw new Error('No pending external checks');
  const prd = await readProjectFile(root, '.aioson/context/prd-' + slug + '.md');
  const verified = reviewedCriteria(qa, criteria(prd), pending);
  return { feature: slug, state: WAITING, qa_sha256: contentHash(qa), local_evidence: meta.local_evidence, verified, pending };
}

module.exports = { WAITING, folder, mergeChecks, newHandoff, externalChecks, approvalBlocker, validationReview };
