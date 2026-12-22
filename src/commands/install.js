'use strict';

// Namespace require (no destructuring) so tests can stub installDefaultHooks'
// inner runHooksInstall — the real thing mutates machine-global settings.
const hooksInstall = require('./hooks-install');
const { detectFramework } = require('../detector');
const { installTemplate, readInstallProfile, readInstalledTemplateVersion, profileWithTool } = require('../installer');
const { findDowngrade } = require('../updater');
const { applyAgentLocale, normalizeInteractionLanguage } = require('../locales');
const { resolvePromptTool } = require('../prompt-tool');
const { runInstallWizard } = require('../install-wizard');
const { renderRevealAnimation, renderInstallSummary, renderProgress } = require('../install-animation');
const { getCliVersion } = require('../version');
const { resolveTargetDir } = require('../lib/project-root');
const { defaultProjectTool } = require('../lib/project-tool');
const { showStarNotice } = require('../lib/star-notice');

// The update downgrade guard, for every command that overwrites managed files
// (install --force/--reconfigure, init --force): the template copy comes from
// the running CLI's own bundle, so a stale CLI would replace newer files.
// --allow-downgrade is the one deliberate escape hatch.
async function refuseTemplateDowngrade(targetDir, options, t) {
  if (options['allow-downgrade']) return;
  const downgrade = await findDowngrade(targetDir);
  if (downgrade) throw new Error(t('update.downgrade_blocked', downgrade));
}

// The permissions notices that report something done to the person's own
// files: local settings that did not parse were replaced (their env, hooks
// and rules survive only in the backup the notice names), the shared
// settings lost AIOSON's rules, broken deny rules went. They reached only
// --json; a human run exited 0 in silence. A preserved operator allow rule
// (`unexpected_claude_allow`) repeats on every run and stays in --json. A dry
// run prints the same notices in dry wording (what a real run would do).
const LEGACY_RETIRED_KEYS = {
  real: 'permissions_notice.legacy_retired',
  realDeleted: 'permissions_notice.legacy_retired_deleted',
  dry: 'permissions_notice.legacy_retired_dry_run',
  dryDeleted: 'permissions_notice.legacy_retired_deleted_dry_run'
};

const NOTICE_LINES = {
  unparseable_claude_settings: (notice, dryRun) => {
    if (dryRun) return ['permissions_notice.unparseable_dry_run', { path: notice.path }];
    return notice.backup
      ? ['permissions_notice.unparseable', { path: notice.path, backup: notice.backup }]
      : ['permissions_notice.unparseable_no_backup', { path: notice.path }];
  },
  legacy_claude_settings_retired: (notice, dryRun) => [
    LEGACY_RETIRED_KEYS[`${dryRun ? 'dry' : 'real'}${notice.deleted ? 'Deleted' : ''}`],
    { path: notice.path, target: notice.target, count: notice.removed }
  ],
  retired_claude_deny: (notice, dryRun) => [
    dryRun ? 'permissions_notice.retired_deny_dry_run' : 'permissions_notice.retired_deny',
    { path: notice.path, count: Array.isArray(notice.entries) ? notice.entries.length : 0 }
  ]
};

function logPermissionNotices(logger, permissions, t, { dryRun = false } = {}) {
  const notices = permissions && Array.isArray(permissions.notices)
    ? permissions.notices.filter((notice) => Object.prototype.hasOwnProperty.call(NOTICE_LINES, notice.kind))
    : [];
  if (notices.length === 0) return;
  logger.log('');
  for (const notice of notices) {
    const [key, params] = NOTICE_LINES[notice.kind](notice, dryRun);
    logger.log(t(key, params));
  }
}

/** Rollback copies the permissions step kept (the settings it replaced). */
function permissionBackups(permissions) {
  return permissions && Array.isArray(permissions.backedUp) ? permissions.backedUp.length : 0;
}

