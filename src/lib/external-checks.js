'use strict';

// Checks that need a person or an external environment stay open until the
// independent reviewer gives each one an observed result. Never edit the PRD.
const { readProjectFile, contentHash } = require('./plan-document');
const { extractSection, parseFirstMarkdownTable, normalizeLabel } = require('./feature-completeness-format');
const { parseFrontmatterText: parseFrontmatter } = require('./frontmatter');
const { SAFE_SLUG } = require('./feature-registry');
const { hasPlaceholderMarker } = require('./placeholder-marker');
const { waiversOf } = require('./external-waivers');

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

// The canonical heading names the section. A longer one that starts with it
// ("External checks (homologation)") counts only when its table is a check
// table: "External checks and integrations" over a list of services is
// another section.
const EXTERNAL_HEADINGS = ['External checks', 'Verificacoes externas'].map(normalizeLabel);
const CHECK_HEADERS = new Set(['check', 'checks', 'id', 'check-id', 'verificacao', 'verificacoes']);
const NO_CHECK = /^(n-?a|none|nenhuma?|nada)?$/;
const OPEN_RESULT = /^(pending|pendente|fail|failed|falha|falhou|blocked|bloqueado)$/i;
// What a check nobody could run may say; anything else ran and did not pass.
const NOT_RUN = /^(|pending|pendente|pendiente|blocked|bloqueado|bloqueada|waived|dispensado|dispensada|deferred|adiado|adiada|not-run|nao-executado|nao-executada|n-a)$/;
const PASSED = /^(pass|passed|passou|aprovado|aprovada|ok)$/;

function headings(lines) {
  const found = [];
  let fence = null;
  lines.forEach((line, index) => {
    const mark = line.match(/^\s*(```|~~~)/)?.[1];
    if (mark && (!fence || fence === mark)) { fence = fence ? null : mark; return; }
    const match = fence ? null : line.match(/^(#{1,6})\s+(\S.*)$/);
    if (match) found.push({ index, level: match[1].length, label: normalizeLabel(match[2]).replace(/^\d+-/, '') });
  });
  return found;
}

// Every section the report files under the heading, outside code fences.
function externalSections(text) {
  const lines = String(text || '').split(/\r?\n/);
  const all = headings(lines);
  return all
    .filter(item => EXTERNAL_HEADINGS.some(name => item.label === name || item.label.startsWith(name + '-')))
    .map(item => {
      const next = all.find(other => other.index > item.index && other.level <= item.level);
      return { exact: EXTERNAL_HEADINGS.includes(item.label), body: lines.slice(item.index + 1, next ? next.index : lines.length).join('\n') };
    });
}

// A table row, well formed or not, that states a result nobody verified.
function statesOpenResult(body) {
  return body.split(/\r?\n/).some(line => line.includes('|')
    && line.split('|').some(cell => OPEN_RESULT.test(cell.replace(/[`*_]/g, '').trim())));
}

function checkTable(parsed) {
  return parsed.headers.length >= 4 && (parsed.normalizedHeaders[1] === 'ac' || CHECK_HEADERS.has(parsed.normalizedHeaders[0]));
}

// With nothing recorded, prose, an empty table, a placeholder row or a table
// of something else under the heading never blocks. An open result always
// counts, whatever the header, the heading suffix or the shape of its row: a
// PENDING or FAIL nobody reads would let the feature close. A malformed table
// blocks while it states one or recorded checks still need its evidence; any
// header wording is read by position, as QA may translate it.
function sectionRows({ exact, body }, queued) {
  const parsed = parseFirstMarkdownTable(body);
  if (!parsed) return [];
  const open = statesOpenResult(body);
  if (!open && !(exact && (queued.length || checkTable(parsed)))) return [];
  if (parsed.malformed.length && (queued.length || open)) throw new Error('Invalid table: External checks');
  return parsed.rows;
}

