'use strict';

// Migration: remove the stale files an agent rename or retirement leaves
// behind in a consumer project.
//
// Why: `aioson update` copies the template's CURRENT files but never deletes
// the ones a previous template shipped. After `briefing-refiner` became
// `refiner`, an updated project would carry both `.aioson/agents/refiner.md`
// and the orphaned `.aioson/agents/briefing-refiner.md` (plus its slash
// command stub) — two entry points for one agent, the old one frozen at the
// pre-rename kernel. The legacy id itself keeps resolving through `aliases`
// (see `LEGACY_AGENT_IDS` in src/agents.js); only the dead files go.
//
// Safety: a legacy path is removed only when (a) the template does NOT ship
// it — so a real alias stub such as `pair.md` is never touched — and (b) the
// canonical counterpart already exists in the target, so the project is never
// left without the agent.
//
// Idempotent: re-running on a migrated project does nothing.
//
// Recoverable: a project may have edited these files, so each one is copied
// into the update's rollback folder (`.aioson/backups/<stamp>/`) before it
// goes; a file whose copy fails stays in place. A dry run only reports.

const fs = require('node:fs/promises');
const path = require('node:path');
const { LEGACY_AGENT_IDS, isRetiredAgentId } = require('../agents');
const { rollbackRoot, backupExistingFile } = require('../installer');
const { toRelativeSafe } = require('../utils');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const TEMPLATE_DIR = path.join(ROOT_DIR, 'template');

// Every place a per-agent file is materialized by id.
const AGENT_FILE_PATTERNS = Object.freeze([
  '.aioson/agents/{id}.md',
  '.aioson/agents/manifests/{id}.manifest.json',
  '.claude/commands/aioson/agent/{id}.md'
]);

// Framework-owned docs that only a retired agent loaded. `update` overwrites
// managed docs without preserving edits, so removing them is the same
// ownership rule; the two continuity docs now ship under docs/dev/.
const RETIRED_FILES = Object.freeze([
  '.aioson/docs/deyvin/continuity-recovery.md',
  '.aioson/docs/deyvin/debugging-escalation.md',
  '.aioson/docs/deyvin/pair-execution.md',
  '.aioson/docs/deyvin/runtime-handoffs.md',
  '.aioson/docs/deyvin/scout-fallback.md',
  '.aioson/docs/ux-ui/accessibility-audit.md',
  '.aioson/docs/ux-ui/audit-mode.md',
  '.aioson/docs/ux-ui/component-map.md',
  '.aioson/docs/ux-ui/design-execution.md',
  '.aioson/docs/ux-ui/design-gate.md',
  '.aioson/docs/ux-ui/research-mode.md',
  '.aioson/docs/ux-ui/site-delivery.md',
  '.aioson/docs/ux-ui/token-contract.md',
  '.aioson/skills/process/aioson-spec-driven/references/analyst.md',
  '.aioson/skills/process/aioson-spec-driven/references/architect.md',
  '.aioson/skills/process/aioson-spec-driven/references/deyvin.md',
  '.aioson/skills/process/aioson-spec-driven/references/pm.md'
]);

async function exists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function legacyAgentFiles() {
  const pairs = [];
  for (const [legacy, canonical] of Object.entries(LEGACY_AGENT_IDS)) {
    for (const pattern of AGENT_FILE_PATTERNS) {
      pairs.push({
        legacy,
        canonical,
        legacyRel: pattern.replace('{id}', legacy),
        // A manifest is optional per agent: its guard is the canonical kernel.
        canonicalRel: pattern.includes('manifests/')
          ? AGENT_FILE_PATTERNS[0].replace('{id}', canonical)
          : pattern.replace('{id}', canonical)
      });
    }
  }
  return pairs;
}

// A project file the template no longer ships: debris when the project holds
// it. The template still shipping it means it is a live alias stub.
async function isStale(targetDir, templateDir, rel) {
  if (await exists(path.join(templateDir, rel))) return false;
  return exists(path.join(targetDir, rel));
}

// The files this run removes, each with the agent it belonged to (none for a
// retired doc). `written` holds the paths the update writes: on a dry run the
// canonical agent is not on disk yet, but the real run would have it.
async function planRemovals(targetDir, templateDir, written) {
  const plan = [];
  for (const entry of legacyAgentFiles()) {
    if (!(await isStale(targetDir, templateDir, entry.legacyRel))) continue;
    const canonicalReady = written.has(entry.canonicalRel) || await exists(path.join(targetDir, entry.canonicalRel));
    if (canonicalReady) plan.push({ rel: entry.legacyRel, legacy: entry.legacy, canonical: entry.canonical });
  }
  for (const rel of RETIRED_FILES) {
    if (await isStale(targetDir, templateDir, rel)) plan.push({ rel, legacy: null, canonical: null });
  }
  return plan;
}

// One line per agent whose files go: a rename keeps its old id as an alias,
// a retirement hands its work to the agent that absorbed it.
function agentsOf(plan) {
  const agents = new Map();
  for (const item of plan) {
    if (item.legacy && !agents.has(item.legacy)) {
      agents.set(item.legacy, { id: item.legacy, canonical: item.canonical, retired: isRetiredAgentId(item.legacy) });
    }
  }
  return [...agents.values()];
}

// Copy first, then delete; a failed copy keeps the file (the next update retries).
async function removeWithBackup(targetDir, rel, backupRoot) {
  const abs = path.join(targetDir, rel);
  const copy = await backupExistingFile(targetDir, rel, backupRoot);
  await fs.unlink(abs);
  // Drop a retired doc's folder once it is empty (docs/deyvin/, docs/ux-ui/).
  if (RETIRED_FILES.includes(rel)) await fs.rmdir(path.dirname(abs)).catch(() => {});
  return copy;
}

// Returns { changed, dryRun, removed, backedUp, failed, agents, backupRoot }:
// `removed` lists the project-relative paths deleted this run (on a dry run,
// the ones it would delete), `backedUp` where their copies went, `failed` the
// files kept because their copy could not be written, and `agents` the
// renamed or retired ids they belonged to.
async function migrateAgentRename(targetDir, options = {}) {
  const templateDir = options.templateDir || TEMPLATE_DIR;
  const dryRun = Boolean(options.dryRun);
  const backupRoot = rollbackRoot(targetDir, options.backupRoot);
  const plan = await planRemovals(targetDir, templateDir, new Set(options.written || []));
  const result = { changed: false, dryRun, removed: [], backedUp: [], failed: [], agents: [], backupRoot: toRelativeSafe(targetDir, backupRoot) };
  const done = [];
  for (const item of plan) {
    try {
      const copy = dryRun ? path.join(backupRoot, item.rel) : await removeWithBackup(targetDir, item.rel, backupRoot);
      result.backedUp.push(toRelativeSafe(targetDir, copy));
      result.removed.push(item.rel);
      done.push(item);
    } catch (err) {
      result.failed.push({ path: item.rel, error: err && err.message ? err.message : String(err) });
    }
  }
  result.agents = agentsOf(done);
  result.changed = result.removed.length > 0;
  return result;
}

module.exports = {
  AGENT_FILE_PATTERNS,
  RETIRED_FILES,
  legacyAgentFiles,
  migrateAgentRename
};
