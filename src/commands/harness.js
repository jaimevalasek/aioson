'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createCircuitBreaker } = require('../harness/circuit-breaker');
const { validateContract, isTodoPlaceholder } = require('../harness/contract-schema');
const { resolveTargetDir } = require('../lib/project-root');
const { SAFE_SLUG } = require('../lib/feature-registry');
const { withRegistryLock } = require('../lib/feature-registry-storage');
const { validatorOutputError: validateValidatorOutput } = require('../harness/validator-output');
const { recoverVerdict, recheckRefusal, recoverValidation: runHarnessRecovery } = require('../harness/validation-recovery');

// Matches no file, so the check runs on every change until DEV writes the list.
const READS_TODO = 'TODO: the files this check depends on';

/**
 * aioson harness:init — Inicializa o contrato e progresso da feature.
 *
 * Runtime feature detectada (prototype-manifest / migrações) ⇒ o stub nasce
 * com os quatro RG-* como placeholders TODO, cada um com um `verification`
 * único a preencher — assim `harness:check` aponta "preencha o comando" em vez
 * de reprovar o contrato oficial por `missing_runtime_gate` (§2c).
 *
 * `--dry-run` apenas reporta o que seria criado (`would_create`) — nunca toca
 * o disco.
 */
function buildStubCriteria(runtime) {
  const criteria = [
    {
      id: 'C1',
      description: 'Estrutura de arquivos e sintaxe básica',
      assertion: 'all files exist and parse',
      binary: true
    }
  ];
  if (runtime && runtime.isRuntimeFeature) {
    criteria.push(
      {
        id: 'RG-build',
        description: 'Build/compile do app real passa',
        assertion: 'build exits 0',
        binary: true,
        verification: 'TODO(RG-build): replace with the real build command (e.g. npm run build)',
        uses: [],
        reads: [READS_TODO]
      },
      {
        id: 'RG-migrate',
        description: 'Migrações aplicam do zero em banco limpo',
        assertion: 'migrations apply cleanly',
        binary: true,
        verification: 'TODO(RG-migrate): replace with the migration command (e.g. npx prisma migrate deploy) — delete this criterion if the feature has no DB migrations',
        uses: ['test-db'],
        reads: [READS_TODO]
      },
      {
        id: 'RG-boot',
        description: 'App sobe sem crash',
        assertion: 'app boots and responds',
        binary: true,
        verification: 'TODO(RG-boot): replace with a boot/health check command (e.g. a script that starts the app and curls /health)',
        after: ['RG-build'],
        uses: ['test-db', 'app-port'],
        reads: [READS_TODO]
      },
      {
        id: 'RG-smoke',
        description: 'Fluxo Core feliz funciona no stack real',
        assertion: 'core happy-path e2e passes',
        binary: true,
        verification: 'TODO(RG-smoke): replace with the core happy-path smoke command (e.g. npx playwright test smoke)',
        after: ['RG-build'],
        uses: ['test-db', 'app-port'],
        reads: [READS_TODO]
      }
    );
  }
  return criteria;
}

