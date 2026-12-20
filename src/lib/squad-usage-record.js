'use strict';

/**
 * The usage record — what a squad's prompts spent in production, read back per
 * runtime agent.
 *
 * `squad:runtime` prices a squad by the size of its prompts. Measured on real
 * runs, the prompt was a fraction of what a call sends, the answers cost more
 * than the questions, and a ledger that kept only `input_tokens` showed 14
 * tokens for calls that had sent 35,000: a caching engine reports as input
 * only what follows the last cache breakpoint. The squad saw none of it —
 * "what the application owes back" was a paragraph.
 *
 * The application (the driver) appends one JSON line per model call to the
 * record; this module reads it, sums it per agent beside what the package
 * declares (prompt size, model tier) and reports what the numbers prove.
 * Counts only: a record never carries a prompt or a customer's text.
 *
 * One line, either provider shape of usage, flat or under `usage`:
 *   { "agent": "triage", "model": "…", "run": "…", "at": "2026-01-31T12:00:00Z", "ms": 740,
 *     "usage": { "input_tokens": 812, "output_tokens": 64,
 *                "cache_read_input_tokens": 2048, "cache_creation_input_tokens": 0 } }
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { isContainedPath } = require('../squad/path-containment');
const { normalizeCall } = require('./squad-usage');
const { analyzeSquadRuntime } = require('./squad-runtime');
const { loadSquadManifest } = require('./squad-executor-lint');

const RECORD_FILE = 'usage.jsonl';
// The newest calls are the ones a revision works from; a longer record is read from its tail.
const MAX_RECORD_BYTES = 8 * 1024 * 1024;
// Relative list price of the four token kinds as providers commonly publish
// them: an output token about five times an input one, a cache read about a
// tenth, a cache write a quarter more. They rank where the cost sits; they are
// not an invoice. `--weights` replaces them.
const DEFAULT_WEIGHTS = Object.freeze({ input: 1, cache_write: 1.25, cache_read: 0.1, output: 5 });
// A call cannot send less than its own prompt; half of it allows for the bytes/4 estimate.
const UNDERCOUNT_RATIO = 0.5;
const MIN_CALLS_FOR_CACHE_ADVICE = 5;
// Above this share of the cost the answers, not the prompts, are what to cut.
const OUTPUT_HEAVY_PERCENT = 60;
const NO_AGENT = '(no agent)';
const BYTE_ORDER_MARK = 0xFEFF;

function label(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 120) : null;
}

function relPosix(root, file) {
  return isContainedPath(root, file) ? path.relative(root, file).split(path.sep).join('/') : file;
}

/** `output=4,cache_read=0.5` over the defaults; `{ problem }` for a kind or a number it cannot read. */
function parseWeights(value) {
  const weights = { ...DEFAULT_WEIGHTS };
  for (const pair of String(value || '').split(',').map((item) => item.trim()).filter(Boolean)) {
    const [key, raw] = pair.split('=').map((item) => item.trim());
    const number = Number(raw);
    if (!Object.hasOwn(DEFAULT_WEIGHTS, key) || raw === '' || !Number.isFinite(number) || number < 0) {
      return { problem: `--weights reads ${Object.keys(DEFAULT_WEIGHTS).join(', ')} as non-negative numbers (got "${pair}")` };
    }
    weights[key] = number;
  }
  return { weights };
}

/** Where the record is: the flag, else `driver.usage`, else the squad's runtime/ folder. */
function recordLocation({ root, slug, declared, from, cwd }) {
  if (from) return { file: path.resolve(cwd, String(from)), source: 'flag' };
  if (!declared) return { file: path.join(root, '.aioson', 'squads', slug, 'runtime', RECORD_FILE), source: 'default' };
  const file = path.resolve(root, declared);
  if (!isContainedPath(root, file)) return { file: null, source: 'manifest', problem: `driver.usage "${declared}" resolves outside the project` };
  return { file, source: 'manifest' };
}

