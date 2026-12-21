'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { validateContract } = require('./contract-schema');
const { checkContractIntegrity } = require('./contract-integrity');
const { evaluateStaticCriteria } = require('./static-criteria');
const { detectRuntimeFeature, gitChangedFiles } = require('./detect-runtime-feature');
const { runHarnessCheck } = require('../commands/harness-check');
const { checkNote } = require('./check-report');
const { someOf } = require('./check-reads');
const { readFeatureArtifactSafe, parseFrontmatter } = require('../preflight-engine');
const { plannedRuntimeContract, planHasMigrations } = require('../lib/plan-contract');

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { exists: false, value: null, error: null };
    return { exists: true, value: JSON.parse(fs.readFileSync(filePath, 'utf8')), error: null };
  } catch (err) {
    return { exists: true, value: null, error: err };
  }
}

function progressCompletedSteps(progress) {
  if (!progress || typeof progress !== 'object') return [];
  return [
    progress.completed_steps,
    progress.changed_files,
    progress.touched_files
  ].flatMap((value) => Array.isArray(value) ? value : []);
}

function makeSilentLogger() {
  return {
    lines: [],
    errors: [],
    log(message = '') { this.lines.push(String(message)); },
    error(message = '') { this.errors.push(String(message)); }
  };
}

// harness:check as a library call: its report is the result, its console
// output is kept off the caller's screen. What is green on this same content
// (the run the agent just did by hand, or the previous gate's) is not repeated.
// Between corrections (`acceptUnaffected`) neither is a check none of whose
// files changed; the gates a delivery ends with ask for every one.
function runSilentHarnessCheck(targetDir, slug, strict, { timeout, onProgress, acceptUnaffected }) {
  return runHarnessCheck({
    args: [targetDir],
    options: { slug, json: true, strict, timeout, reuse: acceptUnaffected ? 'reads' : 'content', onProgress },
    logger: makeSilentLogger(),
    t: () => undefined
  });
}

// Which checks failed, and whether the clock ended them: "failed, see the JSON"
// sent every reader to open a file to learn that a slow database had only run
// out of time.
function failedChecksDetail(report) {
  const failed = (report.checks || []).filter((check) => !check.ok);
  const ran = failed.filter((check) => !check.notRun);
  const names = [
    ...failed.map((check) => `${check.id} ${checkNote(check)}`),
    ...(report.static_checks || []).filter((check) => !check.ok).map((check) => `${check.id}: ${check.detail}`)
  ];
  if (!names.length) return '';
  const remedy = ran.length && ran.every((check) => check.timedOut)
    ? ' No check proved a defect; run it again: the next run already waits longer (or pass --timeout=<ms>).' : '';
  return ` ${names.join('; ')}.${remedy}`;
}

// Why the contract is not proven. Only the last kind is a defect to correct.
function checksError(slug, report) {
  if (report.halted) {
    const open = report.checks.filter((check) => !check.ok).map((check) => check.id);
    return {
      code: 'harness_check_halted',
      message: `the contract checks were ended by --halt before ${open.join(', ')} finished. Nothing failed and there is nothing to correct: run the gate again, and what ended green is not repeated.`
    };
  }
  if (report.moved_files) {
    return {
      code: 'code_changed_during_checks',
      message: `${someOf(report.moved_files)} changed while the contract checks ran, twice, so none of them proves the code as it is now. Wait until nobody edits this project and run the gate again. A file a check rewrites on every run belongs in .gitignore.`
    };
  }
  return {
    code: 'harness_check_failed',
    message: `aioson harness:check failed for ${slug}; see .aioson/plans/${slug}/last-check-output.json.${failedChecksDetail(report)}`
  };
}

/** What a gate may say about the contract checks: ran now, or proven earlier. */
function contractChecksSummary(gate) {
  const report = gate && gate.checkReport;
  if (!report || !Array.isArray(report.checks) || !report.checks.length) return null;
  return {
    passed: report.passed,
    total: report.checks.length,
    reused: report.reused === true,
    ran_at: report.ran_at || report.checked_at,
    duration_ms: report.wall_ms || 0,
    kept_green: report.kept_green || 0,
    unaffected: report.unaffected || 0,
    notes: [
      ...report.checks.filter((check) => check.ok && check.retriedAlone).map((check) => `${check.id} ${checkNote(check)}`),
      ...(report.advice ? [report.advice] : [])
    ]
  };
}