// What an install run says after the summary: the rollback copies an
// overwrite kept, what the permissions step did to the person's settings, and
// — when it left older managed files in place — that the project's template
// version did not move, so the "template is outdated" warning preflight and
// workflow:next print is still true. A dry run says only what the permissions
// step would do.
async function reportInstallOutcome({ targetDir, result, logger, t, extraBackups = null }) {
  if (result.dryRun) {
    logPermissionNotices(logger, result.permissions, t, { dryRun: true });
    return;
  }
  // The language step and the permissions step back up on their own; one count for all.
  const backups = result.backedUp.length + (Array.isArray(extraBackups) ? extraBackups.length : 0) + permissionBackups(result.permissions);
  if (backups > 0) {
    logger.log(t('update.backups_created', { count: backups }));
  }
  logPermissionNotices(logger, result.permissions, t);
  if (!result.templateStampKept) return;
  const cliVersion = await getCliVersion();
  if (await readInstalledTemplateVersion(targetDir) === cliVersion) return;
  logger.log(t('install.template_kept', { count: result.keptManagedFiles.length, cliVersion }));
}

// The template copy and the language step that install and init both run.
// Progress renders only on a real run in a terminal. Locale: an explicit
// --lang wins over the profile's, the profile's wins over nothing.
async function installWithLocale(targetDir, installOptions, { requestedLanguage, isTTY, logger, t }) {
  const { dryRun, installProfile } = installOptions;
  const result = await installTemplate(targetDir, {
    ...installOptions,
    onProgress: isTTY && !dryRun ? renderProgress : null
  });
  const effectiveLocale = requestedLanguage || (installProfile && installProfile.locale) || null;
  let localeApply = null;
  if (effectiveLocale) {
    localeApply = await applyAgentLocale(
      targetDir,
      normalizeInteractionLanguage(effectiveLocale),
      { dryRun }
    );
    if (dryRun) {
      logger.log(t('locale_apply.dry_run_applied', { locale: localeApply.locale }));
    } else {
      logger.log(t('locale_apply.applied', { locale: localeApply.locale }));
    }
  }
  return { result, localeApply };
}

// The last steps install and init share: the default hooks, then the
// invitation to star the repository, so it is the last line printed.
async function finishInstallRun({ targetDir, options, logger, t }) {
  const hooksResult = await hooksInstall.installDefaultHooks({ targetDir, options, logger, t });
  showStarNotice({ event: 'install', options, logger, t });
  return hooksResult;
}