async function runHarnessInit({ args, options = {}, logger, t }) {
  const targetDir = resolveTargetDir(args);
  const slug = String(options.slug || options.feature || '').trim();
  const mode = String(options.mode || 'BALANCED').toUpperCase();
  const dryRun = Boolean(options['dry-run'] || options.dryRun);

  if (!slug) {
    logger.error(t('errors.missing_slug') || 'Error: --slug is required');
    return { ok: false, error: 'missing_slug' };
  }

  const planDir = path.join(targetDir, '.aioson', 'plans', slug);
  const contractPath = path.join(planDir, 'harness-contract.json');
  const progressPath = path.join(planDir, 'progress.json');

  if (fs.existsSync(contractPath) || fs.existsSync(progressPath)) {
    logger.log(t('harness.init_exists', { path: path.relative(targetDir, planDir) }) || `Harness already initialized in ${path.relative(targetDir, planDir)}`);
    return { ok: true, skipped: true, dryRun: dryRun || undefined };
  }

  const { detectRuntimeFeature, gitChangedFiles } = require('../harness/detect-runtime-feature');
  const detected = detectRuntimeFeature(targetDir, slug, { changedFiles: gitChangedFiles(targetDir) });
  // For init, seeding is deliberately generous: tree-wide (advisory) signals
  // still produce RG-* stubs — the human asked for a harness, so err on
  // scaffolding runtime criteria they can delete.
  const runtime = {
    ...detected,
    isRuntimeFeature: detected.isRuntimeFeature || detected.advisorySignals.length > 0,
    signals: [...detected.signals, ...detected.advisorySignals]
  };

  const contract = {
    feature: slug,
    contract_mode: mode,
    governor: {
      max_steps: 50,
      error_streak_limit: 5,
      cost_ceiling_tokens: null,
      max_runtime_minutes: null,
      max_changed_files: null,
      max_diff_lines: null
    },
    // Scope guard (loop-guardrails): allowed_files ausente = sem allowlist;
    // forbidden_files é SEMPRE mesclado com os defaults embutidos (.env*, *.pem,
    // *.key, secrets/**, .git/**, node_modules/**, lockfiles) — não-removíveis.
    forbidden_files: [],
    // human_gate ausente = nenhum gate (retrocompat). Exemplo:
    // "human_gate": { "required_for": ["payment_logic_change", "publish"] }
    criteria: buildStubCriteria(runtime)
  };

  const schemaResult = validateContract(contract);
  if (!schemaResult.ok) {
    const first = schemaResult.errors[0];
    logger.error(`Contract schema invalid: ${first.field} — ${first.reason}`);
    return { ok: false, error: 'contract_schema_invalid', errors: schemaResult.errors };
  }

  const todoIds = contract.criteria
    .filter((c) => isTodoPlaceholder(c.verification))
    .map((c) => c.id);

  if (dryRun) {
    const wouldCreate = [contractPath, progressPath].map((p) => path.relative(targetDir, p).replace(/\\/g, '/'));
    logger.log(`[dry-run] harness:init — ${slug}:`);
    for (const rel of wouldCreate) logger.log(`  would create: ${rel}`);
    if (runtime.isRuntimeFeature) {
      logger.log(`  runtime feature detected (${runtime.signals.join(', ')}) — stub would include RG-build/RG-migrate/RG-boot/RG-smoke as TODO placeholders`);
    }
    return {
      ok: true,
      dryRun: true,
      slug,
      would_create: wouldCreate,
      runtime,
      todo_placeholders: todoIds,
      contract
    };
  }

  if (!fs.existsSync(planDir)) {
    fs.mkdirSync(planDir, { recursive: true });
  }

  const cb = createCircuitBreaker(contractPath, progressPath);
  fs.writeFileSync(contractPath, JSON.stringify(contract, null, 2), 'utf8');
  await cb.load();
  await cb._save();

  logger.log(t('harness.init_success', { slug }) || `Harness initialized for feature: ${slug}`);
  if (todoIds.length > 0) {
    logger.log(`  ${todoIds.length} TODO placeholder(s) to fill in criteria[].verification: ${todoIds.join(', ')}`);
    logger.log(`  Edit ${path.relative(targetDir, contractPath)} with the real commands, then run: aioson harness:check . --slug=${slug}`);
  }
  return { ok: true, slug, path: planDir, runtime, todo_placeholders: todoIds };
}

/**
 * Translates @validator output JSON into a single-line `last_error` string
 * suitable for `progress.json`. Returns null when overall_score === 1.
 *
 * Format: "<critério-id>: <reason>" — first failed result wins.
 */
function translateValidatorOutputToLastError(output) {
  if (!output || output.overall_score === 1) return null;
  const firstFailure = (output.results || []).find((r) => !r.passed);
  if (!firstFailure) return 'overall_score=0 with no failure detail';
  const reason = firstFailure.reason || 'no reason given';
  return `${firstFailure.id}: ${reason}`;
}

