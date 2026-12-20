'use strict';

/**
 * aioson squad:eval --behavior — run a squad's prompts against its behaviour cases.
 *
 * Usage:
 *   aioson squad:eval . --squad=<slug> --behavior --plan --json     # how many calls it would make; nothing is sent
 *   aioson squad:eval . --squad=<slug> --behavior --json            # run; cheapest passing tier per agent
 *   ... --agent=<id>  --case=<id>                                   # only that agent or case
 *   ... --tiers=fast,balanced  --models=fast=haiku,balanced=sonnet  # the tiers to try and the model of each
 *   ... --host=<claude|codex|opencode>  --max-calls=<n>  --cases=<file>  --no-persist
 *
 * Calls real models, so it never runs inside another command. The worst case
 * is computed first and refused above --max-calls.
 */

const fs = require('node:fs');
const path = require('node:path');
const { CASES_FILE, loadCases } = require('../squad/behavior-cases');
const { HOSTS, callModel, chooseHost, parseModels } = require('../squad/behavior-hosts');
const { DOC, TIERS, evaluateBehavior, plan, reportPath } = require('../squad/behavior-eval');
const { analyzeSquadRuntime } = require('../lib/squad-runtime');

const DEFAULT_MAX_CALLS = 60;
const CONCURRENCY = 3;

const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);
const on = (options, ...names) => names.some((name) => options[name] === true || options[name] === 'true');
const failure = (error, message, extra = {}) => ({ ok: false, error, message, ...extra, exitCode: 1 });

function tiersFrom(value) {
  const asked = text(value) ? text(value).split(',').map((item) => item.trim()) : TIERS;
  return asked.every((tier) => TIERS.includes(tier)) ? TIERS.filter((tier) => asked.includes(tier)) : null;
}

/** The tiers to try with the model of each: the flag, else the cases file, else the host's own. */
function ladderFor({ host, options, declared }) {
  const tiers = tiersFrom(options.tiers);
  if (!tiers) return failure('invalid_tiers', `--tiers accepts ${TIERS.join(', ')}`);
  const asked = parseModels(text(options.models));
  const own = declared?.[host];
  const filed = own ? parseModels(Object.entries(own).map(([tier, model]) => `${tier}=${model}`).join(',')) : {};
  if (!asked || !filed) return failure('invalid_models', `Models are read as tier=model (${TIERS.join(', ')})`);
  const models = { ...(HOSTS[host].models || {}), ...filed, ...asked };
  const missing = tiers.filter((tier) => !models[tier]);
  if (missing.length) {
    return failure('models_missing', `${host} has no default model per tier: name the one the application calls for ${missing.join(', ')} — --models=${missing.map((tier) => `${tier}=<model>`).join(',')}, or "models": { "${host}": { … } } in evals/${CASES_FILE}`);
  }
  return { ok: true, ladder: tiers.map((tier) => ({ tier, model: models[tier] })) };
}

function pick(loaded, agents, options) {
  const [agentId, caseId] = [text(options.agent), text(options.case)];
  const cases = loaded.cases.filter((item) => (!agentId || item.agent === agentId) && (!caseId || item.id === caseId));
  return { cases, agents: agents.filter((agent) => cases.some((item) => item.agent === agent.id)), partial: Boolean(caseId) };
}

function usd(value) {
  return value === null ? '' : `  US$ ${value.toFixed(4)}`;
}

function printAgent(logger, item) {
  logger.log(`  ${item.agent} — declared ${item.declaredTier}, cheapest passing: ${item.cheapest || 'none'} (${item.advice})${item.suggested_max_output_tokens ? `, replies fit in maxOutputTokens ${item.suggested_max_output_tokens}` : ''}`);
  for (const tier of item.tiers) {
    const failed = tier.cases.filter((row) => row.status === 'fail').length;
    const score = failed ? `${failed} of ${tier.cases.length} case(s) failed` : `${tier.cases.length} case(s) passed`;
    logger.log(`    ${tier.status === 'pass' ? '✅' : '❌'} ${tier.tier.padEnd(9)} ${tier.model.padEnd(20)} ${score}, ${tier.spend.calls} call(s)${usd(tier.spend.cost_usd)}`);
    for (const row of tier.cases.filter((entry) => entry.failure)) {
      logger.log(`       ${row.id}, turn ${row.failure.turn}: ${row.failure.reasons.join('; ')}`);
      logger.log(`         reply: ${row.failure.reply.replace(/\s+/g, ' ').slice(0, 160)}`);
    }
  }
}

function printResult(logger, result) {
  logger.log('');
  for (const row of result.plan?.agents || []) logger.log(`  ${row.agent}: ${row.cases} case(s), ${row.calls_per_tier} call(s) per tier, at most ${row.max_calls}`);
  for (const item of result.agents || []) printAgent(logger, item);
  for (const item of result.regressions || []) logger.log(`  ⚠️  Regression: "${item.case}" of ${item.agent} passed on ${item.model} in the last report and fails now`);
  logger.log(`  ${result.message}`);
  logger.log('');
}

