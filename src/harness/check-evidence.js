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
const { treeContentIdentity, sameContent } = require('../lib/tree-content-identity');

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

function fresh(entry, now) {
  const age = now - Date.parse(entry?.ran_at);
  return age >= 0 && age < MAX_AGE_MS;
}

// All or nothing: a boot check may lean on the build the check before it left.
function provenChecks(entry, criteria, identity, now) {
  if (!criteria.length || !fresh(entry, now) || !sameContent(entry.identity, identity)) return null;
  const known = plainObject(entry.checks);
  if (!criteria.every(criterion => known[criterionKey(criterion)])) return null;
  return criteria.map(criterion => ({
    id: criterion.id, command: criterion.verification, exitCode: 0,
    durationMs: known[criterionKey(criterion)].duration_ms, stdout: '', stderr: '', timedOut: false, ok: true,
    signature: null, cached: true
  }));
}

// A check that once passed in twelve minutes is not broken at five: the limit
// follows the last pass, and doubles after a run the clock ended.
function timeoutFor(timings, criterion) {
  const seen = plainObject(timings[criterionKey(criterion)]);
  const learned = Math.max(3 * (seen.pass_ms || 0), 2 * (seen.timeout_ms || 0));
  return Math.max(DEFAULT_CHECK_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, learned));
}

function explicitTimeout(value) {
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

function proof(criteria, checks, identity, now) {
  return {
    ran_at: new Date(now).toISOString(), identity,
    checks: Object.fromEntries(checks.map((check, index) => [criterionKey(criteria[index]), { id: check.id, duration_ms: check.durationMs }]))
  };
}

function recordRun(targetDir, slug, { criteria, checks, before, complete, limitOf, now }) {
  const evidence = readEvidence(targetDir);
  recordTimings(evidence.timings, criteria, checks, limitOf);
  const green = checks.length === criteria.length && checks.every(check => check.ok);
  if (!green) delete evidence.features[slug];
  else if (complete) {
    // Code that moved while its checks ran was not what they proved.
    if (before && sameContent(before, treeContentIdentity(targetDir))) evidence.features[slug] = proof(criteria, checks, before, now);
    else delete evidence.features[slug];
  }
  writeEvidence(targetDir, evidence);
}

/**
 * The executable criteria of a contract, proven earlier on this same content
 * (`reuse`) or run now. `complete` says the whole contract was asked for: a
 * partial run proves nothing for a gate.
 */
async function proveCriteria({ targetDir, slug, criteria, complete = true, reuse = false, timeout, now = Date.now() }) {
  const evidence = readEvidence(targetDir);
  const before = criteria.length ? treeContentIdentity(targetDir) : null;
  const entry = evidence.features[slug];
  const proven = reuse && before ? provenChecks(entry, criteria, before, now) : null;
  if (proven) return { checks: proven, provenance: { reused: true, ran_at: entry.ran_at } };
  const fixed = explicitTimeout(timeout);
  const limitOf = criterion => fixed || timeoutFor(evidence.timings, criterion);
  const checks = await runCriteria({ criteria, cwd: targetDir, timeoutFor: limitOf });
  recordRun(targetDir, slug, { criteria, checks, before, complete, limitOf, now });
  return { checks, provenance: {} };
}

module.exports = { proveCriteria, EVIDENCE_PATH };
