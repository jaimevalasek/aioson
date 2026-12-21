'use strict';

// `harness:check --detach | --status | --halt`: the checks in the background,
// driven by the agent that waits for them, from any conversation.
const { detachRun, haltRun, runStatus } = require('./check-run');
const { standingChecks, planCriteria } = require('./check-evidence');

const minutes = ms => `${Math.max(1, Math.round(ms / 60000))} min`;
const statusCommand = slug => `aioson harness:check . --slug=${slug} --status`;

async function startInBackground({ targetDir, slug, criteria, contract, options }) {
  const standing = standingChecks({ targetDir, slug, criteria, contract });
  if (!standing.comparable) {
    return { ok: false, reason: 'not_comparable', message: `Not started: a run in the background would prove nothing a gate can reuse, because ${standing.why}. Run harness:check in the foreground.` };
  }
  const plan = await planCriteria({ targetDir, slug, criteria, contract, reuse: 'content', jobs: options.jobs });
  if (!plan.checks.length) return { ok: true, started: false, reason: 'nothing_pending', message: 'Every check is already green on this code.' };
  const run = await detachRun({ targetDir, slug, options });
  if (!run.started) return { ok: true, started: false, reason: 'already_running', message: `A run is already under way. Follow it: ${statusCommand(slug)}` };
  const length = plan.unmeasured.length ? '' : ` (about ${minutes(plan.wall_ms)})`;
  return {
    ok: true, started: true, pid: run.pid, log: run.log, checks: plan.checks.map(row => row.id),
    message: `Started ${plan.checks.length} check(s) in the background${length}: ${plan.checks.map(row => row.id).join(', ')}. `
      + `Follow: ${statusCommand(slug)}. Until it ends, do not start the app or touch its test database; reading and reviewing go on.`
  };
}

function describeRun(run) {
  if (run.state === 'none') return 'No run of these checks on record.';
  if (run.starting) return run.waits_for ? `Waiting for the checks of ${run.waits_for}: one run at a time in a project.` : 'Starting.';
  const counts = `${run.finished} of ${run.total ?? '?'} ended${run.red.length ? `, red: ${run.red.join(', ')}` : ''}${run.not_run.length ? `, not run: ${run.not_run.join(', ')}` : ''}`;
  if (run.state === 'running') return `Running for ${minutes(run.elapsed_ms)}: ${counts}${run.left_ms !== undefined ? `, about ${minutes(run.left_ms)} left` : ''}.`;
  if (run.state === 'died') return `The run stopped without ending (${counts}); what ended green stays proven.`;
  return `The last run ${run.state === 'halted' ? 'was halted' : 'ended'} (${counts}).`;
}

function describeStanding(standing) {
  if (!standing.comparable) return `Nothing is kept between runs: ${standing.why}.`;
  const kept = standing.green.length + standing.unaffected.length;
  if (!standing.pending.length) return `All ${kept} check(s) green on this code${standing.unaffected.length ? `, ${standing.unaffected.length} of them because nothing they read changed` : ''}.`;
  return `${kept} green on this code; still to prove: ${standing.pending.map(item => `${item.id} (${item.why})`).join('; ')}.`;
}

/** The run in the background, from whichever flag asked for it. */
async function controlRun({ targetDir, slug, criteria, contract, options, logger }) {
  let result;
  if (options.detach) result = await startInBackground({ targetDir, slug, criteria, contract, options });
  else if (options.halt) {
    const asked = haltRun(targetDir, slug);
    result = { ok: true, halted: asked, message: asked ? 'Asked the run to end; what ended green stays proven.' : 'No run under way.' };
  } else {
    const run = runStatus(targetDir, slug);
    const standing = standingChecks({ targetDir, slug, criteria, contract });
    result = { ok: true, run, standing, message: `${describeRun(run)} ${describeStanding(standing)}` };
  }
  const answer = { slug, ...result };
  if (options.json) logger.log(JSON.stringify(answer, null, 2));
  else (answer.ok ? logger.log : logger.error).call(logger, answer.message);
  return answer;
}

module.exports = { controlRun };
