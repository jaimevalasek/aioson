'use strict';

// Namespace require (no destructuring) so tests can stub installDefaultHooks'
// inner runHooksInstall — the real thing mutates machine-global settings.
const hooksInstall = require('./hooks-install');
const { detectFramework } = require('../detector');
const { updateInstallation } = require('../updater');
const { listManagedTrackedIgnoredPaths, formatTrackedIgnoredRemedyOperands, readInstallProfile } = require('../installer');
const { validateProjectContextFile, getInteractionLanguage } = require('../context');
const { applyAgentLocale } = require('../locales');
const { getCliVersionLabelSync } = require('../version');
const { resolveTargetDir } = require('../lib/project-root');
const { inspectDesignDocSeed } = require('../lib/design-doc-seed');
const { inspectFeatureRegistry, featureRegistryParams } = require('../lib/feature-registry');
const { featureLifecycleParams } = require('../lib/feature-lifecycle');
const { diskFootprintParams } = require('../lib/storage-footprint');
const { versionedGeneratedParams } = require('../lib/generated-files');
const { inspectRetiredDesignPresets } = require('../lib/design-presets');
const { showStarNotice } = require('../lib/star-notice');
const { snapshotUpdateTree, describeUpdateFootprint, previewUpdateFootprint, plannedUpdatePaths, projectPathsOf } = require('../lib/update-git-footprint');
const { logPermissionNotices } = require('./install');

// Project-local files update never rewrites, so the update is where the
// consumer hears about them: the retired design-doc seed (a framework
// leftover) and a features.md that grew narrative (how to migrate it).
// Returns the design-doc seed inspection, which the update result reports.
async function logProjectLocalAdvisories(targetDir, logger, t) {
  const designDocSeed = await inspectDesignDocSeed(targetDir);
  if (designDocSeed.kind) {
    logger.log('');
    logger.log(t('doctor.retired_design_doc_seed', { kind: designDocSeed.kind }));
    logger.log(t(
      designDocSeed.kind === 'verbatim'
        ? 'doctor.retired_design_doc_seed_hint_verbatim'
        : 'doctor.retired_design_doc_seed_hint_derived',
      { path: designDocSeed.path }
    ));
  }
  const registry = await inspectFeatureRegistry(targetDir);
  if (registry.needsTidy) {
    logger.log('');
    logger.log(t('doctor.feature_registry_noise', featureRegistryParams(registry.measures)));
    logger.log(t('doctor.feature_registry_noise_hint'));
  }
  const lifecycle = await featureLifecycleParams(targetDir);
  logAdvisory(logger, t, 'doctor.feature_lifecycle', lifecycle);
  logAdvisory(logger, t, 'doctor.disk_footprint', diskFootprintParams(targetDir));
  logAdvisory(logger, t, 'update.generated_versioned', versionedGeneratedParams(targetDir));
  return designDocSeed;
}

// One advisory and its hint (`{key}_hint`), only when it has params.
function logAdvisory(logger, t, key, params) {
  if (!params) return;
  logger.log('');
  logger.log(t(key, params));
  logger.log(t(`${key}_hint`));
}

// Retired fixed design presets: the template ships only the engine now, and
// update rewrites neither design_skill nor the saved install profile — so
// this is where the consumer hears a preset is no longer backed. Returns the
// inspection, which the update result reports.
async function logRetiredDesignPresets(targetDir, logger, t) {
  const retiredPresets = await inspectRetiredDesignPresets(targetDir, {
    installProfile: await readInstallProfile(targetDir)
  });
  if (retiredPresets.retired_design_skill) {
    logger.log('');
    logger.log(t('doctor.retired_design_preset', { id: retiredPresets.retired_design_skill }));
    logger.log(t(
      retiredPresets.local_path
        ? 'doctor.retired_design_preset_hint_local'
        : 'doctor.retired_design_preset_hint_missing',
      { id: retiredPresets.retired_design_skill, path: retiredPresets.local_path || '' }
    ));
  }
  if (retiredPresets.profile_retired.length > 0) {
    logger.log('');
    logger.log(t('doctor.retired_design_preset_profile', { ids: retiredPresets.profile_retired.join(', ') }));
  }
  if (retiredPresets.retired_trees.length > 0) {
    logger.log('');
    logger.log(t('doctor.retired_skill_trees', { count: retiredPresets.retired_trees.length }));
    logger.log(t('doctor.retired_skill_trees_hint', { paths: retiredPresets.retired_trees.join(', ') }));
  }
  return retiredPresets;
}

// The language step, the two file cleanups and the permissions step back up
// on their own; one count for every rollback copy the run made (or, on a dry
// run, would make).
function countBackups(result, localeSync) {
  const migrations = result.migrations || {};
  return [result, localeSync, migrations.agentRename, migrations.retiredFiles, result.permissions]
    .reduce((sum, step) => sum + (step && Array.isArray(step.backedUp) ? step.backedUp.length : 0), 0);
}