function write(file, report) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  fs.renameSync(temporary, file);
}

/** Everything that must hold before the first call: cases, host, models and the call limit. */
async function prepare({ projectDir, slug, manifest, options, env }) {
  const { agents } = analyzeSquadRuntime({ targetDir: projectDir, slug, manifest });
  const file = text(options.cases) ? path.resolve(text(options.cases)) : null;
  const loaded = loadCases({ targetDir: projectDir, slug, agents, file });
  if (!loaded.found) return failure('cases_missing', `No behaviour cases at ${loaded.source}. Write them first (${DOC}): real messages this squad receives, with what each reply must and must not say.`);
  if (loaded.problems.length) return failure('cases_invalid', `${loaded.source}: ${loaded.problems.join('; ')}`, { problems: loaded.problems });
  const chosen = pick(loaded, agents, options);
  if (chosen.cases.length === 0) return failure('no_case_selected', `No case matches --agent/--case. Agents: ${[...new Set(loaded.cases.map((item) => item.agent))].join(', ')}`);
  const host = await chooseHost(text(options.host), env);
  if (!host) return failure('host_unavailable', `${text(options.host) ? `"${options.host}" cannot run a prompt isolated` : 'No supported host is installed'}; supported: ${Object.keys(HOSTS).join(', ')}`);
  const models = ladderFor({ host, options, declared: loaded.models });
  if (!models.ok) return models;
  return { ok: true, ...chosen, known: agents.map((agent) => agent.id), host, ladder: models.ladder, plan: plan(chosen.agents, chosen.cases, models.ladder) };
}

function verdictMessage(outcome, persisted, relReport) {
  const spent = outcome.measured.flatMap((item) => item.tiers).reduce((sum, tier) => sum + tier.spend.calls, 0);
  const line = outcome.ok ? 'PASS: every agent measured passes its cases on the declared tier or a cheaper one' : 'FAIL: at least one agent fails its cases on the declared tier';
  return `${line} (${spent} call(s)). ${persisted ? `Report: ${relReport}` : 'Report not written.'}`;
}

async function measure({ projectDir, slug, options, env, ready, call }) {
  const outcome = await evaluateBehavior({
    targetDir: projectDir, slug, agents: ready.agents, known: ready.known, cases: ready.cases, ladder: ready.ladder, host: ready.host, concurrency: CONCURRENCY,
    call: (request) => call({ ...request, host: ready.host, env })
  });
  if (outcome.broken) {
    const { agent, tier, model, reason, error } = outcome.broken;
    return failure(reason, `${ready.host} could not answer (agent ${agent}, ${tier}/${model}): ${error}. No verdict: this says nothing about the prompt.`, { host: ready.host, agents: outcome.agents });
  }
  const file = reportPath(projectDir, slug);
  // One case alone is a probe: it never replaces the evidence of the whole set.
  const persisted = !ready.partial && !text(options.cases) && !on(options, 'no-persist', 'noPersist', 'dry-run', 'dryRun');
  if (persisted) write(file, outcome.report);
  const { agents: _agents, verdict: _verdict, ...report } = outcome.report;
  const message = verdictMessage(outcome, persisted, path.relative(projectDir, file).split(path.sep).join('/'));
  return { ok: outcome.ok, ...report, verdict: outcome.ok ? 'PASS' : 'FAIL', agents: outcome.measured, persisted, message, exitCode: outcome.ok ? 0 : 1 };
}

async function runSquadBehavior({ projectDir, slug, manifest, options = {}, logger = console, env = process.env, call = callModel }) {
  const finish = (result) => {
    if (!options.json) printResult(logger, result);
    return { slug, ...result };
  };
  const ready = await prepare({ projectDir, slug, manifest, options, env });
  if (!ready.ok) return finish(ready);
  const limit = Number(options['max-calls'] ?? options.maxCalls ?? DEFAULT_MAX_CALLS);
  const summary = { host: ready.host, ladder: ready.ladder, plan: ready.plan };
  if (on(options, 'plan')) return finish({ ok: true, ...summary, message: `At most ${ready.plan.max_calls} call(s) on ${ready.host}; nothing was sent.`, exitCode: 0 });
  if (!(ready.plan.max_calls <= limit)) {
    return finish(failure('call_limit', `The worst case is ${ready.plan.max_calls} calls and the limit is ${limit}: pass --max-calls=${ready.plan.max_calls}, or narrow it with --agent, --tiers or fewer runs.`, summary));
  }
  return finish(await measure({ projectDir, slug, options, env, ready, call }));
}

module.exports = { runSquadBehavior };