/**
 * The records inside the squad's own folder, relative to it: the default one
 * and the one `driver.usage` names. What exports and publishes leave out.
 */
function recordsInPackage(targetDir, slug) {
  const root = path.resolve(targetDir || '.');
  const squadDir = path.join(root, '.aioson', 'squads', slug);
  const declared = loadSquadManifest(root, slug)?.driver?.usage;
  const files = [path.join(squadDir, 'runtime', RECORD_FILE), ...(typeof declared === 'string' && declared.trim() ? [path.resolve(root, declared.trim())] : [])];
  return [...new Set(files.filter((file) => isContainedPath(squadDir, file)).map((file) => path.relative(squadDir, file).split(path.sep).join('/')))];
}

/** AIOSON ignores the default record; one the manifest places elsewhere is the project's to ignore. */
function trackedWarning(root, place) {
  if (place.source !== 'manifest') return null;
  // 1: a repository that would commit it. 0: ignored. Anything else: no git here.
  const check = spawnSync('git', ['check-ignore', '-q', '--', place.file], { cwd: root, windowsHide: true, timeout: 5000 });
  return check.status === 1 ? `The usage record ${relPosix(root, place.file)} is not ignored by git — it grows on every call and belongs to this project only; add it to .gitignore` : null;
}

function closeQuietly(fd) {
  try { fs.closeSync(fd); } catch { /* nothing to release */ }
}

/** The last MAX_RECORD_BYTES of the file, or null when it cannot be read. */
function readTail(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const { size } = fs.fstatSync(fd);
    const start = Math.max(0, size - MAX_RECORD_BYTES);
    const buffer = Buffer.alloc(size - start);
    fs.readSync(fd, buffer, 0, buffer.length, start);
    return { text: buffer.toString('utf8'), truncated: start > 0 };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeQuietly(fd);
  }
}

function parseArray(text) {
  try {
    const data = JSON.parse(text);
    return Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

/** Rows of the record: JSON lines, or one JSON array an application exported. */
function parseRows(tail) {
  const text = tail.text.charCodeAt(0) === BYTE_ORDER_MARK ? tail.text.slice(1) : tail.text;
  const whole = !tail.truncated && text.trimStart().startsWith('[') ? parseArray(text) : null;
  if (whole) return { rows: whole, invalid: 0 };
  const lines = text.split(/\r?\n/);
  // A tail starts in the middle of a line.
  if (tail.truncated) lines.shift();
  const rows = [];
  let invalid = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { invalid++; }
  }
  return { rows, invalid };
}

/** A moment as a date text, or as epoch milliseconds or seconds. */
function toTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e11 ? value * 1000 : value;
  const at = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isNaN(at) ? null : at;
}

const spentNothing = (entry) => !entry.usage.input_tokens && !entry.usage.output_tokens && !entry.usage.cache_read_tokens && !entry.usage.cache_write_tokens;

function toEntry(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const reported = row.usage && typeof row.usage === 'object' && !Array.isArray(row.usage) ? row.usage : row;
  const usage = normalizeCall({ ...reported, model: reported.model ?? row.model });
  if (!usage) return null;
  return {
    agent: label(row.agent) ?? label(row.executor),
    run: label(row.run),
    at: toTime(row.at),
    ms: Number.isFinite(row.ms) && row.ms >= 0 ? row.ms : null,
    usage
  };
}

function emptySum() {
  return { calls: 0, input: 0, cache_read: 0, cache_write: 0, output: 0, models: new Set(), runs: new Set(), ms: [], outputs: [] };
}

function addEntry(sum, entry) {
  sum.calls++;
  sum.input += entry.usage.input_tokens;
  sum.cache_read += entry.usage.cache_read_tokens;
  sum.cache_write += entry.usage.cache_write_tokens;
  sum.output += entry.usage.output_tokens;
  if (entry.usage.model) sum.models.add(entry.usage.model);
  if (entry.run) sum.runs.add(entry.run);
  if (entry.ms !== null) sum.ms.push(entry.ms);
  sum.outputs.push(entry.usage.output_tokens);
  return sum;
}

