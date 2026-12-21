'use strict';

/**
 * aioson harness:check [path] --slug=<slug> [--criteria=C1,C2] [--timeout=<ms>]
 * [--jobs=<n>] [--changed | --pending] [--dry-run] [--detach | --status | --halt] [--json]
 * — runner standalone e determinístico de criteria[].verification.
 *
 * Executa os checks executáveis do contrato FORA do self:loop, para consumo
 * pelo @validator (verificação binária antes de julgamento LLM), pelo @dev
 * (feedback rápido pré-done) ou por CI. Reusa runCriteria/executeInSandbox —
 * NÃO cria runner novo.
 *
 * `--changed` repete só os checks que as mudanças desde o último verde afetam,
 * pelo que cada um declara em `reads`; `--pending`, os que não estão verdes
 * neste código; sem eles, roda todos. `--detach` roda os pendentes em segundo
 * plano, `--status` diz onde estão e `--halt` encerra (src/harness/check-control.js).
 * Uma execução por feature: quem chega depois espera a que está em curso.
 *
 * Read-only sobre progress.json: quem muda estado do circuito continua sendo
 * o ciclo harness:validate/apply-validation. Persiste o resultado em
 * `last-check-output.json` no plan dir (espelha a convenção
 * last-validator-output.json) e emite telemetria criteria_check_failed
 * (best-effort, nunca quebra).
 */

const fs = require('node:fs');
const path = require('node:path');

const { validateContract, resolveContract, isTodoPlaceholder } = require('../harness/contract-schema');
const { proveCriteria, planCriteria } = require('../harness/check-evidence');
const { controlRun } = require('../harness/check-control');
const { someOf } = require('../harness/check-reads');
const { checkNote, progressLine, repeatLines, parallelAdvice, readsAdvice, planHints, printPlan } = require('../harness/check-report');
const { evaluateStaticCriteria, isStaticCriterion } = require('../harness/static-criteria');
const { emitGuardEvent } = require('../harness/guard-events');
const { findActiveContract } = require('../harness/active-contract');
const { checkContractIntegrity } = require('../harness/contract-integrity');
const { detectRuntimeFeature, gitChangedFiles } = require('../harness/detect-runtime-feature');
const { resolveTargetDir } = require('../lib/project-root');

function readProgressSignals(planDir) {
  // Same progress fields the contract-integrity gate consults, so standalone
  // `harness:check` detects the identical migration surface (completed_steps +
  // changed_files + touched_files) the workflow finalize / feature:close gate does.
  try {
    const progressPath = path.join(planDir, 'progress.json');
    if (!fs.existsSync(progressPath)) return [];
    const progress = JSON.parse(fs.readFileSync(progressPath, 'utf8'));
    return [progress.completed_steps, progress.changed_files, progress.touched_files]
      .flatMap((value) => (Array.isArray(value) ? value : []));
  } catch {
    return [];
  }
}

// A closed feature keeps its contract in the archive. An urgent correction
// still has to run it, and the record of the delivery is not rewritten.
function planFolder(targetDir, slug) {
  const open = path.join(targetDir, '.aioson', 'plans', slug);
  const closed = path.join(targetDir, '.aioson', 'context', 'done', slug, 'plans');
  const has = (folder) => fs.existsSync(path.join(folder, 'harness-contract.json'));
  return !has(open) && has(closed) ? { planDir: closed, archived: true } : { planDir: open, archived: false };
}

function resolveSlug(targetDir, options) {
  const explicit = String(options.slug || options.feature || '').trim();
  if (explicit) return explicit;
  try {
    const active = findActiveContract(targetDir);
    return active ? active.slug : '';
  } catch {
    return '';
  }
}

function holdsWholeRun(planDir, total) {
  try {
    const stored = JSON.parse(fs.readFileSync(path.join(planDir, 'last-check-output.json'), 'utf8'));
    return stored.ok === true && stored.checks.length === total;
  } catch {
    return false;
  }
}

// Which earlier proof counts: none for the command alone, the checks no change
// touches with `--changed`, and what a gate asks for.
function acceptedProof(options) {
  if (options.changed) return 'reads';
  return options.pending ? 'content' : options.reuse;
}