/**
 * aioson harness:apply-validation — Consome o JSON do @validator (vindo de
 * qualquer fonte: LLM externo, CI runner, manual paste) e atualiza
 * `progress.json` via circuit breaker.
 *
 * Implements AC-HD-15 of harness-driven-aioson.
 */
async function runHarnessApplyValidation({ args, options = {}, logger, t }) {
  const targetDir = resolveTargetDir(args);
  const slug = String(options.slug || options.feature || '').trim();

  if (!slug) {
    logger.error(t('errors.missing_slug') || 'Error: --slug is required');
    return { ok: false, error: 'missing_slug' };
  }

  const planDir = path.join(targetDir, '.aioson', 'plans', slug);
  const contractPath = path.join(planDir, 'harness-contract.json');
  const progressPath = path.join(planDir, 'progress.json');
  const inputPath = options.input
    ? path.resolve(targetDir, String(options.input))
    : path.join(planDir, 'last-validator-output.json');

  if (!fs.existsSync(contractPath)) {
    logger.error(t('harness.contract_not_found', { slug }));
    return { ok: false, error: 'contract_not_found' };
  }

  if (!SAFE_SLUG.test(slug)) return { ok: false, error: 'invalid_feature' }; // the registry's grammar (`user_auth` too); recovery keeps its stricter one
  return withRegistryLock(planDir, () => consumeValidation({ targetDir, planDir, slug, contractPath, progressPath,
    inputPath, options, logger, t }), { name: '.validation.lock' });
}

// What each recovery refusal leaves the caller to do.
const REFUSAL_HINTS = {
  recovery_ticket_required: (slug) => `Phase in validator recovery: apply the recovery's own PASS with --ticket, or end it with aioson harness:recovery . --slug=${slug} --release="<reason>" and apply a PASS of the complete fresh harness:check with --checked-at.`,
  contract_changed: (slug) => `A criterion command differs from the one the recovery started from (validator-recovery.json \`contract\`). Restore it, so the recheck runs the original commands; or, when the owner decided the contract itself had to change, accept it on record with aioson harness:recovery . --slug=${slug} --release="<reason>" --accept-contract, then apply a PASS of the complete fresh harness:check with --checked-at.`,
  fresh_validation_required: (slug) => `The PASS must judge a complete harness:check run after the recovery started: run aioson harness:check . --slug=${slug}, have the Validator judge that run, and apply its PASS with --checked-at=<checked_at of that run, in .aioson/plans/${slug}/last-check-output.json>.`,
  incomplete_recheck: () => 'The recheck must be the complete harness:check of every criterion, green and without timeouts, with the Validator passing each one.'
};

function refusalResult(refusal, slug) {
  const hint = REFUSAL_HINTS[refusal];
  return { ok: false, error: refusal, ...(hint ? { hint: hint(slug) } : {}) };
}

async function consumeValidation({ targetDir, planDir, slug, contractPath, progressPath, inputPath, options, logger, t }) {
  if (!fs.existsSync(inputPath)) {
    logger.error(
      t('harness.validator_output_not_found', { path: inputPath }) ||
      `Validator output not found at ${inputPath}`
    );
    return { ok: false, error: 'validator_output_not_found', expectedPath: inputPath };
  }

  let validatorOutput;
  try {
    validatorOutput = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  } catch (err) {
    logger.error(`Invalid JSON in validator output: ${err.message}`);
    return { ok: false, error: 'invalid_json', detail: err.message };
  }

  const schemaError = validateValidatorOutput(validatorOutput);
  if (schemaError) {
    logger.error(`Invalid validator output schema: ${schemaError}`);
    return { ok: false, error: 'invalid_schema', detail: schemaError };
  }

  const cb = createCircuitBreaker(contractPath, progressPath);
  await cb.load();

  return applyVerdict({ targetDir, planDir, slug, cb, options, validatorOutput, inputPath, logger });
}

