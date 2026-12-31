'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { getCliVersion, getGitBuildInfoSync } = require('./version');
const { exists, ensureDir, copyFileWithDir, nowStamp, toRelativeSafe } = require('./utils');
const { ensureProjectRuntime } = require('./execution-gateway');
const { shouldIncludeForProfile, TOOL_FILES } = require('./install-profile');
const { isConfigMergePath, mergeConfigFile } = require('./installer-config-merge');
const { isGatewayPointerPath, mergeGatewayPointer } = require('./gateway-pointer-merge');
const { listTrackedIgnoredPaths } = require('./lib/git-stage');
const { GENERATED_IGNORE_RULES, policyRuleToRegExp, generatedGroupOf } = require('./lib/generated-files');
const { surveyProjectFiles, pickScanFolder } = require('./lib/project-file-survey');
const { ensureNestedIgnore, ensureGitExclude, removeLegacyRootPolicy } = require('./lib/aioson-ignore');
const { planFinishInstall, settleInstall } = require('./lib/install-finish-plan');

const ROOT_DIR = path.join(__dirname, '..');
const TEMPLATE_DIR = path.join(ROOT_DIR, 'template');
const PROJECT_LOCAL_FILES = new Set([
  'aioson-models.json',
  '.aioson/constitution.md',
  // `.aioson/context/design-doc.md` is no longer shipped: it was the
  // framework's own code layout copied into every project (see
  // lib/design-doc-seed.js). A consumer copy stays context-protected.
  '.aioson/design-docs/code-reuse.md',
  '.aioson/design-docs/componentization.md',
  '.aioson/design-docs/file-size.md',
  '.aioson/design-docs/folder-structure.md',
  '.aioson/design-docs/naming.md',
  '.aioson/git-guard.json',
  // Mutable project state the template only seeds: @squad session memory and the
  // project's genome registry. Overwriting them on update wipes accumulated state.
  '.aioson/squads/memory.md',
  '.aioson/genomes/INDEX.md'
]);
// Baseline blockPaths merged into every project's git-guard.json on install and update.
// These are never removed — only added if missing. Project-specific entries are preserved.
const GIT_GUARD_BASELINE_BLOCK_PATHS = [
  'node_modules/**',
  'aioson-logs/**'
];

// Regenerable browser evidence, anchored to the folders its producers write
// (and where feature:archive --keep-diagnostics carries them). A mid-path
// `**` rule (`.aioson/context/**/browser/*/`) also matched a feature or
// briefing slug named `browser`: `.aioson/context/features/browser/decisions/`
// and `.aioson/context/done/browser/dossier/` were ignored whole.
const EVIDENCE_GITIGNORE_RULES = [
  '.aioson/context/visual-screenshots/',
  '.aioson/context/features/*/visual-screenshots/',
  '.aioson/context/done/*/dossier/visual-screenshots/',
  '.aioson/context/done/*/briefings/visual-screenshots/',
  '.aioson/briefings/*/visual-screenshots/',
  '.aioson/context/done/*/dossier/browser/*/',
  '.aioson/context/done/*/briefings/browser/*/'
];

// Policy lines an earlier release wrote and this one replaced. The policy is
// merged by exact text, so a retired line would stay in every consumer's
// .gitignore after `aioson update`: it is swapped for its replacement in
// place. Only the exact text goes — a line the project wrote is the project's.
const RETIRED_GITIGNORE_POLICY_LINES = [
  // 1.65.0 — matched a slug named `browser` (EVIDENCE_GITIGNORE_RULES).
  { line: '.aioson/context/**/visual-screenshots/', replacedBy: EVIDENCE_GITIGNORE_RULES },
  { line: '.aioson/context/**/browser/*/', replacedBy: EVIDENCE_GITIGNORE_RULES },
  { line: '.aioson/briefings/**/browser/*/', replacedBy: EVIDENCE_GITIGNORE_RULES },
  // 1.104.0 — kept the walkthrough report of a moving feature in git, rewritten
  // by every run; the whole folder is generated now (lib/generated-files.js).
  { line: '.aioson/context/browser/*/', replacedBy: GENERATED_IGNORE_RULES },
  { line: '.aioson/context/features/*/browser/*/', replacedBy: GENERATED_IGNORE_RULES },
  { line: '.aioson/briefings/*/browser/*/', replacedBy: GENERATED_IGNORE_RULES }
];