function withPlainId([id, ...cells]) {
  return [String(id).replace(/[`*]/g, '').trim(), ...cells];
}

function externalRows(qa, queued) {
  const ids = new Set(queued.map(check => check.id));
  const placeholder = row => !ids.has(row[0]) && NO_CHECK.test(normalizeLabel(row[0])) && !row.some(cell => OPEN_RESULT.test(cell));
  return externalSections(qa).flatMap(section => sectionRows(section, queued)).map(withPlainId).filter(row => !placeholder(row));
}

// Why a text does not count as evidence, or null when it does. The reader of a
// refusal needs the reason: a bare AC id sent QA to read this file's source.
function weakness(value) {
  if (typeof value !== 'string' || value.trim().length < 10) return 'its text is shorter than 10 characters';
  return hasPlaceholderMarker(value) ? 'its text still carries a TODO/TBD marker' : null;
}

function concrete(value) {
  return weakness(value) === null;
}

function criteria(prd) {
  return new Set(table(prd, 'Acceptance Criteria').flatMap(row => row[0].toUpperCase().match(/\bAC-[\w-]+/g) || []));
}

function inputCheck(entry, declared, phase) {
  const { id, ac, reason, steps, expected, requires } = entry || {};
  if (typeof id !== 'string' || !SAFE_SLUG.test(id) || !declared.has(String(ac).toUpperCase())
    || ![reason, steps, expected].every(concrete)) throw new Error('Supply id, declared ac, reason, steps and expected for each external check');
  const tools = requiredTools(id, requires);
  return { id, ac: ac.toUpperCase(), reason, steps, expected, ...(tools ? { requires: tools } : {}), phase };
}

// The CLIs, accounts or machines a check waits for, so a later session can ask
// whether they answer now instead of reading prose.
function requiredTools(id, requires) {
  if (requires === undefined) return null;
  if (!Array.isArray(requires) || !requires.length || !requires.every(tool => typeof tool === 'string' && SAFE_SLUG.test(tool))) {
    throw new Error('External check ' + id + ': requires is a list of lowercase names, such as ["codex"]');
  }
  return requires;
}

const CONTENT = ['ac', 'reason', 'steps', 'expected'];

// The same content is idempotent whatever phase sends it again. A corrected
// entry replaces the old one and keeps it in `history`, until the check was
// handed to the customer: then the report already promised that text.
function mergeEntry(checks, check, handedOff) {
  const index = checks.findIndex(item => item.id === check.id);
  const { history = [], ...prior } = index === -1 ? {} : checks[index];
  if (index !== -1 && CONTENT.every(key => prior[key] === check[key]) && String(prior.requires || '') === String(check.requires || '')) return false;
  if (handedOff.has(check.id)) throw new Error('External check ' + check.id + ' was already handed off for validation; record the corrected check under a new id');
  if (index === -1) checks.push(check);
  else checks[index] = { ...check, history: [...history, prior] };
  return index !== -1;
}

// Called under the workflow lock. A retry may add checks, repeat or correct
// the same entries, but never discard another phase's checks. `replaced`
// names the entries whose text changed, so the sender is told.
async function mergeChecks(root, slug, input, phase) {
  const file = folder(slug) + '/external-checks.json';
  const entries = JSON.parse(await readProjectFile(root, input));
  if (!Array.isArray(entries) || !entries.length) throw new Error('Supply an array of external checks');
  const declared = criteria(await readProjectFile(root, '.aioson/context/prd-' + slug + '.md'));
  const checks = await optionalJson(root, file, []);
  const validation = await optionalJson(root, folder(slug) + '/validation.json', {});
  const handedOff = new Set((validation.pending || []).map(item => item.id));
  const waived = await waiversOf(root, slug);
  const seen = new Set();
  const replaced = [];
  for (const entry of entries) {
    const check = inputCheck(entry, declared, phase);
    if (waived.has(check.id)) throw new Error('External check ' + check.id + ' was set aside by the owner; put it back with --unwaive=' + check.id + ', or record a different check under a new id');
    if (seen.has(check.id)) throw new Error('Duplicate external check in one input: ' + check.id);
    seen.add(check.id);
    if (mergeEntry(checks, check, handedOff)) replaced.push(check.id);
  }
  return { file, checks, replaced };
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
function stageChecks(units, routed, last) {
  const stages = Object.entries(units || {}).flatMap(([unit, record]) => [[unit, record?.dev], [unit, record?.qa]]);
  for (const [unit, stage] of stages) {
    if (last(unit)) continue;
    for (const item of stage?.deferred_verification || []) routed.add(routedKey(unit, findingText(item || {})));
  }
  return stages.flatMap(([unit, stage]) => stageFindings(unit, stage, routed));
}

// The runner routes a check this environment could not run `to: integration`:
// that stage owns it and its PASS requires the executable checks to run. It
// never asked final QA to account for it, so it is not an owner check — also
// for runs recorded before external checks existed. What the integration unit
// itself could not run has no later stage: that one stays with the owner.
function ownerFindings(state) {
  const findings = (Array.isArray(state.findings) ? state.findings : []).filter(Boolean);
  const last = unit => state.units?.[unit]?.owner === 'integration';
  const handed = finding => finding.to === 'integration' && !last(finding.unit);
  const routed = new Set(findings.filter(handed).map(finding => routedKey(finding.unit, finding.message)));
  return [...findings.filter(finding => !handed(finding)), ...stageChecks(state.units, routed, last)];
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

/** The checks the delivery still owes: recorded, minus the ones the owner set aside. */
async function externalChecks(root, slug) {
  const waived = await waiversOf(root, slug);
  return (await recordedChecks(root, slug)).filter(check => !waived.has(check.id));
}

// A result that says the check ran and did not pass, however it is worded
// (`FAIL (exit 1)`, `❌ FALLÓ`, `reprovado`).
function ranAndFailed(result) {
  const said = normalizeLabel(String(result || ''));
  return !NOT_RUN.test(said) && !PASSED.test(said);
}

/**
 * What the QA report says of each check: the ones that ran and `failed`, and
 * the criterion each row names (a check of an orchestrated run carries none).
 */
async function reportedChecks(root, slug, queued = []) {
  const qa = await readProjectFile(root, '.aioson/context/qa-report-' + slug + '.md').catch(() => '');
  const rows = externalRows(qa, queued);
  return {
    failed: new Set(rows.filter(row => ranAndFailed(row[2])).map(row => row[0])),
    criteria: new Map(rows.map(row => [row[0], (String(row[1] || '').toUpperCase().match(/\bAC-[\w-]+/) || [null])[0]]))
  };
}

// The same check seen by two sources keeps what each one knows: a run knows the
// text, the hand-off its criterion and steps.
function mergedChecks(lists) {
  const merged = new Map();
  for (const item of lists.flat()) {
    const known = Object.fromEntries(Object.entries(item).filter(([, value]) => value !== undefined && value !== null));
    merged.set(item.id, { ...merged.get(item.id), ...known });
  }
  return [...merged.values()];
}

async function recordedChecks(root, slug) {
  const dir = folder(slug);
  const [checks, run, previous] = await Promise.all([
    optionalJson(root, dir + '/external-checks.json', []),
    optionalJson(root, '.aioson/context/execution-state-' + slug + '.json', {}),
    optionalJson(root, dir + '/validation.json', { pending: [] })
  ]);
  return mergedChecks([previous.pending || [], executionChecks(run), checks]);
}

// "run-1a2b… (save: npm test could not run here)": the ID and what to check.
function describeCheck(check) {
  const what = String(check.reason || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  const where = [check.unit, check.ac].filter(Boolean).join(', ');
  return what ? check.id + ' (' + (where ? where + ': ' : '') + what + ')' : check.id;
}

// A waived check may keep its row (WAIVED, or the PENDING it had before the
// owner decided); only a row that says it ran and failed still speaks.
function setAside(id, result, waived) {
  if (!waived.has(id)) return false;
  if (ranAndFailed(result)) throw new Error('Unverified external check: ' + id + ' (waived, but its row says it failed)');
  return true;
}

// A row speaks for a check when it is concrete and names the same criterion.
function accountsFor(prior, id, ac, evidence) {
  if (!SAFE_SLUG.test(id) || !ac || !concrete(evidence)) return false;
  return !prior?.ac || prior.ac.toUpperCase() === ac.toUpperCase();
}

function pendingItem(prior, { id, ac, evidence, steps, expected }) {
  const item = { id, ac: ac.toUpperCase(), reason: evidence, steps: steps || prior?.steps, expected: expected || prior?.expected };
  if (![item.steps, item.expected].every(concrete)) throw new Error('Missing test steps or expected result: ' + id);
  return item;
}

function reviewChecks(qa, queued, allowPending, waived = new Map()) {
  const remaining = new Map(queued.map(check => [check.id, check]));
  const seen = new Set();
  const pending = [];
  for (const [id, ac, result, evidence, steps, expected] of externalRows(qa, queued)) {
    if (setAside(id, result, waived)) continue;
    const prior = remaining.get(id);
    if (seen.has(id) || !accountsFor(prior, id, ac, evidence)) throw new Error('Invalid or duplicate external check: ' + id);
    seen.add(id);
    remaining.delete(id);
    if (result === 'PASS') continue;
    if (!allowPending || result !== 'PENDING') throw new Error('Unverified external check: ' + id);
    pending.push(pendingItem(prior, { id, ac, evidence, steps, expected }));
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
    reviewChecks(qa || '', await externalChecks(root, slug), false, await waiversOf(root, slug));
    return null;
  } catch (error) { return error.message; }
}

// One row per AC, or one per (CAP, AC) as Gate D reads it: every row needs
// evidence and the AC is verified only when all of its rows pass.
function evidenceByCriterion(qa, declared) {
  const rows = new Map();
  for (const [, raw, result, evidence] of table(qa, 'CAP/AC evidence table')) {
    const ac = String(raw).toUpperCase();
    const problem = declared.has(ac) ? weakness(evidence) : 'the PRD declares no such criterion';
    if (problem) throw new Error('Missing or contradictory evidence: ' + ac + ' (' + problem + ')');
    rows.set(ac, [...(rows.get(ac) || []), { result, evidence }]);
  }
  const missing = [...declared].filter(ac => !rows.has(ac));
  if (missing.length) throw new Error('Missing acceptance evidence: ' + missing.join(', '));
  return rows;
}

/**
 * The criteria an owner's waiver releases from a PASS: every row of theirs is
 * PASS, PENDING or WAIVED, and no other open check still covers them.
 */
async function waivedCriteria(root, slug) {
  const waived = await waiversOf(root, slug);
  if (!waived.size) return new Set();
  const owed = new Set((await externalChecks(root, slug)).map(check => String(check.ac || '').toUpperCase()));
  return new Set([...waived.values()].map(item => String(item.ac || '').toUpperCase()).filter(ac => ac && !owed.has(ac)));
}

function reviewedCriteria(qa, declared, pending, waived = new Set()) {
  const untested = new Set(pending.map(check => check.ac));
  const accepted = (ac, result) => result === 'PASS' || (result === 'PENDING' && (untested.has(ac) || waived.has(ac))) || (result === 'WAIVED' && waived.has(ac));
  for (const ac of untested) if (!declared.has(ac)) throw new Error('Unknown pending AC: ' + ac);
  const verified = [];
  for (const [ac, rows] of evidenceByCriterion(qa, declared)) {
    if (!rows.every(row => accepted(ac, row.result))) throw new Error('Unresolved QA finding: ' + ac);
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
  const pending = reviewChecks(qa, await externalChecks(root, slug), true, await waiversOf(root, slug));
  if (!pending.length) throw new Error('No pending external checks');
  const prd = await readProjectFile(root, '.aioson/context/prd-' + slug + '.md');
  const verified = reviewedCriteria(qa, criteria(prd), pending, await waivedCriteria(root, slug));
  return { feature: slug, state: WAITING, qa_sha256: contentHash(qa), local_evidence: meta.local_evidence, verified, pending };
}

module.exports = { WAITING, folder, mergeChecks, newHandoff, externalChecks, reportedChecks, waivedCriteria, approvalBlocker, validationReview };
