'use strict';

/**
 * workflow-gates — technical compilation/test gates enforced by the workflow engine.
 *
 * DEV proves what it hands over: compilation plus, when the project wrote no
 * `.aioson/quality.json`, the detected verification. QA owns the verdict and
 * reuses every check that already passed on the same tree. Successful evidence
 * is reused only while the git-backed implementation fingerprint and selected
 * commands remain unchanged.
 */

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execSync } = require('node:child_process');
const { readFileSafe, fileExists } = require('./preflight-engine');
const { ensureDir } = require('./utils');
const { readConfiguration, runChecks } = require('./lib/quality/checks');
const {
  computeImplementationFingerprint,
  snapshotImplementationTree,
  describeTreeChange,
  checkIdentity,
  MAX_FINGERPRINT_FILE_BYTES,
  MAX_FINGERPRINT_TOTAL_BYTES
} = require('./lib/implementation-fingerprint');

// A runner prints what failed, and its summary, last: the block keeps a short
// head (the command banner) and the whole tail, and says how much it left out.
const OUTPUT_HEAD_LINES = 10;
const OUTPUT_TAIL_LINES = 70;
const EVIDENCE_RELATIVE_PATH = '.aioson/runtime/technical-evidence.json';
const MAX_EVIDENCE_ENTRIES = 20;
const MAX_CHECK_ENTRIES = 40;
// A phase boundary runs its checks inside the conversation, so it only runs
// what the last measure says fits this budget; the rest waits for DEV's end.
const DEFAULT_PHASE_PROOF_BUDGET_MS = 60000;

async function detectStack(targetDir) {
  const checks = [];

  // TypeScript
  if (await fileExists(path.join(targetDir, 'tsconfig.json'))) {
    checks.push({ id: 'tsc', kind: 'compile', name: 'TypeScript compilation', command: 'npx tsc --noEmit', files: ['tsconfig.json'] });
  }

  // Rust
  if (await fileExists(path.join(targetDir, 'Cargo.toml'))) {
    checks.push({ id: 'cargo-check', kind: 'compile', name: 'Rust compilation', command: 'cargo check', files: ['Cargo.toml'] });
    checks.push({ id: 'cargo-test', kind: 'verify', name: 'Rust tests', command: 'cargo test', files: ['Cargo.toml'], optional: true });
  }

  // Node.js / package.json based
  const pkgPath = path.join(targetDir, 'package.json');
  if (await fileExists(pkgPath)) {
    const pkgRaw = await readFileSafe(pkgPath);
    let pkg = null;
    try { pkg = JSON.parse(pkgRaw); } catch { /* ignore */ }

    if (pkg && pkg.scripts) {
      const scripts = pkg.scripts;
      const isRunnable = (script) => typeof script === 'string' && !/\becho\b/i.test(script);
      if (isRunnable(scripts.ci)) {
        checks.push({ id: 'npm-ci', kind: 'verify', name: 'npm ci verification', command: 'npm run ci', files: ['package.json'], optional: true });
      } else if (isRunnable(scripts['test:ci'])) {
        checks.push({ id: 'npm-test-ci', kind: 'verify', name: 'npm test:ci', command: 'npm run test:ci', files: ['package.json'], optional: true });
      } else {
        if (isRunnable(scripts.test)) {
          checks.push({ id: 'npm-test', kind: 'verify', name: 'npm test', command: 'npm test', files: ['package.json'], optional: true });
        } else if (isRunnable(scripts['test:unit'])) {
          checks.push({ id: 'npm-test-unit', kind: 'verify', name: 'npm test:unit', command: 'npm run test:unit', files: ['package.json'], optional: true });
        }
        if (isRunnable(scripts.lint)) {
          checks.push({ id: 'npm-lint', kind: 'verify', name: 'npm lint', command: 'npm run lint', files: ['package.json'], optional: true });
        }
      }
    }
  }

  // Python
  if (await fileExists(path.join(targetDir, 'pytest.ini')) || await fileExists(path.join(targetDir, 'pyproject.toml'))) {
    checks.push({ id: 'pytest', kind: 'verify', name: 'Pytest', command: 'pytest', files: ['pytest.ini', 'pyproject.toml'], optional: true });
  }

  return checks;
}