const GITIGNORE_POLICY_LINES = [
  '# AIOSON — keep shared project memory and tool contracts',
  '!AGENTS.md',
  '!CLAUDE.md',
  '!OPENCODE.md',
  '!.claude/',
  '!.claude/**',
  '!.codex/',
  '!.codex/**',
  '!.aioson/',
  '!.aioson/**',
  '# AIOSON — managed framework files (do not commit)',
  '.aioson/config.md',
  '.aioson/skills/',
  '.aioson/schemas/',
  '.aioson/tasks/',
  '.aioson/templates/',
  '.aioson/advisors/',
  '.aioson/mcp/servers.md',
  '# AIOSON — user-installed skills (versioned with project)',
  '!.aioson/installed-skills/',
  '!.aioson/installed-skills/**',
  '# AIOSON — custom agents (versioned with project)',
  '!.aioson/my-agents/',
  '!.aioson/my-agents/**',
  '# AIOSON — local-only artifacts',
  'aioson-logs/',
  'aioson-models.json',
  '.aioson/backups/',
  '.aioson/.backups/',
  '.aioson/cloud-imports/',
  '.aioson/runtime/',
  // What an application's model calls spent: one line per call, this project's only.
  '.aioson/squads/*/runtime/usage.jsonl',
  // Answers cached from external reviewers (cross-review, Jev) stay local.
  '.aioson/cache/',
  // commit:prepare's snapshot of one stage (its whole diff); commit:apply removes it.
  '.aioson/context/commit-prep.json',
  '# AIOSON — single-writer store locks and their temp files (local-only)',
  '.aioson/context/.*.lock/',
  '.aioson/context/.*-lock-*/',
  '.aioson/context/*.json.*.tmp',
  '.aioson/context/*.md.*.tmp',
  '.aioson/mcp/presets/',
  '.aioson/install.json',
  '.aioson/mcp/servers.local.json',
  '.aioson/profiler-reports/*',
  '!.aioson/profiler-reports/.gitkeep',
  '# AIOSON — regenerable browser evidence (captures and walkthrough snapshots; the archived reports beside them stay tracked)',
  ...EVIDENCE_GITIGNORE_RULES,
  '# AIOSON — files aioson and its agents rewrite by themselves (add a `!` line below to keep one versioned)',
  ...GENERATED_IGNORE_RULES,
  'aios-qa-screenshots/',
  '.claude/settings.local.json',
  '*:Zone.Identifier',
  '# AIOSON — shared agent scratch caches (local-only)',
  'mappings/',
  'researchs/',
  'squad-searches/'
];

async function detectExistingInstall(targetDir) {
  // Check multiple markers — config.md is gitignored (line 42) so a fresh
  // clone will not have it, but committed framework files like agents/dev.md
  // remain present. Any one is enough to confirm the install.
  const markers = [
    '.aioson/config.md',
    '.aioson/agents/dev.md',
    '.aioson/install.json'
  ];
  for (const marker of markers) {
    if (await exists(path.join(targetDir, marker))) return true;
  }
  return false;
}

/**
 * The ignore policy, written where the project does not own the file:
 * `.aioson/.gitignore` for rules under .aioson/, `.git/info/exclude` for the
 * project root (src/lib/aioson-ignore.js). Lines an earlier release appended
 * to the project's own .gitignore are taken out. Returns the rules added.
 */
async function ensureProjectGitignorePolicy(targetDir, { dryRun = false } = {}) {
  const retired = RETIRED_GITIGNORE_POLICY_LINES.map((entry) => entry.line);
  await removeLegacyRootPolicy(targetDir, GITIGNORE_POLICY_LINES, retired, { dryRun });
  const nested = await ensureNestedIgnore(targetDir, GITIGNORE_POLICY_LINES, { dryRun, retiredPolicyLines: retired });
  const root = await ensureGitExclude(targetDir, GITIGNORE_POLICY_LINES, { dryRun });
  return nested + root;
}

/**
 * Tracked files that the AIOSON gitignore policy says should not be committed.
 * Projects that committed `.aioson/tasks/`, `.aioson/skills/`… before the
 * policy line existed end up with tracked-but-ignored files: every update
 * rewrites them, `git status` keeps listing them, and a plain
 * `git add -- <path>` refuses them. Measured here so the remedy can name the
 * real paths instead of a hypothetical note.
 */
function isIgnoreRule(line) {
  return !line.startsWith('#') && !line.startsWith('!');
}

