'use strict';

/**
 * Behaviour eval — sends a squad's compiled prompts to real models and reports
 * the cheapest model tier whose replies pass every case.
 *
 * Tiers are tried from the cheapest up. Every case runs once before any case
 * runs twice, and a tier is dropped as soon as one case can no longer pass, so
 * a tier that is not good enough costs one round and the answer costs the
 * fewest calls that still prove it. The grade is the cases' fixed assertions;
 * no model judges another.
 *
 * What the result allows anyone to say is in behavior-report.js.
 */

const { REPLY_SAMPLE_CHARS, checkReply, hashOf, parseJsonReply } = require('./behavior-cases');
const { REPORT_SCHEMA, adviceFor, casesOf, promptHash, promptOf, readReport, regressionsOf } = require('./behavior-report');
const { contractFailures } = require('../lib/squad-runtime-contracts');

const MARKER = /\{\{\s*([\p{L}_][\p{L}\p{N}_.-]*)\s*\}\}/gu;

const fill = (text, values) => text.replace(MARKER, (marker, name) => String(values[name]));

/** What the model reads on a turn: the message itself, or the conversation so far and the message. */
function messageOf(turns, replies) {
  const current = turns[replies.length].user;
  if (replies.length === 0) return current;
  const past = replies.map((reply, index) => `Person: ${turns[index].user}\nYou: ${reply}`).join('\n\n');
  return `Conversation so far:\n\n${past}\n\nThe person now writes:\n\n${current}`;
}

function emptySpend() {
  return { calls: 0, input_tokens: 0, output_tokens: 0, max_output_tokens: 0, cost_usd: 0, ms: 0 };
}

function addSpend(spend, reply) {
  const usage = reply.usage || { input_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, output_tokens: 0 };
  spend.calls++;
  spend.input_tokens += usage.input_tokens + usage.cache_read_tokens + usage.cache_write_tokens;
  spend.output_tokens += usage.output_tokens;
  spend.max_output_tokens = Math.max(spend.max_output_tokens, usage.output_tokens);
  // One call without a reported price makes the sum unknown, never smaller.
  spend.cost_usd = reply.costUsd === null || spend.cost_usd === null ? null : spend.cost_usd + reply.costUsd;
  spend.ms += reply.ms;
}

/** One pass over a case's conversation; it ends at the first reply that fails. */
async function converse(ctx, agent, item) {
  const system = fill(promptOf(agent), item.values);
  const replies = [];
  for (const [index, turn] of item.turns.entries()) {
    const reply = await ctx.call({ model: ctx.model, effort: agent.effort || null, system, user: messageOf(item.turns, replies) });
    if (!reply.ok) return { broken: reply };
    addSpend(ctx.spend, reply);
    ctx.models.add(reply.model);
    const failures = [...contractFailures(agent, parseJsonReply(reply.text), reply.usage?.output_tokens ?? 0), ...checkReply(reply.text, turn.expect)];
    if (failures.length) return { passed: false, turn: index + 1, failures, reply: reply.text.trim().slice(0, REPLY_SAMPLE_CHARS) };
    replies.push(reply.text.trim());
  }
  return { passed: true };
}

/** Runs the jobs a few at a time, in order; stops handing out work once `stopped()` says so. */
async function pool(jobs, size, stopped) {
  const queue = [...jobs];
  const worker = async () => { while (queue.length > 0 && !stopped()) await queue.shift()(); };
  await Promise.all(Array.from({ length: Math.min(size, jobs.length) }, worker));
}

function describeTier(tier, ctx, results) {
  const cases = [...results.values()].map(({ item, passed, failed }) => ({
    id: item.id,
    hash: hashOf(item),
    status: failed.length > 0 ? 'fail' : passed >= item.runs ? 'pass' : 'not-finished',
    passed,
    runs: item.runs,
    ...(failed.length > 0 ? { failure: failed[0] } : {})
  }));
  const cost = ctx.spend.cost_usd;
  return {
    tier,
    model: ctx.model,
    answered_by: [...ctx.models].sort(),
    status: cases.some((item) => item.status === 'fail') ? 'fail' : 'pass',
    cases,
    spend: { ...ctx.spend, cost_usd: cost === null ? null : Number(cost.toFixed(6)) }
  };
}

