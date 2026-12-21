'use strict';

// What the contract checks of a feature already proved, and how long each one
// takes. Building, migrating, booting and walking the real app is the slowest
// thing a delivery does, and every gate that asks for it (dev completion, the
// QA handoff, the QA completion, feature:close) ran it again from zero, right
// after the agent had run it by hand on the same code. A green run of the
// whole contract now stands for every later gate until the content changes.
//
// Only a gate reuses. `aioson harness:check` always runs, and a red run takes
// the earlier proof away.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { runCriteria, DEFAULT_CHECK_TIMEOUT_MS } = require('./criteria-runner');
const { planSchedule, statesNeeds } = require('./check-scheduler');
const { contentIdentity } = require('./sibling-projects');
const { sameContent } = require('../lib/tree-content-identity');

const EVIDENCE_PATH = path.join('.aioson', 'runtime', 'harness-evidence.json');
// The database, the ports and the network are not in the tree.
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_TIMEOUT_MS = 60 * 60 * 1000;

function criterionKey(criterion) {
  return crypto.createHash('sha256').update(criterion.id + '\0' + criterion.verification.trim()).digest('hex').slice(0, 32);
}

function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function readEvidence(targetDir) {
  let stored = {};
  try { stored = JSON.parse(fs.readFileSync(path.join(targetDir, EVIDENCE_PATH), 'utf8')); } catch { /* none yet */ }
  return { version: 1, features: plainObject(stored?.features), timings: plainObject(stored?.timings) };
}

// Bookkeeping: losing it costs a rerun, never a verdict.
function writeEvidence(targetDir, evidence) {
  const file = path.join(targetDir, EVIDENCE_PATH);
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temporary, JSON.stringify(evidence, null, 2) + '\n', 'utf8');
    fs.renameSync(temporary, file);
  } catch {
    fs.rmSync(temporary, { force: true });
  }
}

// What is on file for this same content, a day old at most; nothing otherwise.
function provenOn(entry, identity, now) {
  if (!identity || !sameContent(entry?.identity, identity)) return {};
  return Object.fromEntries(Object.entries(plainObject(entry.checks)).filter(([, check]) => {
    const age = now - Date.parse(check?.ran_at);
    return age >= 0 && age < MAX_AGE_MS;
  }));
}

// What still has to run. A contract that states what each check needs repeats
// only the missing ones and what they come after; any other runs whole, since
// a boot may lean on the build the check before it left.
function unproven(proven, criteria) {
  const missing = new Set(criteria.filter(criterion => !proven[criterionKey(criterion)]).map(criterion => criterion.id));
  if (!missing.size || !criteria.every(statesNeeds)) return missing.size ? criteria : [];
  for (const criterion of [...criteria].reverse()) if (missing.has(criterion.id)) (criterion.after || []).forEach(id => missing.add(id));
  return criteria.filter(criterion => missing.has(criterion.id));
}

function asProven(criterion, check) {
  return {
    id: criterion.id, command: criterion.verification, exitCode: 0, durationMs: check.duration_ms,
    stdout: '', stderr: '', timedOut: false, ok: true, signature: null, cached: true
  };
}

// A check that once passed in twelve minutes is not broken at five: the limit
// follows the last pass, and doubles after a run the clock ended.
function timeoutFor(timings, criterion) {
  const seen = plainObject(timings[criterionKey(criterion)]);
  const learned = Math.max(3 * (seen.pass_ms || 0), 2 * (seen.timeout_ms || 0));
  return Math.max(DEFAULT_CHECK_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, learned));
}

function explicitNumber(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

function recordTimings(timings, criteria, checks, limitOf) {
  const byId = new Map(criteria.map(criterion => [criterion.id, criterion]));
  for (const check of checks) {
    const criterion = byId.get(check.id);
    if (check.ok) timings[criterionKey(criterion)] = { pass_ms: check.durationMs };
    else if (check.timedOut) timings[criterionKey(criterion)] = { timeout_ms: limitOf(criterion) };
  }
}

// Green checks join what this content already proved; a red one leaves it. Code
// that moved while its checks ran was not what they proved, so all of it goes.
function recordRun(targetDir, slug, { criteria, checks, before, after, proven, limitOf, now }) {
  const evidence = readEvidence(targetDir);
  recordTimings(evidence.timings, criteria, checks, limitOf);
  delete evidence.features[slug];
  if (before && sameContent(before, after())) {
    const kept = { ...proven };
    checks.forEach((check, index) => {
      const key = criterionKey(criteria[index]);
      delete kept[key];
      if (check.ok) kept[key] = { id: check.id, duration_ms: check.durationMs, ran_at: new Date(now).toISOString() };
    });
    if (Object.keys(kept).length) evidence.features[slug] = { identity: before, checks: kept };
  }
  writeEvidence(targetDir, evidence);
}

function provenanceOf({ criteria, ran, proven, wall }) {
  if (ran.length) return { wall_ms: wall, ...(ran.length < criteria.length ? { kept_green: criteria.length - ran.length } : {}) };
  const oldest = criteria.map(criterion => proven[criterionKey(criterion)].ran_at).sort()[0];
  return { reused: true, ran_at: oldest };
}

/**
 * The executable criteria of a contract: proven earlier on this same content
 * (`reuse`), or run now, side by side where the contract allows it. `contract`
 * is every criterion it has, also when only some are asked for: together they
 * say which other projects the proof depends on.
 */
async function proveCriteria({ targetDir, slug, criteria, contract = criteria, reuse = false, timeout, jobs, onFinish, now = Date.now() }) {
  if (!criteria.length) return { checks: [], provenance: {} };
  const evidence = readEvidence(targetDir);
  const content = () => contentIdentity(targetDir, contract);
  const before = content();
  const proven = provenOn(evidence.features[slug], before, now);
  const pending = reuse ? unproven(proven, criteria) : criteria;
  const fixed = explicitNumber(timeout);
  const limitOf = criterion => fixed || timeoutFor(evidence.timings, criterion);
  const started = Date.now();
  const ran = await runCriteria({ criteria: pending, cwd: targetDir, timeoutFor: limitOf, jobs: explicitNumber(jobs) || undefined, onFinish });
  const wall = Date.now() - started;
  if (pending.length) recordRun(targetDir, slug, { criteria: pending, checks: ran, before, after: content, proven, limitOf, now });
  const byId = new Map(ran.map(check => [check.id, check]));
  const checks = criteria.map(criterion => byId.get(criterion.id) || asProven(criterion, proven[criterionKey(criterion)]));
  return { checks, provenance: provenanceOf({ criteria, ran, proven, wall }) };
}

/** When each check would start and how long the whole would take; runs nothing. */
async function planCriteria({ targetDir, criteria, jobs }) {
  const { timings } = readEvidence(targetDir);
  const durationOf = criterion => plainObject(timings[criterionKey(criterion)]).pass_ms ?? null;
  return planSchedule({ criteria, durationOf, jobs: explicitNumber(jobs) || undefined });
}

module.exports = { proveCriteria, planCriteria, EVIDENCE_PATH };
