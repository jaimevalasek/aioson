'use strict';

// One run of the contract checks at a time, also in the background.
//
// QA read the code and only then ran the checks, so a round cost the sum of
// the two. Nothing makes one wait for the other: the checks prove the code
// that is there, and QA does not change it. `harness:check --detach` starts
// what is not green on this content as a process of its own, which outlives
// the conversation; `--status` tells where it is from any conversation, and
// `--halt` ends it. Whoever needs the checks meanwhile (a gate, a run by hand,
// another feature of the project) waits for that run instead of starting a
// second one over the same test database and port.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { withRegistryLock, writeAtomicallySync } = require('../lib/feature-registry-storage');
const { launchDetached } = require('../agent-execution/execution-detach');
const { endLeftover } = require('../lib/leftover-processes');

const RUNS_DIR = path.join('.aioson', 'runtime', 'harness-runs');
const LOCK = 'run.lock';
// Longer than any contract measured; a holder that died is found out at once.
const WAIT_MS = 6 * 60 * 60 * 1000;
const HALT_POLL_MS = 1000;
// A run marks its record this often. A PID alone proves nothing: after a
// restart it belongs to another process, and the dead run looked alive forever.
const BEAT_MS = 15 * 1000;
const SILENT_MS = 2 * 60 * 1000;
const PASSED_ON = ['jobs', 'timeout', 'criteria'];
// The record a detached run takes over, and the project whose checks a process
// is one of: a check that runs `harness:check` itself must not wait for itself.
const RUN_ID = 'AIOSON_CHECK_RUN_ID';
const INSIDE = 'AIOSON_CHECKS_OF';

function runsDir(targetDir, slug = '') {
  return path.join(targetDir, RUNS_DIR, slug);
}

function recordFile(targetDir, slug) {
  return path.join(runsDir(targetDir, slug), 'run.json');
}