// Files an earlier template shipped and this one does not: the ones still
// matching a shipped version went (or would go) with a rollback copy; the
// ones that differ from every shipped version stay, named so the project can
// decide; a failed copy keeps its file.
function logRetiredFileCleanup(logger, t, cleanup) {
  if (!cleanup) return;
  const list = (paths) => paths.forEach((relPath) => logger.log(`    - ${relPath}`));
  if (cleanup.changed) {
    logger.log('');
    logger.log(t(cleanup.dryRun ? 'update.retired_files_removed_dry_run' : 'update.retired_files_removed', { count: cleanup.removed.length, backupDir: cleanup.backupRoot }));
    list(cleanup.removed);
  }
  if ((cleanup.kept || []).length > 0) {
    logger.log('');
    logger.log(t('update.retired_files_kept', { count: cleanup.kept.length }));
    list(cleanup.kept);
  }
  if ((cleanup.failed || []).length > 0) {
    logger.log(t('update.agent_files_kept', { count: cleanup.failed.length }));
    cleanup.failed.forEach((entry) => logger.log(`    - ${entry.path}: ${entry.error}`));
  }
}

// The files a renamed or retired agent left behind: how many went (or would
// go) and where their copies are, one line per agent naming what replaced it,
// the files themselves, and any kept because their copy could not be written.
function logAgentFileCleanup(logger, t, cleanup) {
  const failed = (cleanup && cleanup.failed) || [];
  if (!cleanup || (!cleanup.changed && failed.length === 0)) return;
  logger.log('');
  if (cleanup.changed) {
    const key = cleanup.dryRun ? 'update.agent_files_removed_dry_run' : 'update.agent_files_removed';
    logger.log(t(key, { count: cleanup.removed.length, backupDir: cleanup.backupRoot }));
  }
  for (const agent of cleanup.agents || []) {
    logger.log(t(agent.retired ? 'update.agent_retired' : 'update.agent_renamed', { id: agent.id, canonical: agent.canonical }));
  }
  cleanup.removed.forEach((relPath) => logger.log(`    - ${relPath}`));
  if (failed.length > 0) {
    logger.log(t('update.agent_files_kept', { count: failed.length }));
    failed.forEach((entry) => logger.log(`    - ${entry.path}: ${entry.error}`));
  }
}

// Why updateInstallation refused. A downgrade carries both versions and the
// CLI copy for JSON clients; any other refusal means nothing is installed.
function updateRefusal(result, targetDir, t) {
  if (result.reason !== 'downgrade-blocked') return new Error(t('update.not_installed', { targetDir }));
  const error = new Error(t('update.downgrade_blocked', result));
  error.jsonCode = 'downgrade_blocked';
  error.jsonDetails = {
    cli_version: result.cliVersion,
    project_version: result.projectVersion,
    project_version_source: result.projectVersionSource,
    cli_root: result.cliRoot
  };
  return error;
}

// The prompts follow the project's language on a real run, or on a dry run
// that names one: --lang, else the context's interaction language, else the
// saved profile's locale, else English. Null when the step does not run.
async function syncUpdateLocale(targetDir, result, { dryRun, requestedLanguage, selective, all }) {
  if (dryRun && !requestedLanguage) return null;
  const context = await validateProjectContextFile(targetDir);
  const language =
    requestedLanguage ||
    (context.parsed && context.data
      ? getInteractionLanguage(context.data, '')
      : null) ||
    (result.savedProfile && result.savedProfile.locale
      ? result.savedProfile.locale
      : 'en');
  // A real run syncs after the copy wrote the prompts; a preview has to be
  // told which prompts that copy would write, or it counts their backups twice.
  return applyAgentLocale(targetDir, language, {
    dryRun,
    selectiveUpdate: selective && !all,
    writtenBefore: dryRun ? result.copied : []
  });
}

// Framework-managed paths Git still tracks although the policy ignores them,
// with the one command that stops tracking them. Returns the paths.
function logTrackedIgnored(targetDir, logger, t) {
  const trackedIgnored = listManagedTrackedIgnoredPaths(targetDir);
  if (trackedIgnored.length === 0) return trackedIgnored;
  logger.log('');
  logger.log(t('update.tracked_ignored_found', { count: trackedIgnored.length }));
  trackedIgnored.slice(0, 10).forEach((relPath) => logger.log(`    - ${relPath}`));
  logger.log(t('update.tracked_ignored_remedy', { paths: formatTrackedIgnoredRemedyOperands(trackedIgnored).join(' ') }));
  return trackedIgnored;
}

// A real run compares git status after the update with the snapshot taken
// before it; a dry run predicts from the files it would write or remove —
// the hooks step's included: it scrubs old AIOSON lines from the project's
// own hooks file (`.agents/hooks.json`), which the person may have pending.
function measureGitFootprint(targetDir, treeBefore, { dryRun, result, localeSync, hooksResult }) {
  if (!dryRun) return describeUpdateFootprint(treeBefore, snapshotUpdateTree(targetDir), targetDir);
  const hookPaths = projectPathsOf(hooksInstall.hookWrites(hooksResult && hooksResult.results), targetDir);
  return previewUpdateFootprint(treeBefore, targetDir, [...plannedUpdatePaths(result, localeSync, targetDir), ...hookPaths]);
}