async function evaluateContractIntegrityGate(targetDir, slug, options = {}) {
  const planDir = path.join(targetDir, '.aioson', 'plans', slug);
  const contractPath = path.join(planDir, 'harness-contract.json');
  const progressPath = path.join(planDir, 'progress.json');
  const progressRead = readJsonSafe(progressPath);
  const completedSteps = progressRead.value ? progressCompletedSteps(progressRead.value) : [];
  const changedFiles = options.changedFiles || gitChangedFiles(targetDir);
  const runtime = detectRuntimeFeature(targetDir, slug, { completedSteps, changedFiles });
  const planContent = options.planContent || await readFeatureArtifactSafe(targetDir, slug, `implementation-plan-${slug}.md`) || '';
  if (parseFrontmatter(planContent).runtime_contract === 'required' || (options.stage === 'planning' && planHasMigrations(planContent))) {
    runtime.isRuntimeFeature = true;
    runtime.signals.push('plan-runtime-obligation');
  }

  const contractRead = readJsonSafe(contractPath);
  if (!contractRead.exists) {
    if (options.stage === 'planning' && runtime.isRuntimeFeature && plannedRuntimeContract(planContent, slug)) {
      return { ok: true, slug, has_contract: false, planned: true, runtime, errors: [], warnings: [] };
    }
    if (!runtime.isRuntimeFeature) {
      // Tree-only evidence (advisorySignals) is not attributable to this
      // feature in a shared working tree — surface it, never block on it.
      const warnings = (runtime.advisorySignals || []).length > 0
        ? [{
          code: 'unattributed_runtime_churn',
          message: `uncommitted working-tree files match runtime paths (${runtime.advisorySignals.join(', ')}) but none are attributable to feature "${slug}" (no matching progress step, no prototype manifest). If this feature ships that work, author .aioson/plans/${slug}/harness-contract.json (aioson harness:init . --slug=${slug}); otherwise it is parallel work and safe to ignore.`
        }]
        : [];
      return { ok: true, slug, has_contract: false, runtime, errors: [], warnings };
    }
    return {
      ok: false,
      slug,
      has_contract: false,
      runtime,
      errors: [{
        code: 'missing_runtime_contract',
        message: `runtime feature detected (${runtime.signals.join(', ')}) but .aioson/plans/${slug}/harness-contract.json is missing — author it with the §2c RG-* runtime-gate criteria (run \`aioson harness:init . --slug=${slug}\`, or have @dev produce it), then re-run the stage. At Gate C, @planner may instead declare runtime_contract: required and a numbered phase with the exact contract path, all four RG IDs and aioson harness:check.`
      }],
      warnings: []
    };
  }

  if (contractRead.error) {
    return {
      ok: false,
      slug,
      has_contract: true,
      runtime,
      errors: [{
        code: 'contract_invalid_json',
        message: `invalid JSON in .aioson/plans/${slug}/harness-contract.json: ${contractRead.error.message}`
      }],
      warnings: []
    };
  }

  const schemaResult = validateContract(contractRead.value);
  if (!schemaResult.ok) {
    return {
      ok: false,
      slug,
      has_contract: true,
      runtime,
      errors: schemaResult.errors.map((err) => ({
        code: 'contract_schema_invalid',
        message: `${err.field}: ${err.reason}`
      })),
      warnings: schemaResult.warnings || []
    };
  }

  // With a contract present the feature opted into harness governance — tree
  // evidence keeps git-parity strictness (an untracked migration must not
  // dodge the RG-* requirement just because progress.json missed it). Only
  // the missing-contract path above treats tree-only evidence as advisory.
  const governedRuntime = runtime.isRuntimeFeature || (runtime.advisorySignals || []).length > 0;
  const integrity = checkContractIntegrity(contractRead.value, {
    isRuntimeFeature: governedRuntime
  });
  const errors = [...integrity.errors];
  const warnings = [...integrity.warnings];
  let checkReport = null;

  if (options.runChecks) {
    // The full path runs the expensive runtime (RG-*) commands AND re-evaluates
    // the cheap static (SG-*) criteria as part of its report — so it owns both.
    checkReport = await runSilentHarnessCheck(targetDir, slug, Boolean(options.strict || governedRuntime), options);
    if (!checkReport.ok) errors.push(checksError(slug, checkReport));
  } else {
    // SG-* static criteria are build-independent (pure fs + RegExp + parse) — they
    // gate at EVERY stage, even when the expensive runtime checks are deferred to
    // the last gate (A5). Evaluate them directly here so a stubbed/placeholder
    // implementation cannot pass @dev-done just because the build smoke runs later.
    const staticResult = evaluateStaticCriteria({
      criteria: Array.isArray(contractRead.value.criteria) ? contractRead.value.criteria : [],
      cwd: targetDir
    });
    for (const check of staticResult.checks) {
      if (!check.ok) {
        errors.push({
          code: 'static_criteria_failed',
          message: `${check.id}: ${check.detail}`
        });
      }
    }
  }

  return {
    ok: errors.length === 0,
    slug,
    has_contract: true,
    runtime,
    integrity,
    checkReport,
    errors,
    warnings
  };
}

function formatContractIntegrityGateError(result, stageName = null) {
  const header = stageName
    ? `[Harness Contract Gate BLOCKED] Cannot complete @${stageName} for "${result.slug}".`
    : `[Harness Contract Gate BLOCKED] Feature "${result.slug}" cannot close.`;
  const lines = [header];
  for (const err of result.errors || []) {
    lines.push(`- ${err.code}: ${err.message}`);
  }
  if (result.runtime && result.runtime.signals && result.runtime.signals.length) {
    lines.push(`Runtime signals: ${result.runtime.signals.join(', ')}`);
  }
  lines.push(`Run: aioson harness:check . --slug=${result.slug} --json`);
  return lines.join('\n');
}

module.exports = {
  contractChecksSummary,
  evaluateContractIntegrityGate,
  formatContractIntegrityGateError,
  gitChangedFiles,
  progressCompletedSteps
};
