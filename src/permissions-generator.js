'use strict';

// Permissions generator
//
// Reads `.aioson/config/autonomy-protocol.json` and derives the native
// permission files used by the supported harnesses. Idempotent: an output
// whose bytes already equal the generated content is not backed up, and is
// left alone (reported as unchanged) unless it predates the protocol (see
// outputState); any other previous version is backed up under
// `.aioson/backups/{timestamp}/permissions/{tool}/` before it is rewritten.
//
// Hard rule: `tier3_blocking` is NEVER materialized into a tool's allow list,
// even if a tool lists it in `derived_from_tiers`.

const fs = require('node:fs/promises');
const path = require('node:path');

const PROTOCOL_RELATIVE_PATH = path.join('.aioson', 'config', 'autonomy-protocol.json');
const TIER3_KEY = 'tier3_blocking';

// ─── IO helpers ───────────────────────────────────────────────────────────

async function readProtocol(targetDir) {
  const file = path.join(targetDir, PROTOCOL_RELATIVE_PATH);
  try {
    const raw = await fs.readFile(file, 'utf8');
    // A protocol saved by Notepad or Windows PowerShell 5 starts with a BOM,
    // which JSON.parse rejects; the install keeps such a file as the user's.
    const json = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    return { ok: true, protocol: json, file };
  } catch (err) {
    return { ok: false, error: err, file };
  }
}

