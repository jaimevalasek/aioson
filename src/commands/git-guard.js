'use strict';

/**
 * aioson git:guard — inspect staged files before commit
 *
 * Usage:
 *   aioson git:guard .
 *   aioson git:guard . --json
 *   aioson git:guard . --allow-warnings --json
 *   aioson git:guard . --install-hook
 *   aioson git:guard . --uninstall-hook
 */

const fs = require('node:fs');
const {
  inspectStagedChanges,
  installPreCommitHook,
  uninstallPreCommitHook
} = require('../lib/git-commit-guard');

/**
 * REQ-20 (loop-guardrails, should-have): mescla `forbidden_files` do contrato
 * ATIVO (progress `in_progress`/`human_gate` mais recente) na verificação do
 * guard em tempo de execução — camada 2 do scope guard no pre-commit.
 * Best-effort: nunca quebra o guard; contrato inválido é ignorado (o preflight
 * do self:loop já bloqueia o loop nesse caso). Paths `.aioson/**` ficam fora
 * (estado do framework precisa ser commitável).
 *
 * C-03 (QA 2026-06-09): nesta camada aplicam-se apenas os globs DECLARADOS no
 * contrato. Os defaults não-removíveis (lockfiles, node_modules, .env*, ...)
 * existem para conter o LOOP do agente; no pre-commit pegariam mudanças
 * humanas legítimas (ex.: package-lock.json após `npm install`). Segredos
 * (.env*, *.pem, *.key, secrets/**) continuam bloqueados pela policy baseline
 * do próprio git-guard.
 */
const { findActiveContract } = require('../harness/active-contract');
const { resolveTargetDir } = require('../lib/project-root');

function applyActiveContractPolicy(targetDir, result) {
  const active = findActiveContract(targetDir);
  if (!active) return null;
  const { validateContract } = require('../harness/contract-schema');
  const { matchGlob, matchAny } = require('../harness/glob-match');
  const contract = JSON.parse(fs.readFileSync(active.contractPath, 'utf8'));
  if (!validateContract(contract).ok) return null;
  const declaredForbidden = Array.isArray(contract.forbidden_files) ? contract.forbidden_files : [];
  if (!declaredForbidden.length) return { slug: active.slug, findings: 0 };

  let added = 0;
  for (const file of result.files) {
    if (matchGlob('.aioson/**', file.path)) continue;
    const matched = matchAny(declaredForbidden, file.path);
    if (!matched) continue;
    const finding = {
      type: 'path',
      severity: 'error',
      id: 'contract_forbidden_file',
      path: file.path,
      reason: `matches forbidden glob "${matched}" from active harness contract "${active.slug}"`,
      line: null
    };
    file.findings.push(finding);
    result.errors.push(finding);
    added += 1;
  }
  if (added > 0) {
    result.ok = false;
    result.summary.errorCount = result.errors.length;
  }
  return { slug: active.slug, findings: added };
}

function formatFinding(prefix, finding) {
  const line = finding.line ? `:${finding.line}` : '';
  return `${prefix} ${finding.path}${line} — ${finding.reason} [${finding.id}]`;
}

async function runHookOperation(targetDir, options, logger, installHook) {
  let hookResult;
  try {
    hookResult = installHook
      ? await installPreCommitHook(targetDir, options)
      : await uninstallPreCommitHook(targetDir, options);
  } catch (error) {
    process.exitCode = 1;
    const failure = {
      ok: false,
      error: 'git_guard_hook_failed',
      message: error.message,
      projectDir: targetDir
    };
    if (!options.json) logger.error(`Commit hook operation failed: ${error.message}`);
    return failure;
  }

  if (!hookResult.ok) process.exitCode = 1;
  if (options.json) return hookResult;

  logger.log('');
  logger.log(`Commit hook — ${hookResult.gitRoot}`);
  if (!hookResult.ok) logger.error(hookResult.message);
  else for (const line of hookMessages(hookResult, installHook)) logger.log(line);
  return hookResult;
}

function hookMessages(hookResult, installHook) {
  if (installHook) {
    return [
      hookResult.dryRun ? 'Pre-commit hook dry-run complete.' : 'Pre-commit hook installed.',
      `Hook path: ${hookResult.hookPath}`,
      hookResult.backedUpExistingHook && `Existing hook backed up to: ${hookResult.backupPath}`,
      hookResult.chainedBackupHook && 'AIOSON will chain the backed-up hook after the guard passes.'
    ].filter(Boolean);
  }
  if (!hookResult.removed && !hookResult.dryRun) return [hookResult.message];
  return [
    hookResult.dryRun ? 'Pre-commit hook uninstall dry-run complete.' : 'Pre-commit hook removed.',
    hookResult.restoredBackup && `Restored previous hook from: ${hookResult.backupPath}`
  ].filter(Boolean);
}

