'use strict';

// What the contract checks say to whoever waits for them: each one as it ends,
// why one was not run or passed only alone, the plan before running, and when
// running side by side would pay.
const { defaultJobs, statesNeeds } = require('./check-scheduler');
const { isTodoPlaceholder } = require('./contract-schema');

const WORTH_SPLITTING_MS = 5 * 60 * 1000;
const GUIDE = '.aioson/docs/sheldon/harness-contract.md, "Side by side"';

function duration(ms) {
  if (!Number.isFinite(ms)) return 'not measured yet';
  return ms < 60000 ? `${Math.round(ms / 1000)}s` : `${(ms / 60000).toFixed(1)} min`;
}

/** Why a check ended the way it did, beyond its exit code. */
function checkNote(check) {
  if (check.notRun || check.halted) return check.stderr;
  if (check.timedOut) return `ran out of time after ${duration(check.durationMs)}`;
  if (check.missedReads) return `exited ${check.exitCode} though nothing it reads changed since it last passed: its \`reads\` misses something, and is ignored until it changes`;
  if (check.cached) return check.unaffected ? 'kept: nothing it reads changed' : 'already green on this code';
  if (!check.ok) return `exited ${check.exitCode}${check.retriedAlone ? ', again when run alone' : ''}`;
  return check.retriedAlone ? 'passed only when run alone: it depends on how busy the machine is' : '';
}

/** One line per check that ends: a run of forty minutes used to say nothing. */
function progressLine(check, board) {
  const waiting = board.entries.filter(entry => ['waiting', 'retry'].includes(entry.status)).length;
  const note = checkNote(check);
  return `[Contract Checks] ${check.id} ${check.ok ? 'passed' : 'did not pass'} in ${duration(check.durationMs)}${note ? ` — ${note}` : ''} (${board.running.size} running, ${waiting} waiting)`;
}

/** Which checks are about to run again and why, one line per reason. */
function repeatLines(repeats, total) {
  if (repeats.every(item => item.why === 'no green run on file')) return [];
  const reasons = new Map();
  for (const { id, why } of repeats) reasons.set(why, [...(reasons.get(why) || []), id]);
  return [
    `[Contract Checks] ${repeats.length} of ${total} run again; ${total - repeats.length} kept`,
    ...[...reasons].map(([why, ids]) => `  - ${ids.join(', ')}: ${why}`)
  ];
}

function timeSpent(checks) {
  return checks.filter(check => !check.cached).reduce((sum, check) => sum + check.durationMs, 0);
}

/** A long contract where a correction repeats checks that did not depend on it. */
function readsAdvice(slug, criteria, checks) {
  const silent = criteria.filter(criterion => !Array.isArray(criterion.reads) || isTodoPlaceholder(criterion.reads[0])).length;
  const total = timeSpent(checks);
  if (criteria.length < 2 || !silent || total < WORTH_SPLITTING_MS || !criteria.every(statesNeeds)) return null;
  return `${silent} of ${criteria.length} checks do not state what they read, so every correction repeats them (${duration(total)} in all). State \`reads\` in the contract (.aioson/docs/sheldon/harness-contract.md, "Only what changed"), and `
    + `aioson harness:check . --slug=${slug} --changed repeats only the ones a change touches.`;
}

/** Checks that ran one after the other for long enough to be worth declaring. */
function parallelAdvice(slug, criteria, checks) {
  const inOrder = criteria.filter(criterion => !statesNeeds(criterion)).length;
  const total = timeSpent(checks);
  if (inOrder < 2 || total < WORTH_SPLITTING_MS || defaultJobs() < 2) return null;
  return `${inOrder} of ${criteria.length} checks run one after the other (${duration(total)} in all). State in the contract what each one comes \`after\` and what it \`uses\`, and the independent ones run side by side (${GUIDE}). `
    + `Preview without running: aioson harness:check . --slug=${slug} --dry-run`;
}

function planRow(row) {
  const needs = [
    row.in_order ? 'one at a time, in order' : null,
    row.after.length ? `after ${row.after.join(', ')}` : null,
    row.uses.length ? `uses ${row.uses.join(', ')}` : null
  ].filter(Boolean).join('; ');
  return `  ${duration(row.starts_ms).padStart(8)}  ${row.id} (${duration(row.duration_ms)})${needs ? ` — ${needs}` : ''}`;
}

// What to change to make the plan shorter, largest first; nothing when it is
// already short.
function planHints({ wall_ms: wall, longest, busiest }) {
  if (wall < WORTH_SPLITTING_MS) return [];
  const hints = [];
  if (longest.duration_ms > wall / 2) hints.push(`${longest.id} alone takes ${duration(longest.duration_ms)}: split it into parts, each with a database and a port of its own.`);
  if (busiest && busiest.duration_ms > wall / 2) hints.push(`${busiest.checks.join(', ')} queue for ${busiest.name} (${duration(busiest.duration_ms)}): give each its own and drop the shared name.`);
  return hints;
}

function printPlan(logger, slug, plan) {
  for (const line of repeatLines(plan.repeats || [], plan.checks.length + (plan.kept || []).length)) logger.log(line);
  logger.log(`Plan — ${slug}: ${plan.checks.length} checks, up to ${plan.jobs} at a time; nothing was run`);
  for (const row of plan.checks) logger.log(planRow(row));
  logger.log(`  About ${duration(plan.wall_ms)}, against ${duration(plan.serial_ms)} one after the other.${plan.unmeasured.length ? ` Without a measure yet: ${plan.unmeasured.join(', ')}.` : ''}`);
  for (const hint of planHints(plan)) logger.log(`  → ${hint}`);
}

module.exports = { checkNote, progressLine, repeatLines, parallelAdvice, readsAdvice, planHints, printPlan };