async function fileExists(filePath) {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function ensureDir(dirPath) {
  await fs.mkdir(dirPath, { recursive: true });
}

function nowStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

async function backupExisting(targetDir, relativePath, backupRoot) {
  const abs = path.join(targetDir, relativePath);
  if (!(await fileExists(abs))) return null;
  const dest = path.join(backupRoot, relativePath);
  await ensureDir(path.dirname(dest));
  const content = await fs.readFile(abs);
  await fs.writeFile(dest, content);
  return dest;
}

async function writeFileAtomic(filePath, content) {
  await ensureDir(path.dirname(filePath));
  await fs.writeFile(filePath, content, 'utf8');
}

// Every install, update and setup regenerates these files. Rewriting one whose
// bytes would not change still took a backup folder per run, and rollback
// retention keeps only the newest few: a handful of no-op runs evicted the one
// backup that held the user's real edit. An output is therefore:
//   'current'   — same bytes, not older than the protocol: left alone;
//   'stale'     — same bytes but older than the protocol, which doctor's
//                 permissions_in_sync check reads as drift: rewritten as is,
//                 with no backup (there is nothing different to keep);
//   'different' — other bytes, or absent: backed up when present, rewritten.
async function outputState(filePath, content, protocolMtimeMs) {
  try {
    const [current, stat] = await Promise.all([fs.readFile(filePath), fs.stat(filePath)]);
    if (!current.equals(Buffer.from(content, 'utf8'))) return 'different';
    return stat.mtimeMs < protocolMtimeMs ? 'stale' : 'current';
  } catch {
    return 'different';
  }
}

// One output, settled per its state. In dry-run nothing is touched and the
// status says what a real run would do.
async function settleOutput(targetDir, outRel, content, { dryRun, backupRoot, protocolMtimeMs }) {
  const outAbs = path.join(targetDir, outRel);
  const state = await outputState(outAbs, content, protocolMtimeMs);
  if (state === 'current') return { status: 'unchanged', backupPath: null };
  if (dryRun) return { status: 'written', backupPath: null };
  const backupPath = state === 'different' ? await backupExisting(targetDir, outRel, backupRoot) : null;
  await writeFileAtomic(outAbs, content);
  return { status: 'written', backupPath: backupPath ? path.relative(targetDir, backupPath) : null };
}

async function mtimeMs(filePath) {
  try {
    return (await fs.stat(filePath)).mtimeMs;
  } catch {
    return 0;
  }
}

// ─── Tier resolution ──────────────────────────────────────────────────────

function resolveDerivedSets(protocol, tool) {
  const tiers = (protocol && protocol.tiers) || {};
  const derivedKeys = Array.isArray(tool.derived_from_tiers) ? tool.derived_from_tiers : [];

  const shellSet = new Set();
  const aiosonSet = new Set();

  for (const key of derivedKeys) {
    if (key === TIER3_KEY) continue; // never bypassable into allow
    const tier = tiers[key];
    if (!tier) continue;
    for (const p of tier.shell_patterns || []) shellSet.add(p);
    for (const c of tier.aioson_commands || []) aiosonSet.add(c);
  }

  // SF-project-24: tier3_blocking exists to *deny*. Source the deny set from
  // tier3 regardless of whether the tool listed it in derived_from_tiers, so
  // the harness gets explicit deny rules instead of relying on "absent from
  // allow" semantics.
  const tier3 = tiers[TIER3_KEY] || {};
  const denyShellSet = new Set(tier3.shell_patterns || []);
  const denyAiosonSet = new Set(tier3.aioson_commands || []);

  return {
    shellPatterns: [...shellSet],
    aiosonCommands: [...aiosonSet],
    denyShellPatterns: [...denyShellSet],
    denyAiosonCommands: [...denyAiosonSet]
  };
}

function resolveLegacySets(tool) {
  // v1.0 fallback: tool exposes its own shell_whitelist + aioson_whitelist.
  return {
    shellPatterns: Array.isArray(tool.shell_whitelist) ? [...tool.shell_whitelist] : [],
    aiosonCommands: Array.isArray(tool.aioson_whitelist) ? [...tool.aioson_whitelist] : [],
    denyShellPatterns: [],
    denyAiosonCommands: []
  };
}

function resolveToolSets(protocol, tool) {
  const isV11 = String(protocol.version || '').startsWith('1.1');
  const base = (isV11 && Array.isArray(tool.derived_from_tiers) && tool.derived_from_tiers.length > 0)
    ? resolveDerivedSets(protocol, tool)
    : resolveLegacySets(tool);

  // SF-project-24: in both v1.0 and v1.1, tool.shell_blacklist contributes to
  // the deny set. Union it with anything already collected from tier3 so the
  // generator's deny output reflects the full declared policy.
  const toolBlacklist = Array.isArray(tool.shell_blacklist) ? tool.shell_blacklist : [];
  const merged = new Set([...base.denyShellPatterns, ...toolBlacklist]);
  return {
    ...base,
    denyShellPatterns: [...merged]
  };
}

// ─── Per-tool serializers ─────────────────────────────────────────────────

// Convert a generic shell pattern (e.g. "git diff *") into Claude's Bash(...) form.
// Patterns ending in " *" become "Bash(<prefix>:*)"; exact patterns become "Bash(<pattern>)".
function shellToClaudeRule(pattern) {
  const trimmed = String(pattern || '').trim();
  if (!trimmed) return null;
  if (trimmed.endsWith(' *')) {
    const prefix = trimmed.slice(0, -2).trim();
    return `Bash(${prefix}:*)`;
  }
  // Reject patterns that still contain unsupported wildcards in the middle.
  if (trimmed.includes('*')) return `Bash(${trimmed})`;
  return `Bash(${trimmed})`;
}

// A command that already ends in a wildcard (e.g. "cloud:publish:*") must not
// get a second ":*" — Claude only honors ":*" as a trailing prefix marker and
// treats any earlier "*" literally, so "cloud:publish:*:*" denied nothing real.
function aiosonToClaudeRule(command) {
  const trimmed = String(command || '').trim();
  if (!trimmed) return null;
  if (trimmed.endsWith('*')) {
    const base = trimmed.replace(/:?\*+$/, '');
    return base ? `Bash(aioson ${base}*)` : null;
  }
  return `Bash(aioson ${trimmed}:*)`;
}

// A deny pattern that opens with a wildcard (e.g. the "*>*" redirection guard)
// matches arbitrary commands in Claude's gate — it blocked every
// "2>/dev/null || true" the agent instructions emit, even in bypass mode. The
// pattern stays in the protocol for the aioson sandbox gate (sandbox.js); it is
// just not materialized as a native Claude deny rule.
function isTooBroadForClaudeDeny(pattern) {
  return String(pattern || '').trim().startsWith('*');
}

function buildClaudeSettings({ shellPatterns, aiosonCommands, denyShellPatterns = [], denyAiosonCommands = [] }) {
  const allow = [];
  for (const p of shellPatterns) {
    const rule = shellToClaudeRule(p);
    if (rule) allow.push(rule);
  }
  for (const c of aiosonCommands) {
    const rule = aiosonToClaudeRule(c);
    if (rule) allow.push(rule);
  }
  // SF-project-24: materialize tool.shell_blacklist + tier3_blocking as deny
  // rules so Claude's permission gate enforces the declared protocol-level
  // denial instead of relying on the "absent from allow" default.
  const deny = [];
  for (const p of denyShellPatterns) {
    if (isTooBroadForClaudeDeny(p)) continue;
    const rule = shellToClaudeRule(p);
    if (rule) deny.push(rule);
  }
  for (const c of denyAiosonCommands) {
    const rule = aiosonToClaudeRule(c);
    if (rule) deny.push(rule);
  }
  const out = {
    permissions: {
      allow: [...new Set(allow)]
    }
  };
  if (deny.length > 0) out.permissions.deny = [...new Set(deny)];
  return out;
}

function buildCodexPermissions({ shellPatterns, aiosonCommands, denyShellPatterns = [], denyAiosonCommands = [] }, tool) {
  return {
    version: '1.1',
    mode: tool.mode || 'guarded',
    shell_allowed: shellPatterns,
    aioson_allowed: aiosonCommands,
    shell_denied: denyShellPatterns,
    aioson_denied: denyAiosonCommands,
    requires_tty: Boolean(tool.requires_tty)
  };
}

// Minimal hand-rolled YAML emitter — same constraints as TOML above.
function yamlString(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function buildOpencodeYaml({ shellPatterns, aiosonCommands, denyShellPatterns = [], denyAiosonCommands = [] }, tool) {
  const lines = [];
  lines.push('# Generated by aioson permissions-generator. Do not edit by hand.');
  lines.push('version: "1.1"');
  lines.push(`mode: ${yamlString(tool.mode || 'guarded')}`);
  lines.push(`requires_tty: ${Boolean(tool.requires_tty)}`);
  lines.push('shell_allowed:');
  if (shellPatterns.length === 0) {
    lines.push('  []');
  } else {
    for (const p of shellPatterns) lines.push(`  - ${yamlString(p)}`);
  }
  lines.push('aioson_allowed:');
  if (aiosonCommands.length === 0) {
    lines.push('  []');
  } else {
    for (const c of aiosonCommands) lines.push(`  - ${yamlString(c)}`);
  }
  // SF-project-24
  lines.push('shell_denied:');
  if (denyShellPatterns.length === 0) {
    lines.push('  []');
  } else {
    for (const p of denyShellPatterns) lines.push(`  - ${yamlString(p)}`);
  }
  lines.push('aioson_denied:');
  if (denyAiosonCommands.length === 0) {
    lines.push('  []');
  } else {
    for (const c of denyAiosonCommands) lines.push(`  - ${yamlString(c)}`);
  }
  return lines.join('\n') + '\n';
}

// ─── Output map ───────────────────────────────────────────────────────────

// Claude Code reads `.claude/settings.local.json` (personal, never committed)
// above the project's `.claude/settings.json`: the permissions land there, so
// the project's own settings file is not AIOSON's to edit.
const OUTPUT_PATHS = {
  claude: '.claude/settings.local.json',
  codex: '.codex/permissions.json',
  opencode: '.opencode/permissions.yaml'
};

// Where releases before the local file wrote the Claude permissions.
const LEGACY_CLAUDE_OUTPUT = '.claude/settings.json';

/**
 * Takes the generated Claude rules back out of the project's
 * `.claude/settings.json` (an earlier release merged them there). Only an
 * entry equal to one this generator emits (or a retired broken deny) goes; the
 * project's own keys and rules stay. A file left empty held only AIOSON's
 * rules and is removed. A backup is kept either way.
 */
async function retireLegacyClaudeSettings(targetDir, generated, { dryRun, backupRoot }) {
  const file = path.join(targetDir, LEGACY_CLAUDE_OUTPUT);
  let data;
  try {
    data = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
  const perms = data && typeof data === 'object' ? data.permissions : null;
  if (!perms || typeof perms !== 'object') return null;
  const stripped = withoutGeneratedRules(perms, generated);
  if (stripped.removed === 0) return null;
  const next = { ...data };
  if (Object.keys(stripped.permissions).length > 0) next.permissions = stripped.permissions; else delete next.permissions;
  const deleted = Object.keys(next).length === 0;
  let backupPath = null;
  if (!dryRun) {
    backupPath = await backupExisting(targetDir, LEGACY_CLAUDE_OUTPUT, backupRoot);
    if (deleted) await fs.rm(file, { force: true });
    else await writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
  }
  return { path: LEGACY_CLAUDE_OUTPUT, removed: stripped.removed, deleted, backupPath: backupPath ? path.relative(targetDir, backupPath) : null };
}

// The permissions object without the generated rules (and the retired broken
// denies); an emptied list goes with its key. `removed` counts what left.
function withoutGeneratedRules(perms, generated) {
  const generatedAllow = new Set(generated.permissions.allow);
  const generatedDeny = new Set(generated.permissions.deny || []);
  const lists = {
    allow: (entry) => generatedAllow.has(entry),
    deny: (entry) => generatedDeny.has(entry) || isRetiredClaudeDeny(entry)
  };
  const permissions = { ...perms };
  let removed = 0;
  for (const [key, isGenerated] of Object.entries(lists)) {
    if (!Array.isArray(perms[key])) continue;
    const kept = perms[key].filter((entry) => !isGenerated(entry));
    removed += perms[key].length - kept.length;
    if (kept.length > 0) permissions[key] = kept;
    else delete permissions[key];
  }
  return { permissions, removed };
}

// For Claude only: merge with any existing user/local edits so we don't blow them away.
// SF-project-25: also compute the set of existing allow entries that the
// generator did not produce. Returning them lets the caller surface a drift
// notice without changing the UX-preserving merge behavior.
async function mergeClaudeSettings(targetDir, generated) {
  const filePath = path.join(targetDir, OUTPUT_PATHS.claude);
  let existing = {};
  let unparseable = false;
  try {
    // A BOM (Notepad, PowerShell 5) is not corruption: parsed as {} it dropped
    // the operator's env, hooks and own rules from the live file.
    const raw = await fs.readFile(filePath, 'utf8');
    existing = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) existing = {};
  } catch (error) {
    existing = {};
    unparseable = !(error && error.code === 'ENOENT');
  }
  const existingAllow = Array.isArray(existing?.permissions?.allow) ? existing.permissions.allow : [];
  const existingDeny = Array.isArray(existing?.permissions?.deny) ? existing.permissions.deny : [];
  const generatedAllow = generated.permissions.allow;
  const generatedDeny = Array.isArray(generated.permissions.deny) ? generated.permissions.deny : [];

  const generatedAllowSet = new Set(generatedAllow);
  const unexpectedAllow = existingAllow.filter((entry) => !generatedAllowSet.has(entry));

  const keptDeny = existingDeny.filter((entry) => !isRetiredClaudeDeny(entry));
  const retiredDeny = existingDeny.filter((entry) => isRetiredClaudeDeny(entry));

  const mergedAllow = [...new Set([...generatedAllow, ...existingAllow])];
  const mergedDeny = [...new Set([...generatedDeny, ...keptDeny])];

  const mergedPermissions = {
    ...(existing.permissions || {}),
    allow: mergedAllow
  };
  if (mergedDeny.length > 0) mergedPermissions.deny = mergedDeny;

  return {
    merged: { ...existing, permissions: mergedPermissions },
    unexpectedAllow,
    retiredDeny,
    unparseable
  };
}

// The operator's local settings that did not parse are replaced, never merged:
// the env, hooks and own rules they held survive only in the backup, so the
// notice names where it is (or, on a dry run, that one would be kept).
function unparseableMessage(outRel, backup, dryRun) {
  if (dryRun) return `${outRel} is not valid JSON; a real run rewrites it with AIOSON's rules only and keeps the previous file in a backup.`;
  const head = `${outRel} was not valid JSON`;
  const where = backup ? `the previous file — with any env, hooks or rules of yours — is at ${backup}` : 'the previous file could not be backed up';
  return `${head}; it was rewritten with AIOSON's rules only, and ${where}. Fix it there and copy your entries back.`;
}

// The project's shared settings.json giving AIOSON's rules back (or, on a dry
// run, that a real run would).
function legacyRetiredMessage(legacy, outRel, dryRun) {
  if (dryRun) {
    return `${legacy.path} holds ${legacy.removed} AIOSON rule(s); a real run moves them to ${outRel}${legacy.deleted ? ' and removes the file, which holds nothing else' : ''}.`;
  }
  return `${legacy.path} no longer holds AIOSON's permissions (${legacy.removed} rule(s) moved to ${outRel})${legacy.deleted ? '; it held nothing else and was removed' : ''}.`;
}

// The backup of the settings file is known only once the output is written.
function nameUnparseableBackup(notices, outRel, backupPath) {
  for (const notice of notices) {
    if (notice.kind !== 'unparseable_claude_settings' || notice.path !== outRel) continue;
    notice.backup = backupPath || null;
    notice.message = unparseableMessage(outRel, notice.backup, false);
  }
}

// Deny rules older generator versions wrote and that are now known broken:
// "*" mixed with a trailing ":*" (Claude reads the "*" literally and warns at
// every launch) and the "*>*" guard that blocked every redirect. Existing deny
// entries are otherwise preserved, so these would never leave on their own.
function isRetiredClaudeDeny(entry) {
  const rule = String(entry || '');
  if (rule === 'Bash(*>*)') return true;
  return /^Bash\(.*\*.*:\*\)$/.test(rule);
}

/**
 * The Claude settings content: AIOSON's rules merged into the operator's
 * local settings, after taking them back out of the project's shared
 * settings.json. Notices and backups are pushed onto the caller's lists.
 */
async function claudeSettingsContent(targetDir, sets, outRel, { dryRun, backupRoot, backedUp, notices }) {
  const generated = buildClaudeSettings(sets);
  const legacy = await retireLegacyClaudeSettings(targetDir, generated, { dryRun, backupRoot });
  if (legacy) {
    if (legacy.backupPath) backedUp.push(legacy.backupPath);
    notices.push({
      kind: 'legacy_claude_settings_retired',
      tool: 'claude',
      path: legacy.path,
      target: outRel,
      removed: legacy.removed,
      deleted: legacy.deleted,
      message: legacyRetiredMessage(legacy, outRel, dryRun)
    });
  }
  const { merged, unexpectedAllow, retiredDeny, unparseable } = await mergeClaudeSettings(targetDir, generated);
  if (unparseable) {
    // generatePermissions names the backup once the output is settled (nameUnparseableBackup).
    notices.push({
      kind: 'unparseable_claude_settings',
      tool: 'claude',
      path: outRel,
      backup: null,
      message: unparseableMessage(outRel, null, dryRun)
    });
  }
  if (Array.isArray(retiredDeny) && retiredDeny.length > 0) {
    notices.push({
      kind: 'retired_claude_deny',
      tool: 'claude',
      path: outRel,
      entries: retiredDeny,
      message: dryRun
        ? `${outRel} has ${retiredDeny.length} broken deny rule(s) from an older generator; a real run removes them.`
        : `${outRel} had ${retiredDeny.length} broken deny rule(s) from an older generator; they were removed.`
    });
  }
  if (Array.isArray(unexpectedAllow) && unexpectedAllow.length > 0) {
    notices.push({
      kind: 'unexpected_claude_allow',
      tool: 'claude',
      path: outRel,
      entries: unexpectedAllow,
      message: `${outRel} contains ${unexpectedAllow.length} allow entry/entries that the generator did not produce. They were preserved; review whether they are intentional operator additions.`
    });
  }
  return JSON.stringify(merged, null, 2) + '\n';
}

/** One tool's output content (OUTPUT_PATHS names the tools that have one). */
async function toolContent(targetDir, name, tool, protocol, sink) {
  const sets = resolveToolSets(protocol, tool);
  if (name === 'claude') return claudeSettingsContent(targetDir, sets, OUTPUT_PATHS.claude, sink);
  if (name === 'codex') return JSON.stringify(buildCodexPermissions(sets, tool), null, 2) + '\n';
  return buildOpencodeYaml(sets, tool);
}

// ─── Public API ───────────────────────────────────────────────────────────

/**
 * Generate native permission files for each supported harness.
 *
 * @param {string} targetDir absolute project root
 * @param {object} [options]
 * @param {boolean} [options.dryRun] when true, do not write any files
 * @param {string[]} [options.tools] restrict generation to these tools
 * @returns {Promise<{written:string[], unchanged:string[], backedUp:string[], skipped:string[], protocolVersion:string}>}
 *   `written` lists outputs written (or, in dry-run, that would be);
 *   `unchanged` lists outputs that already held the generated bytes.
 */
async function generatePermissions(targetDir, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const toolsFilter = Array.isArray(options.tools) ? new Set(options.tools) : null;

  const { ok, protocol, file } = await readProtocol(targetDir);
  const written = [];
  const unchanged = [];
  const backedUp = [];
  const skipped = [];
  const notices = []; // SF-project-25: drift signals surfaced to caller

  if (!ok) {
    return { written, unchanged, backedUp, skipped: [file], notices, protocolVersion: null, missing: true };
  }

  const tools = (protocol && protocol.tools) || {};
  const backupRoot = path.join(targetDir, '.aioson', 'backups', nowStamp(), 'permissions');
  const protocolMtimeMs = await mtimeMs(file);

  for (const [name, tool] of Object.entries(tools)) {
    const outRel = OUTPUT_PATHS[name];
    if ((toolsFilter && !toolsFilter.has(name)) || !outRel) {
      skipped.push(name);
      continue;
    }
    const content = await toolContent(targetDir, name, tool, protocol, { dryRun, backupRoot, backedUp, notices });
    const outcome = await settleOutput(targetDir, outRel, content, { dryRun, backupRoot, protocolMtimeMs });
    (outcome.status === 'unchanged' ? unchanged : written).push(outRel);
    if (outcome.backupPath) backedUp.push(outcome.backupPath);
    if (!dryRun) nameUnparseableBackup(notices, outRel, outcome.backupPath);
  }

  return {
    written,
    unchanged,
    backedUp,
    skipped,
    notices,
    protocolVersion: String(protocol.version || ''),
    missing: false
  };
}

module.exports = {
  PROTOCOL_RELATIVE_PATH,
  OUTPUT_PATHS,
  LEGACY_CLAUDE_OUTPUT,
  resolveToolSets,
  buildClaudeSettings,
  buildCodexPermissions,
  buildOpencodeYaml,
  generatePermissions
};
