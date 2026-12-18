'use strict';

/**
 * aioson phase:run [dir] --feature=<slug> [--tool=<harness>] [--from=<n>] [--to=<n>]
 *        [--model=<id>] [--effort=<level>] [--max-rekicks=<n>] [--timeout=<minutes>] [--dry-run] [--json]
 *
 * Runs the phases of implementation-plan-<slug>.md that are still open, in a
 * plain terminal, one new headless session of `--tool` per phase
 * (src/lib/phase-loop.js). Each session starts from the phase kickoff, so it
 * carries the capsule of its phase and not the conversation of the earlier
 * ones; it closes its phase with `phase:next`, which proves the boundary. A
 * session that ends with its phase open is started again with the cause
 * (`--max-rekicks`, 2 by default); a harness that spent its usage window is
 * waited for, and one that runs past `--timeout` (180 minutes by default, 0
 * for no limit) is ended and counts as a session that left its phase open. The
 * loop stops at the QA handoff and prints the QA kickoff: the review belongs
 * to another session.
 *
 * `--dry-run` shows the phases and the first prompt and starts nothing.
 */

const { resolveTargetDir } = require('../lib/project-root');
const { buildKickoff, readPlanPhases } = require('../lib/session-kickoff');
const { resolveKickoffTool, featureOption, optionText } = require('./session-kickoff');
const {
  PHASE_LOOP_ENV, DEFAULT_MAX_REKICKS, LOOP_TOOLS, closedPhases, acquireLoopLock, loopAdapter, loopPrompt, runPhaseLoop
} = require('../lib/phase-loop');

const DEFAULT_MODEL = 'configured-default';
const DEFAULT_TIMEOUT_MINUTES = 180;

/** The open phases between `--from` and `--to`, in plan order; `{ error }` for a bound the plan does not have. */
function selectPhases(plan, closed, options) {
  const bound = (flag) => {
    const raw = optionText(options[flag]);
    if (!raw) return null;
    return /^\d+$/.test(raw) && plan.includes(String(Number(raw))) ? String(Number(raw)) : { error: flag };
  };
  const from = bound('from');
  const to = bound('to');
  const wrong = [from, to].find((value) => value && value.error);
  if (wrong) return { error: wrong.error };
  const first = from ? plan.indexOf(from) : 0;
  const last = to ? plan.indexOf(to) : plan.length - 1;
  return { phases: plan.slice(first, last + 1).filter((phase) => !closed.has(phase)) };
}

function rekickLimit(value) {
  const raw = optionText(value);
  return /^\d+$/.test(raw) ? Math.min(Number(raw), 5) : DEFAULT_MAX_REKICKS;
}

// Milliseconds one session may run; 0 is no limit.
function sessionTimeout(value) {
  const raw = optionText(value);
  return (/^\d+$/.test(raw) ? Number(raw) : DEFAULT_TIMEOUT_MINUTES) * 60000;
}

const EVENT_LINES = {
  session: (event) => `▶ phase ${event.phase} — session ${event.session}${event.rekick ? ' (started again)' : ''}`,
  closed: (event) => `✔ phase ${event.phase} closed${event.proof ? ` (proof: ${event.proof})` : ''} → next: ${event.next_stage === 'qa' ? 'QA' : `phase ${event.next_phase}`}`,
  rekick: (event) => `✖ phase ${event.phase} is still open: ${event.cause} Starting it again (${event.rekick} of ${event.of}).`,
  usage_limit: (event) => `… phase ${event.phase}: ${event.message}`
};

/** The session of one phase: the harness, unattended, in the project folder, its output on this terminal. */
function sessionStarter({ adapter, targetDir, feature, model, effort, timeout, signal, quiet }) {
  const write = (stream) => (quiet ? undefined : (data) => stream.write(data));
  return ({ prompt_text }) => adapter.execute({
    mode: 'external', model, reasoning_effort: effort || undefined, cwd: targetDir, prompt_text, sandbox_mode: 'workspace-write',
    feature, signal, abortReason: 'aborted', ...(timeout ? { timeout } : {}), onStdout: write(process.stdout), onStderr: write(process.stderr)
  });
}

/** `signal` aborts on the first Ctrl+C; `dispose` gives the key back. */
function stopOnInterrupt() {
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once('SIGINT', onSignal);
  return { signal: controller.signal, dispose: () => process.removeListener('SIGINT', onSignal) };
}

async function resolveRun(targetDir, options, refuse) {
  const named = featureOption(options, refuse);
  if (named.refused) return named;
  const { feature } = named;
  const plan = await readPlanPhases(targetDir, feature);
  if (!plan || !plan.ids.length) return { refused: refuse('plan_not_found', `No implementation plan with phases for ${feature}.`) };
  if (plan.unparsed.length) {
    return { refused: refuse('plan_heading_unparsed', `implementation-plan-${feature}.md has phase headings no phase tool reads: ${plan.unparsed.map((item) => `"${item.heading}"`).join(', ')}. Write each as "## Phase <n> — title" and run this again.`) };
  }
  const resolved = await resolveKickoffTool(targetDir, options.tool);
  if (resolved.error) return { refused: refuse('unknown_tool', `Unknown harness: ${resolved.error}. The loop starts: ${LOOP_TOOLS.join(', ')}.`) };
  const adapter = loopAdapter(resolved.tool);
  if (!adapter) return { refused: refuse('no_headless_adapter', `${resolved.tool} cannot be started by the loop: no headless adapter is registered for it. The loop starts: ${LOOP_TOOLS.join(', ')}.`) };
  const closed = await closedPhases(targetDir, feature);
  const selected = selectPhases(plan.ids, closed, options);
  if (selected.error) return { refused: refuse(`invalid_${selected.error}`, `--${selected.error}=<n> must be a phase of the plan. Phases: ${plan.ids.join(', ')}.`) };
  return { feature, plan: plan.ids, tool: resolved.tool, adapter, phases: selected.phases, open: plan.ids.filter((phase) => !closed.has(phase)) };
}