// `--dry-run`: what would run side by side and for how long, from the last measures.
async function showPlan({ targetDir, slug, criteria, contract, options, logger }) {
  const measured = await planCriteria({ targetDir, slug, criteria, contract, reuse: acceptedProof(options), jobs: options.jobs });
  const plan = { ...measured, hints: planHints(measured) };
  if (options.json) logger.log(JSON.stringify({ ok: true, slug, dry_run: true, plan }, null, 2));
  else printPlan(logger, slug, plan);
  return { ok: true, slug, dry_run: true, plan };
}

// A reused pass has no output of its own: the file keeps the run it cites,
// unless a partial run replaced it since. Persistência é conveniência, não
// gate — reporta sem falhar o run.
function persistReport({ planDir, archived }, report, logger) {
  if (archived) return;
  if (report.reused && report.ok && holdsWholeRun(planDir, report.checks.length)) return;
  try {
    fs.mkdirSync(planDir, { recursive: true });
    fs.writeFileSync(path.join(planDir, 'last-check-output.json'), JSON.stringify(report, null, 2), 'utf8');
  } catch (err) {
    logger.error(`Could not persist last-check-output.json: ${err.message}`);
  }
}

// What strict mode refuses: a contract nothing can run, and a binary criterion
// without a way to be verified.
function verificationDebt(criteria, checkable) {
  const errors = [];
  if (criteria.length > 0 && checkable === 0) errors.push('strict mode requires at least one executable or static (SG-*) verification criterion');
  const binaryWithoutVerification = criteria.filter(
    (c) => c && c.binary === true && !(typeof c.verification === 'string' && c.verification.trim()) && !isStaticCriterion(c)
  );
  if (binaryWithoutVerification.length > 0) errors.push(`strict mode requires verification for binary criteria: ${binaryWithoutVerification.map((c) => c.id).join(', ')}`);
  return errors;
}

// `--criteria=C1,C3`: those of the contract, and the ids it does not have.
function selectCriteria(all, asked) {
  if (!asked) return { criteria: all, missing: [] };
  const wanted = new Set(String(asked).split(',').map((id) => id.trim()).filter(Boolean));
  const criteria = all.filter((c) => c && wanted.has(c.id));
  const found = new Set(criteria.map((c) => c.id));
  return { criteria, missing: [...wanted].filter((id) => !found.has(id)) };
}

// `--dry-run` plans, and `--detach`, `--status` and `--halt` drive the run in
// the background; none of them runs a check here.
function answerWithoutRunning(scope) {
  const { options } = scope;
  if (options['dry-run']) return showPlan(scope);
  return options.detach || options.status || options.halt ? controlRun(scope) : null;
}

// The executable checks, announced as they are planned, waited for and ended.
function runChecks({ targetDir, slug, criteria, contract, options, logger }) {
  const announce = options.onProgress || logger.error.bind(logger);
  return proveCriteria({
    targetDir, slug, criteria, contract,
    reuse: acceptedProof(options),
    settle: Boolean(options.reuse),
    timeout: options.timeout,
    jobs: options.jobs,
    onMoved: files => announce(`[Contract Checks] ${someOf(files)} changed while the checks ran; what it touches runs again on the code as it is now.`),
    onPlan: (repeats, total) => repeatLines(repeats, total).forEach(announce),
    onWait: run => announce(run.slug === slug
      ? `[Contract Checks] Waiting for the run of these checks started at ${run.started_at} (process ${run.pid}); what it proves is not run again.`
      : `[Contract Checks] Waiting for the checks of ${run.slug}, running since ${run.started_at}: one run at a time in a project.`),
    onFinish: (check, board) => announce(progressLine(check, board))
  });
}

// A halted run reports what ended and records nothing else: no verdict, no file.
function haltedReport({ slug, options, logger }, checks) {
  const report = { ok: false, slug, halted: true, checks };
  if (options.json) logger.log(JSON.stringify(report, null, 2));
  else logger.error('Halted: what ended green stays proven; nothing else was recorded.');
  return report;
}

