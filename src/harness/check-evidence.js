'use strict';

// What the contract checks of a feature already proved, and how long each one
// takes. Building, migrating, booting and walking the real app is the slowest
// thing a delivery does, and every gate that asks for it (dev completion, the
// QA handoff, the QA completion, feature:close) ran it again from zero, right
// after the agent had run it by hand on the same code.
//
// Each green check is kept with the files it was made on. It stands for a later
// gate while they are the same ('content'), or, during the corrections, while
// none of the ones it states it `reads` changed ('reads'). The last gates take
// only the first kind, so what a delivery ends with is the whole contract on
// its final content.
//
// Only a gate and `harness:check --changed` reuse. `harness:check` alone always
// runs, and a red check takes its own proof away.
//
// A gate answers for the code that is there when it answers: what moved while
// its checks ran sends the ones it touches back to work, once.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { runCriteria, DEFAULT_CHECK_TIMEOUT_MS } = require('./criteria-runner');
const { asOnlyRun, ownsRecord, environmentOf } = require('./check-run');
const { planSchedule, statesNeeds } = require('./check-scheduler');
const { contentReader, scriptsNamedBy } = require('./sibling-projects');
const { snapshotOf, changedSince, impactMap, someOf } = require('./check-reads');
const { writeAtomicallySync } = require('../lib/feature-registry-storage');

const EVIDENCE_PATH = path.join('.aioson', 'runtime', 'harness-evidence.json');
// The database, the ports and the network are not in the tree.
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_TIMEOUT_MS = 60 * 60 * 1000;
// Past this, taking the turn counts as having waited for it.
const SAME_MOMENT_MS = 1000;
// A file that moves in run after run is written by the checks themselves (a
// report, a build stamp). Code gets one more chance to be somebody's edit.
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|py|rb|php|go|rs|java|kts?|cs|fs|vb|swift|dart|exs?|scala|c|cc|cpp|h|hpp|sh|ps1|sql|prisma|graphql|proto|s?css|less|html?)$/i;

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

function evidenceStamp(targetDir) {
  try { return fs.statSync(path.join(targetDir, EVIDENCE_PATH)).mtimeMs; } catch { return null; }
}

// Losing a green costs a rerun, but losing the end of one would leave a check
// that just failed proven: a file somebody holds open is written in place, and
// one that takes no write at all is an error.
function writeEvidence(targetDir, evidence) {
  const file = path.join(targetDir, EVIDENCE_PATH);
  const text = JSON.stringify(evidence, null, 2) + '\n';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try { writeAtomicallySync(file, text); }
  catch { fs.writeFileSync(file, text, 'utf8'); }
}

function isFresh(check, now) {
  const age = now - Date.parse(check?.ran_at);
  return age >= 0 && age < MAX_AGE_MS;
}

// What is on file for this feature and may still count: a day old at most, for
// a command the contract still has, with the files it was made on.
function earlierProofs(entry, contract, now) {
  const runs = plainObject(entry?.runs);
  const keys = new Set(contract.map(criterionKey));
  return Object.fromEntries(Object.entries(plainObject(entry?.checks))
    .filter(([key, check]) => keys.has(key) && isFresh(check, now) && runs[check.run]));
}

// The criteria whose `reads` proved short, while the list is the same.
function incompleteLists(entry, contract) {
  const noted = plainObject(entry?.incomplete);
  return contract.filter(criterion => criterion.reads && noted[criterionKey(criterion)] === JSON.stringify(criterion.reads)).map(criterion => criterion.id);
}

// How many runs in a row each file moved in, and what that makes of it.
function timesMoved(entry, file) {
  return plainObject(entry?.moved)[file] || 0;
}

function writtenByChecks(entry, file, also = 0) {
  return timesMoved(entry, file) + also >= (SOURCE_FILE.test(file) ? 3 : 2);
}

// What changed and could matter: a report the checks rewrite on every run is no
// input of theirs. Code never gets this pass; it only stops holding a gate.
// `also` counts a move of the run under way, not on file yet.
function meaningful(entry, changed, also) {
  return changed.filter(file => SOURCE_FILE.test(file) || !writtenByChecks(entry, file, also));
}

function whyUnproven(entry, criterion) {
  const key = criterionKey(criterion);
  if (plainObject(entry?.checks)[key]) return 'its last green run is more than a day old';
  return plainObject(entry?.unkept)[key] || 'no green run on file';
}