async function runInstall({ args, options, logger, t }) {
  const targetDir = resolveTargetDir(args);
  const force = Boolean(options.force);
  const dryRun = Boolean(options['dry-run']);
  const noInteractive = Boolean(options['no-interactive']);
  const reconfigure = Boolean(options.reconfigure);
  const requestedLanguage = options.lang || options.language;

  const detection = await detectFramework(targetDir);
  if (detection.installed) {
    logger.log(t('install.framework_detected', {
      framework: detection.framework,
      evidence: detection.evidence
    }));
  } else {
    logger.log(t('install.framework_not_detected'));
  }

  // Decide install profile.
  //
  // UX contract:
  //   - Interactive (TTY + !no-interactive + !dry-run) → wizard ALWAYS appears,
  //     pre-populated from saved profile if any. The user no longer needs to
  //     remember `--reconfigure` to change settings — it's the default flow.
  //   - Non-interactive → honor saved profile if present, else loud fallback.
  //   - Contradictions (`--reconfigure --no-interactive`) → fail loudly.
  //   - Wizard returning null (user pressed q/ctrl+c) → fall back to saved
  //     profile if any, else explicit "install-all" with warning. Never silent.
  let installProfile = null;
  const isTTY = process.stdin.isTTY && process.stdout.isTTY;
  const canRunWizard = !noInteractive && isTTY && !dryRun;
  const existingProfile = await readInstallProfile(targetDir);

  // --reconfigure needs the wizard. Without one we cannot ask the user
  // anything, and silently falling back to "install everything" hides the
  // intent of the flag.
  if (reconfigure && !canRunWizard) {
    const reason = noInteractive ? '--no-interactive' : (!isTTY ? 'non-TTY environment' : '--dry-run');
    throw new Error(t('install.reconfigure_needs_tty', { reason }));
  }

  if (canRunWizard) {
    // Diagnostic on stderr — guarantees the user sees something even if the
    // wizard's first render gets clobbered by terminal escape sequences in
    // certain emulators. stderr is unbuffered for TTYs.
    process.stderr.write(`${t('install.opening_wizard')}\n`);

    installProfile = await runInstallWizard({
      noInteractive,
      existingProfile,
      t
    });

    if (installProfile === null) {
      // The wizard didn't return a profile. This happens when the user pressed
      // q/ctrl+c OR when the wizard's internal TTY check failed (some terminal
      // emulators report isTTY=true but can't actually do raw-mode keypress).
      // Either way: do NOT silently install-all — fall back to saved profile.
      if (existingProfile) {
        installProfile = existingProfile;
        process.stderr.write(`${t('install.wizard_cancelled_using_saved')}\n`);
      } else {
        process.stderr.write(`${t('install.wizard_cancelled_install_all')}\n`);
      }
    }
  } else if (existingProfile) {
    // Non-interactive: honor the saved profile instead of falling through to null.
    installProfile = existingProfile;
    logger.log(t('install.using_saved_profile'));
  } else {
    // Non-interactive AND no saved profile: install-all is the only safe fallback,
    // but it must be announced so the user understands why every file was copied.
    logger.log(t('install.fallback_no_saved_profile'));
  }

  // An explicit --tool joins whichever profile won above (installTemplate
  // applies the same rule); here it is what the summary and the result show.
  installProfile = profileWithTool(installProfile, options.tool);

  // When reconfigure, we need overwrite=true so changed profile is reflected
  const overwrite = force || reconfigure;

  if (overwrite) await refuseTemplateDowngrade(targetDir, options, t);

  const { result, localeApply } = await installWithLocale(targetDir, {
    overwrite,
    dryRun,
    mode: 'install',
    frameworkDetection: detection.framework,
    installProfile, tool: options.tool
  }, { requestedLanguage, isTTY, logger, t });

  // The tool this project runs, once install recorded it: an install with a
  // saved Claude profile and no --tool still pointed at `--tool=codex`.
  const promptTool = resolvePromptTool(options.tool || defaultProjectTool(targetDir));

  // Reveal animation + summary (TTY only, not dry-run)
  if (isTTY && !dryRun) {
    const version = await getCliVersion();
    await renderRevealAnimation(version);
    renderInstallSummary({ result, installProfile });
  } else if (dryRun) {
    // bug-found-001: dry-run must be visually distinct from a real install.
    // Past-tense verbs ("Installation completed", "Files copied") on a no-op
    // run mislead operators into believing files were written. Use a banner
    // marker and the conditional form ("would be copied") instead.
    logger.log(t('install.dry_run_header'));
    logger.log(t('install.dry_run_done_at', { targetDir }));
    logger.log(t('install.dry_run_files_copied', { count: result.copied.length }));
    logger.log(t('install.dry_run_files_skipped', { count: result.skipped.length }));
    logger.log(t('install.next_steps'));
    logger.log(t('install.step_setup_context'));
    logger.log(t('install.step_agents'));
    logger.log(t('install.step_agent_prompt', { tool: promptTool }));
  } else {
    logger.log(t('install.done_at', { targetDir }));
    logger.log(t('install.files_copied', { count: result.copied.length }));
    logger.log(t('install.files_skipped', { count: result.skipped.length }));
    logger.log(t('install.next_steps'));
    logger.log(t('install.step_setup_context'));
    logger.log(t('install.step_agents'));
    logger.log(t('install.step_agent_prompt', { tool: promptTool }));
  }

  await reportInstallOutcome({ targetDir, result, logger, t, extraBackups: localeApply && localeApply.backedUp });

  if (result.isExistingProject) {
    logger.log('');
    logger.log(t('install.existing_project_detected', { count: result.projectFileCount }));
    logger.log(t('install.existing_project_scan_hint', { folder: result.scanFolder || '<folder>' }));
  }

  // Same default as init: the project only has its full enforcement mesh once
  // the hooks exist. --no-hooks opts out; a failure never fails the install.
  const hooksResult = await finishInstallRun({ targetDir, options, logger, t });

  return {
    ok: true,
    targetDir,
    detection,
    ...result,
    localeApply,
    installProfile,
    hooksInstall: hooksResult
  };
}

module.exports = {
  runInstall,
  refuseTemplateDowngrade,
  reportInstallOutcome,
  logPermissionNotices,
  installWithLocale,
  finishInstallRun
};
