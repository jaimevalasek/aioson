'use strict';

/**
 * Where AIOSON's ignore policy lives in a project — never in the project's own
 * `.gitignore`.
 *
 * A client project may refuse any edit to its files. The policy is still one
 * root-relative list (installer.js GITIGNORE_POLICY_LINES, which the
 * tracked-but-ignored remedy reads too); it is written in two places the
 * project does not own:
 *
 * - rules under `.aioson/` → `.aioson/.gitignore`, re-rooted to that folder
 *   (`.aioson/runtime/` → `/runtime/`), so they travel with `.aioson/` itself;
 * - rules for the project root (`aioson-models.json`, `researchs/`…) →
 *   `.git/info/exclude`, git's local ignore file, which is not part of the
 *   repository and so changes nothing a client reviews.
 *
 * Re-includes of whole host files (`!CLAUDE.md`, `!.claude/**`, `!.aioson/**`)
 * are dropped: they overrode the project's own ignore rules, which is the
 * project's decision, not AIOSON's.
 *
 * Lines an earlier release appended to the project's `.gitignore` are taken out
 * by exact text — only a line AIOSON wrote, never one the project wrote.
 */

const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const NESTED_REL = '.aioson/.gitignore';
const NESTED_HEADER = '# AIOSON — ignore rules for this folder (written by aioson install/update; your own lines are kept)';
const EXCLUDE_HEADER = '# AIOSON — local-only files at the project root (written by aioson install/update)';
// Policy rules a project often writes on its own: outside an AIOSON section of
// its `.gitignore` they are the project's line, not ours.
const GENERIC_PROJECT_RULES = new Set(['.claude/settings.local.json', '*:Zone.Identifier', 'mappings/']);

function isComment(line) {
  return line.startsWith('#');
}

/** `.aioson/x` → `/x` (negation kept); null for the rule that names `.aioson` itself. */
function toNestedRule(rule) {
  const negated = rule.startsWith('!');
  const body = negated ? rule.slice(1) : rule;
  if (!body.startsWith('.aioson/')) return null;
  const rest = body.slice('.aioson/'.length);
  if (rest === '' || rest === '**') return null;
  return `${negated ? '!' : ''}/${rest}`;
}

/**
 * The policy split by destination. `nested` holds `.aioson/.gitignore` lines
 * (re-rooted), `root` the ignore rules for the project root (no negations).
 */
function splitPolicy(policyLines) {
  const nested = [];
  const root = [];
  for (const raw of policyLines) {
    const line = String(raw || '').trim();
    if (!line || isComment(line)) continue;
    const nestedRule = toNestedRule(line);
    if (nestedRule) { nested.push(nestedRule); continue; }
    const body = line.startsWith('!') ? line.slice(1) : line;
    if (body === '.aioson/' || body === '.aioson/**' || body.startsWith('.aioson/')) continue;
    if (line.startsWith('!')) continue;
    root.push(line);
  }
  return { nested: [...new Set(nested)], root: [...new Set(root)] };
}

function eolOf(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

async function readText(file) {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Appends the missing lines under a header; the file's other lines stay where
 * they are. Returns the number of rules added (the header is not counted).
 */
async function appendMissing(file, header, rules, { dryRun = false, retired = [] } = {}) {
  const existing = await readText(file);
  let lines = existing === null ? [] : existing.split(/\r?\n/);
  const retiredSet = new Set(retired);
  const before = lines.length;
  lines = lines.filter((line) => !retiredSet.has(line.trim()));
  const removed = before - lines.length;
  const present = new Set(lines.map((line) => line.trim()));
  const missing = rules.filter((rule) => !present.has(rule));
  if (missing.length === 0 && removed === 0) return 0;
  const eol = existing ? eolOf(existing) : '\n';
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  if (missing.length > 0 && !present.has(header)) {
    if (lines.length > 0) lines.push('');
    lines.push(header);
  }
  lines.push(...missing);
  if (!dryRun) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `${lines.join(eol)}${eol}`, 'utf8');
  }
  return missing.length;
}

function git(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
  } catch {
    return null;
  }
}

/**
 * The repository's local exclude file and the project's path inside the
 * repository (`''` at the top level), or null outside a git work tree.
 * `--git-path` answers for worktrees and submodules, where `.git` is a file.
 */