// Where each check stands on the files of now: `content` (nothing changed),
// `reads` (nothing it reads changed), or the files that send it back to work.
function standingOf({ targetDir, entry, contract, files, now }) {
  const proofs = earlierProofs(entry, contract, now);
  const map = impactMap({ criteria: contract, files, namedBy: criterion => scriptsNamedBy(targetDir, criterion), incomplete: incompleteLists(entry, contract) });
  const changes = Object.fromEntries([...new Set(Object.values(proofs).map(check => check.run))].map(run => [run, meaningful(entry, changedSince(entry.runs[run], files))]));
  const standing = new Map();
  for (const criterion of contract) {
    const check = proofs[criterionKey(criterion)];
    if (!check) { standing.set(criterion.id, { by: null, why: whyUnproven(entry, criterion) }); continue; }
    const touching = map.touching(criterion.id, changes[check.run]);
    const by = changes[check.run].length === 0 ? 'content' : touching.length === 0 ? 'reads' : null;
    standing.set(criterion.id, { by, check, touching, undescribed: map.undescribed(touching), whole: map.whyWhole(criterion.id) });
  }
  return { standing, map };
}

const ACCEPTED = { content: ['content'], reads: ['content', 'reads'] };

// What still has to run. A contract that states what each check needs repeats
// only the missing ones and what they come after; any other runs whole, since
// a boot may lean on the build the check before it left.
function pendingOf(criteria, standing, reuse) {
  const accepted = ACCEPTED[reuse] || [];
  const missing = new Set(criteria.filter(criterion => !accepted.includes(standing.get(criterion.id)?.by)).map(criterion => criterion.id));
  if (!missing.size || !criteria.every(statesNeeds)) return missing.size ? criteria : [];
  for (const criterion of [...criteria].reverse()) if (missing.has(criterion.id)) (criterion.after || []).forEach(id => missing.add(id));
  return criteria.filter(criterion => missing.has(criterion.id));
}

// No change touched it: the last gates want it on the final content, a check
// that runs comes after it, or the contract still runs in order.
function untouchedReason(criterion, pending, { reuse, by, criteria }) {
  if (reuse === 'content' && by === 'reads') return 'proven before the last changes';
  const silent = criteria.filter(item => !statesNeeds(item)).map(item => item.id);
  if (silent.length) return `the contract runs in order while ${silent.join(', ')} state no \`after\` or \`uses\``;
  return `comes before ${pending.filter(item => (item.after || []).includes(criterion.id)).map(item => item.id).join(', ')}`;
}

// Why a check runs again, in the words of whoever has to shorten the list.
function reasonOf(criterion, state, pending, options) {
  if (!state?.touching) return state?.why || 'nothing to compare with';
  if (!state.touching.length) return untouchedReason(criterion, pending, { ...options, by: state.by });
  if (state.whole) return `${state.whole}; changed: ${someOf(state.touching)}`;
  if (state.undescribed.length) return `no check states it reads ${someOf(state.undescribed)}`;
  return `changed: ${someOf(state.touching)}`;
}

