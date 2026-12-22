'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { getCliVersionSync } = require('./version');
const { LEGACY_AGENT_IDS } = require('./agents');

const INSTALL_RELATIVE_PATH = '.aioson/install.json';
const CONTEXT_RELATIVE_PATH = '.aioson/context/project.context.md';
// Where this copy of the CLI lives. Several copies coexist on one machine (a
// global install, an `npm link`, the one a desktop host ships in its installer),
// and the path is what tells a stale copy apart.
const CLI_ROOT = path.join(__dirname, '..');

function parseSemver(value) {
  const match = String(value || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/);
  if (!match) return null;
  return match.slice(1).map(Number);
}

function compareCore(a, b) {
  for (let index = 0; index < 3; index += 1) {
    if (a[index] > b[index]) return 1;
    if (a[index] < b[index]) return -1;
  }
  return 0;
}

// Lenient on purpose: a `v` prefix and any suffix are read past, and a
// prerelease compares equal to its release. The install stamp and the
// downgrade guard rely on that; a version read from a project's own files
// goes through compareStrictSemver instead.
function compareSemver(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return null;
  return compareCore(a, b);
}

// SemVer 2.0.0 exactly: MAJOR.MINOR.PATCH, no leading zeros, an optional
// -prerelease (dot-separated, numeric identifiers without leading zeros) and
// +build. Nothing before or after it.
const IDENT = '(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)';
const STRICT_SEMVER = new RegExp(`^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-(${IDENT}(?:\\.${IDENT})*))?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`);

function parseStrictSemver(value) {
  const match = value == null ? null : String(value).trim().match(STRICT_SEMVER);
  if (!match) return null;
  return { core: match.slice(1, 4).map(Number), pre: match[4] ? match[4].split('.') : [] };
}

// SemVer §11.4: numeric identifiers compare as numbers and rank below
// alphanumeric ones, which compare in ASCII order; a shorter list that is a
// prefix of a longer one is lower. Numbers compare by length first (no
// leading zeros), so an identifier past 2^53 still orders right.
function comparePrereleaseIdent(a, b) {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum !== bNum) return aNum ? -1 : 1;
  if (aNum && a.length !== b.length) return Math.sign(a.length - b.length);
  return a < b ? -1 : a > b ? 1 : 0;
}

function comparePrerelease(a, b) {
  // A version without a prerelease ranks above any prerelease of it (§11.3).
  if (a.length === 0 || b.length === 0) return Math.sign(b.length - a.length);
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const order = comparePrereleaseIdent(a[index], b[index]);
    if (order !== 0) return order;
  }
  return Math.sign(a.length - b.length);
}

/** -1/0/1 by SemVer precedence (build metadata ignored); null when either side is not strict SemVer. */
function compareStrictSemver(left, right) {
  const a = parseStrictSemver(left);
  const b = parseStrictSemver(right);
  if (!a || !b) return null;
  return compareCore(a.core, b.core) || comparePrerelease(a.pre, b.pre);
}