function truncateOutput(stdout, stderr) {
  const combined = [stdout, stderr].filter(Boolean).join('\n').trim();
  if (!combined) return '';
  const lines = combined.split('\n');
  const omitted = lines.length - OUTPUT_HEAD_LINES - OUTPUT_TAIL_LINES;
  if (omitted <= 0) return combined;
  return [
    ...lines.slice(0, OUTPUT_HEAD_LINES),
    `... (${omitted} line(s) omitted; the end of the output follows)`,
    ...lines.slice(-OUTPUT_TAIL_LINES)
  ].join('\n');
}

function runCheck(targetDir, check) {
  const startedAt = Date.now();
  try {
    const stdout = execSync(check.command, {
      cwd: targetDir,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      timeout: 300000, // 5 minutes
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return {
      ok: true,
      status: 'pass',
      exit_code: 0,
      check: check.id,
      name: check.name,
      command: check.command,
      duration_ms: Date.now() - startedAt,
      output: truncateOutput(stdout, '')
    };
  } catch (err) {
    return {
      ok: false,
      status: Number.isInteger(err.status) ? 'fail' : 'error',
      exit_code: err.status ?? null,
      check: check.id,
      name: check.name,
      command: check.command,
      duration_ms: Date.now() - startedAt,
      output: truncateOutput(err.stdout || '', err.stderr || '')
    };
  }
}

function hashParts(parts) {
  const hash = crypto.createHash('sha256');
  for (const part of parts) {
    hash.update(Buffer.isBuffer(part) ? part : Buffer.from(String(part)));
    hash.update('\0');
  }
  return hash.digest('hex');
}


// `entries` holds one result per stage and check set; `checks` holds the last
// measure of each check on its own, whatever stage ran it.
function normalizeEvidence(parsed) {
  const valid = parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object';
  if (!valid) return { version: 1, entries: {}, checks: {} };
  const checks = parsed.checks && typeof parsed.checks === 'object' && !Array.isArray(parsed.checks) ? parsed.checks : {};
  return { ...parsed, checks };
}

async function readEvidence(targetDir) {
  try {
    return normalizeEvidence(JSON.parse(await fs.readFile(path.join(targetDir, EVIDENCE_RELATIVE_PATH), 'utf8')));
  } catch {
    return normalizeEvidence(null);
  }
}

function newestEntries(entries, limit) {
  return Object.fromEntries(Object.entries(entries)
    .sort(([, left], [, right]) => String(right.completed_at || '').localeCompare(String(left.completed_at || '')))
    .slice(0, limit));
}

async function writeEvidence(targetDir, payload) {
  const evidencePath = path.join(targetDir, EVIDENCE_RELATIVE_PATH);
  await ensureDir(path.dirname(evidencePath));
  await fs.writeFile(evidencePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

function evidenceKey(stage, checks) {
  return hashParts([stage, JSON.stringify(checks.map(checkIdentity))]);
}

// One check, whatever stage runs it: the command and its enforcement policy.
function checkLedgerKey(check) {
  const [id, command, , required, timeout] = checkIdentity(check);
  return hashParts(['check', JSON.stringify([id, command, required, timeout])]);
}

// The tree alone, with no command in it: one value for DEV and for QA.
function treeIdentity(targetDir) {
  return computeImplementationFingerprint(targetDir, []);
}

// A check that passed on this exact tree is proven for every stage: what DEV
// ran is QA's evidence until a file changes.
function provenResult(entry, tree) {
  const proven = tree && entry && entry.status === 'pass' && entry.tree === tree && entry.result;
  return proven ? { ...entry.result, cached: true } : null;
}

// What the gate knows before it runs: the stage entries, the last measure of
// each check, and the tree those measures are compared with.
async function openLedger(targetDir, options) {
  if (options.ledger) return options.ledger;
  const usable = options.cache !== false;
  const evidence = usable ? await readEvidence(targetDir) : normalizeEvidence(null);
  return {
    evidence,
    tree: usable ? treeIdentity(targetDir) : null,
    entry: check => evidence.checks[checkLedgerKey(check)] || null
  };
}

// The last measure of one check: how it ended, how long it took, the tree it
// ran on, and when it was last seen green in this project.
function ledgerEntry(previous, result, tree, completedAt, reusable) {
  const passed = result.status === 'pass';
  return {
    id: result.check,
    status: result.status,
    duration_ms: Number.isFinite(result.duration_ms) ? result.duration_ms : null,
    tree: tree || null,
    completed_at: completedAt,
    last_pass_at: passed ? completedAt : (previous && previous.last_pass_at) || null,
    ...(passed && tree && reusable ? { result } : {})
  };
}

// One read and one write per gate run: the stage entry (a pass on this
// fingerprint) and the ledger line of every check that actually ran.
async function recordEvidence(targetDir, { cacheKey, entry, selection, results, tree, completedAt }) {
  const evidence = await readEvidence(targetDir);
  if (entry) evidence.entries[cacheKey] = entry;
  evidence.entries = newestEntries(evidence.entries, MAX_EVIDENCE_ENTRIES);
  const byId = new Map(selection.checks.map(check => [check.id, check]));
  for (const result of results) {
    const check = byId.get(result.check);
    if (!check || result.cached || result.status === 'not_run') continue;
    const key = checkLedgerKey(check);
    evidence.checks[key] = ledgerEntry(evidence.checks[key], result, tree, completedAt, !selection.configured);
  }
  evidence.checks = newestEntries(evidence.checks, MAX_CHECK_ENTRIES);
  await writeEvidence(targetDir, evidence);
}

// DEV proves what it hands over. A project that wrote `.aioson/quality.json`
// owns its commands: its dev-stage checks (selected before this) or, with
// none, only the detected compile step run at DEV.
function selectDevChecks(detected, hasConfiguration) {
  const compile = detected.filter(check => check.kind === 'compile');
  const checks = hasConfiguration ? compile : [...compile, ...detected.filter(check => check.kind === 'verify')];
  return { checks, reason: 'No compile gate for this stack; focused implementation checks remain DEV-owned.' };
}

// A caller that can only afford some of the detected checks names them; a
// configured set runs whole (its runner takes the stage, not a list).
function narrowSelection(selection, only) {
  if (!only || selection.configured) return selection;
  return { ...selection, checks: selection.checks.filter(check => only.includes(check.id)) };
}

async function selectTechnicalChecks(targetDir, stage) {
  const configuration = ['dev', 'qa'].includes(stage)
    ? await readConfiguration(path.join(targetDir, '.aioson/quality.json'), false) : null;
  const detected = await detectStack(targetDir);
  if (!detected.length && !configuration) return { checks: [], reason: 'No detectable stack — skipping technical gate.' };
  const configured = configuration?.checks.filter(check => (check.stage || 'qa') === stage) || [];
  if (configuration && (stage === 'qa' || configured.length)) {
    return { checks: configured, configured: true, reason: 'No configured verification command for this stage.' };
  }
  if (stage === 'dev') return selectDevChecks(detected, Boolean(configuration));
  if (stage === 'qa') {
    const verification = detected.filter(check => check.kind === 'verify');
    return { checks: verification.length ? verification : detected.filter(check => check.kind === 'compile'), reason: 'No comprehensive verification command detected.' };
  }
  return { checks: [], reason: 'No technical gate for this stage.' };
}

function unfinishedResult(check) {
  return {
    ok: false, status: 'not_run', blocking: false, exit_code: null, check: check.id, name: check.name,
    command: check.command, duration_ms: 0, output: '', reason: 'its last run did not finish'
  };
}

// At DEV a detected verification that could not finish (it timed out, or it
// never started) proves nothing either way: QA owns that verdict. DEV names
// it and moves on, and does not pay for the same hang a second time.
function measureDetectedCheck(targetDir, stage, check, ledger, announce) {
  const previous = ledger.entry(check);
  const proven = provenResult(previous, ledger.tree);
  if (proven) return proven;
  const advisory = stage === 'dev' && check.kind === 'verify';
  if (advisory && previous && previous.status === 'error') return unfinishedResult(check);
  announce(runningLine(check.command, previous));
  const result = runCheck(targetDir, check);
  return advisory && result.status === 'error' ? { ...result, blocking: false } : result;
}

// Said before a check starts: the command that completes a stage is silent
// while the suite runs, and a caller that gives it two minutes kills a
// three-minute suite without learning what it was waiting for.
function runningLine(what, previous) {
  const known = previous && Number.isFinite(previous.duration_ms);
  return `[Technical Gate] running ${what} — ${known ? `its last run here took ${seconds(previous.duration_ms)}` : 'not measured here yet, a suite can take minutes'}; this command returns when it ends.`;
}

// The last measured total of a configured set, when every check has a measure.
function knownTotal(selection, ledger) {
  const durations = selection.checks.map(check => (ledger.entry(check) || {}).duration_ms);
  return durations.every(Number.isFinite) ? { duration_ms: durations.reduce((sum, ms) => sum + ms, 0) } : null;
}

function measureDetectedChecks(targetDir, stage, selection, ledger, announce) {
  const results = selection.checks.map(check => measureDetectedCheck(targetDir, stage, check, ledger, announce));
  const blockers = results.filter(result => !result.ok && result.blocking !== false);
  const unproven = results.filter(result => !result.ok && result.blocking === false);
  const failed = blockers.some(result => result.status === 'error') ? 'error' : 'fail';
  return {
    ok: !blockers.length,
    status: blockers.length ? failed : unproven.length ? 'warn' : 'pass',
    results,
    reasons: blockers.map(result => result.name + ' failed'),
    warnings: unproven.map(result => `${result.name} proved nothing at DEV (${result.reason || 'it did not finish'}); QA runs it.`),
    fingerprint: null,
    result_path: null
  };
}

async function measureTechnicalChecks(targetDir, stage, selection, ledger, announce) {
  if (!selection.configured) return measureDetectedChecks(targetDir, stage, selection, ledger, announce);
  announce(runningLine(`${selection.checks.length} configured check(s): ${selection.checks.map(check => check.id).join(', ')}`, knownTotal(selection, ledger)));
  const measured = await runChecks(targetDir, { stage });
  const results = await Promise.all(measured.result.checks.map(async result => {
    const log = JSON.parse(await fs.readFile(path.join(targetDir, result.log), 'utf8'));
    return { ...result, check: result.id, name: result.id, command: JSON.stringify(result.argv), ok: result.status === 'pass', output: truncateOutput(log.stdout, log.stderr) };
  }));
  const reasons = results.filter(result => !result.ok && result.required).map(result => result.name + ' ' + result.status);
  if (measured.result.reason) reasons.push(measured.result.reason);
  if (!measured.ok && !reasons.length) reasons.push('No configured checks executed.');
  return { ok: measured.ok, status: measured.result.status, results, reasons, warnings: [], fingerprint: measured.result.source.fingerprint, result_path: measured.output };
}

// A pass recorded for this stage, these commands and this exact tree.
function cachedStageResult(evidence, cacheKey, fingerprint, stage) {
  const cached = fingerprint ? evidence.entries[cacheKey] : null;
  const usable = cached && cached.ok === true && cached.status === 'pass' && cached.fingerprint === fingerprint && Array.isArray(cached.results);
  if (!usable) return null;
  return {
    ok: true, status: 'pass', stage, cached: true, fingerprint,
    evidence_path: EVIDENCE_RELATIVE_PATH, result_path: cached.result_path || null,
    completed_at: cached.completed_at,
    results: cached.results.map(result => ({ ...result, cached: true }))
  };
}

// The stage's recorded pass, with the ledger brought back in line: a tree that
// returned to a proven state (a revert) is green again for each of its checks,
// whatever their last measure on another tree said.
async function reuseStageEvidence(targetDir, ledger, { cacheKey, fingerprint, stage, selection }) {
  const cached = cachedStageResult(ledger.evidence, cacheKey, fingerprint, stage);
  if (!cached) return null;
  const stale = selection.checks.some(check => {
    const entry = ledger.entry(check);
    return !entry || entry.status !== 'pass' || entry.tree !== ledger.tree;
  });
  if (stale) {
    // The stored results may themselves be reused ones; here they count as seen.
    const results = ledger.evidence.entries[cacheKey].results.map(result => ({ ...result, cached: false }));
    await recordEvidence(targetDir, { cacheKey, entry: null, selection, results, tree: ledger.tree, completedAt: new Date().toISOString() })
      .catch(() => {});
  }
  return cached;
}

// Taken beside the fingerprint, compared only if the fingerprints differ: it
// is what lets the block say WHICH file moved under the run.
function snapshotBesideFingerprint(targetDir, fingerprint) {
  return fingerprint ? snapshotImplementationTree(targetDir) : null;
}

// The block for failed checks, or for an implementation that moved while they
// ran; a moved tree names the files that changed since the snapshot.
function blockedGateResult(targetDir, { stage, status, measured, fingerprint, finishedFingerprint, sourceChanged, treeBefore }) {
  const sourceChange = sourceChanged ? describeTreeChange(treeBefore, snapshotImplementationTree(targetDir)) : null;
  return {
    ok: false, status, stage, blocked: true, reasons: measured.reasons,
    fingerprint, finished_fingerprint: finishedFingerprint,
    ...(sourceChange ? { source_change: sourceChange } : {}),
    result_path: measured.result_path, results: measured.results
  };
}

async function runTechnicalGate(targetDir, stage, options = {}) {
  if (options.force) return { ok: true, status: 'not_run', stage, forced: true, results: [] };
  let selection;
  try { selection = narrowSelection(await selectTechnicalChecks(targetDir, stage), options.only); }
  catch (error) { return { ok: false, status: 'error', stage, blocked: true, reasons: ['Invalid quality configuration: ' + error.message], results: [] }; }
  if (!selection.checks.length) return { ok: true, status: 'not_run', stage, results: [], reason: selection.reason };

  const checks = selection.checks;
  const fingerprint = options.fingerprint || computeImplementationFingerprint(targetDir, checks);
  const cacheKey = evidenceKey(stage, checks);
  const ledger = await openLedger(targetDir, options);
  const cached = await reuseStageEvidence(targetDir, ledger, { cacheKey, fingerprint, stage, selection });
  if (cached) return cached;

  const treeBefore = snapshotBesideFingerprint(targetDir, fingerprint);
  let measured;
  try { measured = await measureTechnicalChecks(targetDir, stage, selection, ledger, options.onProgress || (() => {})); }
  catch (error) { return { ok: false, status: 'error', stage, blocked: true, reasons: [error.message], results: [] }; }
  const finishedFingerprint = options.fingerprint || computeImplementationFingerprint(targetDir, checks);
  const sourceChanged = fingerprint && (finishedFingerprint !== fingerprint || (measured.fingerprint && measured.fingerprint !== fingerprint));
  if (sourceChanged && !measured.reasons.includes('implementation_changed_during_checks')) measured.reasons.push('implementation_changed_during_checks');
  const status = sourceChanged ? 'error' : measured.status;
  const blocked = !measured.ok || Boolean(sourceChanged);

  const completedAt = new Date().toISOString();
  const entry = stageEvidenceEntry({ stage, fingerprint, status, blocked, completedAt, measured, checks, options });
  await keepEvidence(targetDir, options, {
    cacheKey, entry, selection, results: measured.results, tree: sourceChanged ? null : ledger.tree, completedAt
  });
  if (blocked) return blockedGateResult(targetDir, { stage, status, measured, fingerprint, finishedFingerprint, sourceChanged, treeBefore });
  return {
    ok: true, status, stage, cached: allReused(measured.results), fingerprint,
    evidence_path: entry ? EVIDENCE_RELATIVE_PATH : null,
    result_path: measured.result_path, completed_at: completedAt, results: measured.results,
    ...(measured.warnings.length ? { warnings: measured.warnings } : {})
  };
}

// Nothing ran: every check was already green on this exact tree.
function allReused(results) {
  return results.length > 0 && results.every(result => result.cached === true);
}

// Only a clean pass on a known tree becomes the stage's reusable evidence.
function stageEvidenceEntry({ stage, fingerprint, status, blocked, completedAt, measured, checks, options }) {
  if (blocked || !fingerprint || status !== 'pass' || options.cache === false) return null;
  return {
    stage, fingerprint, ok: true, status, completed_at: completedAt,
    result_path: measured.result_path, checks: checks.map(checkIdentity), results: measured.results
  };
}

// The stage entry is a claim the result repeats (`evidence_path`), so failing
// to write it fails the gate as before; the ledger alone is bookkeeping, and
// losing a line of it never changes a verdict.
async function keepEvidence(targetDir, options, record) {
  if (options.cache === false) return;
  const written = recordEvidence(targetDir, record);
  if (record.entry) await written;
  else await written.catch(() => {});
}

function phaseProofBudget(env = process.env) {
  const raw = env.AIOSON_PHASE_PROOF_BUDGET_MS;
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_PHASE_PROOF_BUDGET_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_PHASE_PROOF_BUDGET_MS;
}

function seconds(ms) {
  return `${Math.max(1, Math.round(ms / 1000))}s`;
}

// Why a check is not run at this boundary, or null when its last measure fits
// what is left of the budget. A check already green on this tree costs nothing.
function deferralReason(entry, tree, remaining) {
  if (provenResult(entry, tree)) return null;
  if (!entry || !Number.isFinite(entry.duration_ms)) return 'not measured in this project yet';
  if (entry.status === 'error') return 'its last run did not finish';
  if (entry.duration_ms > remaining) return `its last run took ${seconds(entry.duration_ms)}, over what the phase budget has left`;
  return null;
}

// Splits the DEV checks into what this boundary runs and what waits for the
// end of DEV. A configured set is whole: one deferred check defers them all.
function planPhaseProof(selection, ledger, budget) {
  const run = [];
  const deferred = [];
  let remaining = budget;
  for (const check of selection.checks) {
    const entry = ledger.entry(check);
    const reason = deferralReason(entry, ledger.tree, remaining);
    if (reason) { deferred.push({ id: check.id, reason }); continue; }
    if (!provenResult(entry, ledger.tree)) remaining -= entry.duration_ms;
    run.push(check);
  }
  if (selection.configured && deferred.length) return { run: [], deferred };
  return { run, deferred };
}

function phaseProofBlock(gate, broken) {
  return [
    '[Phase Proof BLOCKED]',
    `Green before this phase, red now: ${broken.map(result => result.name).join(', ')}`,
    '',
    'Fix it and close the phase again. When this red is intended (the next phase makes it green),',
    'close with --unproven="<why>": the reason goes to the dossier and the end of DEV still blocks on it.',
    '',
    '=== Command output ===',
    ...failedOutputLines(gate.results)
  ].join('\n');
}

/**
 * The proof a phase boundary can afford: the DEV checks whose last measure
 * fits the budget, run on the tree as it stands. It answers `fail` only for a
 * check that was green in this project before and is red now — the phase broke
 * it. Whatever it cannot attribute (never measured, over budget, did not
 * finish, red since always, a tree that moved under the run) is named and
 * left to the end of DEV, where the technical gate decides.
 */
async function runPhaseProof(targetDir, options = {}) {
  const budget = phaseProofBudget(options.env);
  const answer = (status, extra = {}) => ({ status, budget_ms: budget, checks: [], deferred: [], unproven: [], ...extra });
  if (!budget) return answer('off');
  let selection;
  try { selection = await selectTechnicalChecks(targetDir, 'dev'); }
  catch (error) { return answer('unproven', { unproven: ['Invalid quality configuration: ' + error.message] }); }
  if (!selection.checks.length) return answer('not_run', { reason: selection.reason });

  const ledger = await openLedger(targetDir, {});
  const { run, deferred } = planPhaseProof(selection, ledger, budget);
  if (!run.length) return answer('deferred', { deferred });
  const gate = await runTechnicalGate(targetDir, 'dev', { only: run.map(check => check.id), ledger });
  return answer(...phaseProofVerdict(gate, run, ledger, deferred));
}

// Red is attributed to the phase only when the tree stood still under the
// run and the same check was green in this project before.
function phaseProofVerdict(gate, run, ledger, deferred) {
  const byId = new Map(run.map(check => [check.id, check]));
  const checks = gate.results.map(result => ({ id: result.check, status: result.status, cached: result.cached === true, duration_ms: result.duration_ms ?? null }));
  const moved = !gate.ok && gate.reasons.includes('implementation_changed_during_checks');
  const red = gate.results.filter(result => !result.ok && result.status === 'fail' && byId.has(result.check));
  const broken = moved ? [] : red.filter(result => Boolean(ledger.entry(byId.get(result.check))?.last_pass_at));
  if (broken.length) return ['fail', { checks, deferred, broken: broken.map(result => result.check), block: phaseProofBlock(gate, broken) }];
  const unproven = unprovenNotes(gate, red, moved);
  if (unproven.length) return ['unproven', { checks, deferred, unproven }];
  return [deferred.length ? 'partial' : 'pass', { checks, deferred }];
}

function unprovenNotes(gate, red, moved) {
  if (moved) return ['the tree changed while the checks ran (another session or tool wrote to it)'];
  const notes = red.map(result => `${result.name} is red and was not green at its last accepted measure in this project`);
  for (const result of gate.results) {
    if (!result.ok && !red.includes(result)) notes.push(`${result.name} proved nothing at this boundary (${result.reason || 'it did not finish'})`);
  }
  if (!gate.ok && !notes.length) notes.push(...gate.reasons);
  return notes;
}

/**
 * A phase closed with `--unproven` accepted its red checks: they stop counting
 * as "green before" until they are seen green again, so the next boundary does
 * not ask for the same reason. The end of DEV still blocks on them.
 */
async function waivePhaseProof(targetDir) {
  let selection;
  try { selection = await selectTechnicalChecks(targetDir, 'dev'); }
  catch { return []; }
  const evidence = await readEvidence(targetDir);
  const waived = [];
  for (const check of selection.checks) {
    const entry = evidence.checks[checkLedgerKey(check)];
    if (!entry || entry.status !== 'fail' || !entry.last_pass_at) continue;
    entry.last_pass_at = null;
    waived.push(check.id);
  }
  if (waived.length) await writeEvidence(targetDir, evidence).catch(() => {});
  return waived;
}

function failedOutputLines(results) {
  const lines = [];
  for (const r of results) {
    if (!r.ok && r.blocking !== false) {
      lines.push(`\n[${r.name}] ${r.command}`);
      lines.push(r.output || '(no output)');
    }
  }
  return lines;
}

function formatGateError(gateResult) {
  const lines = [
    '[Technical Gate BLOCKED]',
    `Stage: @${gateResult.stage}`,
    'Reasons:',
    ...gateResult.reasons.map((r) => `  - ${r}`),
    ...(gateResult.source_change ? [`    ${gateResult.source_change.message}`] : []),
    '',
    'Fix the errors above before completing this stage.',
    'Use --force to override (not recommended).',
    '',
    '=== Command output ===',
    ...failedOutputLines(gateResult.results)
  ];
  return lines.join('\n');
}

module.exports = {
  MAX_FINGERPRINT_FILE_BYTES,
  MAX_FINGERPRINT_TOTAL_BYTES,
  EVIDENCE_RELATIVE_PATH,
  detectStack,
  computeImplementationFingerprint,
  runTechnicalGate,
  runPhaseProof,
  waivePhaseProof,
  formatGateError
};
