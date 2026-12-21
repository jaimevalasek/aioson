'use strict';

// What a command leaves running when the process that started it is killed.
//
// On Windows the shell dies with its parent and the program it had started goes
// on alone, known only by the PID of a parent that is gone; elsewhere the whole
// group goes on. Either way it keeps the database and the port of the next run.
// A PID is reused, so nothing is ended unless it started when the command did.
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { terminateProcessTree } = require('../sandbox');
const { processStartMs, ticksToMs } = require('./feature-registry-storage');

const START_SLACK_MS = 10 * 1000;
const END_WAIT_MS = 10 * 1000;

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

async function childrenOnWindows(pid) {
  const script = `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${Number(pid)}' | ForEach-Object { "$($_.ProcessId) $($_.CreationDate.ToUniversalTime().Ticks)" }`;
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 30000, windowsHide: true });
  return stdout.split(/\r?\n/).map(line => line.trim().split(' ')).filter(cells => cells.length === 2).map(([child, ticks]) => ({ pid: Number(child), started: ticksToMs(ticks) }));
}

// The processes still running of a command started as `pid` at `at`, by a run
// last seen at `until`.
async function leftBy({ pid, at, until }) {
  if (isAlive(pid)) {
    const started = await processStartMs(pid);
    return started !== null && Math.abs(started - at) < START_SLACK_MS ? [pid] : [];
  }
  // A group keeps its number for as long as anyone is in it.
  if (process.platform !== 'win32') return isAlive(-pid) ? [pid] : [];
  const children = await childrenOnWindows(pid);
  return children.filter(({ started }) => started !== null && started > at - START_SLACK_MS && started < until + START_SLACK_MS).map(child => child.pid);
}

/** Ends what a command of a dead run left running, and waits until it is gone. */
async function endLeftover(command) {
  const left = await leftBy(command).catch(() => []);
  for (const pid of left) terminateProcessTree({ pid });
  const running = pid => isAlive(process.platform === 'win32' ? pid : -pid);
  for (const asked = Date.now(); left.some(running) && Date.now() - asked < END_WAIT_MS;) await delay(100);
  return left;
}

module.exports = { endLeftover };