async function applyVerdict({ targetDir, planDir, slug, cb, options, validatorOutput, inputPath, logger }) {
  const refusal = await recheckRefusal({ targetDir, planDir, options, verdict: validatorOutput, cb });
  if (refusal) return refusalResult(refusal, slug);
  const overallScore = validatorOutput.overall_score;
  const archive = options.archive !== false;

  if (overallScore === 1) {
    await cb.recordSuccess();
    await clearWaitingValidationStatus(cb);
    await recoverVerdict({ targetDir, planDir, slug, cb, options, verdict: validatorOutput });
    if (archive) archiveValidatorOutput(planDir, inputPath);
    logger.log(`  ✓ PASS — ${slug} (overall_score=1, ready_for_done_gate=true)`);
    return {
      ok: true,
      verdict: 'PASS',
      slug,
      ready_for_done_gate: true,
      results: validatorOutput.results
    };
  }

  const lastError = translateValidatorOutputToLastError(validatorOutput);
  if (!options.recover || cb.progress.recovery_verdict_at !== validatorOutput.validation_at) {
    if (options.recover) cb.progress.recovery_verdict_at = validatorOutput.validation_at;
    await cb.recordError(lastError);
  }
  await clearWaitingValidationStatus(cb);
  const recovery = await recoverVerdict({ targetDir, planDir, slug, cb, options, verdict: validatorOutput });
  if (archive) archiveValidatorOutput(planDir, inputPath);
  logger.log(`  ✗ FAIL — ${slug} (${lastError})`);
  if (recovery && !options.json) logger.log(JSON.stringify(recovery));
  return {
    ok: false,
    verdict: 'FAIL',
    slug,
    last_error: lastError,
    ...(recovery ? { recovery } : {}),
    ready_for_done_gate: false,
    results: validatorOutput.results
  };
}

/**
 * After consuming validator output, reset `progress.status` if it is still
 * `waiting_validation`. recordError may have set it to `circuit_open`; that
 * state is preserved (more specific). recordSuccess does not change status,
 * so a stale `waiting_validation` would otherwise linger and cause workflow:next
 * to keep routing to @validator forever.
 */
async function clearWaitingValidationStatus(cb) {
  if (cb.progress && cb.progress.status === 'waiting_validation') {
    cb.progress.status = 'in_progress';
    cb.progress.last_updated = new Date().toISOString();
    await cb._save();
  }
}

