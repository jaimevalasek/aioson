'use strict';

// The steps of an install/update after the template copy: settling a real run
// (permissions, rollback retention) and saying what a dry run would write.
//
// finishInstall (src/installer.js) and settleInstall run only on a real run,
// and they rewrite files a person may have pending edits in: install.json, the
// ignore files, the permissions outputs, the git-guard baseline. A dry run
// that left them out called those edits untouched while the real run rewrote
// them (`update --dry-run` then said "the update would not touch them"). Each
// step is asked in its own dry-run form; a step whose answer depends on a file
// the template copy would change first lists every output it may rewrite.

const fs = require('node:fs/promises');
const path = require('node:path');
const { exists } = require('../utils');
const { removeLegacyRootPolicy, ensureNestedIgnore } = require('./aioson-ignore');
const { ROLLBACK_KEEP, pruneStamped } = require('./storage-footprint');
const {
  PROTOCOL_RELATIVE_PATH,
  OUTPUT_PATHS,
  LEGACY_CLAUDE_OUTPUT,
  generatePermissions
} = require('../permissions-generator');

/**
 * The last steps of a real install/update. Derives native harness permissions
 * from autonomy-protocol.json (best-effort: never block installation on a
 * permissions sync failure), then keeps the newest rollback folders — every
 * update that overwrote something left one, and nothing removed them
 * (thousands of files per project). Returns the permissions result.
 */
async function settleInstall(targetDir) {
  let permissions;
  try {
    permissions = await generatePermissions(targetDir);
  } catch (err) {
    permissions = { error: err && err.message ? err.message : String(err) };
  }
  pruneStamped(path.join(targetDir, '.aioson', 'backups'), ROLLBACK_KEEP);
  return permissions;
}

function parseJson(raw) {
  return JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
}

// `.aioson/.gitignore` loses a retired policy line even when no rule is added,
// which ensureNestedIgnore's count of added rules does not show.
async function holdsRetiredNestedRule(targetDir, retired) {
  let text;
  try {
    text = await fs.readFile(path.join(targetDir, '.aioson', '.gitignore'), 'utf8');
  } catch {
    return false;
  }
  const nested = new Set(retired.filter((line) => line.startsWith('.aioson/')).map((line) => `/${line.slice('.aioson/'.length)}`));
  return text.split(/\r?\n/).some((line) => nested.has(line.trim()));
}

async function plannedIgnoreWrites(targetDir, { policyLines, retiredLines }) {
  const planned = [];
  if (await removeLegacyRootPolicy(targetDir, policyLines, retiredLines, { dryRun: true }) > 0) planned.push('.gitignore');
  const added = await ensureNestedIgnore(targetDir, policyLines, { dryRun: true, retiredPolicyLines: retiredLines });
  if (added > 0 || await holdsRetiredNestedRule(targetDir, retiredLines)) planned.push('.aioson/.gitignore');
  return planned;
}

// Whether a settings file holds a `permissions` object — the part the
// generator takes its rules back out of.
async function holdsPermissionRules(file) {
  try {
    const data = parseJson(await fs.readFile(file, 'utf8'));
    return Boolean(data && typeof data === 'object' && data.permissions && typeof data.permissions === 'object');
  } catch {
    return false;
  }
}

/**
 * The permissions outputs a real run would write. When the copy rewrites the
 * protocol first, every existing output is older than it afterwards and is
 * rewritten (stale or different), and the legacy settings may lose rules the
 * new protocol generates: all of them are listed.
 */
async function plannedPermissionWrites(targetDir, copied, preview) {
  if (copied.includes(PROTOCOL_RELATIVE_PATH.split(path.sep).join('/'))) {
    const planned = [];
    for (const rel of Object.values(OUTPUT_PATHS)) {
      if (await exists(path.join(targetDir, rel))) planned.push(rel);
    }
    if (await holdsPermissionRules(path.join(targetDir, LEGACY_CLAUDE_OUTPUT))) planned.push(LEGACY_CLAUDE_OUTPUT);
    return planned;
  }
  const legacy = (preview.notices || [])
    .filter((notice) => notice.kind === 'legacy_claude_settings_retired')
    .map((notice) => notice.path);
  return [...(preview.written || []), ...legacy];
}

// The permissions step in its dry form, best-effort like the real one: its
// notices are what a dry run prints (in dry wording) before the real run acts.
async function previewPermissions(targetDir) {
  try {
    return await generatePermissions(targetDir, { dryRun: true });
  } catch (err) {
    return { error: err && err.message ? err.message : String(err), written: [], notices: [] };
  }
}

/**
 * What finishInstall and settleInstall would do: `planned`, the project paths
 * they would write or remove (a folder ends in `/`), and `permissions`, the
 * dry-run result of the permissions step (its notices in dry wording).
 * `steps` carries the installer's own pieces: `retireRootSeeds`,
 * `ensureGitGuardBaseline`, `policyLines`, `retiredLines`.
 */
async function planFinishInstall(targetDir, copied, steps) {
  // install.json is rewritten on every run (last_action, last_action_at).
  const planned = ['.aioson/install.json'];
  if (!(await exists(path.join(targetDir, '.aioson', 'context', '.gitkeep')))) planned.push('.aioson/context/.gitkeep');
  planned.push(...await steps.retireRootSeeds(targetDir, { dryRun: true }));
  planned.push(...await plannedIgnoreWrites(targetDir, steps));
  if (await steps.ensureGitGuardBaseline(targetDir, { dryRun: true }) > 0) planned.push('.aioson/git-guard.json');
  const permissions = await previewPermissions(targetDir);
  planned.push(...await plannedPermissionWrites(targetDir, copied, permissions));
  return { planned, permissions };
}

module.exports = { settleInstall, planFinishInstall };
