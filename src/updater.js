'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {
  detectExistingInstall,
  installTemplate,
  readInstallProfile,
  readInstalledTemplateVersion,
  rollbackRoot
} = require('./installer');
const { getCliVersion } = require('./version');
const { compareSemver, CLI_ROOT } = require('./template-version-status');
const { migrateProfileRename } = require('./migrations/profile-rename');
const { migrateAgentRename } = require('./migrations/agent-rename');
const { migrateRetiredTemplateFiles } = require('./migrations/retired-template-files');
const { stampContextVersion } = require('./lib/context-version-stamp');

// x.y.z compare; returns negative/0/positive, or null when either side is
// unparseable (null disables the downgrade guard rather than guessing). One
// parser with the template status: this one read `v999.0.0` as NaN and let
// the downgrade through while the status warned about the same stamp.
function compareTemplateVersions(a, b) {
  return compareSemver(a, b);
}

// install.json is local-only (the installer gitignores it), so a fresh clone
// or a CI checkout has no stamp and the guard used to switch off — an older
// CLI then rewrote the committed agents. project.context.md is committed and
// records the CLI that set the project up: a lower bound of the template on
// disk, enough to refuse a CLI older than it.
async function readContextAiosonVersion(targetDir) {
  try {
    const raw = await fs.readFile(path.join(targetDir, '.aioson', 'context', 'project.context.md'), 'utf8');
    const match = raw.match(/^aioson_version:[ \t]*["']?([^"'\r\n]+?)["']?[ \t]*$/m);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

// The downgrade guard every overwriting command shares (update, install
// --force, init --force). The template copy comes from the running CLI's own
// bundle, so a stale copy — an old global install, the one an app installer
// ships — would mass-downgrade every managed file. Returns null when the
// command may proceed, else the facts the refusal names: both versions, where
// the project's version was read, and where the running CLI lives (the path
// is what tells one copy of the CLI from another).
async function findDowngrade(targetDir) {
  const cliVersion = await getCliVersion();
  const stamped = await readInstalledTemplateVersion(targetDir);
  const projectVersion = stamped || await readContextAiosonVersion(targetDir);
  if (!projectVersion) return null;
  const cmp = compareTemplateVersions(cliVersion, projectVersion);
  if (cmp === null || cmp >= 0) return null;
  return {
    cliVersion,
    projectVersion,
    projectVersionSource: stamped ? '.aioson/install.json' : '.aioson/context/project.context.md',
    cliRoot: CLI_ROOT
  };
}

async function updateInstallation(targetDir, options = {}) {
  const installed = await detectExistingInstall(targetDir);
  if (!installed) {
    return {
      ok: false,
      reason: 'not-installed',
      message: `No AIOSON installation found in ${path.resolve(targetDir)}.`
    };
  }

  // Downgrade guard (the "old CLI trap"); --allow-downgrade is the deliberate
  // escape hatch.
  if (!options.allowDowngrade) {
    const downgrade = await findDowngrade(targetDir);
    if (downgrade) return { ok: false, reason: 'downgrade-blocked', ...downgrade };
  }
  // Read before the copy restamps it: the update reports the move it made.
  const templateVersionBefore = await readInstalledTemplateVersion(targetDir);
  const templateVersionAfter = await getCliVersion();

  const savedProfile = await readInstallProfile(targetDir);

  // Default: sync everything from the template, including files added by the
  // release that aren't yet in the target. Pre-1.9.2 this defaulted to
  // selective and silently dropped new agents/slash commands between versions.
  // `--selective` restores the legacy conservative mode; `--all` is accepted
  // as a backwards-compat no-op since "all" is now the default.
  const selective = Boolean(options.selective) && !options.all;
  // One rollback folder for the run: what the copy overwrites and what the
  // migrations remove are restored from the same place.
  const backupRoot = rollbackRoot(targetDir);
  const result = await installTemplate(targetDir, {
    overwrite: true,
    dryRun: Boolean(options.dryRun),
    mode: 'update',
    backupOnOverwrite: true,
    backupRoot,
    frameworkDetection: options.frameworkDetection || null,
    installProfile: savedProfile,
    selectiveUpdate: selective
  });

  const migrations = await runMigrations(targetDir, result, { dryRun: Boolean(options.dryRun), backupRoot });
  const { plannedPath, ...contextVersion } = await stampAfterUpdate(targetDir, templateVersionAfter, Boolean(options.dryRun));
  return {
    ok: true,
    ...result,
    savedProfile,
    templateVersionBefore,
    templateVersionAfter,
    cliRoot: CLI_ROOT,
    migrations,
    contextVersion,
    ...(plannedPath ? { plannedContextPath: plannedPath } : {})
  };
}

// The project now runs this CLI's template, so its recorded version follows (only
// upward: an --allow-downgrade run leaves it). A dry run writes nothing, and a
// failed stamp never fails the update that already landed.
async function stampAfterUpdate(targetDir, cliVersion, dryRun) {
  return bestEffort(() => stampContextVersion(targetDir, cliVersion, { dryRun }), { changed: false });
}

// A migration failure must not break the update flow: it yields `fallback`.
async function bestEffort(run, fallback) {
  try {
    return await run();
  } catch {
    return fallback;
  }
}

// Post-install migrations, best-effort. A dry run skips the profile rename and
// only previews the file removals, so the preview names every file the real
// run deletes. The agent-file cleanup runs first: the retired-file cleanup
// leaves the paths it owns to it.
async function runMigrations(targetDir, result, { dryRun, backupRoot }) {
  const profileRename = dryRun
    ? { changed: false, file: null }
    : await bestEffort(() => migrateProfileRename(targetDir), { changed: false, file: null });
  const agentRename = await bestEffort(
    () => migrateAgentRename(targetDir, { dryRun, backupRoot, written: result.copied }),
    { changed: false, dryRun, removed: [], backedUp: [], failed: [], agents: [] }
  );
  const retiredFiles = await bestEffort(
    () => migrateRetiredTemplateFiles(targetDir, { dryRun, backupRoot }),
    { changed: false, dryRun, removed: [], backedUp: [], kept: [], failed: [] }
  );
  return { profileRename, agentRename, retiredFiles };
}

module.exports = {
  updateInstallation,
  findDowngrade
};