const GIT_LIST_LIMIT = 10;

function logGitPaths(logger, t, paths) {
  paths.slice(0, GIT_LIST_LIMIT).forEach((relPath) => logger.log(`    - ${relPath}`));
  if (paths.length > GIT_LIST_LIMIT) logger.log(t('update.git_more', { count: paths.length - GIT_LIST_LIMIT }));
}

// The update's own changes in git terms, kept apart from what was already
// pending: a project whose earlier session left reports uncommitted read the
// whole `git status` as the update's doing. A pending file the update rewrote
// is the one line that asks for action. Nothing outside a git work tree.
function logGitFootprint(logger, t, footprint) {
  if (!footprint) return;
  logger.log('');
  if (!footprint.dryRun) {
    logger.log(t(footprint.changed.length > 0 ? 'update.git_changed' : 'update.git_changed_none', { count: footprint.changed.length }));
    logGitPaths(logger, t, footprint.changed);
  }
  if (footprint.untouchedPending > 0) {
    logger.log(t(footprint.dryRun ? 'update.git_pending_untouched_dry_run' : 'update.git_pending_untouched', { count: footprint.untouchedPending }));
  }
  if (footprint.rewrittenPending.length > 0) {
    logger.log(t(footprint.dryRun ? 'update.git_pending_rewritten_dry_run' : 'update.git_pending_rewritten', { count: footprint.rewrittenPending.length }));
    logGitPaths(logger, t, footprint.rewrittenPending);
  }
}

async function runUpdate({ args, options, logger, t }) {
  const targetDir = resolveTargetDir(args);
  const dryRun = Boolean(options['dry-run']);
  const all = Boolean(options.all);
  const selective = Boolean(options.selective);
  const requestedLanguage = options.lang || options.language;

  const detection = await detectFramework(targetDir);
  // Before the update writes anything: what git already listed as pending.
  const treeBefore = snapshotUpdateTree(targetDir);
  const result = await updateInstallation(targetDir, {
    dryRun,
    all,
    selective,
    allowDowngrade: Boolean(options['allow-downgrade']),
    frameworkDetection: detection.framework
  });

  if (!result.ok) throw updateRefusal(result, targetDir, t);

  const localeSync = await syncUpdateLocale(targetDir, result, { dryRun, requestedLanguage, selective, all });

  logger.log(t(dryRun ? 'update.dry_run_done_at' : 'update.done_at', { targetDir }));
  // Surface WHICH template landed, from what, and from which copy of the CLI:
  // the copy comes from the running CLI's own bundle, not from npm latest, and
  // a machine can hold several (a global install, an `npm link`, the one an
  // app installer ships). An app running its stale bundled copy moved a
  // project 1.75 → 1.77 while the person expected the global 1.80.
  logger.log(t(dryRun ? 'update.template_version_dry_run' : 'update.template_version', {
    version: getCliVersionLabelSync(),
    previous: result.templateVersionBefore || '-',
    cliRoot: result.cliRoot
  }));
  // A committed file changed: say so, or the diff in project.context.md is a surprise.
  if (result.contextVersion && result.contextVersion.changed) logger.log(t('update.context_version_stamped', result.contextVersion));
  logger.log(t('update.files_updated', { count: result.copied.length }));
  logger.log(t('update.backups_created', { count: countBackups(result, localeSync) }));
  logPermissionNotices(logger, result.permissions, t, { dryRun });
  if (result.migrations && result.migrations.profileRename && result.migrations.profileRename.changed) {
    logger.log('');
    logger.log(t('update.profile_renamed'));
  }
  logAgentFileCleanup(logger, t, result.migrations && result.migrations.agentRename);
  logRetiredFileCleanup(logger, t, result.migrations && result.migrations.retiredFiles);
  if (!dryRun) {
    logger.log('');
    logger.log(t('update.reconfigure_hint'));
  }
  const trackedIgnored = logTrackedIgnored(targetDir, logger, t);
  const designDocSeed = await logProjectLocalAdvisories(targetDir, logger, t);
  const retiredPresets = await logRetiredDesignPresets(targetDir, logger, t);
  if (localeSync) logger.log(t(dryRun ? 'locale_apply.dry_run_applied' : 'locale_apply.applied', { locale: localeSync.locale }));

  // Same default as init/install: updating an older project is exactly when
  // the hooks layer is most likely missing. --no-hooks opts out; a failure
  // never fails the update.
  const hooksResult = await hooksInstall.installDefaultHooks({ targetDir, options, logger, t });
  const gitFootprint = measureGitFootprint(targetDir, treeBefore, { dryRun, result, localeSync, hooksResult });
  logGitFootprint(logger, t, gitFootprint);
  showStarNotice({ event: 'update', options, logger, t });

  return {
    targetDir,
    ...result,
    localeSync,
    trackedIgnored,
    retiredDesignDocSeed: designDocSeed,
    retiredDesignPresets: retiredPresets,
    hooksInstall: hooksResult,
    gitFootprint
  };
}

module.exports = {
  runUpdate
};