function finalLines(result) {
  if (result.status === 'completed' && result.next_stage === 'qa') return [`DEV phases complete. Start QA in a new session: ${result.kickoff}`];
  if (result.status === 'completed') return ['The selected phases are closed.'];
  if (result.status === 'aborted') return [`Stopped at phase ${result.stopped_at}. Run the same command to continue from it.`];
  return [`Phase ${result.stopped_at} did not close: ${result.reason}`, 'Fix the cause and run the same command: it continues from this phase.'];
}

/** The answers that start no session: nothing left to run, or `--dry-run`. Null when the loop runs. */
function withoutSessions({ run, dryRun, base, kickoffFor, qaKickoff, say }) {
  const { feature, phases, tool, open } = run;
  if (!phases.length) {
    // Phases left outside `--from`/`--to` are still DEV's: only a plan with nothing open goes to QA.
    const kickoff = open.length ? null : qaKickoff;
    say(`phase:run — ${feature}: ${kickoff ? `every phase is closed. Start QA in a new session: ${kickoff}` : `no open phase in the selection; still open: ${open.join(', ')}.`}`);
    return { ok: true, status: 'nothing_to_run', ...base, phases: [], kickoff };
  }
  if (!dryRun) return null;
  const prompt = loopPrompt({ kickoff: kickoffFor(phases[0]), feature, phase: phases[0], cause: null });
  say(`phase:run — ${feature}: would run phase(s) ${phases.join(', ')} with ${tool}, one new session each.\n\nFirst prompt:\n${prompt}`);
  return { ok: true, status: 'dry_run', ...base, phases: [], prompt };
}

async function runPhaseRun({ args = [], options = {}, logger, loop = {} } = {}) {
  const targetDir = resolveTargetDir(args);
  const say = (line) => { if (!options.json && logger) logger.log(line); };
  const refuse = (reason, message, extra = {}) => {
    if (!options.json && logger) logger.error(message);
    return { ok: false, reason, message, ...extra };
  };
  const run = await resolveRun(targetDir, options, refuse);
  if (run.refused) return run.refused;
  const { feature, plan, tool, phases } = run;
  const adapter = loop.adapter || run.adapter;
  const model = optionText(options.model) || DEFAULT_MODEL;
  const kickoffFor = (phase) => buildKickoff({ targetDir, agent: 'dev', feature, phase, tool, headless: true });
  const qaKickoff = buildKickoff({ targetDir, agent: 'qa', feature, tool });
  const base = { feature, tool, model, plan: plan.map(Number), selected: phases.map(Number) };

  const early = withoutSessions({ run, dryRun: Boolean(options['dry-run']), base, kickoffFor, qaKickoff, say });
  if (early) return early;

  const lock = await acquireLoopLock(targetDir, feature);
  if (!lock.ok) return refuse('loop_already_running', `Another phase:run (pid ${lock.pid}) is running ${feature}: two loops would write the same phase. If that process is not a phase:run, delete ${lock.path}.`, { pid: lock.pid });
  const interrupt = stopOnInterrupt();
  const before = process.env[PHASE_LOOP_ENV];
  process.env[PHASE_LOOP_ENV] = '1';
  say(`phase:run — ${feature}: phase(s) ${phases.join(', ')} with ${tool}, one new session each. Ctrl+C ends the running session and the loop; the same command continues from the open phase.`);
  try {
    const outcome = await runPhaseLoop({
      targetDir, feature, phases, host: { tool, model }, kickoffFor, maxRekicks: rekickLimit(options['max-rekicks']), signal: interrupt.signal,
      startSession: loop.startSession || sessionStarter({ adapter, targetDir, feature, model, effort: optionText(options.effort), timeout: sessionTimeout(options.timeout), signal: interrupt.signal, quiet: Boolean(options.json) }),
      log: (event) => say(EVENT_LINES[event.type](event)),
      ...(loop.settings ? { settings: loop.settings } : {}), sleep: loop.sleep, now: loop.now
    });
    const reachesQa = outcome.status === 'completed' && phases[phases.length - 1] === plan[plan.length - 1];
    const result = { ok: outcome.status === 'completed', ...base, ...outcome, next_stage: reachesQa ? 'qa' : outcome.next_stage, kickoff: reachesQa ? qaKickoff : null };
    for (const line of finalLines(result)) say(line);
    return result;
  } finally {
    if (before === undefined) delete process.env[PHASE_LOOP_ENV];
    else process.env[PHASE_LOOP_ENV] = before;
    interrupt.dispose();
    await lock.release();
  }
}

module.exports = { runPhaseRun };
