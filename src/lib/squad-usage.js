'use strict';

/**
 * Measured token usage of a squad — what a worker reports it actually spent.
 *
 * The session budget only ever knew an estimate (payload length / 4 + 500 per
 * attempt) and printed "provider measurement unavailable": the squad runtime
 * never calls a model itself, so the only party that sees the provider's usage
 * numbers is the worker script that made the call. A worker now returns them
 * in its JSON output under `usage`; this module normalizes what arrives,
 * charges it to the session budget and keeps the per-executor history in
 * `.aioson/squads/<slug>/token-usage.json` — the file the dashboard already
 * reads and nothing wrote.
 *
 * Accepted shapes, one object or an array of them (one per model call):
 *   { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, model }
 *   { prompt_tokens, completion_tokens, prompt_tokens_details: { cached_tokens }, model }
 *   { input_tokens, output_tokens, input_tokens_details: { cached_tokens }, model }
 */

const fs = require('node:fs');
const path = require('node:path');

const USAGE_FILE = 'token-usage.json';
const MAX_SESSIONS_PER_EXECUTOR = 100;
const FIELDS = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'];

const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);

/** The first of the values that is a token count, or null. */
const firstCount = (...values) => values.map(count).find((value) => value !== null) ?? null;

/**
 * Input tokens outside the cache. `prompt_tokens` includes the cached part, and
 * so does `input_tokens` when the provider details it; a plain one does not.
 */
function uncachedInput(raw, read) {
  const inclusive = firstCount(raw.prompt_tokens, raw.input_tokens_details ? raw.input_tokens : null);
  return inclusive === null ? count(raw.input_tokens) : Math.max(0, inclusive - read);
}

function normalizeCall(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const read = firstCount(raw.cache_read_input_tokens, raw.cache_read_tokens, raw.prompt_tokens_details?.cached_tokens, raw.input_tokens_details?.cached_tokens, 0);
  const output = firstCount(raw.output_tokens, raw.completion_tokens);
  const input = uncachedInput(raw, read);
  if (input === null && output === null) return null;
  return {
    input_tokens: input ?? 0,
    output_tokens: output ?? 0,
    cache_read_tokens: read,
    cache_write_tokens: firstCount(raw.cache_creation_input_tokens, raw.cache_write_tokens, 0),
    model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim().slice(0, 120) : null
  };
}

function totalOf(usage) {
  return FIELDS.reduce((sum, key) => sum + (usage[key] || 0), 0);
}

function addUsage(into, call) {
  const base = into || { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, calls: 0, models: [] };
  const next = { ...base, calls: base.calls + (call.calls || 1), models: [...base.models] };
  for (const key of FIELDS) next[key] = base[key] + (call[key] || 0);
  for (const model of call.models || (call.model ? [call.model] : [])) {
    if (!next.models.includes(model)) next.models.push(model);
  }
  next.total_tokens = totalOf(next);
  return next;
}

/** The usage a worker reported in its output, or null when it reported none. */
function extractWorkerUsage(output) {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return null;
  const reported = output.usage ?? output._usage;
  const calls = (Array.isArray(reported) ? reported : [reported]).map(normalizeCall).filter(Boolean);
  if (calls.length === 0) return null;
  return calls.reduce((sum, call) => addUsage(sum, call), null);
}

const own = (map, key) => (map && Object.hasOwn(map, key) ? map[key] : 0);

/**
 * Folds one measured attempt into a session's budget accounting (plan.budget_state).
 * The measurement replaces the estimate that attempt reserved (`task_last_reserve`,
 * written at dispatch); without that record it replaces what the task still holds.
 */
function settleReservation(state, taskId) {
  const outstanding = Math.max(0, own(state.task_estimates, taskId) - own(state.task_settled, taskId));
  const replaced = Object.hasOwn(state.task_last_reserve || {}, taskId) ? Math.min(state.task_last_reserve[taskId], outstanding) : outstanding;
  const lastReserve = { ...(state.task_last_reserve || {}) };
  delete lastReserve[taskId];
  state.task_settled = { ...(state.task_settled || {}), [taskId]: own(state.task_settled, taskId) + replaced };
  state.task_last_reserve = lastReserve;
}

function applyMeasurement(state, taskId, executor, measured) {
  settleReservation(state, taskId);
  const byExecutor = { ...(state.measured_by_executor || {}) };
  byExecutor[executor] = addUsage(byExecutor[executor] || null, measured);
  state.task_measured = { ...(state.task_measured || {}), [taskId]: own(state.task_measured, taskId) + measured.total_tokens };
  state.measured_by_executor = byExecutor;
  state.measured_tokens = (state.measured_tokens || 0) + measured.total_tokens;
  state.measured_attempts = (state.measured_attempts || 0) + 1;
  state.measurement = state.measured_attempts >= state.attempts ? 'worker_reported' : 'partial';
  return state;
}

/**
 * What one task costs against a limit: every attempt that reported usage at
 * what it measured, every other one (failed, silent, still running) at the
 * estimate it reserved.
 */
