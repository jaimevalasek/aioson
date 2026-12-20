'use strict';

/**
 * The behaviour report — what the measured tiers allow anyone to say.
 *
 * `evals/behavior.json` is bound to the prompt, the contract, the cases and the
 * models it measured. Advice speaks only about tiers that ran: "the cheapest
 * that passes" needs every cheaper one measured and failed, "fails there"
 * needs that tier measured. Anything else is `incomplete`, and says what is
 * missing instead of guessing.
 */

const fs = require('node:fs');
const path = require('node:path');
const { CASES_FILE, hashOf, loadCases } = require('./behavior-cases');
const { analyzeSquadRuntime } = require('../lib/squad-runtime');
const { isObject } = require('../lib/value-kind');

const REPORT_FILE = 'behavior.json';
const REPORT_SCHEMA = 'aioson.squad-behavior/1';
const TIERS = ['fast', 'balanced', 'powerful'];
const DOC = '.aioson/docs/squad/behavior-eval.md';

const promptOf = (agent) => [agent.system, ...agent.skills.map((skill) => skill.text)].join('\n');
const casesOf = (cases, agent) => cases.filter((item) => item.agent === agent.id);

/** What the replies depend on: the prompt, and the contract sent beside it when there is one. */
function promptHash(agent) {
  const contract = [agent.outputSchema, agent.maxOutputTokens, agent.effort];
  return hashOf(contract.some((part) => part !== undefined) ? [promptOf(agent), ...contract.map((part) => part ?? null)] : promptOf(agent));
}

/**
 * The advice the measured tiers support for an agent declared on `declared`.
 * `passes`: true when the declared tier or a cheaper one passed, false when the
 * declared one was measured failing, null when nobody tried it.
 */
function adviceFor(declared, tiers) {
  const status = new Map(tiers.map((item) => [item.tier, item.status]));
  const cheapest = TIERS.find((tier) => status.get(tier) === 'pass') || null;
  const at = TIERS.indexOf(declared);
  const untried = (list) => list.filter((tier) => !status.has(tier));
  if (cheapest && TIERS.indexOf(cheapest) < at) return { cheapest, advice: 'lower', passes: true, untried: [] };
  if (cheapest === declared) {
    const below = untried(TIERS.slice(0, at));
    return { cheapest, advice: below.length ? 'incomplete' : 'keep', passes: true, untried: below };
  }
  const needed = untried(TIERS.slice(at, cheapest ? TIERS.indexOf(cheapest) : undefined));
  const passes = status.get(declared) === 'fail' ? false : null;
  if (needed.length) return { cheapest, advice: 'incomplete', passes, untried: needed };
  return { cheapest, advice: cheapest ? 'raise' : 'fix', passes, untried: [] };
}

function reportPath(targetDir, slug) {
  return path.join(path.resolve(targetDir || '.'), '.aioson', 'squads', slug, 'evals', REPORT_FILE);
}

const isCase = (item) => isObject(item) && typeof item.id === 'string' && typeof item.status === 'string';
const isTier = (item) => isObject(item) && TIERS.includes(item.tier) && typeof item.model === 'string' && Array.isArray(item.cases) && item.cases.every(isCase);
const isAgent = (item) => isObject(item) && typeof item.agent === 'string' && Array.isArray(item.tiers) && item.tiers.every(isTier);

/** The last report, or null for one that is missing or was not written by this command. */
function readReport(targetDir, slug) {
  let report;
  try { report = JSON.parse(fs.readFileSync(reportPath(targetDir, slug), 'utf8')); } catch { return null; }
  return isObject(report) && report.schema === REPORT_SCHEMA && Array.isArray(report.agents) && report.agents.every(isAgent) ? report : null;
}

/** Cases that passed in the previous report on the same model and fail now, with the case unchanged. */
function regressionsOf(previous, agents) {
  const key = (agent, tier, item) => [agent.agent, tier.model, item.id, item.hash].join('|');
  const rows = (list, status) => (list || []).flatMap((agent) => agent.tiers.filter((tier) => !tier.same_as)
    .flatMap((tier) => tier.cases.filter((item) => item.status === status).map((item) => ({ agent, tier, item }))));
  const before = new Set(rows(previous?.agents, 'pass').map(({ agent, tier, item }) => key(agent, tier, item)));
  return rows(agents, 'fail').filter(({ agent, tier, item }) => before.has(key(agent, tier, item)))
    .map(({ agent, tier, item }) => ({ agent: agent.agent, tier: tier.tier, model: tier.model, case: item.id }));
}

