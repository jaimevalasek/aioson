'use strict';

// Runs the checks of a contract side by side, where the contract says it is
// safe to.
//
// The checks ran one after the other, and a delivery with twelve of them spent
// forty minutes per round on work that mostly did not depend on each other. A
// criterion joins the parallel run by stating what it needs: `after` (earlier
// criteria that must pass first) and `uses` (what it cannot share: a test
// database, a port, the desktop). One that states neither keeps the old order:
// it waits for everything before it and everything after it waits for it.
//
// A machine under load makes healthy checks fail. One that failed beside
// others is run again alone before it counts as a failure, and the result says
// so: it passed, and it depends on load.
const os = require('node:os');

const MAX_JOBS = 4;
const SETTLED = new Set(['passed', 'failed', 'not_run']);

// A quarter of the cores: each check is itself a suite, a build or a browser.
function defaultJobs(cores = os.availableParallelism()) {
  return Math.max(1, Math.min(MAX_JOBS, Math.floor(cores / 4)));
}

function statesNeeds(criterion) {
  return Array.isArray(criterion.after) || Array.isArray(criterion.uses);
}

function prerequisites(board, entry) {
  const names = entry.criterion.after || [];
  return board.entries.filter(other => names.includes(other.criterion.id));
}

// An earlier check still open holds this one back unless both state their needs.
function heldByOrder(board, entry) {
  return board.entries.slice(0, entry.index)
    .some(other => !SETTLED.has(other.status) && !(statesNeeds(entry.criterion) && statesNeeds(other.criterion)));
}

function sharesWithRunning(board, entry) {
  const uses = entry.criterion.uses || [];
  return [...board.running.keys()].some(other => (other.criterion.uses || []).some(name => uses.includes(name)));
}

function canStart(board, entry) {
  return entry.status === 'waiting' && board.running.size < board.jobs && !heldByOrder(board, entry)
    && !sharesWithRunning(board, entry) && prerequisites(board, entry).every(other => other.status === 'passed');
}

// Nobody boots an app whose build failed. In contract order, so what depends
// on a check that was not run is not run either.
function dropUnreachable(board) {
  for (const entry of board.entries.filter(item => item.status === 'waiting')) {
    const broken = prerequisites(board, entry).filter(other => ['failed', 'not_run'].includes(other.status)).map(other => other.criterion.id);
    if (!broken.length) continue;
    entry.status = 'not_run';
    entry.check = {
      id: entry.criterion.id, command: entry.criterion.verification, exitCode: null, durationMs: 0, stdout: '',
      stderr: `not run: ${broken.join(', ')} did not pass`, timedOut: false, ok: false, notRun: true, signature: null
    };
    board.onFinish(entry.check, board);
  }
}

function settle(board, entry, check) {
  board.running.delete(entry);
  entry.check = entry.retried ? { ...check, retriedAlone: true } : check;
  if (check.ok) entry.status = 'passed';
  else entry.status = entry.crowded && !entry.retried ? 'retry' : 'failed';
  if (entry.status !== 'retry') board.onFinish(entry.check, board);
}

function launch(board, entry, runOne) {
  entry.retried = entry.status === 'retry';
  entry.status = 'running';
  entry.crowded = board.running.size > 0;
  for (const other of board.running.keys()) other.crowded = true;
  board.running.set(entry, runOne(entry.criterion).then(check => settle(board, entry, check)));
}

// With nothing left to start and nothing running, the ones that failed beside
// others get their turn, one at a time.
function startNext(board, runOne) {
  dropUnreachable(board);
  for (const entry of board.entries) if (canStart(board, entry)) launch(board, entry, runOne);
  if (board.running.size) return true;
  const again = board.entries.find(entry => entry.status === 'retry');
  if (again) launch(board, again, runOne);
  return Boolean(again);
}

/**
 * Every criterion's check, in contract order. `runOne(criterion)` resolves to
 * its check and never rejects; `waitNext` exists for the plan, whose clock is
 * not the real one.
 */
async function runScheduled({ criteria, runOne, jobs = defaultJobs(), onFinish = () => {}, waitNext = running => Promise.race(running) }) {
  const board = {
    jobs, onFinish, running: new Map(),
    entries: criteria.map((criterion, index) => ({ criterion, index, status: 'waiting', crowded: false, retried: false, check: null }))
  };
  while (startNext(board, runOne)) await waitNext([...board.running.values()]);
  return board.entries.map(entry => entry.check);
}

// What keeps the plan from being shorter: the longest check, and the resource
// most of the time queues for. Declaring needs alone took a real contract from
// 21 to 20 minutes; splitting its longest check is what would take it to 9.
function bottlenecks(rows) {
  const longest = [...rows].sort((a, b) => (b.duration_ms || 0) - (a.duration_ms || 0))[0];
  const queues = new Map();
  for (const row of rows) for (const name of row.uses) queues.set(name, [...(queues.get(name) || []), row]);
  const busiest = [...queues].filter(([, users]) => users.length > 1)
    .map(([name, users]) => ({ name, checks: users.map(row => row.id), duration_ms: users.reduce((sum, row) => sum + (row.duration_ms || 0), 0) }))
    .sort((a, b) => b.duration_ms - a.duration_ms)[0];
  return { longest: longest ? { id: longest.id, duration_ms: longest.duration_ms || 0 } : null, busiest: busiest || null };
}

/**
 * The same run on a clock of its own: when each check would start, and how long
 * the whole would take, from the durations measured before.
 */
async function planSchedule({ criteria, durationOf, jobs = defaultJobs() }) {
  let clock = 0;
  const open = [];
  const rows = [];
  const runOne = criterion => new Promise(resolve => {
    const duration = durationOf(criterion);
    rows.push({ id: criterion.id, starts_ms: clock, duration_ms: duration, after: criterion.after || [], uses: criterion.uses || [], in_order: !statesNeeds(criterion) });
    open.push({ at: clock + (duration || 0), finish: () => resolve({ id: criterion.id, ok: true }) });
  });
  const waitNext = running => {
    open.sort((a, b) => a.at - b.at);
    const next = open.shift();
    clock = next.at;
    next.finish();
    return Promise.race(running);
  };
  await runScheduled({ criteria, runOne, jobs, waitNext });
  return {
    jobs, checks: rows, wall_ms: clock,
    serial_ms: rows.reduce((sum, row) => sum + (row.duration_ms || 0), 0),
    unmeasured: rows.filter(row => row.duration_ms === null).map(row => row.id),
    ...bottlenecks(rows)
  };
}

module.exports = { defaultJobs, statesNeeds, runScheduled, planSchedule };
