'use strict';

/**
 * aioson squad:usage — what a squad's prompts spent in production, per runtime agent.
 *
 * Usage:
 *   aioson squad:usage . --squad=<slug> --json                  # the squad's own record
 *   aioson squad:usage . --squad=<slug> --from=<file.jsonl>     # a record exported from the application
 *   aioson squad:usage . --squad=<slug> --since=2026-01-31      # only calls from that date on
 *   aioson squad:usage . --squad=<slug> --weights=output=4      # another relative price
 *
 * Read-only. The application appends one JSON line per model call; the format
 * is in .aioson/docs/squad/runtime-agents.md. A missing record is an answer
 * (found: false), not a failure; a --from file that does not exist is one.
 */

const { isValidSlug } = require('../dossier/schema');
const { resolveTargetDir } = require('../lib/project-root');
const { loadSquadManifest } = require('../lib/squad-executor-lint');
const { analyzeUsageRecord, parseWeights } = require('../lib/squad-usage-record');

const USAGE = 'Usage: aioson squad:usage [path] --squad=<slug> [--from=<file.jsonl>] [--since=<date>] [--weights=<kind=n,...>] [--json]';

function textOption(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function refuse(logger, error, message) {
  logger.error(message);
  return { ok: false, error, message, exitCode: 1 };
}

/** The flags as values, or `{ error, message }` for one that cannot be read. */
function readOptions(options) {
  for (const name of ['from', 'since', 'weights']) {
    if (options[name] !== undefined && !textOption(options[name])) return { error: `invalid_${name}`, message: `--${name} needs a value.\n${USAGE}` };
  }
  const since = textOption(options.since);
  const sinceMs = since ? Date.parse(since) : null;
  if (Number.isNaN(sinceMs)) return { error: 'invalid_since', message: `--since is not a date: "${since}" (use YYYY-MM-DD)` };
  const { weights, problem } = parseWeights(textOption(options.weights));
  if (problem) return { error: 'invalid_weights', message: problem };
  return { from: textOption(options.from), since: sinceMs, weights };
}

function count(value) {
  return String(value).padStart(8);
}

function printAgent(logger, agent) {
  const share = agent.cache_read_share === null ? '   -' : `${String(agent.cache_read_share).padStart(3)}%`;
  logger.log(`  ${agent.agent.padEnd(24)} ${String(agent.modelTier || '-').padEnd(9)} ${count(agent.calls)} ${count(agent.input_per_call)} ${count(agent.output_per_call)}   ${share}  ${String(agent.output_cost_share ?? 0).padStart(3)}%`);
}

function printReport(logger, slug, report, message) {
  logger.log('');
  logger.log(`══ Squad usage: ${slug} ══`);
  logger.log('');
  if (report.calls > 0) {
    logger.log(`  ${'agent'.padEnd(24)} ${'tier'.padEnd(9)} ${'calls'.padStart(8)} ${'in/call'.padStart(8)} ${'out/call'.padStart(8)}  cached  output cost`);
    for (const agent of report.agents) printAgent(logger, agent);
    logger.log('');
    logger.log(`  ${report.headline}`);
  }
  for (const warning of report.warnings) logger.log(`  ⚠️  ${warning}`);
  logger.log(`  ${message}`);
  logger.log('');
}

function describe(report) {
  if (!report.found) return `No usage record at ${report.file}. The application appends one JSON line per model call there (.aioson/docs/squad/runtime-agents.md), or pass --from=<file>.`;
  if (report.calls === 0) return `${report.file} holds no usage entry for this reading.`;
  return `${report.calls} call(s) read from ${report.file}${report.truncated ? ' (its newest part; the file is larger)' : ''}.`;
}

async function runSquadUsage({ args = [], options = {}, logger = console } = {}) {
  const projectDir = resolveTargetDir(args);
  const slug = options.squad || args[1];
  if (!slug || !isValidSlug(slug)) return refuse(logger, slug ? 'invalid_slug' : 'missing_slug', USAGE);
  const manifest = loadSquadManifest(projectDir, slug);
  if (!manifest) return refuse(logger, 'manifest_not_found', `Squad "${slug}" not found or invalid manifest under ${projectDir}`);
  const read = readOptions(options);
  if (read.error) return refuse(logger, read.error, read.message);

  const { owed: _owed, metrics: _metrics, ...report } = analyzeUsageRecord({ targetDir: projectDir, slug, manifest, ...read });
  if (report.issues.length > 0) return refuse(logger, 'record_refused', report.issues[0]);
  if (!report.found && report.source === 'flag') return refuse(logger, 'record_not_found', `No file to read at ${report.file}`);

  const message = describe(report);
  if (!options.json) printReport(logger, slug, report, message);
  return { ok: true, slug, ...report, message, exitCode: 0 };
}

module.exports = { runSquadUsage };
