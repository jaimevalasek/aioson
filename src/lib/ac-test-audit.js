'use strict';

/**
 * ac-test-audit — deterministic AC→test evidence audit (no LLM).
 *
 * `AC_ID_RE` is the single canonical AC identifier pattern; spec-analyze and
 * artifact-validate import it so all three surfaces extract the same IDs
 * (case-insensitive segments cover slugged ids like AC-checkout-01).
 *
 * Matching contract & known limitations (kept honest on purpose):
 * - Evidence is a token-boundary mention of the AC id in a test file or in an
 *   executable harness criterion. `mentionsAcId` matches whole hyphen-delimited
 *   tokens so AC-1 does NOT match inside AC-10 (substring collision).
 * - Compatibility mode accepts any token-boundary mention. Strict callers can
 *   require an assertion signal near the AC reference, so an empty test or a
 *   comment-only mention is reported as weak evidence. The harness
 *   `verification` path is always strong evidence.
 * - A test that exercises an AC's behaviour without naming the id reads as
 *   missing — the audit enforces the "cite the AC in its test" convention.
 */

const fs = require('node:fs/promises');
const path = require('node:path');
const { extractPlannedPaths, hasPathPattern } = require('./planned-paths');
const { loadRepositoryPathPolicy } = require('./repository-paths');
const { maskNonCode, isRustSource } = require('./source-mask');
const {
  extractSection,
  parseFirstMarkdownTable,
  mapColumns,
  cleanCell,
  isPlaceholder,
  normalizeLabel,
  genericEvidence
} = require('./feature-completeness-format');

const AC_ID_RE = /\bAC(?:-[A-Za-z0-9]+)+\b/g;
const JS_TEST_FILE_RE = /(?:^|[\\/])(?:tests?|__tests__)[\\/].+\.(?:test|spec)\.(?:js|cjs|mjs|ts|tsx|jsx)$|(?:^|[\\/])[^\\/]+\.(?:test|spec)\.(?:js|cjs|mjs|ts|tsx|jsx)$/i;

function isTestFile(relPath) {
  const rel = String(relPath || '').replace(/\\/g, '/');
  if (JS_TEST_FILE_RE.test(rel)) return true;
  // Rust keeps unit tests inline (`#[cfg(test)]`), so any source under a
  // `src/`, `crates/` or `packages/` directory counts — including a nested
  // crate such as Tauri's `src-tauri/src/`.
  if (/(?:^|\/)tests?\/.*\.rs$/i.test(rel) || /_test\.rs$/i.test(rel) || /(?:^|\/)(?:src|crates|packages)\/.*\.rs$/i.test(rel)) return true;
  if (/_test\.go$/i.test(rel)) return true;
  if (/(?:^|\/)(?:test_.+|.+_test)\.py$/i.test(rel) || /(?:^|\/)tests?\/.*\.py$/i.test(rel)) return true;
  if (/(?:^|\/)tests?\/.*(?:Test\.php|\.php)$/i.test(rel)) return true;
  if (/(?:_spec|_test)\.rb$/i.test(rel)) return true;
  if (/(?:Test|Tests)\.(?:java|kt|kts|cs)$/i.test(rel)) return true;
  return false;
}

function extractAcIds(content) {
  return [...new Set(String(content || '').match(AC_ID_RE) || [])].sort();
}