function readRun(targetDir, slug) {
  try {
    const file = recordFile(targetDir, slug);
    return { ...JSON.parse(fs.readFileSync(file, 'utf8')), slug, beat: fs.statSync(file).mtimeMs };
  } catch {
    return null;
  }
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

// A record without a PID was written by whoever started the process, which has
// not answered yet.
function stateOf(run, now = Date.now()) {
  if (!run) return 'none';
  if (run.halted) return 'halted';
  if (run.ended_at) return 'ended';
  return !run.died && now - run.beat < SILENT_MS && (run.pid === null || isAlive(run.pid)) ? 'running' : 'died';
}

function allRuns(targetDir) {
  try { return fs.readdirSync(runsDir(targetDir)).map(slug => readRun(targetDir, slug)).filter(Boolean); } catch { return []; }
}

// The record others read while the checks run, written once something runs: a
// run that only waited for another one leaves that one's record in place, and
// one started in the background has its own from the beginning. Losing a write
// costs a line of `--status`, never a verdict.
function openRecord(targetDir, slug, { id = null, pid = process.pid } = {}) {
  const run = { id: id || crypto.randomUUID().slice(0, 8), pid, started_at: new Date().toISOString(), total: null, plan_ms: null, finished: [], open: [], ended_at: null };
  const file = recordFile(targetDir, slug);
  let kept = Boolean(id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const save = () => { try { if (kept) writeAtomicallySync(file, JSON.stringify(run, null, 2) + '\n'); } catch { /* the next one tries again */ } };
  const beat = setInterval(() => { try { if (kept) fs.utimesSync(file, new Date(), new Date()); } catch { /* the next one tries again */ } }, BEAT_MS);
  beat.unref();
  save();
  return {
    run,
    planned(total, planMs) {
      kept ||= total > 0;
      Object.assign(run, { started_at: new Date().toISOString(), total, plan_ms: planMs, finished: [] });
      save();
    },
    spawned(id, childPid) { run.open.push({ id, pid: childPid, at: Date.now() }); save(); },
    // What a halted run never started did not end either.
    finished(check, halted) {
      run.open = run.open.filter(item => item.id !== check.id);
      if (!check.halted && !(halted && check.notRun)) run.finished.push({ id: check.id, ok: check.ok, duration_ms: check.durationMs, ...(check.notRun ? { not_run: true } : {}) });
      save();
    },
    end(halted) {
      clearInterval(beat);
      Object.assign(run, { open: [], ended_at: new Date().toISOString(), ...(halted ? { halted: true } : {}) });
      save();
    }
  };
}

// `--halt` leaves a file with the run it means; a file left for another run
// ends nothing.
function watchForHalt(targetDir, slug, id) {
  const controller = new AbortController();
  const file = path.join(runsDir(targetDir, slug), 'halt');
  const look = () => {
    let asked;
    try { asked = fs.readFileSync(file, 'utf8').trim(); } catch { return; }
    if (asked !== id) return;
    fs.rmSync(file, { force: true });
    controller.abort();
  };
  look();
  const timer = setInterval(look, HALT_POLL_MS);
  timer.unref();
  return { signal: controller.signal, stop: () => clearInterval(timer) };
}

// The checks of a run whose process was killed go on by themselves, over the
// database and the port the next run needs.
async function endOrphans(targetDir) {
  for (const run of allRuns(targetDir).filter(item => item.open?.length && stateOf(item) === 'died')) {
    for (const { pid, at } of run.open) await endLeftover({ pid, at, until: run.beat + BEAT_MS });
    const { slug, beat, ...record } = run;
    try { writeAtomicallySync(recordFile(targetDir, slug), JSON.stringify({ ...record, open: [], died: true }, null, 2) + '\n'); } catch { /* asked again next time */ }
  }
}

/** Whether this process was started by `--detach`, and answers for its record. */
function ownsRecord() {
  return Boolean(process.env[RUN_ID]);
}

/** What a check needs in its environment to know which run it is part of. */
function environmentOf(targetDir) {
  return { [INSIDE]: path.resolve(targetDir) };
}

const NO_RECORD = { signal: undefined, planned() {}, spawned() {}, finished() {} };

/**
 * Runs `action({ signal, planned, spawned, finished })` as the only check run
 * of the project. `onWait` hears of the run it waits for.
 */
async function asOnlyRun({ targetDir, slug, onWait = () => {} }, action) {
  if (process.env[INSIDE] === path.resolve(targetDir)) return action(NO_RECORD);
  const id = process.env[RUN_ID] || null;
  delete process.env[RUN_ID];
  const current = allRuns(targetDir).find(run => run.id !== id && stateOf(run) === 'running');
  if (current) onWait(current);
  const record = openRecord(targetDir, slug, { id });
  const halt = watchForHalt(targetDir, slug, record.run.id);
  let holding = false;
  halt.signal.addEventListener('abort', () => { if (!holding) record.end(true); }, { once: true });
  try {
    return await withRegistryLock(runsDir(targetDir), async () => {
      holding = true;
      if (!halt.signal.aborted) await endOrphans(targetDir);
      return action({ signal: halt.signal, planned: record.planned, spawned: record.spawned, finished: check => record.finished(check, halt.signal.aborted) });
    }, { name: LOCK, timeoutMs: WAIT_MS, pollMs: 250 });
  } finally {
    halt.stop();
    record.end(halt.signal.aborted);
  }
}

/** Starts the checks that are not green on this content; the run under way, when there is one. */
async function detachRun({ targetDir, slug, options = {}, launch = launchDetached }) {
  const args = ['harness:check', targetDir, `--slug=${slug}`, '--pending', '--json'];
  for (const flag of PASSED_ON) if (options[flag] !== undefined && options[flag] !== true) args.push(`--${flag}=${options[flag]}`);
  const relative = path.join(RUNS_DIR, slug).replace(/\\/g, '/');
  return withRegistryLock(runsDir(targetDir, slug), async () => {
    const current = readRun(targetDir, slug);
    if (stateOf(current) === 'running') return { started: false, run: current };
    // On record before the process exists: `--halt` and `--status` right after
    // this one answered for the run before it, or for none.
    const id = crypto.randomUUID().slice(0, 8);
    writeAtomicallySync(recordFile(targetDir, slug), JSON.stringify({ id, pid: null, started_at: new Date().toISOString(), total: null, finished: [], ended_at: null }, null, 2) + '\n');
    try {
      const { pid } = await launch({ projectDir: targetDir, relative, args, env: { ...process.env, [RUN_ID]: id } });
      return { started: true, pid, log: `${relative}/stderr.log` };
    } catch (error) {
      fs.rmSync(recordFile(targetDir, slug), { force: true });
      throw error;
    }
  }, { name: 'start.lock' });
}

/** Asks the run under way to end; false when there is none. What ended green stays proven. */
function haltRun(targetDir, slug) {
  const current = readRun(targetDir, slug);
  if (stateOf(current) !== 'running') return false;
  fs.writeFileSync(path.join(runsDir(targetDir, slug), 'halt'), current.id, 'utf8');
  return true;
}

/** Where the last run is: how many ended, which are red, about how long is left. */
function runStatus(targetDir, slug, now = Date.now()) {
  const run = readRun(targetDir, slug);
  const state = stateOf(run, now);
  if (state === 'none') return { state };
  const elapsed = (run.ended_at ? Date.parse(run.ended_at) : now) - Date.parse(run.started_at);
  const other = state === 'running' && run.total === null
    ? allRuns(targetDir).find(item => item.slug !== slug && stateOf(item, now) === 'running') : null;
  return {
    state, started_at: run.started_at, elapsed_ms: elapsed, total: run.total, finished: run.finished.length,
    red: run.finished.filter(check => !check.ok && !check.not_run).map(check => check.id),
    not_run: run.finished.filter(check => check.not_run).map(check => check.id),
    ...(state === 'running' && run.total === null ? { starting: true } : {}),
    ...(other ? { waits_for: other.slug } : {}),
    ...(state === 'running' && run.plan_ms ? { left_ms: Math.max(0, run.plan_ms - elapsed) } : {})
  };
}

module.exports = { asOnlyRun, detachRun, haltRun, runStatus, ownsRecord, environmentOf };
