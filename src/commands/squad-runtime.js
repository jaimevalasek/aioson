'use strict';

/**
 * aioson squad:runtime — compile a squad package into the bundle an application loads.
 *
 * Usage:
 *   aioson squad:runtime . --squad=<slug>             # write the bundle
 *   aioson squad:runtime . --squad=<slug> --check     # exit 1 when the bundle diverges from the package
 *   aioson squad:runtime . --squad=<slug> --no-persist --json   # measure only
 *
 * The bundle carries, per runtime agent: the clean system prompt (no
 * frontmatter, no authoring comments), the markers the application fills, the
 * resolved model tier and the size of the static prefix. It is deterministic:
 * the same package always yields the same bytes, which is what makes `--check`
 * a drift gate an application can run in its own CI.
 */

const fs = require('node:fs');
const path = require('node:path');
const { isValidSlug } = require('../dossier/schema');
const { resolveTargetDir } = require('../lib/project-root');
const { analyzeSquadRuntime, serializeBundle, DEFAULT_CACHE_FLOOR_TOKENS } = require('../lib/squad-runtime');
const { loadSquadManifest } = require('../lib/squad-executor-lint');

function flag(options, ...names) {
  return names.some((name) => options[name] === true || options[name] === 'true');
}

function cacheFloorFrom(options) {
  const value = Number(options['cache-floor'] ?? options.cacheFloor);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_CACHE_FLOOR_TOKENS;
}

function summarize(agent) {
  const { system: _system, source: _source, hadMetadata: _had, tierDeclared: _declared, skills, ...rest } = agent;
  return { ...rest, skills: skills.map((skill) => skill.slug) };
}

function printReport(logger, slug, result) {
  logger.log('');
  logger.log(`══ Squad runtime: ${slug} ══`);
  logger.log('');
  for (const agent of result.agents) {
    const cache = agent.cacheable ? 'cacheable' : `stable prefix ~${agent.stablePrefixTokens}, below cache floor`;
    logger.log(`  ${agent.id.padEnd(28)} ${agent.modelTier.padEnd(9)} ~${String(agent.estimatedTokens).padStart(6)} tokens  ${cache}${agent.variables.length ? `  markers: ${agent.variables.join(', ')}` : ''}`);
  }
  logger.log('');
  logger.log(`  Total: ${result.totals.agents} agent(s), ~${result.totals.estimatedTokens} tokens of static prompt`);
  for (const issue of result.issues) logger.log(`  ❌ ${issue}`);
  for (const warning of result.warnings) logger.log(`  ⚠️  ${warning}`);
  logger.log('');
  logger.log(`  ${result.message}`);
  logger.log('');
}

// A finding blocks before the bundle's state matters: rerunning squad:runtime
// would refuse to write, so "run squad:runtime" is never the advice for it.
function checkOutcome(analysis, relBundle) {
  if (analysis.issues.length > 0) {
    return { ok: false, written: false, message: 'Check failed: fix the findings above in the package first — squad:runtime refuses to write while they stand.' };
  }
  const state = analysis.metrics.bundle;
  if (state === 'current') return { ok: true, written: false, message: `${relBundle} matches the package.` };
  return { ok: false, written: false, message: `${relBundle} is ${state === 'absent' ? 'missing' : 'out of date'}: run aioson squad:runtime to rewrite it.` };
}

function outcome(analysis, { check, persist, relBundle }) {
  if (check) return checkOutcome(analysis, relBundle);
  if (analysis.issues.length > 0) {
    return { ok: false, written: false, message: 'Bundle not written: fix the findings above first.' };
  }
  if (!persist) return { ok: true, written: false, message: `Bundle not written (--no-persist): ${relBundle}` };
  return { ok: true, written: true, message: `Bundle written: ${relBundle}` };
}

async function runSquadRuntime({ args = [], options = {}, logger = console } = {}) {
  const projectDir = resolveTargetDir(args);
  const slug = options.squad || args[1];
  if (!slug || !isValidSlug(slug)) {
    logger.error('Usage: aioson squad:runtime [path] --squad=<slug> [--check] [--no-persist] [--cache-floor=<tokens>] [--json]');
    return { ok: false, error: slug ? 'invalid_slug' : 'missing_slug', exitCode: 1 };
  }
  const manifestFile = path.join(projectDir, '.aioson', 'squads', slug, 'squad.manifest.json');
  const manifest = loadSquadManifest(projectDir, slug);
  if (!manifest) {
    logger.error(`Squad "${slug}" not found or invalid manifest at ${manifestFile}`);
    return { ok: false, error: 'manifest_not_found', exitCode: 1 };
  }

  const check = flag(options, 'check');
  const persist = !check && !flag(options, 'no-persist', 'noPersist', 'dry-run', 'dryRun');
  const analysis = analyzeSquadRuntime({ targetDir: projectDir, slug, manifest, cacheFloor: cacheFloorFrom(options) });
  const issues = analysis.issues;
  const relBundle = analysis.bundleFile ? path.relative(projectDir, analysis.bundleFile).split(path.sep).join('/') : null;
  const verdict = outcome(analysis, { check, persist, relBundle });

  if (verdict.written) {
    fs.mkdirSync(path.dirname(analysis.bundleFile), { recursive: true });
    fs.writeFileSync(analysis.bundleFile, serializeBundle(analysis.bundle), 'utf8');
  }

  const result = {
    ok: verdict.ok,
    slug,
    bundle: relBundle,
    hash: analysis.bundle.hash,
    written: verdict.written,
    state: verdict.written ? 'current' : analysis.metrics.bundle,
    agents: analysis.agents.map(summarize),
    totals: analysis.bundle.totals,
    metrics: analysis.metrics,
    issues,
    warnings: analysis.warnings,
    message: verdict.message,
    exitCode: verdict.ok ? 0 : 1
  };
  if (!options.json) printReport(logger, slug, result);
  return result;
}

module.exports = { runSquadRuntime };