function describeQuality(quality) {
  if (!quality || quality.status === 'skipped') return null;
  if (quality.status === 'not_measured') return `Quality ratchet not measured (${quality.reason}); CI still runs it.`;
  if (quality.status === 'pass') return `Quality ratchet: ${quality.checked.length} staged code file(s) within ${quality.baseline}.`;
  return `Quality ratchet: ${quality.findings.length} finding(s) newer than ${quality.baseline} in the staged code.`;
}

function printFindings(logger, title, prefix, findings) {
  if (findings.length === 0) return;
  logger.error(title);
  for (const finding of findings) logger.error(formatFinding(prefix, finding));
}

function printInspection(logger, result) {
  logger.log('');
  logger.log(`Commit guard — ${result.gitRoot}`);
  logger.log(`Staged files: ${result.summary.stagedCount}`);
  logger.log(`Policy: ${result.policy.loaded ? result.policy.path : 'default built-in policy (no project config found)'}`);
  const quality = describeQuality(result.quality);
  if (quality) logger.log(quality);
  if (result.summary.suppressedCount > 0) {
    logger.log(`Contextual suppressions: ${result.summary.suppressedCount} (available in --json output)`);
  }

  if (result.summary.stagedCount === 0) {
    logger.error('No staged files found. Stage explicit files before committing.');
    return;
  }

  if (result.ok) {
    logger.log('Commit guard passed.');
    if (result.warnings.length > 0) {
      logger.log('Warnings accepted by explicit trusted/allow-warnings mode:');
      for (const finding of result.warnings) logger.log(formatFinding('  [WARN] ', finding));
    }
    return;
  }

  logger.error('Commit guard blocked this commit.');
  printFindings(logger, 'Errors:', '  [ERROR]', result.errors);
  printFindings(logger, 'Warnings:', '  [WARN] ', result.warnings);
  if (result.suggestedCommands.length > 0) {
    logger.error('Suggested next commands:');
    for (const command of result.suggestedCommands) logger.error(`  ${command}`);
  }
}

async function runGitGuard({ args, options = {}, logger }) {
  const targetDir = resolveTargetDir(args);
  const allowWarnings = Boolean(options['allow-warnings'] || options.allowWarnings);
  const installHook = Boolean(options['install-hook'] || options.installHook);
  const uninstallHook = Boolean(options['uninstall-hook'] || options.uninstallHook || options['remove-hook'] || options.removeHook);

  if (installHook && uninstallHook) {
    process.exitCode = 1;
    const failure = {
      ok: false,
      error: 'git_guard_invalid_options',
      message: 'Use either --install-hook or --uninstall-hook, not both.',
      projectDir: targetDir
    };
    if (!options.json) logger.error(failure.message);
    return failure;
  }

  if (installHook || uninstallHook) return runHookOperation(targetDir, options, logger, installHook);

  let result;
  try {
    result = await inspectStagedChanges(targetDir, {
      allowWarnings,
      config: options.config,
      qualityAudit: options.qualityAudit
    });
  } catch (error) {
    process.exitCode = 1;
    const failure = {
      ok: false,
      error: 'git_guard_failed',
      message: error.message,
      projectDir: targetDir
    };
    if (!options.json) logger.error(`Commit guard failed: ${error.message}`);
    return failure;
  }

  let contractPolicy = null;
  try {
    contractPolicy = applyActiveContractPolicy(targetDir, result);
  } catch { /* best-effort: contrato ilegível nunca quebra o guard */ }

  const output = {
    ok: result.ok,
    projectDir: targetDir,
    contractPolicy,
    gitRoot: result.gitRoot,
    strict: result.strict,
    policy: result.policy,
    stagedFiles: result.stagedFiles, deletedFiles: result.deletedFiles,
    files: result.files,
    errors: result.errors,
    warnings: result.warnings,
    suppressed: result.suppressed,
    quality: result.quality,
    suggestedCommands: result.suggestedCommands,
    summary: result.summary
  };

  if (!result.ok) process.exitCode = 1;
  if (!options.json) printInspection(logger, result);
  return output;
}

module.exports = { runGitGuard };