function taskCharge(state, taskId) {
  const estimate = own(state.task_estimates, taskId);
  if (!Object.hasOwn(state.task_measured || {}, taskId)) return estimate;
  const measured = state.task_measured[taskId];
  // Accounting written before attempts were settled one by one cannot tell the two apart.
  if (!Object.hasOwn(state.task_settled || {}, taskId)) return Math.max(estimate, measured);
  return Math.max(0, estimate - state.task_settled[taskId]) + measured;
}

/** What counts against the limits: the task's charge, and the sum of every task's. */
function chargedTokens(state, taskId) {
  const tasks = new Set([...Object.keys(state.task_estimates || {}), ...Object.keys(state.task_measured || {})]);
  let session = 0;
  for (const id of tasks) session += taskCharge(state, id);
  return { task: taskCharge(state, taskId), session };
}

function usageFile(projectDir, squadSlug) {
  return path.join(projectDir, '.aioson', 'squads', squadSlug, USAGE_FILE);
}

function readUsageFile(projectDir, squadSlug) {
  try {
    const data = JSON.parse(fs.readFileSync(usageFile(projectDir, squadSlug), 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

/**
 * Writes a session's measured usage, per executor, in the shape the dashboard
 * reads. A resumed session replaces its own entry instead of adding a second.
 */
function recordSessionUsage(projectDir, squadSlug, sessionId, state, now = new Date()) {
  const measured = state && state.measured_by_executor;
  if (!measured || Object.keys(measured).length === 0) return null;
  const data = readUsageFile(projectDir, squadSlug) || {};
  const agents = data.agents && typeof data.agents === 'object' && !Array.isArray(data.agents) ? data.agents : {};
  for (const [executor, usage] of Object.entries(measured)) {
    const previous = agents[executor] && Array.isArray(agents[executor].sessions) ? agents[executor].sessions : [];
    const sessions = previous.filter((session) => session && session.sessionId !== sessionId);
    sessions.push({
      sessionId,
      at: now.toISOString(),
      calls: usage.calls,
      models: usage.models,
      breakdown: {
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        cache_write: usage.cache_write_tokens,
        cache_read: usage.cache_read_tokens
      },
      totalTokens: usage.total_tokens
    });
    const kept = sessions.slice(-MAX_SESSIONS_PER_EXECUTOR);
    agents[executor] = { totalTokens: kept.reduce((sum, session) => sum + (session.totalTokens || 0), 0), sessions: kept };
  }
  const next = { ...data, updatedAt: now.toISOString(), source: 'worker_reported', agents };
  const file = usageFile(projectDir, squadSlug);
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  fs.renameSync(temp, file);
  return next;
}

/** Measured tokens per session, across executors. */
function sessionTotals(data) {
  const totals = new Map();
  for (const agent of Object.values((data && data.agents) || {})) {
    for (const session of Array.isArray(agent?.sessions) ? agent.sessions : []) {
      if (!session || typeof session.sessionId !== 'string') continue;
      totals.set(session.sessionId, (totals.get(session.sessionId) || 0) + (count(session.totalTokens) || 0));
    }
  }
  return totals;
}

/**
 * Advisory read of the measured history: a squad that has real numbers and no
 * session limit gets the number to set, instead of a warning with nothing to
 * act on.
 */
function analyzeSquadUsage({ targetDir, slug, manifest = null } = {}) {
  const warnings = [];
  const totals = [...sessionTotals(readUsageFile(path.resolve(targetDir || '.'), slug)).values()];
  const peak = totals.length ? Math.max(...totals) : 0;
  const limit = count(manifest?.budget?.max_tokens_per_session);
  if (peak > 0 && limit === null) {
    warnings.push(`${totals.length} measured session(s) of this squad spent up to ${peak} tokens and the manifest sets no budget.max_tokens_per_session — a runaway session has nothing to stop it; ${Math.ceil((peak * 2) / 1000) * 1000} leaves room for twice the largest one`);
  }
  return {
    warnings,
    metrics: { measuredSessions: totals.length, peakSessionTokens: peak, sessionLimit: limit }
  };
}

/** One line for a person: what was reserved, what was measured, against which limit. */
function describeUsage(state, sessionLimit = null) {
  if (!state) return null;
  const reserved = `~${(state.estimated_tokens || 0).toLocaleString('en-US')} reserved (estimate)`;
  const limit = Number.isFinite(sessionLimit) && sessionLimit !== null ? ` / ${sessionLimit.toLocaleString('en-US')} budget` : '';
  if (!state.measured_tokens) return `${reserved}${limit}; provider measurement unavailable (no worker reported usage)`;
  const scope = state.measurement === 'worker_reported' ? 'every attempt' : `${state.measured_attempts} of ${state.attempts} attempt(s)`;
  return `${state.measured_tokens.toLocaleString('en-US')} measured (worker-reported, ${scope})${limit}; ${reserved}`;
}

module.exports = {
  normalizeCall,
  extractWorkerUsage,
  applyMeasurement,
  chargedTokens,
  recordSessionUsage,
  analyzeSquadUsage,
  describeUsage
};