// A PRD's criteria are the first column of its Acceptance Criteria table. Prose
// elsewhere may cite another feature's AC ("continues AC-billing-19") — that
// id is not this feature's to prove. Without the table, every mention counts,
// as before.
function extractPrdAcIds(content) {
  const section = extractSection(content, ['Acceptance Criteria', 'Criterios de Aceite', 'Critérios de Aceite']);
  const table = section === null ? null : parseFirstMarkdownTable(section);
  const declared = table ? table.rows.flatMap((row) => String(row[0] || '').match(AC_ID_RE) || []) : [];
  return declared.length > 0 ? [...new Set(declared)].sort() : extractAcIds(content);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Whole-token match: the id must not be flanked by word chars or hyphens, so
// AC-1 will not match inside AC-10 / AC-100 and AC-SDLC-1 not inside AC-SDLC-10.
// A Rust test name cannot hold a hyphen, so in a `.rs` file the id also counts
// in its identifier form (`fn ac_orders_07_refunds()` → AC-orders-07), never
// inside a longer number (`ac_orders_070`).
function acMatchers(acId, file = null) {
  const matchers = [new RegExp(`(?<![\\w-])${escapeRegExp(acId)}(?![\\w-])`, 'g')];
  if (isRustSource(file)) matchers.push(new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(String(acId).toLowerCase().replace(/-/g, '_'))}(?![0-9])`, 'gi'));
  return matchers;
}

function mentionsAcId(text, acId, file = null) {
  return acMatchers(acId, file).some((matcher) => matcher.test(String(text || '')));
}

async function readText(filePath) {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

function toRel(targetDir, filePath) {
  return path.relative(targetDir, filePath).split(path.sep).join('/');
}

function shouldSkipDir(targetDir, dirPath) {
  const rel = toRel(targetDir, dirPath);
  return rel.split('/').some((part, idx, parts) => {
    if (part === 'node_modules' || part === '.git' || part === 'dist' || part === 'build' || part === 'coverage') return true;
    return idx > 0 && parts[idx - 1] === '.aioson' && part === 'backups';
  });
}

async function listTestFiles(targetDir, dirPath = targetDir, out = []) {
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return out;
  }

  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (!shouldSkipDir(targetDir, full)) await listTestFiles(targetDir, full, out);
      continue;
    }
    if (!entry.isFile()) continue;
    const rel = toRel(targetDir, full);
    if (isTestFile(rel)) out.push(full);
  }
  return out;
}

async function plannedTestScope(targetDir, slug) {
  const candidates = (name) => [
    path.join(targetDir, '.aioson', 'context', `${name}-${slug}.md`),
    path.join(targetDir, '.aioson', 'context', 'done', slug, `${name}-${slug}.md`)
  ];
  const { content: plan, path: planPath } = await readTextFirst(candidates('implementation-plan'));
  const section = extractSection(plan, ['Capability Delivery Plan', 'Plano de Entrega de Capacidades', 'Matriz de Entrega de Capacidades']);
  const table = section ? parseFirstMarkdownTable(section) : null;
  const fallback = { complete: false, paths: [], plan: null };
  if (!table || table.rows.length === 0) return fallback;
  const columns = mapColumns(table, {
    cap: ['CAP', 'Capability ID', 'ID'], phase: ['Phase', 'Fase'],
    files: ['Files', 'Paths', 'Arquivos', 'Caminhos'], verification: ['Verification', 'Check', 'Verificacao']
  });
  if (columns.missing.length) return fallback;
  const rows = table.rows.map(row => ({ cap: cleanCell(row[columns.indexes.cap]).toLowerCase(),
    phase: cleanCell(row[columns.indexes.phase]), files: cleanCell(row[columns.indexes.files]),
    verification: cleanCell(row[columns.indexes.verification]) }));
  const { content: prd, path: prdPath } = await readTextFirst(candidates('prd'));
  const { validateProductCapabilityMap } = require('./feature-completeness');
  const productMap = validateProductCapabilityMap(prd, prdPath);
  const caps = new Set(rows.map(row => row.cap));
  // Only a complete feature contract replaces legacy repository discovery.
  // A plan names candidates; repository-roots remains the authority to read them.
  const complete = table.malformed.length === 0 && productMap.rows.length > 0 && productMap.findings.length === 0
    && caps.size === rows.length && rows.every(row => productMap.allCaps.some(cap => cap.toLowerCase() === row.cap)
      && !isPlaceholder(row.phase) && !isPlaceholder(row.verification)
      && !hasPathPattern(row.files) && extractPlannedPaths(row.files).length > 0)
    && productMap.requiredCaps.every(cap => caps.has(cap.toLowerCase()));
  return { complete, paths: rows.flatMap(row => extractPlannedPaths(row.files)), plan: toRel(targetDir, planPath) };
}

async function collectTestFiles(targetDir, slug) {
  const scope = await plannedTestScope(targetDir, slug);
  const policy = await loadRepositoryPathPolicy(targetDir);
  const result = { files: [], scope: { kind: scope.complete ? 'feature_plan' : 'repository', plan: scope.plan, issues: policy.issues } };
  if (policy.issues.length) return result;
  const candidates = scope.complete ? scope.paths
    : [...(await listTestFiles(targetDir)).map(file => toRel(targetDir, file)), ...scope.paths];
  const seen = new Set();
  for (const candidate of candidates) {
    const real = await resolveTestCandidate(targetDir, policy, candidate);
    if (!real) continue;
    const key = process.platform === 'win32' ? real.toLowerCase() : real;
    if (seen.has(key)) continue;
    seen.add(key);
    result.files.push(real);
  }
  return result;
}

// The real path of a test file the repository policy lets the audit read, or
// null. The skip check runs again on the real path: a symlink must not lead the
// audit into node_modules or a backup.
async function resolveTestCandidate(targetDir, policy, candidate) {
  const absolute = path.resolve(targetDir, candidate.replace(/\\/g, '/'));
  if (!isTestFile(candidate) || shouldSkipDir(targetDir, path.dirname(absolute))) return null;
  const state = await policy.inspect(candidate);
  if (!state.safe || !state.exists) return null;
  let real;
  try { real = await fs.realpath(absolute); } catch { return null; }
  return shouldSkipDir(targetDir, path.dirname(real)) ? null : real;
}

function hasAssertionNearAc(content, acId, options = {}) {
  const text = String(content || '');
  const code = maskNonCode(text, options);
  return acMatchers(acId, options.file).some((matcher) => assertionNearMatches(text, code, matcher, acId));
}

function assertionNearMatches(text, code, matcher, acId) {
  const testStarts = [];
  const testStartRe = /(?:^|\n)\s*(test|it|describe)(?:\.(only|skip|todo))?\s*\(/g;
  let testStart;
  while ((testStart = testStartRe.exec(code)) !== null) {
    testStarts.push({ index: testStart.index, modifier: testStart[2] || null });
  }
  let match;
  while ((match = matcher.exec(text)) !== null) {
    const previous = [...testStarts].reverse().find((entry) => entry.index <= match.index);
    const next = testStarts.find((entry) => entry.index > match.index);
    // Keep the AC and assertion inside one test declaration. An adjacent AC
    // comment may bind to the immediately following test, but never to a later
    // unrelated test block merely because it is textually close.
    const bindToNext = next !== undefined
      && (previous === undefined || match.index - previous.index > 1200)
      && next.index - match.index <= 300;
    const boundTest = bindToNext ? next : previous;
    if (boundTest && ['skip', 'todo'].includes(boundTest.modifier)) continue;
    const start = bindToNext ? match.index : (previous?.index ?? Math.max(0, match.index - 300));
    const followingTest = testStarts.find((entry) => entry.index > (bindToNext ? next.index : start));
    const end = Math.min(text.length, followingTest?.index ?? (match.index + acId.length + 1200));
    const window = code.slice(start, end);
    if (/\b(assert(?:\.[A-Za-z]+)?|expect|should|fail)\s*\(/i.test(window)
      || /\.(?:toBe|toEqual|toStrictEqual|toMatch|toContain|toHave|toThrow|resolves|rejects)\b/.test(window)
      || /\bthrow\s+new\s+Error\b/.test(window)
      || /\b(?:assert(?:_eq|_ne|_matches)?|debug_assert(?:_eq|_ne)?|matches|panic)!\s*\(/.test(window)
      || /\b(?:assert|assertEqual|assertTrue|assertFalse|assertRaises)\b(?:\s|\()/i.test(window)
      || /\b(?:assertEquals|assertThat|assertThrows|Assertions\.[A-Za-z]+)\s*\(/.test(window)
      // xUnit-style assertion methods: PHPUnit `$this->assertSame(` / `self::assertCount(`,
      // Laravel `$response->assertOk(` / `->assertSessionHas(`, JUnit static `assertNull(`.
      || /\bassert[A-Z][A-Za-z0-9]*\s*\(/.test(window)
      // PHPUnit/Laravel expectations: `$this->expectException(`, `->expectsOutput(`.
      || /->expects?[A-Z][A-Za-z0-9]*\s*\(/.test(window)
      || /\b(?:Assert\.[A-Za-z]+|Should\(\)|Expect\()/.test(window)
      || /\b(?:t\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)|require\.[A-Za-z]+|assert\.[A-Za-z]+)\s*\(/.test(window)) return true;
  }
  return false;
}

function testEvidenceFor(acId, testContents, options = {}) {
  return testContents
    .filter((item) => mentionsAcId(item.content, acId, item.file))
    .filter((item) => !options.requireAssertions
      || hasAssertionNearAc(item.content, acId, { file: item.file }))
    .map((item) => ({
      file: item.file,
      evidence: options.requireAssertions
        ? `test file references ${acId} with a nearby assertion signal`
        : `test file references ${acId}`
    }));
}

function weakTestEvidenceFor(acId, testContents) {
  return testContents
    .filter((item) => mentionsAcId(item.content, acId, item.file)
      && !hasAssertionNearAc(item.content, acId, { file: item.file }))
    .map((item) => ({
      file: item.file,
      evidence: `test file references ${acId} without a nearby assertion signal`
    }));
}

function harnessEvidenceFor(acId, contract, report) {
  if (!contract || !Array.isArray(contract.criteria) || !report || report.ok !== true) return [];
  const passedChecks = new Map((Array.isArray(report.checks) ? report.checks : [])
    .filter((check) => check && check.ok === true)
    .map((check) => [String(check.id), check]));
  return contract.criteria
    .filter((criterion) => {
      if (!criterion || typeof criterion !== 'object') return false;
      const text = JSON.stringify(criterion);
      const check = passedChecks.get(String(criterion.id));
      return mentionsAcId(text, acId)
        && typeof criterion.verification === 'string'
        && criterion.verification.trim()
        && check
        && check.command === criterion.verification;
    })
    .map((criterion) => ({
      file: '.aioson/plans/{slug}/harness-contract.json',
      criterion: criterion.id,
      evidence: `executable harness criterion references ${acId}`
    }));
}

// A6: depois do feature:archive os artefatos moram em
// `.aioson/context/done/{slug}/` (raiz) e `done/{slug}/plans/` (plan dir).
// Cada leitura tenta o caminho vivo e cai para o arquivado — auditoria
// retroativa de feature fechada deixa de reportar "0/0 covered".
async function readJsonFirst(paths) {
  for (const filePath of paths) {
    const raw = await readText(filePath);
    if (!raw) continue;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return null;
}

async function readHarnessContract(targetDir, slug) {
  return readJsonFirst([
    path.join(targetDir, '.aioson', 'plans', slug, 'harness-contract.json'),
    path.join(targetDir, '.aioson', 'context', 'done', slug, 'plans', 'harness-contract.json')
  ]);
}

async function readHarnessReport(targetDir, slug) {
  return readJsonFirst([
    path.join(targetDir, '.aioson', 'plans', slug, 'last-check-output.json'),
    path.join(targetDir, '.aioson', 'context', 'done', slug, 'plans', 'last-check-output.json')
  ]);
}

// Third evidence channel (opt-in, close-time): the QA CAP/AC evidence table.
// A visual/measured AC verified live by QA must not demand a ritual test file
// that only re-cites the id — but the channel is NOT a blanket bypass. It only
// applies to ACs whose PRD `Evidence` column declares manual verification
// (smoke, measurement, inspection); an AC that PROMISED an automated test
// still owes that test, so the "cite the AC in an asserting test" convention
// keeps its teeth. Rows count only with result PASS and non-generic evidence,
// exactly mirroring validateExecutionEvidence. Keyed lowercase; reads live
// then archived (A6).
const { readBrowserEvidence, browserEvidenceFor } = require('./browser-evidence');
const { waivedCriteria } = require('./external-checks');

// A person who looks or tries ("manual test on a phone", "inspeção manual") is
// no automated test, and neither is a word that only has one inside
// ("inspection", "aspecto", "latest").
const BY_HAND = /\bmanual(?:ly)?[\s-]+(?:tests?|checks?|testing|checking|inspections?|verifications?)\b|(?<!\p{L})(?:testes?|pruebas?|checagem|verificaç\p{L}+|verificaci\p{L}+|inspeç\p{L}+|inspecci\p{L}+)\s+manua(?:l|is|les)(?!\p{L})|\b(?:tests?|check(?:s|ed)?|tested)\s+(?:by hand|manually)\b/giu;
const AUTOMATED_WORD = /(?<!\p{L})(?:(?:tests?|testes?|testing|pruebas?|specs?|e2e|playwright|cypress|(?:vi|py|js)?test|jest|phpunit|rspec|checks?|checked)(?!\p{L})|(?:assert|automat|unit|integra)\p{L}*)/iu;
const TEST_NAME = /[a-z\d](?:Tests?|Spec)(?![a-z])/;
// Evidence that names the test itself: a file, a runner, a unit or integration test.
const NAMED_TEST = /(?:^|[\s`(/])(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.|_test\.|\b(?:vitest|jest|pytest|phpunit|rspec|cypress|playwright)\b|\b(?:unit|integration|automated)\s+tests?\b|\btestes?\s+(?:unit|de integra|automatiz)/i;

function declaresAutomated(evidence) {
  const text = String(evidence || '').replace(BY_HAND, ' ');
  return AUTOMATED_WORD.test(text) || TEST_NAME.test(text);
}

async function readTextFirst(paths) {
  for (const filePath of paths) {
    const content = await readText(filePath);
    if (content) return { content, path: filePath };
  }
  return { content: null, path: null };
}

// AC id → declared evidence text from the PRD Acceptance Criteria table.
// Same section/column aliases as validatePrdAcceptanceCriteria — one contract.
async function collectDeclaredEvidence(targetDir, slug) {
  const byAc = new Map();
  const { content: prd } = await readTextFirst([
    path.join(targetDir, '.aioson', 'context', `prd-${slug}.md`),
    path.join(targetDir, '.aioson', 'context', 'done', slug, `prd-${slug}.md`)
  ]);
  if (!prd) return byAc;
  const section = extractSection(prd, ['Acceptance Criteria', 'Criterios de Aceite']);
  if (!section) return byAc;
  const table = parseFirstMarkdownTable(section);
  if (!table) return byAc;
  const columns = mapColumns(table, {
    ac: ['AC', 'Acceptance criterion', 'Criterio de aceite'],
    evidence: ['Evidence', 'Verification', 'Evidencia', 'Verificacao']
  });
  if (columns.missing.length > 0) return byAc;
  for (const row of table.rows) {
    const evidence = cleanCell(row[columns.indexes.evidence]);
    if (!evidence) continue;
    for (const ac of extractAcIds(String(row[columns.indexes.ac] || ''))) {
      const key = ac.toLowerCase();
      if (!byAc.has(key)) byAc.set(key, evidence);
    }
  }
  return byAc;
}

// AC id → its CAP when every CAP the AC belongs to is not_applicable or
// deferred in the PRD Feature Capability Map. Closure only demands proof for
// required CAPs, so the audit must not demand tests for promises the product
// owner moved out of this delivery.
async function collectOutOfScopeAcs(targetDir, slug) {
  const byAc = new Map();
  const { content: prd, path: prdPath } = await readTextFirst([
    path.join(targetDir, '.aioson', 'context', `prd-${slug}.md`),
    path.join(targetDir, '.aioson', 'context', 'done', slug, `prd-${slug}.md`)
  ]);
  if (!prd) return byAc;
  const { validateProductCapabilityMap, validatePrdAcceptanceCriteria } = require('./feature-completeness');
  const productMap = validateProductCapabilityMap(prd, prdPath);
  if (productMap.rows.length === 0) return byAc;
  const decisionByCap = new Map(productMap.rows.map((row) => [row.cap.toLowerCase(), row.decision]));
  const nameByCap = new Map(productMap.rows.map((row) => [row.cap.toLowerCase(), row.cap]));
  const { capToAcs } = validatePrdAcceptanceCriteria(prd, prdPath, productMap);
  const capsByAc = new Map();
  for (const [cap, acs] of Object.entries(capToAcs)) {
    for (const ac of acs) {
      const key = ac.toUpperCase();
      if (!capsByAc.has(key)) capsByAc.set(key, []);
      capsByAc.get(key).push(cap);
    }
  }
  for (const [ac, caps] of capsByAc) {
    const decisions = caps.map((cap) => decisionByCap.get(cap));
    if (decisions.every((decision) => decision === 'not_applicable' || decision === 'deferred')) {
      byAc.set(ac, { cap: nameByCap.get(caps[0]) || caps[0], decision: decisions[0] });
    }
  }
  return byAc;
}

async function collectQaEvidence(targetDir, slug) {
  const candidates = [
    path.join(targetDir, '.aioson', 'context', `qa-report-${slug}.md`),
    path.join(targetDir, '.aioson', 'context', 'done', slug, `qa-report-${slug}.md`)
  ];
  const byAc = new Map();
  let report = null;
  let file = null;
  for (const candidate of candidates) {
    report = await readText(candidate);
    if (report) {
      file = toRel(targetDir, candidate);
      break;
    }
  }
  if (!report) return byAc;
  const section = extractSection(report, [
    'CAP/AC evidence table',
    'Capability acceptance evidence',
    'Evidencias CAP/AC'
  ]);
  if (!section) return byAc;
  const table = parseFirstMarkdownTable(section);
  if (!table) return byAc;
  const columns = mapColumns(table, {
    cap: ['CAP', 'Capability', 'Capacidade'],
    ac: ['AC', 'Acceptance criterion', 'Criterio de aceite'],
    result: ['Result', 'Verdict', 'Resultado', 'Veredito'],
    evidence: ['Evidence', 'Proof', 'Evidencia', 'Prova']
  });
  if (columns.missing.length > 0) return byAc;
  for (const row of table.rows) {
    const result = normalizeLabel(row[columns.indexes.result]);
    if (result !== 'pass' && result !== 'passed') continue;
    const evidence = cleanCell(row[columns.indexes.evidence]);
    if (genericEvidence(evidence)) continue;
    for (const ac of extractAcIds(String(row[columns.indexes.ac] || ''))) {
      const key = ac.toLowerCase();
      if (!byAc.has(key)) byAc.set(key, { file, evidence });
    }
  }
  return byAc;
}

async function collectAcceptanceCriteria(targetDir, slug) {
  const contextDir = path.join(targetDir, '.aioson', 'context');
  const archivedDir = path.join(contextDir, 'done', slug);
  const sources = [
    { kind: 'requirements', file: `requirements-${slug}.md` },
    { kind: 'prd', file: `prd-${slug}.md` },
    { kind: 'conformance', file: `conformance-${slug}.yaml` }
  ].map((source) => ({
    kind: source.kind,
    candidates: [path.join(contextDir, source.file), path.join(archivedDir, source.file)]
  }));

  const byId = new Map();
  for (const source of sources) {
    let content = null;
    let sourcePath = null;
    for (const candidate of source.candidates) {
      content = await readText(candidate);
      if (content) {
        sourcePath = candidate;
        break;
      }
    }
    if (!content) continue;
    source.path = sourcePath;
    for (const id of source.kind === 'prd' ? extractPrdAcIds(content) : extractAcIds(content)) {
      if (!byId.has(id)) {
        byId.set(id, { id, sources: [] });
      }
      byId.get(id).sources.push({
        kind: source.kind,
        file: toRel(targetDir, source.path)
      });
    }
  }

  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

// A handoff can list explicitly manual ACs as still unverified. It never
// turns them into coverage or changes the acceptance audit verdict.
async function manualCriteria(targetDir, slug) {
  const entries = await collectDeclaredEvidence(targetDir, slug);
  return new Set([...entries].filter(([, text]) => !declaresAutomated(text)).map(([ac]) => ac.toUpperCase()));
}

async function auditAcceptanceCriteriaTests(targetDir, slug, options = {}) {
  const requireCriteria = Boolean(options.requireCriteria);
  const requireAssertions = Boolean(options.requireAssertions);
  const acceptQaEvidence = Boolean(options.acceptQaEvidence);
  const criteria = await collectAcceptanceCriteria(targetDir, slug);
  const { files: testFiles, scope: testScope } = await collectTestFiles(targetDir, slug);
  const testContents = await readTestContents(targetDir, testFiles);

  const contract = await readHarnessContract(targetDir, slug);
  const harnessReport = await readHarnessReport(targetDir, slug);
  // Walkthroughs driven through a real browser (browser:run --slug) are
  // automated evidence too: the script is the reproduction, the report the
  // per-AC verdict. Read once, consulted per criterion.
  const browserEvidence = readBrowserEvidence(targetDir, slug);
  const qaEvidence = acceptQaEvidence
    ? await collectQaEvidence(targetDir, slug)
    : new Map();
  const declaredEvidence = acceptQaEvidence
    ? await collectDeclaredEvidence(targetDir, slug)
    : new Map();
  const items = criteria.map((criterion) => {
    const testEvidence = testEvidenceFor(criterion.id, testContents, { requireAssertions });
    const weakEvidence = requireAssertions ? weakTestEvidenceFor(criterion.id, testContents) : [];
    const harnessEvidence = harnessEvidenceFor(criterion.id, contract, harnessReport).map((e) => ({
      ...e,
      file: e.file.replace('{slug}', slug)
    }));
    const declared = declaredEvidence.get(criterion.id.toLowerCase());
    const manualDeclared = Boolean(declared) && !declaresAutomated(declared);
    const qaRow = manualDeclared ? qaEvidence.get(criterion.id.toLowerCase()) : undefined;
    const qaRowEvidence = qaRow
      ? [{
        file: qaRow.file,
        evidence: `QA report records concrete PASS evidence for ${criterion.id} (PRD declares manual verification: ${declared})`
      }]
      : [];
    const browserRows = browserEvidenceFor(criterion.id, browserEvidence);
    const evidence = [...testEvidence, ...harnessEvidence, ...browserRows, ...qaRowEvidence];
    return {
      ac: criterion.id,
      status: evidence.length > 0 ? 'covered' : (weakEvidence.length > 0 ? 'weak' : 'missing'),
      sources: criterion.sources,
      evidence,
      weak_evidence: weakEvidence
    };
  });

  await applyScopeDecisions(targetDir, slug, items, acceptQaEvidence);
  const missingItems = items.filter((item) => !['covered', 'deferred', 'out_of_scope'].includes(item.status));
  const noCriteria = requireCriteria && items.length === 0;
  // The oracle of the AC-cited tests: an "assertion signal" near the AC proved a
  // test ASSERTS something; it never said whether the expected value came from
  // the AC or from the output the code produced. A tautology, a test marked
  // expected-to-fail, a skip, a snapshot or `undefined` asserted as correct is
  // measured here for QA and Dev — the coverage verdict (`ok`) is unchanged.
  const oracle = auditTestOracles(criteria, testContents);
  const summary = {
    acs_total: items.length,
    deferred: items.filter(item => item.status === 'deferred').length,
    out_of_scope: items.filter(item => item.status === 'out_of_scope').length,
    covered: items.filter((item) => item.status === 'covered').length,
    missing: items.filter((item) => item.status === 'missing').length,
    weak: items.filter((item) => item.status === 'weak').length,
    criteria_required: requireCriteria,
    assertion_signals_required: requireAssertions,
    qa_evidence_accepted: acceptQaEvidence,
    browser_covered: items.filter((item) => item.evidence.some((e) => e.kind === 'browser')).length,
    test_files_scanned: testContents.length,
    oracle_defects: oracle.tautological + oracle.expected_failure_markers
  };

  return {
    ok: !noCriteria && missingItems.length === 0 && testScope.issues.length === 0,
    feature: slug,
    audited_at: new Date().toISOString(),
    test_scope: testScope,
    policy: {
      require_criteria: requireCriteria,
      require_assertions: requireAssertions,
      accept_qa_evidence: acceptQaEvidence
    },
    summary,
    oracle,
    items,
    missing: noCriteria
      ? ['<no acceptance criteria declared>']
      : missingItems.map((item) => item.ac)
  };
}

async function readTestContents(targetDir, testFiles) {
  const testContents = [];
  for (const filePath of testFiles) {
    const content = await readText(filePath);
    if (content !== null) {
      testContents.push({ file: toRel(targetDir, filePath), content });
    }
  }
  return testContents;
}

// A check the owner set aside owes no test either, unless the PRD named the
// test: what was set aside is the live check, not the part that runs here. An
// unreadable register authorizes nothing.
async function deferWaivedCriteria(targetDir, slug, items) {
  const waived = await waivedCriteria(targetDir, slug).catch(() => new Set());
  if (!waived.size) return;
  const declared = await collectDeclaredEvidence(targetDir, slug);
  for (const item of items) {
    const promised = NAMED_TEST.test(declared.get(item.ac.toLowerCase()) || '');
    if (waived.has(item.ac.toUpperCase()) && item.status !== 'covered' && !promised) item.status = 'deferred';
  }
}

// Two decisions release an AC from owing a test: a follow-up deferred at
// close time (only when QA evidence is accepted) and a CAP the PRD moved out
// of this delivery. A covered AC stays covered.
async function applyScopeDecisions(targetDir, slug, items, acceptQaEvidence) {
  let deferredAcs = [];
  if (acceptQaEvidence) {
    const { evaluateFollowups } = require('./delivery-followups');
    const disposition = await evaluateFollowups(targetDir, slug);
    if (disposition.eligible) deferredAcs = disposition.deferred_acs;
    await deferWaivedCriteria(targetDir, slug, items);
  }
  for (const item of items) if (deferredAcs.includes(item.ac.toUpperCase())) item.status = 'deferred';
  const outOfScope = await collectOutOfScopeAcs(targetDir, slug);
  for (const item of items) {
    const scope = outOfScope.get(item.ac.toUpperCase());
    if (scope && item.status !== 'covered') Object.assign(item, { status: 'out_of_scope', scope });
  }
}

function auditTestOracles(criteria, testContents) {
  const { analyzeTestOracle } = require('./test-oracle-lint');
  const relevant = criteria.length === 0
    ? []
    : testContents.filter((item) => criteria.some((criterion) => mentionsAcId(item.content, criterion.id, item.file)));
  const result = analyzeTestOracle({ files: relevant, mode: 'audit' });
  return { ...result.metrics, issues: result.issues, warnings: result.warnings };
}

module.exports = {
  AC_ID_RE,
  extractAcIds,
  isTestFile,
  mentionsAcId,
  hasAssertionNearAc,
  collectAcceptanceCriteria,
  manualCriteria,
  auditAcceptanceCriteriaTests
};