function archiveValidatorOutput(planDir, inputPath) {
  const runsDir = path.join(planDir, 'validator-runs');
  if (!fs.existsSync(runsDir)) fs.mkdirSync(runsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const archivedPath = path.join(runsDir, `${stamp}.json`);
  fs.renameSync(inputPath, archivedPath);
  return archivedPath;
}

/**
 * aioson harness:validate — Router. Se `last-validator-output.json` existir,
 * consome via apply-validation. Senão, gera o prompt do @validator headless
 * para o user/runner externo executar.
 *
 * Implements AC-HD-09 / AC-HD-10 entry point.
 */
async function runHarnessValidate({ args, options = {}, logger, t }) {
  const targetDir = resolveTargetDir(args);
  const slug = String(options.slug || options.feature || '').trim();

  if (!slug) {
    logger.error(t('errors.missing_slug') || 'Error: --slug is required');
    return { ok: false, error: 'missing_slug' };
  }

  const planDir = path.join(targetDir, '.aioson', 'plans', slug);
  const contractPath = path.join(planDir, 'harness-contract.json');
  const progressPath = path.join(planDir, 'progress.json');
  const validatorOutputPath = path.join(planDir, 'last-validator-output.json');
  const promptPath = path.join(planDir, 'validator-prompt.txt');

  if (!fs.existsSync(contractPath)) {
    logger.error(t('harness.contract_not_found', { slug }));
    return { ok: false, error: 'contract_not_found' };
  }

  const cb = createCircuitBreaker(contractPath, progressPath);
  await cb.load();

  const { allowed, reason } = cb.check();
  if (!allowed) {
    logger.log(t('harness.blocked', { reason }) || `Execution paused: ${reason}`);
    return { ok: false, reason };
  }

  if (fs.existsSync(validatorOutputPath)) {
    logger.log(t('harness.consuming_output', { path: validatorOutputPath }) || `Consuming validator output from ${validatorOutputPath}...`);
    return runHarnessApplyValidation({
      args,
      options: { ...options, slug, input: validatorOutputPath },
      logger,
      t
    });
  }

  logger.log(t('harness.validating', { slug }) || `Generating validator prompt for ${slug}...`);

  const { runAgentPrompt } = require('./agents');
  const promptResult = await runAgentPrompt({
    args: ['validator', targetDir],
    options: {
      ...options,
      headless: true,
      output: promptPath
    },
    logger: { log: () => {}, error: (m) => logger.error(m) },
    t
  });

  if (!promptResult.ok) {
    return { ok: false, error: 'agent_prompt_failed', detail: promptResult };
  }

  // Fase 2 (fresh-context review): anexa diff + check results + instrução de
  // saída ao prompt, tornando-o autocontido para um contexto isolado.
  // Best-effort: payload degradado (sem git) ainda é anexado; falha de I/O
  // no append não derruba o fluxo de validação.
  let reviewPayload = null;
  const skipDiff = options['no-diff'] === true || options.noDiff === true;
  if (!skipDiff) {
    const { buildReviewPayload } = require('../harness/review-payload');
    reviewPayload = buildReviewPayload(targetDir, planDir, {
      slug,
      baseRef: options.base ? String(options.base) : null,
      maxDiffBytes: options['max-diff-bytes'] || options.maxDiffBytes,
      outputPath: validatorOutputPath
    });
    try {
      fs.appendFileSync(promptPath, reviewPayload.text, 'utf8');
    } catch (err) {
      logger.error(`Could not append review payload to prompt: ${err.message}`);
    }
  }

  // Mark feature as awaiting validation — drives workflow:next routing (AC-HD-14).
  // Reset by runHarnessApplyValidation after the validator output is consumed.
  cb.progress.status = 'waiting_validation';
  cb.progress.last_updated = new Date().toISOString();
  await cb._save();

  logger.log('');
  logger.log(`Validator prompt saved to: ${promptPath}`);
  if (reviewPayload && reviewPayload.ok) {
    logger.log(`  Review payload: diff vs ${reviewPayload.base} (${reviewPayload.baseSource}), ${reviewPayload.changedFiles.length} changed file(s)${reviewPayload.truncated ? ', diff truncated' : ''}${reviewPayload.hasChecks ? ', harness:check results included' : ''}`);
  }
  logger.log('');
  logger.log('Next steps:');
  logger.log(`  1. Run the prompt in a FRESH isolated context — a subagent/Task tool of the orchestrating session, or a separate LLM session with @validator activated. Never inline in the implementing session.`);
  logger.log(`  2. Save the JSON output to: ${validatorOutputPath}`);
  logger.log(`  3. Re-run: aioson harness:validate . --slug=${slug}`);
  logger.log(`     (or:    aioson harness:apply-validation . --slug=${slug})`);

  return {
    ok: true,
    status: 'awaiting_validation',
    slug,
    promptPath,
    expectedOutputPath: validatorOutputPath,
    reviewPayload: reviewPayload
      ? {
          ok: reviewPayload.ok,
          base: reviewPayload.base,
          baseSource: reviewPayload.baseSource,
          changedFiles: reviewPayload.changedFiles.length,
          untracked: reviewPayload.untracked.length,
          truncated: reviewPayload.truncated,
          hasChecks: reviewPayload.hasChecks
        }
      : null
  };
}

module.exports = {
  runHarnessInit,
  runHarnessValidate,
  runHarnessApplyValidation,
  runHarnessRecovery,
  validateValidatorOutput,
  translateValidatorOutputToLastError
};