function asProven(criterion, { check, by }) {
  return {
    id: criterion.id, command: criterion.verification, exitCode: 0, durationMs: check.duration_ms,
    stdout: '', stderr: '', timedOut: false, ok: true, signature: null, cached: true, ...(by === 'reads' ? { unaffected: true } : {})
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

function recordTiming(timings, criterion, check, limitOf) {
  if (check.ok) timings[criterionKey(criterion)] = { pass_ms: check.durationMs };
  else if (check.timedOut) timings[criterionKey(criterion)] = { timeout_ms: limitOf(criterion) };
}

// A check that failed though nothing it states it reads changed since it passed:
// its list says too little.
function missedReads(criterion, check, state) {
  return !check.ok && !check.timedOut && !check.notRun && state?.by === 'reads' && Array.isArray(criterion.reads);
}

// The runs some check still rests on, and what is still known of the others.
function trimmed({ runs, checks, ...notes }) {
  const used = new Set(Object.values(checks).map(check => check.run));
  const kept = Object.fromEntries(Object.entries(notes).filter(([, note]) => Object.keys(plainObject(note)).length));
  if (!used.size && !Object.keys(kept).length) return null;
  return { runs: Object.fromEntries(Object.entries(runs).filter(([id]) => used.has(id))), checks, ...kept };
}

function updateEntry(targetDir, slug, change) {
  const evidence = readEvidence(targetDir);
  const next = trimmed(change(plainObject(evidence.features[slug]), evidence));
  if (next) evidence.features[slug] = next;
  else delete evidence.features[slug];
  writeEvidence(targetDir, evidence);
}

// Files each check as it ends, so a run that is halted or dies keeps what it
// proved. A green one goes with the files the run started on, unless one it
// reads moved since; a red one takes its own proof away.
function openLedger(targetDir, slug, { contract, files, content, map, standing, limitOf, now }) {
  const run = crypto.randomUUID().slice(0, 8);
  const snapshot = files && snapshotOf(files);
  // Null when nothing it reads moved since the run started; otherwise why its
  // green is not kept.
  const whyUnkept = (criterion, entry) => {
    const after = snapshot && content();
    if (!after) return `nothing to compare: ${content.why()}`;
    const touching = map.touching(criterion.id, meaningful(entry, changedSince(snapshot, after), 1));
    return touching.length ? `passed, but ${someOf(touching)} changed while it ran` : null;
  };
  return (criterion, check) => {
    if (check.halted || check.notRun) return;
    updateEntry(targetDir, slug, (entry, evidence) => {
      const key = criterionKey(criterion);
      recordTiming(evidence.timings, criterion, check, limitOf);
      const checks = earlierProofs(entry, contract, now);
      const short = new Set(incompleteLists(entry, contract));
      const incomplete = Object.fromEntries(contract.filter(item => short.has(item.id)).map(item => [criterionKey(item), JSON.stringify(item.reads)]));
      const { [key]: before, ...unkept } = plainObject(entry.unkept);
      delete checks[key];
      if (missedReads(criterion, check, standing.get(criterion.id))) incomplete[key] = JSON.stringify(criterion.reads);
      const why = check.ok ? whyUnkept(criterion, entry) : null;
      if (why) unkept[key] = why;
      else if (check.ok) checks[key] = { id: check.id, duration_ms: check.durationMs, ran_at: new Date(now).toISOString(), run };
      return { runs: { ...plainObject(entry.runs), ...(snapshot ? { [run]: snapshot } : {}) }, checks, incomplete, unkept, moved: entry.moved };
    });
  };
}

// The files that moved while the checks ran, counted run after run. One a whole
// run left alone was somebody's edit.
function noteMoved(targetDir, slug, { moved, whole }) {
  updateEntry(targetDir, slug, entry => {
    const before = plainObject(entry.moved);
    const counted = Object.fromEntries(moved.map(file => [file, (before[file] || 0) + 1]));
    return { ...entry, runs: plainObject(entry.runs), checks: plainObject(entry.checks), moved: whole ? counted : { ...before, ...counted } };
  });
}

function provenanceOf({ checks, standing, wall }) {
  const kept = checks.filter(check => check.cached);
  const unaffected = kept.filter(check => check.unaffected).length;
  const counts = unaffected ? { unaffected } : {};
  if (kept.length < checks.length) return { wall_ms: wall, ...(kept.length ? { kept_green: kept.length } : {}), ...counts };
  return { reused: true, ran_at: kept.map(check => standing.get(check.id).check.ran_at).sort()[0], ...counts };
}

// What runs now and what stands, before anything is run.
function surveyOf({ targetDir, slug, criteria, contract, reuse, now, places }) {
  const executable = contract.filter(criterion => criterion && typeof criterion.verification === 'string');
  const evidence = readEvidence(targetDir);
  const content = contentReader(targetDir, executable, places);
  const files = content();
  const { standing, map } = files
    ? standingOf({ targetDir, entry: evidence.features[slug], contract: executable, files, now })
    : { standing: new Map(), map: null };
  const pending = pendingOf(criteria, standing, reuse);
  const nothing = files ? null : `nothing to compare: ${content.why()}`;
  const repeats = ACCEPTED[reuse] ? pending.map(criterion => ({ id: criterion.id, why: nothing || reasonOf(criterion, standing.get(criterion.id), pending, { reuse, criteria }) })) : [];
  return { contract: executable, evidence, content, files, standing, map, pending, repeats, now };
}

async function plannedMs(pending, timings, jobs) {
  const plan = await planSchedule({ criteria: pending, durationOf: criterion => plainObject(timings[criterionKey(criterion)]).pass_ms ?? null, jobs });
  return plan.unmeasured.length ? null : plan.wall_ms;
}

async function runPending({ targetDir, slug, survey, timeout, jobs, onFinish, only }) {
  const { evidence, pending, standing } = survey;
  const fixed = explicitNumber(timeout);
  const limitOf = criterion => fixed || timeoutFor(evidence.timings, criterion);
  const file = openLedger(targetDir, slug, { ...survey, limitOf });
  const byId = new Map(pending.map(criterion => [criterion.id, criterion]));
  only.planned(pending.length, await plannedMs(pending, evidence.timings, jobs));
  const ran = await runCriteria({
    criteria: pending, cwd: targetDir, timeoutFor: limitOf, jobs, signal: only.signal, env: environmentOf(targetDir), onSpawn: only.spawned,
    onFinish(check, board) {
      file(byId.get(check.id), check);
      only.finished(check);
      onFinish(check, board);
    }
  });
  return ran.map(check => (missedReads(byId.get(check.id), check, standing.get(check.id)) ? { ...check, missedReads: true } : check));
}

// What moved since the checks of `survey` started and leaves the code of now
// unproven. Asked of the evidence itself, which was written check by check.
function movedSince(targetDir, slug, survey, look, ran) {
  const after = survey.files && !ran.some(check => check.halted) ? look() : null;
  if (!after?.files) return [];
  const moved = changedSince(snapshotOf(survey.files), after.files);
  const whole = survey.contract.every(criterion => ran.some(check => check.id === criterion.id && !check.notRun));
  if (moved.length || Object.keys(plainObject(after.evidence.features[slug]?.moved)).length) noteMoved(targetDir, slug, { moved, whole });
  if (!after.pending.length) return [];
  const entry = readEvidence(targetDir).features[slug];
  return moved.filter(file => !writtenByChecks(entry, file));
}

/**
 * The executable criteria of a contract: proven earlier, or run now, side by
 * side where the contract allows it. `reuse` says which earlier proof counts
 * ('content' or 'reads'; nothing without it). `contract` is every criterion it
 * has, also when only some are asked for: together they say what the proof
 * depends on. `onPlan` receives what is about to run and why, and `onWait`
 * the run it has to wait for.
 *
 * `settle` is what a gate asks: the answer holds for the code as it is when the
 * checks end. What moved meanwhile repeats the ones it touches, told to
 * `onMoved`; moving again leaves the files in `provenance.moved_files`, and
 * no verdict.
 */
async function proveCriteria({ targetDir, slug, criteria, contract = criteria, reuse, settle = false, timeout, jobs, onPlan = () => {}, onFinish = () => {}, onMoved = () => {}, onWait, now = Date.now() }) {
  if (!criteria.length) return { checks: [], provenance: {} };
  const began = Date.now();
  const places = new Map();
  const look = () => surveyOf({ targetDir, slug, criteria, contract, reuse, places, now: now + Date.now() - began });
  const settled = (survey, ran, wall) => {
    const byId = new Map(ran.map(check => [check.id, check]));
    const checks = criteria.map(criterion => byId.get(criterion.id) || asProven(criterion, survey.standing.get(criterion.id)));
    return { checks, halted: ran.some(check => check.halted), provenance: provenanceOf({ checks, standing: survey.standing, wall }) };
  };
  const filed = evidenceStamp(targetDir);
  const first = look();
  const looked = Date.now();
  if (!first.pending.length && !ownsRecord()) return settled(first, [], 0);
  return asOnlyRun({ targetDir, slug, onWait }, async only => {
    const started = Date.now();
    const pass = async survey => {
      if (survey.repeats.length) onPlan(survey.repeats, criteria.length);
      const ran = await runPending({ targetDir, slug, survey, timeout, jobs: explicitNumber(jobs) || undefined, onFinish, only });
      const moved = movedSince(targetDir, slug, survey, look, ran);
      const result = settled(survey, ran, Date.now() - started);
      if (!settle || !moved.length || result.checks.some(check => !check.ok)) return result;
      return { ...result, provenance: { ...result.provenance, moved_files: moved } };
    };
    // Another run may have proven some of it, or somebody edited, while this one waited.
    const waited = started - looked > SAME_MOMENT_MS || evidenceStamp(targetDir) !== filed;
    const result = await pass(waited ? look() : first);
    if (!result.provenance.moved_files) return result;
    onMoved(result.provenance.moved_files);
    return pass(look());
  });
}

/** How each check stands on the files of now; runs nothing. */
function standingChecks({ targetDir, slug, criteria, contract = criteria, now = Date.now() }) {
  const { files, content, standing, pending, repeats } = surveyOf({ targetDir, slug, criteria, contract, reuse: 'reads', now });
  const by = kind => criteria.filter(criterion => !pending.includes(criterion) && standing.get(criterion.id)?.by === kind).map(criterion => criterion.id);
  return { comparable: Boolean(files), ...(files ? {} : { why: content.why() }), green: by('content'), unaffected: by('reads'), pending: repeats };
}

/** When each check would start and how long the whole would take; runs nothing. */
async function planCriteria({ targetDir, slug, criteria, contract = criteria, reuse, jobs, now = Date.now() }) {
  const { evidence, pending, repeats } = surveyOf({ targetDir, slug, criteria, contract, reuse, now });
  const durationOf = criterion => plainObject(evidence.timings[criterionKey(criterion)]).pass_ms ?? null;
  const plan = await planSchedule({ criteria: pending, durationOf, jobs: explicitNumber(jobs) || undefined });
  return { ...plan, ...(ACCEPTED[reuse] ? { repeats, kept: criteria.filter(criterion => !pending.includes(criterion)).map(criterion => criterion.id) } : {}) };
}

module.exports = { proveCriteria, planCriteria, standingChecks, EVIDENCE_PATH };