async function runHarnessCheck({ args, options = {}, logger, t }) {
  const targetDir = resolveTargetDir(args);
  const slug = resolveSlug(targetDir, options);

  if (!slug) {
    logger.error(t('errors.missing_slug') || 'Error: --slug is required');
    return { ok: false, error: 'missing_slug' };
  }

  const { planDir, archived } = planFolder(targetDir, slug);
  const contractPath = path.join(planDir, 'harness-contract.json');

  if (!fs.existsSync(contractPath)) {
    logger.error(t('harness.contract_not_found', { slug }) || `Contract not found for slug: ${slug}`);
    return { ok: false, error: 'contract_not_found', slug };
  }

  let contract;
  try {
    contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
  } catch (err) {
    logger.error(`Invalid JSON in contract: ${err.message}`);
    return { ok: false, error: 'invalid_json', slug, detail: err.message };
  }

  const schemaResult = validateContract(contract);
  if (!schemaResult.ok) {
    const first = schemaResult.errors[0];
    logger.error(`Contract schema invalid: ${first.field} — ${first.reason}`);
    await emitGuardEvent(targetDir, {
      eventType: 'contract_invalid',
      agent: 'harness-check',
      message: `${first.field}: ${first.reason}`,
      payload: { slug }
    });
    return { ok: false, error: 'contract_schema_invalid', slug, errors: schemaResult.errors };
  }

  const resolved = resolveContract(contract);

  // ── Contract-integrity precheck (§2c, deterministic core of @validator Step 0) ──
  // A runtime feature whose contract has no RG-* criterion, or that pads binary
  // criteria with duplicate verification commands, cannot prove the app runs.
  // Detection only fires on signals the framework locates reliably (prototype
  // manifest, migration steps); the Play has_api trigger stays with @validator.
  const detected = detectRuntimeFeature(targetDir, slug, {
    completedSteps: readProgressSignals(planDir),
    changedFiles: gitChangedFiles(targetDir)
  });
  // harness:check always runs against an existing contract, so tree evidence
  // keeps git-parity strictness here (merged with attributable signals); the
  // advisory split only softens the gate's missing-contract path.
  const runtime = {
    ...detected,
    isRuntimeFeature: detected.isRuntimeFeature || detected.advisorySignals.length > 0,
    signals: [...detected.signals, ...detected.advisorySignals]
  };
  const integrity = checkContractIntegrity(contract, { isRuntimeFeature: runtime.isRuntimeFeature });
  for (const err of integrity.errors) {
    await emitGuardEvent(targetDir, {
      eventType: 'contract_integrity_failed',
      agent: 'harness-check',
      message: `${err.code}: ${err.message}`,
      payload: { slug, code: err.code, signals: runtime.signals }
    });
  }

  const { criteria, missing } = selectCriteria(resolved.criteria, options.criteria);
  if (missing.length) {
    logger.error(t('harness.check_unknown_criteria', { ids: missing.join(', ') }) || `Unknown criteria ids: ${missing.join(', ')}`);
    return { ok: false, error: 'unknown_criteria', slug, missing };
  }

  // TODO placeholders (harness:init stub) are valid-by-schema but unfilled:
  // never execute them as shell commands — each one is reported as an explicit
  // "fill in the command" failure below.
  const todoCriteria = criteria.filter((c) => c && isTodoPlaceholder(c.verification));
  const executable = criteria.filter(
    (c) => c && typeof c.verification === 'string' && c.verification.trim()
      && !isTodoPlaceholder(c.verification)
  );
  // Static (SG-*) criteria are deterministically checkable too — they are NOT
  // "skipped / @validator-judged", so exclude them from that count and from the
  // strict-mode verification-debt checks below.
  const staticCriteria = criteria.filter((c) => isStaticCriterion(c));
  const skipped = criteria.length - executable.length - staticCriteria.length - todoCriteria.length;
  const strict = Boolean(options.strict);
  const strictErrors = strict ? verificationDebt(criteria, executable.length + staticCriteria.length) : [];

  const scope = { targetDir, slug, criteria: executable, contract: resolved.criteria, options, logger };
  const answer = answerWithoutRunning(scope);
  if (answer) return answer;
  const { checks, halted, provenance } = await runChecks(scope);
  if (halted) return haltedReport(scope, checks);
  const advice = parallelAdvice(slug, executable, checks) || readsAdvice(slug, executable, checks);
  const failed = checks.filter((c) => !c.ok);

  const placeholderErrors = todoCriteria.map((c) => ({
    id: c.id,
    message: `${c.id}: verification is a TODO placeholder — replace it with the real command in .aioson/plans/${slug}/harness-contract.json (or delete the criterion if it does not apply)`
  }));

  // SG-* static criteria — build-independent (fs + RegExp + parse), evaluated on
  // every run (cheap). They gate the report just like executable criteria.
  const staticResult = evaluateStaticCriteria({ criteria, cwd: targetDir });
  const staticFailed = staticResult.checks.filter((c) => !c.ok);

  for (const check of failed) {
    await emitGuardEvent(targetDir, {
      eventType: 'criteria_check_failed',
      agent: 'harness-check',
      message: `${check.id}: exit ${check.exitCode}${check.timedOut ? ' (timeout)' : ''}`,
      payload: { slug, criterion_id: check.id, exit_code: check.exitCode, signature: check.signature }
    });
  }
  for (const check of staticFailed) {
    await emitGuardEvent(targetDir, {
      eventType: 'criteria_check_failed',
      agent: 'harness-check',
      message: `${check.id}: ${check.detail}`,
      payload: { slug, criterion_id: check.id, kind: 'static' }
    });
  }
  for (const todo of placeholderErrors) {
    await emitGuardEvent(targetDir, {
      eventType: 'criteria_check_failed',
      agent: 'harness-check',
      message: todo.message,
      payload: { slug, criterion_id: todo.id, kind: 'todo_placeholder' }
    });
  }

  const report = {
    ok: failed.length === 0 && staticFailed.length === 0 && strictErrors.length === 0
      && placeholderErrors.length === 0 && integrity.ok && !provenance.moved_files,
    slug,
    checked_at: new Date().toISOString(),
    ...provenance,
    ...(advice ? { advice } : {}),
    strict,
    criteria_total: criteria.length,
    executable_total: executable.length,
    passed: checks.length - failed.length,
    failed: failed.length,
    skipped_no_verification: skipped,
    todo_placeholders: placeholderErrors.map((p) => p.id),
    placeholder_errors: placeholderErrors,
    static_total: staticResult.total,
    static_passed: staticResult.total - staticFailed.length,
    static_failed: staticFailed.length,
    strict_errors: strictErrors,
    integrity: {
      ok: integrity.ok,
      is_runtime_feature: runtime.isRuntimeFeature,
      runtime_signals: runtime.signals,
      errors: integrity.errors,
      warnings: integrity.warnings
    },
    checks,
    static_checks: staticResult.checks
  };

  persistReport({ planDir, archived }, report, logger);

  if (options.json) {
    logger.log(JSON.stringify(report, null, 2));
    return report;
  }

  logger.log(t('harness.check_header', { slug }) || `Harness check — ${slug}`);
  for (const err of integrity.errors) {
    logger.log(`  ✗ contract-integrity (${err.code}): ${err.message}`);
  }
  for (const warn of integrity.warnings) {
    logger.log(`  ⚠ contract-integrity (${warn.code}): ${warn.message}`);
  }
  for (const error of strictErrors) {
    logger.log(`  ✗ ${error}`);
  }
  for (const todo of placeholderErrors) {
    logger.log(`  ✗ ${todo.message}`);
  }
  // SG-* static criteria render on every run — they are build-independent.
  for (const check of staticResult.checks) {
    const mark = check.ok ? '✓' : '✗';
    const extra = check.ok ? ` [${check.files.join(', ')}]` : ` — ${check.detail}`;
    logger.log(`  ${mark} ${check.id} (static)${extra}`);
  }
  if (executable.length === 0) {
    if (staticResult.total > 0) {
      logger.log(`  Static: ${report.static_passed}/${staticResult.total} SG-* passed${skipped > 0 ? ` (${skipped} without verification — judged by @validator)` : ''}.`);
    } else {
      logger.log(t('harness.check_no_executable', { total: criteria.length }) || `  No criteria with verification commands (${criteria.length} criteria total). @validator judges them all.`);
    }
    return report;
  }
  for (const check of checks) {
    const mark = check.ok ? '✓' : '✗';
    const note = checkNote(check);
    logger.log(`  ${mark} ${check.id} — ${check.command}${note ? ` (${note})` : ''} [${check.durationMs}ms]`);
  }
  if (advice) logger.log(`  ${advice}`);
  logger.log(
    t('harness.check_summary', { passed: report.passed, executable: executable.length, skipped }) ||
    `  Checks: ${report.passed}/${executable.length} passed (${skipped} without verification — judged by @validator)`
  );
  if (staticResult.total > 0) {
    logger.log(`  Static: ${report.static_passed}/${staticResult.total} SG-* passed.`);
  }
  return report;
}

module.exports = { runHarnessCheck };
