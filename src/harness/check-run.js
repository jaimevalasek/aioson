'use strict';

// One run of the contract checks at a time, also in the background.
//
// QA read the code and only then ran the checks, so a round cost the sum of
// the two. Nothing makes one wait for the other: the checks prove the code
// that is there, and QA does not change it. `harness:check --detach` starts
// what is not green on this content as a process of its own, which outlives
// the conversation; `--status` tells where it is from any conversation, and
// `--halt` ends it. Whoever needs the checks meanwhile (a gate, a run by hand)
// waits for that run instead of starting a second one over the same test
// database and port.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { withRegistryLock, writeAtomicallySync } = require('../lib/feature-registry-storage');
const { launchDetached } = require('../agent-execution/execution-detach');

const RUNS_DIR = path.join('.aioson', 'runtime', 'harness-runs');
const LOCK = 'run.lock';
// Longer than any contract measured; a holder that died is found out at once.
const WAIT_MS = 6 * 60 * 60 * 1000;
const HALT_POLL_MS = 1000;
const PASSED_ON = ['jobs', 'timeout'];

function runsDir(targetDir, slug) {
  return path.join(targetDir, RUNS_DIR, slug);
}

function readRun(targetDir, slug) {
  try { return JSON.parse(fs.readFileSync(path.join(runsDir(targetDir, slug), 'run.json'), 'utf8')); } catch { return null; }
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

function stateOf(run) {
  if (!run) return 'none';
  if (run.halted) return 'halted';
  if (run.ended_at) return 'ended';
  return isAlive(run.pid) ? 'running' : 'died';
}

// The record others read while the checks run, written once something runs:
// a run that only waited for another one leaves that one's record in place.
// Losing a write costs a line of `--status`, never a verdict.
function openRecord(targetDir, slug) {
  const directory = runsDir(targetDir, slug);
  const run = { id: crypto.randomUUID().slice(0, 8), pid: process.pid, started_at: new Date().toISOString(), total: null, plan_ms: null, finished: [], ended_at: null };
  let started = false;
  const save = () => { try { writeAtomicallySync(path.join(directory, 'run.json'), JSON.stringify(run, null, 2) + '\n'); } catch { /* the next one tries again */ } };
  return {
    run,
    planned(total, planMs) {
      started = total > 0;
      Object.assign(run, { started_at: new Date().toISOString(), total, plan_ms: planMs });
      if (started) save();
    },
    finished(check) { run.finished.push({ id: check.id, ok: check.ok, duration_ms: check.durationMs }); save(); },
    end(halted) {
      Object.assign(run, { ended_at: new Date().toISOString(), ...(halted ? { halted: true } : {}) });
      if (started) save();
    }
  };
}

// `--halt` leaves a file with the run it means; a file left for another run
// ends nothing.
function watchForHalt(targetDir, slug, id) {
  const controller = new AbortController();
  const file = path.join(runsDir(targetDir, slug), 'halt');
  const timer = setInterval(() => {
    let asked;
    try { asked = fs.readFileSync(file, 'utf8').trim(); } catch { return; }
    if (asked !== id) return;
    fs.rmSync(file, { force: true });
    controller.abort();
  }, HALT_POLL_MS);
  timer.unref();
  return { signal: controller.signal, stop: () => clearInterval(timer) };
}

/**
 * Runs `action({ waited, signal, planned, finished })` as the only check run of
 * the feature. `onWait` hears of the run it waits for.
 */
async function asOnlyRun({ targetDir, slug, onWait = () => {} }, action) {
  const current = readRun(targetDir, slug);
  const waited = stateOf(current) === 'running';
  if (waited) onWait(current);
  return withRegistryLock(runsDir(targetDir, slug), async () => {
    const record = openRecord(targetDir, slug);
    const halt = watchForHalt(targetDir, slug, record.run.id);
    try {
      return await action({ waited, signal: halt.signal, planned: record.planned, finished: record.finished });
    } finally {
      halt.stop();
      record.end(halt.signal.aborted);
    }
  }, { name: LOCK, timeoutMs: WAIT_MS, pollMs: 250 });
}

/** Starts the checks that are not green on this content; the run under way, when there is one. */
async function detachRun({ targetDir, slug, options = {}, launch = launchDetached }) {
  const current = readRun(targetDir, slug);
  if (stateOf(current) === 'running') return { started: false, run: current };
  const args = ['harness:check', targetDir, `--slug=${slug}`, '--pending', '--json'];
  for (const flag of PASSED_ON) if (options[flag] !== undefined && options[flag] !== true) args.push(`--${flag}=${options[flag]}`);
  const relative = path.join(RUNS_DIR, slug).replace(/\\/g, '/');
  const { pid } = await launch({ projectDir: targetDir, relative, args });
  return { started: true, pid, log: `${relative}/stderr.log` };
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
  const state = stateOf(run);
  if (state === 'none') return { state };
  const elapsed = (run.ended_at ? Date.parse(run.ended_at) : now) - Date.parse(run.started_at);
  return {
    state, started_at: run.started_at, elapsed_ms: elapsed, total: run.total, finished: run.finished.length,
    red: run.finished.filter(check => !check.ok).map(check => check.id),
    ...(state === 'running' && run.plan_ms ? { left_ms: Math.max(0, run.plan_ms - elapsed) } : {})
  };
}

module.exports = { asOnlyRun, detachRun, haltRun, runStatus };