/** The models the cases file names now for the host that was measured, where they are no longer the same. */
function changedModels(report, item, models) {
  const named = isObject(models?.[report.host]) ? models[report.host] : {};
  return item.tiers.filter((row) => named[row.tier] && named[row.tier] !== row.model).map((row) => row.tier);
}

function staleReason(report, item, agent, loaded) {
  if (!item) return 'never ran';
  if (item.prompt_hash !== promptHash(agent)) return 'the prompt or its contract changed since they ran';
  if (item.cases_hash !== hashOf(casesOf(loaded.cases, agent))) return 'they changed since they ran';
  const models = changedModels(report, item, loaded.models);
  return models.length ? `they ran on another model for ${models.join(', ')}` : null;
}

function adviceWarning(slug, agent, { cheapest, advice, passes, untried }) {
  const name = `Agent "${agent.id}"`;
  const command = `\`aioson squad:eval . --squad=${slug} --behavior --agent=${agent.id}\``;
  if (advice === 'lower') return `${name} is declared "${agent.modelTier}" and passed every behaviour case on "${cheapest}" — set modelTier to "${cheapest}"`;
  if (advice === 'raise') return `${name} is declared "${agent.modelTier}" and fails its behaviour cases there; "${cheapest}" passes — fix the prompt, or declare "${cheapest}"`;
  if (advice === 'fix') return `${name} fails its behaviour cases on its declared tier and on every one above it — the prompt or the case is wrong; ${command} shows the replies`;
  if (advice === 'incomplete') return `${name} ${passes ? 'passes on its declared tier' : 'has no verdict'}: its behaviour cases did not run on ${untried.join(', ')} — run ${command} without --tiers`;
  return null;
}

/** One agent with cases: what to warn about it, and whether its declared tier is proved. */
function readAgent({ slug, report, loaded, declared }, agent) {
  const item = report?.agents.find((row) => row.agent === agent.id);
  const stale = staleReason(report, item, agent, loaded);
  if (stale) return { stale: true, warnings: [`Behaviour cases of "${agent.id}": ${stale} — run \`aioson squad:eval . --squad=${slug} --behavior\``] };
  const verdict = adviceFor(agent.modelTier, item.tiers);
  const limit = declared && !agent.maxOutputTokens && Number.isSafeInteger(item.suggested_max_output_tokens) ? item.suggested_max_output_tokens : null;
  const warnings = [
    limit && `Agent "${agent.id}" has no "maxOutputTokens": its passing replies fit in ${limit} with room for twice the longest one — without a limit one runaway answer costs whatever the model writes`,
    adviceWarning(slug, agent, verdict)
  ].filter(Boolean);
  return { warnings, passes: verdict.passes === true, settled: verdict.advice === 'keep' };
}

function overall(rows) {
  if (rows.length === 0) return null;
  if (rows.some((row) => row.stale)) return 'STALE';
  return rows.every((row) => row.passes) ? 'PASS' : 'FAIL';
}

/**
 * What `squad:validate` reads of the cases and the last report. A cases file
 * that cannot be run is provable and blocks under `--strict`; the rest is advice.
 * `settled`: executors whose tier was proved the cheapest that passes, with that tier.
 */
function analyzeBehavior({ targetDir, slug, runtime = null }) {
  const compiled = runtime || analyzeSquadRuntime({ targetDir, slug });
  const loaded = loadCases({ targetDir, slug, agents: compiled.agents });
  const issues = loaded.problems.map((problem) => `evals/${CASES_FILE} ${problem}`);
  const { declared } = compiled.metrics;
  const bare = compiled.agents.filter((agent) => casesOf(loaded.cases, agent).length === 0);
  const covered = issues.length ? [] : compiled.agents.filter((agent) => !bare.includes(agent));
  const report = readReport(targetDir, slug);
  const rows = covered.map((agent) => ({ agent, ...readAgent({ slug, report, loaded, declared }, agent) }));
  const warnings = rows.flatMap((row) => row.warnings);
  if (declared && issues.length === 0 && bare.length > 0) {
    warnings.unshift(`No behaviour case covers ${bare.map((agent) => `"${agent.id}"`).join(', ')} — the checks so far read the prompt, none ran it; write cases in evals/${CASES_FILE} (${DOC})`);
  }
  const settled = rows.filter((row) => row.settled).map(({ agent }) => ({ executor: agent.executor, tier: agent.modelTier }));
  return { issues, warnings, settled, metrics: { found: loaded.found, cases: loaded.cases.length, settled: settled.length, verdict: overall(rows) } };
}

module.exports = { DOC, REPORT_SCHEMA, TIERS, adviceFor, analyzeBehavior, casesOf, promptHash, promptOf, readReport, regressionsOf, reportPath };
