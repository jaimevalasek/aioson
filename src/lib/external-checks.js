'use strict';

// Checks that need a person or an external environment stay open until the
// independent reviewer gives each one an observed result. Never edit the PRD.
const { readProjectFile, contentHash } = require('./plan-document');
const { extractSection, parseFirstMarkdownTable } = require('./feature-completeness-format');
const { parseFrontmatterText: parseFrontmatter } = require('./frontmatter');
const { SAFE_SLUG } = require('./feature-registry');

const WAITING = 'awaiting_validation';
function folder(slug) {
  if (!SAFE_SLUG.test(slug)) throw new Error('Invalid feature slug');
  return '.aioson/context/features/' + slug;
}

async function optionalJson(root, file, fallback) {
  try { return JSON.parse(await readProjectFile(root, file)); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

function table(text, heading) {
  const aliases = {
    'Acceptance Criteria': ['Criterios de Aceite'],
    'CAP/AC evidence table': ['Capability acceptance evidence', 'Evidencias CAP/AC'],
    'External checks': ['Verificacoes externas']
  };
  const section = extractSection(text, [heading, ...(aliases[heading] || [])]);
  if (section === null) return [];
  const parsed = parseFirstMarkdownTable(section);
  if (!parsed || parsed.malformed.length) throw new Error('Invalid table: ' + heading);
  return parsed.rows;
}

function concrete(value) {
  return typeof value === 'string' && value.trim().length >= 10 && !/\b(TODO|TBD)\b/i.test(value);
}

function criteria(prd) {
  return new Set(table(prd, 'Acceptance Criteria').flatMap(row => row[0].toUpperCase().match(/\bAC-[\w-]+/g) || []));
}

// Called under the workflow lock. A retry may add checks or repeat the same
// entries, but never discard another phase's checks.
async function mergeChecks(root, slug, input, phase) {
  const file = folder(slug) + '/external-checks.json';
  const entries = JSON.parse(await readProjectFile(root, input));
  if (!Array.isArray(entries) || !entries.length) throw new Error('Supply an array of external checks');
  const declared = criteria(await readProjectFile(root, '.aioson/context/prd-' + slug + '.md'));
  const checks = await optionalJson(root, file, []);
  for (const { id, ac, reason, steps, expected } of entries) {
    if (typeof id !== 'string' || !SAFE_SLUG.test(id) || !declared.has(String(ac).toUpperCase())
      || ![reason, steps, expected].every(concrete)) throw new Error('Supply id, declared ac, reason, steps and expected for each external check');
    const check = { id, ac: ac.toUpperCase(), reason, steps, expected, phase };
    const prior = checks.find(item => item.id === id);
    if (!prior) checks.push(check);
    else if (JSON.stringify(prior) !== JSON.stringify(check)) throw new Error('Conflicting external check: ' + id);
  }
  return { file, checks };
}

// PASS unit reports may carry unexecuted checks only inside the stage.
// BLOCKED environment-only reports also get a summarized ledger finding.
function stageChecks(units) {
  const findings = [];
  for (const [unit, record] of Object.entries(units || {})) {
    const rows = [...(record.dev?.findings || []), ...(record.qa?.findings || [])];
    for (const finding of rows) {
      if (!['verification_not_run', 'manual_verification_deferred'].includes(finding.kind)) continue;
      const message = finding.text || finding.summary || finding.message || finding.description;
      if (message) findings.push({ unit, check: 'verification_deferred', message: String(message).slice(0, 600) });
    }
  }
  return findings;
}

function executionChecks(state) {
  const items = [];
  for (const finding of [...(state.findings || []), ...stageChecks(state.units)]) {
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
  return [...new Map([...previous.pending, ...executionChecks(run), ...checks].map(item => [item.id, item])).values()];
}

function reviewChecks(qa, queued, allowPending) {
  const remaining = new Map(queued.map(check => [check.id, check]));
  const seen = new Set();
  const pending = [];
  for (const [id, ac, result, evidence, steps, expected] of table(qa, 'External checks')) {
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
  if (remaining.size) throw new Error('Missing QA evidence in External checks: ' + [...remaining.keys()].join(', '));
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

function reviewedCriteria(qa, declared, pending) {
  const verified = [];
  const untested = new Set(pending.map(check => check.ac));
  for (const ac of untested) if (!declared.has(ac)) throw new Error('Unknown pending AC: ' + ac);
  for (const [, raw, result, evidence] of table(qa, 'CAP/AC evidence table')) {
    const ac = String(raw).toUpperCase();
    if (!declared.delete(ac) || !concrete(evidence)) throw new Error('Missing or contradictory evidence: ' + ac);
    if (result === 'PASS') verified.push({ ac, evidence });
    else if (result !== 'PENDING' || !untested.has(ac)) throw new Error('Unresolved QA finding: ' + ac);
  }
  if (declared.size) throw new Error('Missing acceptance evidence: ' + [...declared].join(', '));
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