/** Every case of an agent on one tier, round by round, until it is proved or lost. */
async function runTier({ call, model, concurrency }, tier, agent, cases) {
  const ctx = { call, model, spend: emptySpend(), models: new Set(), broken: null };
  const results = new Map(cases.map((item) => [item.id, { item, passed: 0, failed: [] }]));
  const lost = () => [...results.values()].some((result) => result.failed.length > 0);
  const rounds = Math.max(...cases.map((item) => item.runs));
  for (let round = 1; round <= rounds && !ctx.broken && !lost(); round++) {
    const due = [...results.values()].filter((result) => result.item.runs >= round);
    await pool(due.map((result) => async () => {
      const outcome = await converse(ctx, agent, result.item);
      if (outcome.broken) ctx.broken ||= outcome.broken;
      else if (outcome.passed) result.passed++;
      else result.failed.push({ turn: outcome.turn, reasons: outcome.failures, reply: outcome.reply });
    }), concurrency, () => Boolean(ctx.broken));
  }
  return ctx.broken ? { broken: ctx.broken } : describeTier(tier, ctx, results);
}

/** For an agent with no limit: twice the longest passing reply, as a round number. */
function suggestedLimit(agent, tiers) {
  const longest = tiers.find((item) => item.status === 'pass')?.spend.max_output_tokens || 0;
  return agent.maxOutputTokens || !longest ? null : Math.ceil((longest * 2) / 100) * 100;
}

async function runAgent(options, agent, cases) {
  const tiers = [];
  for (const { tier, model } of options.ladder) {
    const same = tiers.find((item) => item.model === model);
    // Two tiers on one model are one measurement: the answer is the same and is not paid twice.
    if (same) { tiers.push({ ...same, tier, same_as: same.tier, spend: emptySpend() }); continue; }
    const outcome = await runTier({ ...options, model }, tier, agent, cases);
    if (outcome.broken) return { broken: { agent: agent.id, tier, model, ...outcome.broken }, tiers };
    tiers.push(outcome);
    if (outcome.status === 'pass') break;
  }
  return {
    agent: agent.id,
    declaredTier: agent.modelTier,
    prompt_hash: promptHash(agent),
    cases_hash: hashOf(cases),
    ...adviceFor(agent.modelTier, tiers),
    suggested_max_output_tokens: suggestedLimit(agent, tiers),
    tiers
  };
}

/** The most calls the run can make: every tier, every run, every turn. */
function plan(agents, cases, ladder) {
  const tiers = new Set(ladder.map((step) => step.model)).size;
  const rows = agents.map((agent) => {
    const own = casesOf(cases, agent);
    const perTier = own.reduce((sum, item) => sum + item.turns.length * item.runs, 0);
    return { agent: agent.id, declaredTier: agent.modelTier, cases: own.length, calls_per_tier: perTier, max_calls: perTier * tiers };
  }).filter((row) => row.cases > 0);
  return { agents: rows, max_calls: rows.reduce((sum, row) => sum + row.max_calls, 0) };
}

/**
 * Run the cases. `call` answers one message (`callModel` bound to a host);
 * `ladder` is the tiers to try, cheapest first, with the model of each.
 * A host that cannot answer ends the run without a verdict: a login that
 * expired says nothing about the prompt.
 */
async function evaluateBehavior({ targetDir, slug, agents, known = agents.map((agent) => agent.id), cases, ladder, host, call, concurrency = 3, now = new Date() }) {
  const measured = [];
  for (const agent of agents) {
    const own = casesOf(cases, agent);
    if (own.length === 0) continue;
    const outcome = await runAgent({ ladder, call, concurrency }, agent, own);
    if (outcome.broken) return { ok: false, broken: outcome.broken, agents: measured };
    measured.push(outcome);
  }
  const previous = readReport(targetDir, slug);
  // An agent left out of this run keeps what was measured of it.
  const kept = (previous?.agents || []).filter((item) => known.includes(item.agent) && !measured.some((row) => row.agent === item.agent));
  const all = [...measured, ...kept].sort((a, b) => (a.agent < b.agent ? -1 : 1));
  const passes = (item) => item.passes === true;
  const report = {
    schema: REPORT_SCHEMA,
    squad: slug,
    generated_at: now.toISOString(),
    host,
    verdict: all.every(passes) ? 'PASS' : 'FAIL',
    agents: all,
    regressions: regressionsOf(previous, measured)
  };
  return { ok: measured.every(passes), report, measured };
}

module.exports = { evaluateBehavior, plan };