function percent(part, whole) {
  return whole > 0 ? Math.round((part / whole) * 100) : null;
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function describeSum(sum, weights) {
  const inputSide = sum.input + sum.cache_read + sum.cache_write;
  const outputCost = sum.output * weights.output;
  const cost = sum.input * weights.input + sum.cache_read * weights.cache_read + sum.cache_write * weights.cache_write + outputCost;
  return {
    calls: sum.calls,
    runs: sum.runs.size,
    models: [...sum.models].sort(),
    input_tokens: sum.input,
    cache_read_tokens: sum.cache_read,
    cache_write_tokens: sum.cache_write,
    output_tokens: sum.output,
    input_per_call: sum.calls ? Math.round(inputSide / sum.calls) : 0,
    output_per_call: sum.calls ? Math.round(sum.output / sum.calls) : 0,
    cache_read_share: percent(sum.cache_read, inputSide),
    output_cost_share: percent(outputCost, cost),
    cost_units: Math.round(cost),
    median_ms: median(sum.ms)
  };
}

/** Runtime agents by the names a driver may record: the runtime id first, the executor slug too. */
function runtimeIndex(runtime) {
  const index = new Map();
  for (const agent of runtime.agents) index.set(agent.executor, agent);
  for (const agent of runtime.agents) index.set(agent.id, agent);
  return index;
}

function describeAgent(name, sum, declared, weights) {
  const measured = describeSum(sum, weights);
  if (!declared) return { agent: name, known: false, modelTier: null, prompt_tokens: null, prompt_share: null, undercounted: false, ...measured };
  const prompt = declared.estimatedTokens;
  const undercounted = measured.input_per_call < prompt * UNDERCOUNT_RATIO;
  return {
    agent: name,
    known: true,
    modelTier: declared.modelTier,
    prompt_tokens: prompt,
    // How much of what a call sends is the squad's own prompt; the rest is what the driver adds.
    prompt_share: undercounted ? null : Math.min(100, percent(prompt, measured.input_per_call) ?? 100),
    undercounted,
    max_output_tokens: declared.maxOutputTokens || null,
    // Exactly at it: a longer answer was written before the limit existed, and was not cut by it.
    calls_at_limit: declared.maxOutputTokens ? sum.outputs.filter((tokens) => tokens === declared.maxOutputTokens).length : 0,
    ...measured
  };
}

function attributionFinding(agents, total, warnings) {
  const stray = agents.filter((agent) => !agent.known);
  if (stray.length === 0) return;
  const calls = stray.reduce((sum, agent) => sum + agent.calls, 0);
  const names = stray.slice(0, 3).map((agent) => `"${agent.agent}"`).join(', ');
  warnings.push(`${calls} of ${total} recorded call(s) name no runtime agent of this squad (${names}) — what they spent cannot be charged to a prompt; record \`agent\` with the id the bundle gives each one`);
}

function sizeFindings(agent, warnings) {
  if (!agent.undercounted) return;
  warnings.push(`Agent "${agent.agent}": the record shows ~${agent.input_per_call} input tokens per call for a prompt of ~${agent.prompt_tokens}. A call cannot send less than its own prompt — the engine caches and the record keeps only the uncached part (record \`cache_read_input_tokens\` and \`cache_creation_input_tokens\` of every call too), or the application is not sending this prompt`);
}

/** The premium paid to write the cache against what reading it saved, at the report's weights. */
function cacheLosesMoney(agent, weights) {
  const premium = agent.cache_write_tokens * (weights.cache_write - weights.input);
  const saved = agent.cache_read_tokens * (weights.input - weights.cache_read);
  return premium > saved;
}

function cacheFindings(agent, declared, weights, warnings) {
  if (agent.calls < MIN_CALLS_FOR_CACHE_ADVICE || agent.undercounted) return;
  if (cacheLosesMoney(agent, weights)) {
    warnings.push(`Agent "${agent.agent}": ${agent.calls} calls wrote ${agent.cache_write_tokens} tokens to the cache and read ${agent.cache_read_tokens} back — the cache costs more than it saves. Either the start of the request changes between calls (send what repeats first and byte-identical, what changes last) or the calls are further apart than the cache lives`);
    return;
  }
  if (declared && declared.cacheable && agent.cache_read_tokens === 0) {
    warnings.push(`Agent "${agent.agent}": ${agent.calls} calls and no token read from a cache, with a prompt of ~${agent.prompt_tokens} tokens above the cache floor — caching is off, unreported, or the prefix changes on every call`);
  }
}

/** Answers that hit their limit arrived cut; agents without one, where the answers are most of the cost, have nothing to stop them. */
function outputFindings(agents, warnings) {
  for (const agent of agents.filter((item) => item.calls_at_limit > 0)) {
    warnings.push(`Agent "${agent.agent}": ${agent.calls_at_limit} of ${agent.calls} answers reached maxOutputTokens ${agent.max_output_tokens} and arrived cut — raise the limit, or make the prompt ask for less`);
  }
  const free = agents.filter((item) => item.known && !item.undercounted && !item.max_output_tokens && item.output_cost_share >= OUTPUT_HEAVY_PERCENT);
  if (free.length) {
    warnings.push(`The answers are most of what ${free.map((item) => `"${item.agent}" (${item.output_cost_share}%)`).join(', ')} costs and the manifest sets no "maxOutputTokens" for it — set one, close the output with an "output" schema, and try a lower "effort"`);
  }
}

/** Per run: the declared tiers of the agents that worked in it and the models that answered. */
function tiersByRun(entries, index) {
  const runs = new Map();
  for (const entry of entries) {
    const declared = index.get(entry.agent);
    if (!declared || !declared.tierDeclared || !entry.usage.model) continue;
    const run = runs.get(entry.run) || { tiers: new Set(), models: new Set() };
    run.tiers.add(declared.modelTier);
    run.models.add(entry.usage.model);
    runs.set(entry.run, run);
  }
  return [...runs.values()].filter((run) => run.tiers.size >= 2);
}

function tierFinding(entries, index, warnings) {
  const mixed = tiersByRun(entries, index);
  if (mixed.length === 0 || mixed.some((run) => run.models.size > 1)) return;
  const tiers = [...new Set(mixed.flatMap((run) => [...run.tiers]))].sort().join(', ');
  const models = [...new Set(mixed.flatMap((run) => [...run.models]))].sort().slice(0, 2).join(', ');
  warnings.push(`Agents declared on the ${tiers} tiers answered on one model in every recorded run (${models}) — the declared tier reaches no model choice; map each tier to a model in the driver, or declare the tier every agent really runs on`);
}

function headline(totals, weights) {
  if (totals.output_cost_share === null) return 'No token was recorded.';
  const list = Object.entries(weights).map(([kind, weight]) => `${kind} ${weight}`).join(', ');
  return `Output is ${totals.output_cost_share}% of the weighted cost and cache reads are ${totals.cache_read_share ?? 0}% of the input (weights: ${list}).`;
}

function summarize(entries, runtime, weights) {
  const index = runtimeIndex(runtime);
  const sums = new Map();
  const total = emptySum();
  for (const entry of entries) {
    const name = entry.agent || NO_AGENT;
    sums.set(name, addEntry(sums.get(name) || emptySum(), entry));
    addEntry(total, entry);
  }
  const agents = [...sums].map(([name, sum]) => describeAgent(name, sum, index.get(name), weights))
    .sort((a, b) => b.cost_units - a.cost_units || (a.agent < b.agent ? -1 : 1));
  const warnings = [];
  if (index.size > 0) attributionFinding(agents, total.calls, warnings);
  for (const agent of agents) {
    sizeFindings(agent, warnings);
    cacheFindings(agent, index.get(agent.agent), weights, warnings);
  }
  outputFindings(agents, warnings);
  tierFinding(entries, index, warnings);
  const totals = describeSum(total, weights);
  return { agents, totals, warnings, headline: headline(totals, weights) };
}

/** What `squad:validate` says when an application loads the bundle and writes nothing back. */
function owedAdvice(runtime, relFile) {
  if (!runtime.metrics.declared || runtime.metrics.bundle === 'absent') return null;
  return `An application loads this squad's bundle and no usage record exists at ${relFile} — the squad cannot see what its prompts spend in production; the driver appends one line per model call (.aioson/docs/squad/runtime-agents.md)`;
}

function missing(base, runtime, issues = []) {
  return { ...base, found: false, calls: 0, agents: [], totals: null, warnings: [], issues, owed: issues.length ? null : owedAdvice(runtime, base.file), metrics: { found: false, calls: 0 } };
}

/**
 * Read the squad's usage record and report it per runtime agent.
 *
 * `warnings` are what the numbers prove against the package (a call smaller
 * than its prompt, a cache written and never read, tiers that reach one model);
 * all advisory. `owed` is the advice for a squad an application runs with no
 * record at all.
 */
function analyzeUsageRecord({ targetDir, slug, manifest = null, runtime = null, from = null, since = null, weights = null, cwd = process.cwd() } = {}) {
  const root = path.resolve(targetDir || '.');
  const man = loadSquadManifest(root, slug, manifest);
  const compiled = runtime || analyzeSquadRuntime({ targetDir: root, slug, manifest: man });
  const place = recordLocation({ root, slug, declared: compiled.application.usage, from, cwd });
  const base = { file: place.file ? relPosix(root, place.file) : null, source: place.source, weights: weights || { ...DEFAULT_WEIGHTS } };
  if (place.problem) return missing(base, compiled, [place.problem]);
  const tail = readTail(place.file);
  if (tail === null) return missing(base, compiled);

  const { rows, invalid } = parseRows(tail);
  const read = rows.map(toEntry);
  // A call that failed before the model answered spent nothing and says nothing about a prompt.
  const spent = read.filter((entry) => entry && !spentNothing(entry));
  const entries = spent.filter((entry) => since === null || (entry.at !== null && entry.at >= since));
  const invalidLines = invalid + read.filter((entry) => entry === null).length;
  const undated = since === null ? 0 : spent.filter((entry) => entry.at === null).length;
  const summary = summarize(entries, compiled, base.weights);
  if (undated > 0) summary.warnings.push(`${undated} call(s) without a readable "at" were left out of --since`);
  if (tail.truncated && rows.length === 0) summary.warnings.push(`${base.file} is larger than ${MAX_RECORD_BYTES / 1024 / 1024} MB and does not hold one JSON object per line, so nothing of it was read`);
  const tracked = trackedWarning(root, place);
  if (tracked) summary.warnings.push(tracked);
  if (invalidLines > 0) summary.warnings.push(`${invalidLines} line(s) of ${base.file} could not be read as a usage entry (a JSON object with the provider's token counts) and were left out`);
  return {
    ...base,
    found: true,
    calls: entries.length,
    runs: summary.totals.runs,
    truncated: tail.truncated,
    invalidLines,
    failedCalls: read.filter((entry) => entry && spentNothing(entry)).length,
    agents: summary.agents,
    totals: summary.totals,
    headline: summary.headline,
    warnings: summary.warnings,
    issues: [],
    owed: null,
    metrics: { found: true, calls: entries.length, outputCostShare: summary.totals.output_cost_share, cacheReadShare: summary.totals.cache_read_share }
  };
}

module.exports = { DEFAULT_WEIGHTS, analyzeUsageRecord, parseWeights, recordsInPackage };