// install.json is local-only (the installer gitignores it), so a fresh clone
// or a CI checkout has no stamp. project.context.md is committed and records
// the CLI that set the project up or last updated it: a lower bound of the
// template on disk, and enough to tell it from the running CLI's.
async function readContextAiosonVersion(targetDir) {
  try {
    const raw = await fs.readFile(path.join(targetDir, CONTEXT_RELATIVE_PATH), 'utf8');
    const match = raw.match(/^aioson_version:[ \t]*["']?([^"'\r\n]+?)["']?[ \t]*$/m);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

// What the disk itself proves, whatever the stamps say: an agent file under a
// name that was renamed or retired, with no file for the agent that took over.
// `aioson update` writes the new one and removes the old, so the pair exists
// only in a project that never received that update.
async function supersededAgents(targetDir) {
  const has = (id) => fs.access(path.join(targetDir, '.aioson', 'agents', `${id}.md`)).then(() => true, () => false);
  const found = new Map();
  for (const [legacy, current] of Object.entries(LEGACY_AGENT_IDS)) {
    if (!(await has(legacy)) || await has(current)) continue;
    found.set(current, [...(found.get(current) || []), legacy]);
  }
  return [...found].map(([missing, present]) => ({ missing, present }));
}

function supersededWarning(superseded, cliVersion) {
  const pairs = superseded.map(({ missing, present }) => `${present.map((id) => `@${id}`).join(', ')} instead of @${missing}`);
  return `[AIOSON template warning] This project's agents predate CLI ${cliVersion}: it has ${pairs.join(' and ')}, so the CLI asks for agents and steps this project does not have. Tell the user in their language and offer to run \`aioson update .\` before the next agent, then continue in a new conversation.`;
}

/**
 * The part of the status worth a line at every session start and agent close:
 * a skew that breaks the next step. Plain version lag is not one — after every
 * release that is most projects — and stays with workflow:next and preflight.
 */
function sessionTemplateWarning(status) {
  if (status.status === 'ahead') return status.warning;
  return status.superseded_agents ? supersededWarning(status.superseded_agents, status.cli_version) : null;
}

async function inspectTemplateVersion(targetDir, options = {}) {
  const cliVersion = String(options.cliVersion || getCliVersionSync()).trim();
  const status = await inspectVersionStamp(targetDir, cliVersion, options.cliRoot || CLI_ROOT);
  // A project a newer CLI updated follows that CLI's agent names, not this one's.
  const superseded = status.status === 'ahead' ? [] : await supersededAgents(targetDir);
  if (superseded.length === 0) return status;
  return {
    ...status,
    superseded_agents: superseded,
    warning: [status.warning, supersededWarning(superseded, cliVersion)].filter(Boolean).join('\n')
  };
}

async function inspectVersionStamp(targetDir, cliVersion, cliRoot) {
  const installPath = path.join(targetDir, INSTALL_RELATIVE_PATH);
  let install;
  try {
    install = JSON.parse((await fs.readFile(installPath, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    return unreadableInstallStatus(error, targetDir, cliVersion, cliRoot);
  }

  const templateVersion = String(install.template_version || '').trim() || null;
  const comparison = compareSemver(templateVersion, cliVersion);
  if (comparison === null) {
    return {
      status: 'unknown',
      outdated: false,
      cli_version: cliVersion,
      template_version: templateVersion,
      path: INSTALL_RELATIVE_PATH,
      warning: `[AIOSON template warning] Cannot compare installed template ${templateVersion || '(missing)'} with CLI ${cliVersion}; run \`aioson update .\` before relying on workflow routing.`
    };
  }
  return comparedStatus(comparison, templateVersion, cliVersion, cliRoot);
}

// install.json absent (the committed context answers for it; no warning when
// that names no version either) or unparsable (warn before routing on it).
async function unreadableInstallStatus(error, targetDir, cliVersion, cliRoot) {
  const missing = error && error.code === 'ENOENT';
  const recorded = missing ? await readContextAiosonVersion(targetDir) : null;
  const comparison = compareSemver(recorded, cliVersion);
  if (comparison !== null) return { ...comparedStatus(comparison, recorded, cliVersion, cliRoot), path: CONTEXT_RELATIVE_PATH };
  return {
    status: missing ? 'missing' : 'invalid',
    outdated: false,
    cli_version: cliVersion,
    template_version: null,
    path: INSTALL_RELATIVE_PATH,
    warning: missing
      ? null
      : `[AIOSON template warning] ${INSTALL_RELATIVE_PATH} is invalid; run \`aioson update .\` before relying on workflow routing.`
  };
}

function comparedStatus(comparison, templateVersion, cliVersion, cliRoot) {
  const outdated = comparison < 0;
  const ahead = comparison > 0;
  return {
    status: outdated ? 'outdated' : ahead ? 'ahead' : 'current',
    outdated,
    cli_version: cliVersion,
    template_version: templateVersion,
    path: INSTALL_RELATIVE_PATH,
    warning: outdated
      ? `[AIOSON template warning] Project routing template ${templateVersion} is older than CLI ${cliVersion}. Run \`aioson update .\`; until then, do not bind a new request to the active workflow without \`--expect-feature=<slug>\`.`
      : ahead
        ? aheadWarning(templateVersion, cliVersion, cliRoot)
        : null
  };
}

// A newer CLI updated the project and an older copy is running now: the
// project's agents name commands this copy may not have, and `aioson update`
// from it is refused as a downgrade. Silent before, so the skew surfaced only
// as an "unknown command" mid-session.
function aheadWarning(templateVersion, cliVersion, cliRoot) {
  return `[AIOSON template warning] Project template ${templateVersion} is newer than this CLI ${cliVersion} (${cliRoot}); commands the project's agents name may not exist in it. Update this copy (\`npm install -g @jaimevalasek/aioson@latest\`, or the app that ships it) or run the CLI that updated the project.`;
}

module.exports = {
  INSTALL_RELATIVE_PATH,
  CLI_ROOT,
  parseSemver,
  compareSemver,
  parseStrictSemver,
  compareStrictSemver,
  readContextAiosonVersion,
  supersededAgents,
  sessionTemplateWarning,
  inspectTemplateVersion
};