function gitExcludeTarget(targetDir) {
  const top = git(targetDir, ['rev-parse', '--show-toplevel']);
  if (!top) return null;
  const excludeRel = git(targetDir, ['rev-parse', '--git-path', 'info/exclude']);
  if (!excludeRel) return null;
  const file = path.isAbsolute(excludeRel) ? excludeRel : path.join(targetDir, excludeRel);
  let prefix = path.relative(path.resolve(top), path.resolve(targetDir)).split(path.sep).join('/');
  if (prefix.startsWith('..')) return null;
  if (prefix) prefix = `${prefix}/`;
  return { file, prefix };
}

/**
 * A root rule anchored to the project inside the repository: `researchs/` →
 * `/researchs/` (or `/apps/web/researchs/` when the project is a subfolder).
 * A pattern for any depth (`*:Zone.Identifier`) stays as it is.
 */
function anchorRootRule(rule, prefix) {
  if (rule.startsWith('*')) return rule;
  return `/${prefix}${rule.replace(/^\//, '')}`;
}

/** Writes `.aioson/.gitignore`. Returns rules added. */
async function ensureNestedIgnore(targetDir, policyLines, { dryRun = false, retiredPolicyLines = [] } = {}) {
  const { nested } = splitPolicy(policyLines);
  const retired = retiredPolicyLines.map(toNestedRule).filter(Boolean);
  return appendMissing(path.join(targetDir, NESTED_REL), NESTED_HEADER, nested, { dryRun, retired });
}

/** Writes the root rules into `.git/info/exclude`. Returns rules added (0 outside git). */
async function ensureGitExclude(targetDir, policyLines, { dryRun = false } = {}) {
  const target = gitExcludeTarget(targetDir);
  if (!target) return 0;
  const { root } = splitPolicy(policyLines);
  const rules = root.map((rule) => anchorRootRule(rule, target.prefix));
  return appendMissing(target.file, EXCLUDE_HEADER, rules, { dryRun });
}

/**
 * Takes out of the project's `.gitignore` every line an AIOSON release wrote
 * there (current or retired policy text, and its `# AIOSON —` headers). A file
 * left with nothing but blank lines held only AIOSON's lines and is removed.
 * Returns the number of lines taken out.
 */
async function removeLegacyRootPolicy(targetDir, policyLines, retiredPolicyLines = [], { dryRun = false } = {}) {
  const file = path.join(targetDir, '.gitignore');
  const existing = await readText(file);
  if (existing === null) return 0;
  const owned = new Set([...policyLines, ...retiredPolicyLines].map((line) => String(line).trim()).filter(Boolean));
  const eol = eolOf(existing);
  const lines = existing.split(/\r?\n/);
  // Inside a run that follows an `# AIOSON —` header every policy line is
  // AIOSON's. Outside one, a rule a project commonly writes itself stays.
  let inSection = false;
  const kept = lines.filter((line) => {
    const trimmed = line.trim();
    if (/^# AIOSON —/.test(trimmed)) { inSection = true; return false; }
    if (trimmed === '') return true;
    if (!owned.has(trimmed)) { inSection = false; return true; }
    // An AIOSON line goes; a common project rule outside a section stays.
    return GENERIC_PROJECT_RULES.has(trimmed) && !inSection;
  });
  const removed = lines.length - kept.length;
  if (removed === 0) return 0;
  // Blank runs the removal left behind collapse to one; trailing blanks go.
  const compact = [];
  for (const line of kept) {
    if (line.trim() === '' && compact.length > 0 && compact[compact.length - 1].trim() === '') continue;
    compact.push(line);
  }
  while (compact.length > 0 && compact[compact.length - 1].trim() === '') compact.pop();
  while (compact.length > 0 && compact[0].trim() === '') compact.shift();
  if (!dryRun) {
    if (compact.length === 0) await fs.rm(file, { force: true });
    else await fs.writeFile(file, `${compact.join(eol)}${eol}`, 'utf8');
  }
  return removed;
}

module.exports = {
  NESTED_REL,
  NESTED_HEADER,
  EXCLUDE_HEADER,
  splitPolicy,
  toNestedRule,
  anchorRootRule,
  gitExcludeTarget,
  ensureNestedIgnore,
  ensureGitExclude,
  removeLegacyRootPolicy
};