function listManagedTrackedIgnoredPaths(targetDir) {
  const managed = GITIGNORE_POLICY_LINES.filter(isIgnoreRule);
  const matches = (relPath) => managed.some((rule) => {
    if (/\*.*\//.test(rule)) return policyRuleToRegExp(rule).test(relPath);
    if (rule.endsWith('/**')) return relPath.startsWith(rule.slice(0, -2));
    if (rule.endsWith('/*')) return relPath.startsWith(rule.slice(0, -1));
    if (rule.endsWith('/')) return relPath.startsWith(rule);
    if (rule.startsWith('*')) return relPath.endsWith(rule.slice(1));
    return relPath === rule || relPath.startsWith(`${rule}/`);
  });
  // Generated files have their own notice and leave git by command, not by hand.
  return listTrackedIgnoredPaths(targetDir).filter((relPath) => matches(relPath) && !generatedGroupOf(relPath));
}

/**
 * Operands for the `git rm -r --cached` remedy. A directory is collapsed only
 * when a policy rule ignores the whole directory and no policy line re-includes
 * something inside it (`!.aioson/profiler-reports/.gitkeep`); everything else
 * stays an exact file so the remedy never untracks a legitimate neighbour.
 */
function formatTrackedIgnoredRemedyOperands(paths) {
  const negated = GITIGNORE_POLICY_LINES.filter((line) => line.startsWith('!')).map((line) => line.slice(1));
  const wholeDirs = GITIGNORE_POLICY_LINES
    .filter((line) => isIgnoreRule(line) && line.endsWith('/'))
    .filter((dir) => !negated.some((entry) => entry.startsWith(dir)));
  const operands = [];
  for (const relPath of paths) {
    const dir = wholeDirs.find((candidate) => relPath.startsWith(candidate));
    const operand = dir ? dir.replace(/\/$/, '') : relPath;
    if (!operands.includes(operand)) operands.push(operand);
  }
  return operands;
}

async function ensureCodexDirectoryCompatibility(targetDir, dryRun = false) {
  const codexPath = path.join(targetDir, '.codex');
  let stat;
  try {
    stat = await fs.lstat(codexPath);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  if (stat.isSymbolicLink()) {
    const error = new Error('.codex must be a project directory; refusing to follow a symbolic link');
    error.code = 'incompatible_codex_path';
    throw error;
  }
  if (stat.isDirectory()) return false;
  if (!stat.isFile() || stat.size !== 0) {
    const error = new Error('.codex must be a directory; refusing to replace a non-empty project path');
    error.code = 'incompatible_codex_path';
    throw error;
  }
  if (!dryRun) await fs.unlink(codexPath);
  return true;
}

// Schema fields that must always exist as arrays in git-guard.json.
// Missing fields are added (initialized to []), never removed or modified.
// Prevents silent downgrade when an older template ships fewer fields than the project uses.
const GIT_GUARD_SCHEMA_ARRAY_FIELDS = [
  'allowPaths',
  'contentAllowPaths',
  'contentAllowRules',
  'blockPaths',
  'allowExtensions',
  'blockExtensions'
];

async function ensureGitGuardBaseline(targetDir, { dryRun = false } = {}) {
  const guardPath = path.join(targetDir, '.aioson/git-guard.json');
  if (!(await exists(guardPath))) return 0;

  let config;
  try {
    config = JSON.parse((await fs.readFile(guardPath, 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    return 0; // corrupted — do not touch
  }

  let mutations = 0;

  // Ensure every schema field exists as an array. Never remove existing entries.
  for (const field of GIT_GUARD_SCHEMA_ARRAY_FIELDS) {
    if (!Array.isArray(config[field])) {
      config[field] = [];
      mutations++;
    }
  }

  // Merge baseline blockPaths (additive only).
  const existing = new Set(config.blockPaths);
  const toAdd = GIT_GUARD_BASELINE_BLOCK_PATHS.filter((p) => !existing.has(p));
  if (toAdd.length > 0) {
    config.blockPaths = [...config.blockPaths, ...toAdd];
    mutations += toAdd.length;
  }

  if (mutations === 0 || dryRun) return mutations;

  await fs.writeFile(guardPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return mutations;
}

// Whether a managed file on disk still holds this template's text. Line
// endings do not count: a checkout with core.autocrlf turns the committed
// agents into CRLF without changing a word of them.
async function holdsTemplateContent(templatePath, projectPath) {
  try {
    const [template, project] = await Promise.all([fs.readFile(templatePath), fs.readFile(projectPath)]);
    if (template.equals(project)) return true;
    const text = (buffer) => buffer.toString('utf8').replace(/\r\n/g, '\n');
    return text(template) === text(project);
  } catch {
    return false;
  }
}

async function listFilesRecursive(dir) {
  const out = [];

  async function walk(current) {
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else {
        out.push(full);
      }
    }
  }

  await walk(dir);
  return out;
}

/**
 * Returns a skip-reason string if the file should be skipped, or false if it should be installed.
 */
// Template entries at the project root that are never installed: the root
// receives only the gateway pointer line. Research caches are created by what
// writes them; aioson-models.json by the operator who fills an LLM key; the
// `agents/_shared/` directives are framework sources, read nowhere in a project.
const ROOT_SEED_PREFIXES = ['aioson-models.json', 'researchs/', 'squad-searches/', 'agents/', 'aioson-logs/'];

function isRootSeed(rel) {
  return ROOT_SEED_PREFIXES.some((prefix) => (prefix.endsWith('/') ? rel.startsWith(prefix) : rel === prefix));
}

/**
 * Root seeds an earlier release installed, taken back when untouched: a file
 * still byte-equal to its template, then a seed folder left empty (or holding
 * only `.gitkeep`). Anything the project wrote there stays. Returns the paths
 * removed.
 */
async function retireRootSeeds(targetDir, { dryRun = false } = {}) {
  const removed = await removeUntouchedSeedFiles(targetDir, dryRun);
  return removed.concat(await removeEmptySeedDirs(targetDir, removed, dryRun));
}

async function removeUntouchedSeedFiles(targetDir, dryRun) {
  const removed = [];
  const templateFiles = (await listFilesRecursive(TEMPLATE_DIR))
    .map((abs) => toRelativeSafe(TEMPLATE_DIR, abs))
    .filter((rel) => isRootSeed(rel) && !rel.endsWith('.gitkeep'));
  for (const rel of templateFiles) {
    const dest = path.join(targetDir, rel);
    if (!(await exists(dest))) continue;
    if (!(await holdsTemplateContent(path.join(TEMPLATE_DIR, rel), dest))) continue;
    if (!dryRun) await fs.rm(dest, { force: true });
    removed.push(rel);
  }
  return removed;
}

// Deepest first, so a parent left empty by its child goes too.
const ROOT_SEED_DIRS = ['agents/_shared', 'agents', 'researchs', 'squad-searches/standalone', 'squad-searches', 'aioson-logs'];

async function removeEmptySeedDirs(targetDir, removedFiles, dryRun) {
  const removed = [];
  const gone = (rel) => removedFiles.includes(rel) || removed.includes(`${rel}/`);
  for (const dirRel of ROOT_SEED_DIRS) {
    const dir = path.join(targetDir, dirRel);
    let entries;
    try { entries = await fs.readdir(dir); } catch { continue; }
    if (entries.some((name) => name !== '.gitkeep' && !gone(`${dirRel}/${name}`))) continue;
    if (!dryRun) await fs.rm(dir, { recursive: true, force: true });
    removed.push(`${dirRel}/`);
  }
  return removed;
}

function shouldSkipTemplatePath(rel, profile = null) {
  if (rel === '.gitignore') return 'merge-only';
  if (isRootSeed(rel)) return 'project-root';
  // Local-only runtime state (aios.sqlite, live sessions) never ships from a
  // template: a stray database under template/.aioson/runtime/ would be copied
  // over the project's own runtime on update and silently erase its history.
  if (rel === '.aioson/runtime' || rel.startsWith('.aioson/runtime/')) return 'runtime-state';
  if (rel === '.aioson/context/.gitkeep') return false;
  if (rel === '.aioson/context/_archived/.gitkeep') return false; // active-learning-loop Phase 3 archive convention
  if (rel.startsWith('.aioson/context/')) return 'context-protected';
  // Never overwrite user-installed skills (only the .gitkeep is created)
  if (rel.startsWith('.aioson/installed-skills/') && rel !== '.aioson/installed-skills/.gitkeep') return 'context-protected';
  // Never overwrite custom agents (only the .gitkeep is created)
  if (rel.startsWith('.aioson/my-agents/') && rel !== '.aioson/my-agents/.gitkeep') return 'context-protected';

  // Profile-based filtering
  if (profile && !shouldIncludeForProfile(rel, profile)) return 'not-in-profile';

  return false;
}

// The `--tool` a profile-less install was given (non-interactive, no wizard,
// no --all) is recorded as install_profile.tools, so a command run without
// --tool speaks to that tool. Such a record names the tool and nothing else:
// readInstallProfile never hands it to update, install or setup, which keep
// copying everything exactly as a profile-less install did. A real profile
// (the wizard's choice, --all's three tools) is recorded as given, plus an
// explicit --tool it left out (profileWithTool).
const TOOL_ONLY_PROFILE = 'tool_flag';

function knownTool(tool) {
  const wanted = String(tool || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(TOOL_FILES, wanted) ? wanted : null;
}

function recordedInstallProfile(installProfile, existingProfile, tool) {
  const wanted = knownTool(tool);
  if (installProfile || !wanted) return installProfile || existingProfile || null;
  return { tools: [wanted], source: TOOL_ONLY_PROFILE };
}

/**
 * The profile an install runs with once an explicit `--tool` is honored. On a
 * profile-less install `--tool` gets that tool's files (everything is copied)
 * and is recorded; a real profile that leaves the tool out used to win
 * silently — `install --tool=claude` on a Codex-only project exited 0 without
 * CLAUDE.md or .claude/. The tool joins the profile's tools, so its files are
 * copied now and every later update keeps them.
 */
function profileWithTool(installProfile, tool) {
  const wanted = knownTool(tool);
  if (!installProfile || installProfile.source === TOOL_ONLY_PROFILE || !wanted) return installProfile;
  const tools = Array.isArray(installProfile.tools) ? installProfile.tools : [];
  if (tools.includes(wanted)) return installProfile;
  return { ...installProfile, tools: [...tools, wanted] };
}

// install.json as an object. A BOM (Windows PowerShell 5 and Notepad save one)
// is not corruption: JSON.parse refuses it, and every reader that treated the
// refusal as "no install.json" lost the profile and the backup settings.
async function readInstallJson(metaPath) {
  const raw = await fs.readFile(metaPath, 'utf8');
  return JSON.parse(raw.replace(/^\uFEFF/, ''));
}

async function writeInstallMetadata(targetDir, action, frameworkDetection, installProfile, tool = null, { keepTemplateStamp = false } = {}) {
  const metaPath = path.join(targetDir, '.aioson/install.json');
  await ensureDir(path.dirname(metaPath));
  let existing = {};
  if (await exists(metaPath)) {
    try {
      existing = await readInstallJson(metaPath);
    } catch {
      // Corrupted install.json: reset rather than crash, but the hand-written
      // parts (backup provider, install profile) are kept aside first — the
      // rewrite below would otherwise erase the only copy.
      await fs.copyFile(metaPath, `${metaPath}.corrupt`).catch(() => {});
    }
  }

  const version = await getCliVersion();
  // Stamp the exact framework commit when installing/updating from a git checkout
  // (e.g. an `npm link`ed dev framework). With a plain npm install this is null —
  // template_version alone identifies it. Lets a project record precisely which
  // commit it was last updated from.
  const gitInfo = getGitBuildInfoSync();
  // A run that left older managed files in place keeps the stamp it found:
  // the version is what preflight and workflow:next compare against the CLI,
  // and stamping it here silenced "template is outdated" over old agents.
  const stamp = keepTemplateStamp
    ? {
      template_version: existing.template_version || null,
      template_git_sha: existing.template_git_sha || null,
      template_git_date: existing.template_git_date || null
    }
    : {
      template_version: version,
      template_git_sha: gitInfo ? gitInfo.sha : null,
      template_git_date: gitInfo ? gitInfo.date : null
    };
  const data = {
    ...existing,
    managed_by: 'aioson',
    ...stamp,
    last_action: action,
    last_action_at: new Date().toISOString(),
    framework_detected: frameworkDetection || existing.framework_detected || null,
    install_profile: recordedInstallProfile(installProfile, existing.install_profile, tool)
  };

  await fs.writeFile(metaPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

async function readInstallProfile(targetDir) {
  const metaPath = path.join(targetDir, '.aioson/install.json');
  if (!(await exists(metaPath))) return null;
  try {
    const profile = (await readInstallJson(metaPath)).install_profile || null;
    // A tool-only record filters nothing: callers see the profile-less install it was.
    return profile && profile.source === TOOL_ONLY_PROFILE ? null : profile;
  } catch {
    return null;
  }
}

// Which template version last touched this project — feeds the update
// downgrade guard. null (missing/corrupted/pre-stamp install.json) means
// "unknown", which disables the guard rather than blocking the update.
async function readInstalledTemplateVersion(targetDir) {
  const metaPath = path.join(targetDir, '.aioson/install.json');
  if (!(await exists(metaPath))) return null;
  try {
    const data = await readInstallJson(metaPath);
    return typeof data.template_version === 'string' && data.template_version
      ? data.template_version
      : null;
  } catch {
    return null;
  }
}

// The stamped folder one run keeps its rollback copies in. A caller that
// removes files after the copy (the update's migrations) passes the folder it
// chose to both, so one run leaves one folder to restore from.
function rollbackRoot(targetDir, chosen = null) {
  return chosen || path.join(targetDir, '.aioson/backups', nowStamp());
}

async function backupExistingFile(targetDir, relPath, backupRoot) {
  const source = path.join(targetDir, relPath);
  if (!(await exists(source))) return null;

  const dest = path.join(backupRoot, relPath);
  await copyFileWithDir(source, dest);
  return dest;
}

// A merged file (a config JSON, a gateway pointer) reports itself one way:
// `changed` lists the paths it actually rewrote.
function recordMerge(ctx, rel, mergeResult, changed) {
  const { state } = ctx;
  if (mergeResult.action === 'unchanged') {
    state.skipped.push({ path: rel, reason: 'unchanged' });
    return;
  }
  state.copied.push(...changed);
  state.mergedConfigs.push({ path: rel, action: mergeResult.action });
  if (mergeResult.backupPath) {
    state.backedUp.push(toRelativeSafe(ctx.targetDir, mergeResult.backupPath));
  }
  if (mergeResult.backupError) {
    state.failedBackups.push({ path: rel, error: mergeResult.backupError });
    console.warn(`[aioson update] backup of ${rel} failed; update proceeding without rollback for this file: ${mergeResult.backupError}`);
  }
}

// M-01: .aioson/config/*.json get additive JSON merge (preserve user
// customizations) with backup of the prior file before any mutation.
// This branch handles its own create/update/skip semantics and bypasses
// selectiveUpdate so a project on an older version still gets new configs.
async function installConfigFile(ctx, absPath, rel) {
  const mergeResult = await mergeConfigFile({
    templatePath: absPath,
    targetDir: ctx.targetDir,
    relPath: rel,
    backupRoot: ctx.backupRoot,
    dryRun: ctx.dryRun
  });
  if (mergeResult.action === 'invalid_template') ctx.state.skipped.push({ path: rel, reason: 'invalid-template' });
  else if (mergeResult.action === 'invalid_kept') {
    ctx.state.skipped.push({ path: rel, reason: 'invalid-kept' });
    ctx.state.failedBackups.push({ path: rel, error: mergeResult.backupError });
  } else recordMerge(ctx, rel, mergeResult, [rel]);
}

// Gateway files (CLAUDE.md, AGENTS.md, OPENCODE.md): the template body is
// written to .aioson/gateway/<host>.kernel.md and the project's own file
// keeps one pointer block — the only AIOSON line it ever carries
// (src/gateway-pointer-merge.js).
async function installGatewayFile(ctx, absPath, rel, dest) {
  const mergeResult = await mergeGatewayPointer({
    templatePath: absPath,
    targetPath: dest,
    backupRoot: ctx.backupOnOverwrite ? ctx.backupRoot : null,
    targetDir: ctx.targetDir,
    dryRun: ctx.dryRun
  });
  // The root file holds only the pointer; the instructions are the kernel.
  const changed = [mergeResult.rootChanged && rel, mergeResult.kernelChanged && mergeResult.kernelRel].filter(Boolean);
  recordMerge(ctx, rel, mergeResult, changed);
}

// Whether the project file already holds the template's exact bytes. Such a
// file is neither rewritten, backed up nor counted as updated: a routine
// update reported every template file it walked (485 on a no-op run). An
// unreadable side counts as different, so the write and its backup still run.
async function holdsTemplateBytes(absPath, dest) {
  try {
    const [srcBuf, destBuf] = await Promise.all([fs.readFile(absPath), fs.readFile(dest)]);
    return srcBuf.equals(destBuf);
  } catch {
    return false;
  }
}

// Rollback safety: an existing file about to be overwritten (its content
// differs — see holdsTemplateBytes) is backed up to `.aioson/backups/{ts}/`
// first — framework-shipped or not, so a project file that collides with a
// name the template later ships is recoverable instead of silently lost.
async function backupBeforeOverwrite(ctx, rel) {
  const { state } = ctx;
  if (ctx.dryRun) {
    state.backedUp.push(toRelativeSafe(ctx.targetDir, path.join(ctx.backupRoot, rel)));
    return;
  }
  try {
    const backupPath = await backupExistingFile(ctx.targetDir, rel, ctx.backupRoot);
    if (backupPath) state.backedUp.push(toRelativeSafe(ctx.targetDir, backupPath));
  } catch (err) {
    // Backup failed — do not block the update, but surface the loss of rollback safety.
    state.failedBackups.push({ path: rel, error: err && err.message ? err.message : String(err) });
    console.warn(`[aioson update] backup of ${rel} failed; update proceeding without rollback for this file: ${err && err.message ? err.message : err}`);
  }
}

// Why a plain template file is left alone, or null when it is to be written.
async function keepReason(ctx, absPath, rel, dest, destExists) {
  // Project-local files are never overwritten from template.
  // Both `install` (existing-project onboarding/repair) and `init` (new-project
  // scaffold) may create a missing local file. Update keeps the historical
  // project decision, including an intentional deletion.
  const createsProjectLocalFiles = ctx.mode === 'install' || ctx.mode === 'init';
  if (PROJECT_LOCAL_FILES.has(rel) && (destExists || !createsProjectLocalFiles)) return 'project-local';
  if (!destExists && ctx.selectiveUpdate) return 'not-installed';
  if (destExists && !ctx.overwrite && ctx.mode !== 'update') {
    if (!(await holdsTemplateContent(absPath, dest))) ctx.state.keptManagedFiles.push(rel);
    return 'already-exists';
  }
  return null;
}

// One template file: skipped, merged or copied. True when it counts as progress.
async function installTemplateFile(ctx, absPath, rel) {
  const { state } = ctx;
  const skipReason = shouldSkipTemplatePath(rel, ctx.installProfile);
  if (skipReason) {
    state.skipped.push({ path: rel, reason: skipReason });
    return false;
  }
  if (isConfigMergePath(rel)) {
    await installConfigFile(ctx, absPath, rel);
    return true;
  }
  const dest = path.join(ctx.targetDir, rel);
  const destExists = await exists(dest);
  if (isGatewayPointerPath(rel) && (destExists || !ctx.selectiveUpdate)) {
    await installGatewayFile(ctx, absPath, rel, dest);
    return true;
  }
  const reason = isGatewayPointerPath(rel) ? 'not-installed' : await keepReason(ctx, absPath, rel, dest, destExists);
  if (reason) {
    state.skipped.push({ path: rel, reason });
    return false;
  }
  if (destExists && await holdsTemplateBytes(absPath, dest)) {
    state.skipped.push({ path: rel, reason: 'unchanged' });
    return true;
  }
  if (destExists && ctx.backupOnOverwrite) await backupBeforeOverwrite(ctx, rel);
  if (!ctx.dryRun) await copyFileWithDir(absPath, dest);
  state.copied.push(rel);
  return true;
}

// What a writing run leaves around the copied files. Returns the root seeds it
// retired and the runtime it ensured.
async function finishInstall(targetDir, mode, options, ctx, keepTemplateStamp) {
  await ensureDir(path.join(targetDir, '.aioson/context/parallel'));
  await ensureDir(path.join(targetDir, '.aioson/context'));
  const gitkeep = path.join(targetDir, '.aioson/context/.gitkeep');
  if (!(await exists(gitkeep))) {
    await fs.writeFile(gitkeep, '', 'utf8');
  }

  // Research caches (squad-searches/, researchs/) are created by what writes
  // them; seeds an earlier release left at the root go when untouched.
  const retiredRootSeeds = await retireRootSeeds(targetDir);

  await writeInstallMetadata(targetDir, mode, options.frameworkDetection, ctx.installProfile, options.tool, { keepTemplateStamp });

  await ensureProjectGitignorePolicy(targetDir);
  await ensureGitGuardBaseline(targetDir);

  const runtime = await ensureProjectRuntime(targetDir);
  return { retiredRootSeeds, runtime };
}

// A real run finishes and settles; a dry run says what those two steps would
// write (lib/install-finish-plan.js), so its preview never calls a pending
// file they rewrite untouched.
async function finishOrPlan(targetDir, mode, options, ctx, keepTemplateStamp) {
  if (!ctx.dryRun) {
    const finished = await finishInstall(targetDir, mode, options, ctx, keepTemplateStamp);
    return { ...finished, permissions: await settleInstall(targetDir) };
  }
  const { planned, permissions } = await planFinishInstall(targetDir, ctx.state.copied, {
    retireRootSeeds,
    ensureGitGuardBaseline,
    policyLines: GITIGNORE_POLICY_LINES,
    retiredLines: RETIRED_GITIGNORE_POLICY_LINES.map((entry) => entry.line)
  });
  return { retiredRootSeeds: [], runtime: null, permissions, plannedFinish: planned };
}

async function installTemplate(targetDir, options = {}) {
  const {
    overwrite = false,
    dryRun = false,
    mode = 'install',
    // Every run that overwrites keeps a rollback copy of what it replaced:
    // `install --force` and `init --force` rewrote user-edited agents with none.
    backupOnOverwrite = mode === 'update' || overwrite,
    frameworkDetection = null,
    installProfile: requestedProfile = null,
    selectiveUpdate = false,
    onProgress = null
  } = options;
  const installProfile = profileWithTool(requestedProfile, options.tool);

  // A dry run writes nothing, not even the target directory it reports on.
  if (!dryRun) await ensureDir(targetDir);
  await ensureCodexDirectoryCompatibility(targetDir, dryRun);
  const existingInstall = await detectExistingInstall(targetDir);

  const templateFiles = await listFilesRecursive(TEMPLATE_DIR);
  // The project's own files, surveyed before this run adds any.
  const survey = await surveyProjectFiles(targetDir, new Set(templateFiles.map((file) => toRelativeSafe(TEMPLATE_DIR, file))));
  // keptManagedFiles: managed files a non-overwriting run left on disk although
  // they differ from this template — customized, or from an older release.
  const state = { copied: [], skipped: [], backedUp: [], failedBackups: [], mergedConfigs: [], keptManagedFiles: [] };
  const ctx = {
    targetDir, state, installProfile, mode, overwrite, dryRun, selectiveUpdate, backupOnOverwrite,
    backupRoot: backupOnOverwrite ? rollbackRoot(targetDir, options.backupRoot) : null
  };

  for (const absPath of templateFiles) {
    const rel = toRelativeSafe(TEMPLATE_DIR, absPath);
    const progressed = await installTemplateFile(ctx, absPath, rel);
    if (progressed && onProgress) {
      onProgress({ copied: state.copied.length, total: templateFiles.length, file: rel });
    }
  }

  // Only a run that left the project holding this template moves its version:
  // a fresh install, an overwrite (--force, init, update), or a plain install
  // that found every managed file already equal to this template.
  const keepTemplateStamp = existingInstall && !overwrite && state.keptManagedFiles.length > 0;

  const finished = await finishOrPlan(targetDir, mode, { frameworkDetection, tool: options.tool }, ctx, keepTemplateStamp);

  // Detect if this is an existing project with many files of its own.
  const projectFileCount = survey.count;
  const isExistingProject = frameworkDetection && projectFileCount > 20;

  return {
    existingInstall,
    copied: state.copied,
    skipped: state.skipped,
    backedUp: state.backedUp,
    failedBackups: state.failedBackups,
    mergedConfigs: state.mergedConfigs,
    runtime: finished.runtime,
    permissions: finished.permissions,
    ...(finished.plannedFinish ? { plannedFinish: finished.plannedFinish } : {}),
    dryRun,
    projectFileCount,
    isExistingProject,
    scanFolder: pickScanFolder(survey.folders),
    keptManagedFiles: state.keptManagedFiles,
    templateStampKept: keepTemplateStamp,
    retiredRootSeeds: finished.retiredRootSeeds
  };
}

module.exports = {
  TEMPLATE_DIR,
  listManagedTrackedIgnoredPaths,
  formatTrackedIgnoredRemedyOperands,
  detectExistingInstall,
  installTemplate,
  rollbackRoot,
  backupExistingFile,
  readInstallProfile,
  readInstalledTemplateVersion,
  listFilesRecursive,
  ensureProjectGitignorePolicy,
  shouldSkipTemplatePath,
  ensureGitGuardBaseline,
  GIT_GUARD_BASELINE_BLOCK_PATHS,
  profileWithTool
};
