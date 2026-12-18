'use strict';

/**
 * aioson phase:run [dir] --feature=<slug> [--tool=<harness>] [--from=<n>] [--to=<n>]
 *        [--model=<id>] [--effort=<level>] [--max-rekicks=<n>] [--timeout=<minutes>]
 *        [--detach | --status | --halt] [--dry-run] [--json]
 *
 * Runs the phases of implementation-plan-<slug>.md that are still open, one
 * new headless session of `--tool` per phase (src/lib/phase-loop.js). Each
 * session starts from the phase kickoff, so it carries the capsule of its
 * phase and not the conversation of the earlier ones; it closes its phase with
 * `phase:next`, which proves the boundary. A session that ends with its phase
 * open is started again with the cause (`--max-rekicks`, 2 by default); a
 * harness that spent its usage window is waited for, and one that runs past
 * `--timeout` (180 minutes by default, 0 for no limit) is ended and counts as
 * a session that left its phase open. The loop stops at the QA handoff and
 * shows the QA kickoff: the review belongs to another session.
 *
 * It is the agent that drives it, not the person:
 *   --detach  starts the loop as its own process, which outlives the
 *             conversation, and returns at once;
 *   --status  where it is, from any conversation, and what to do next;
 *   --halt    asks the running loop to end its session and exit.
 * `--dry-run` shows the phases and the first prompt and starts nothing.
 */

const { resolveTargetDir } = require('../lib/project-root');
const { buildKickoff, readPlanPhases } = require('../lib/session-kickoff');
const { resolveKickoffTool, featureOption, optionText } = require('./session-kickoff');
const { launchDetached } = require('../agent-execution/execution-detach');
const {
  PHASE_LOOP_ENV, DEFAULT_MAX_REKICKS, LOOP_TOOLS, LOOP_BEAT_MS, closedPhases, writeLoopState, clearLoopState, loopStop, loopStatus,
  acquireLoopLock, loopStartCommand, loopAdapter, loopPrompt, runPhaseLoop
} = require('../lib/phase-loop');

const DEFAULT_MODEL = 'configured-default';
const DEFAULT_TIMEOUT_MINUTES = 180;
const STOP_POLL_MS = 2000;
const CONTROL_FLAGS = ['status', 'halt', 'stop'];
// What a detached loop is started with, beyond its feature and harness.
const PASSED_ON = ['from', 'to', 'model', 'effort', 'max-rekicks', 'timeout'];

const statusCommand = (feature) => `aioson phase:run . --feature=${feature} --status`;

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

/**
 * `signal` aborts on the first Ctrl+C, or when another process asks this loop
 * to stop; `dispose` gives both back. The watch holds the process while the
 * loop runs: a session that holds nothing of its own (a client that opens it
 * elsewhere) must not let the loop end before it hears the request.
 */
function stopSignal(targetDir, feature, pollMs = STOP_POLL_MS) {
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once('SIGINT', onSignal);
  const watch = setInterval(() => {
    loopStop.requested(targetDir, feature).then((asked) => { if (asked) controller.abort(); });
  }, pollMs);
  return { signal: controller.signal, dispose: () => { clearInterval(watch); process.removeListener('SIGINT', onSignal); } };
}

/**
 * The loop's own report, written in order and rewritten while it runs: what
 * `--status` reads from another process. `dispose` ends the beat.
 */
function loopReporter(targetDir, feature, facts) {
  let current = { ...facts, status: 'running', session: 0 };
  let writing = writeLoopState(targetDir, feature, current);
  const put = (patch = {}) => {
    current = { ...current, ...patch };
    const snapshot = current;
    writing = writing.then(() => writeLoopState(targetDir, feature, snapshot));
    return writing;
  };
  const beat = setInterval(put, LOOP_BEAT_MS);
  return {
    event: (event) => { if (event.type === 'session') put({ phase: Number(event.phase), session: event.session }); },
    end: (result) => { clearInterval(beat); return put({ status: result.status, reason: result.reason || null, stopped_at: result.stopped_at || null, next_stage: result.next_stage }); },
    dispose: () => clearInterval(beat)
  };
}

async function planOf(targetDir, feature, refuse) {
  const plan = await readPlanPhases(targetDir, feature);
  return plan && plan.ids.length ? { plan } : { refused: refuse('plan_not_found', `No implementation plan with phases for ${feature}.`) };
}

async function resolveRun(targetDir, options, refuse) {
  const named = featureOption(options, refuse);
  if (named.refused) return named;
  const { feature } = named;
  const read = await planOf(targetDir, feature, refuse);
  if (read.refused) return read;
  const { plan } = read;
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

/** The loop in this process: one session after another until the selection is closed or a phase is not. */
async function runAttached({ targetDir, run, options, base, kickoffFor, qaKickoff, say, refuse, loop }) {
  const { feature, plan, tool, phases } = run;
  const lock = await acquireLoopLock(targetDir, feature);
  if (!lock.ok) return refuse('loop_already_running', `Another phase:run (pid ${lock.pid}) is running ${feature}: two loops would write the same phase. If that process is not a phase:run, delete ${lock.path}.`, { pid: lock.pid });
  await loopStop.clear(targetDir, feature);
  say(`phase:run — ${feature}: phase(s) ${phases.join(', ')} with ${tool}, one new session each. Ctrl+C ends the running session and the loop; the same command continues from the open phase.`);
  // Both hold the process until the `finally` below gives them back: nothing may throw in between.
  const stop = stopSignal(targetDir, feature, loop.stopPollMs);
  const report = loopReporter(targetDir, feature, { pid: process.pid, tool, model: base.model, selected: base.selected, started_at: new Date().toISOString(), phase: Number(phases[0]) });
  const before = process.env[PHASE_LOOP_ENV];
  process.env[PHASE_LOOP_ENV] = '1';
  try {
    const outcome = await runPhaseLoop({
      targetDir, feature, phases, host: { tool, model: base.model }, kickoffFor, maxRekicks: rekickLimit(options['max-rekicks']), signal: stop.signal,
      startSession: loop.startSession || sessionStarter({ adapter: loop.adapter || run.adapter, targetDir, feature, model: base.model, effort: optionText(options.effort), timeout: sessionTimeout(options.timeout), signal: stop.signal, quiet: Boolean(options.json) }),
      log: (event) => { report.event(event); say(EVENT_LINES[event.type](event)); },
      ...(loop.settings ? { settings: loop.settings } : {}), sleep: loop.sleep, now: loop.now
    });
    const reachesQa = outcome.status === 'completed' && phases[phases.length - 1] === plan[plan.length - 1];
    const result = { ok: outcome.status === 'completed', ...base, ...outcome, next_stage: reachesQa ? 'qa' : outcome.next_stage, kickoff: reachesQa ? qaKickoff : null };
    await report.end(result);
    for (const line of finalLines(result)) say(line);
    return result;
  } finally {
    if (before === undefined) delete process.env[PHASE_LOOP_ENV];
    else process.env[PHASE_LOOP_ENV] = before;
    stop.dispose();
    report.dispose();
    await loopStop.clear(targetDir, feature);
    await lock.release();
  }
}

/** `--detach`: the loop as its own process, so it outlives the conversation that started it. */
async function detachLoop({ targetDir, run, options, base, say, refuse, launch = launchDetached }) {
  const { feature, tool, phases } = run;
  const standing = await loopStatus(targetDir, feature, run.plan);
  if (standing.state === 'running') {
    return refuse('loop_already_running', `A phase loop (pid ${standing.pid}) is already running ${feature}, at phase ${standing.phase}. See it with: ${statusCommand(feature)}`, { pid: standing.pid });
  }
  const args = ['phase:run', targetDir, `--feature=${feature}`, `--tool=${tool}`];
  for (const flag of PASSED_ON) if (optionText(options[flag])) args.push(`--${flag}=${optionText(options[flag])}`);
  // The report of the earlier loop goes first: the new one writes its own, and this start only fills the gap until it does.
  await clearLoopState(targetDir, feature);
  let launched;
  try {
    launched = await launch({ projectDir: targetDir, relative: `.aioson/runtime/phase-loop/${feature}.run`, args });
  } catch (error) {
    return refuse('detach_failed', `The loop could not be started as its own process (${error.message}).`);
  }
  await writeLoopState(targetDir, feature, { pid: launched.pid, tool, model: base.model, selected: base.selected, started_at: new Date().toISOString(), status: 'running', phase: Number(phases[0]), session: 0 }, { onlyIfAbsent: true });
  const log = `${launched.log}/stdout.log`;
  say(`phase:run — ${feature}: started as its own process (pid ${launched.pid}) for phase(s) ${phases.join(', ')} with ${tool}, one new unattended session each. It outlives this conversation. Where it is: ${statusCommand(feature)} · log: ${log}`);
  return { ok: true, status: 'started', ...base, phases: [], pid: launched.pid, log, status_command: statusCommand(feature) };
}

// What a conversation does about a loop in each state. QA wins whenever nothing is open and nothing runs.
const NEXT_STEP = {
  running: (loop) => `phase ${loop.phase} is being implemented by ${loop.tool} (session ${loop.session || 1}, pid ${loop.pid}); closed so far: ${loop.closed.join(', ') || 'none'}. Do not implement this feature in this conversation while it runs.`,
  completed: (loop, next) => `the selected phases are closed; still open: ${loop.open.join(', ')}. Run them: ${next.start}`,
  stopped: (loop, next) => `phase ${loop.stopped_at} did not close: ${loop.reason} Fix the cause, then start it again: ${next.start}`,
  aborted: (loop, next) => `the loop was stopped at phase ${loop.stopped_at}. Continue from it: ${next.start}`,
  died: (loop, next) => `the loop process is gone (it was at phase ${loop.phase}); nothing is running. Continue from the first open phase: ${next.start}`,
  never_started: (loop, next) => `no loop ran yet; open phases: ${loop.open.join(', ')}. Start it: ${next.start}`
};

function nextStep(standing, next) {
  if (standing.state !== 'running' && !standing.open.length) return `every phase is closed. Start QA in a new session: ${next.qaKickoff}`;
  return NEXT_STEP[standing.state](standing, next);
}

async function askToStop({ targetDir, feature, standing, say }) {
  if (standing.state !== 'running') {
    say(`phase:run — ${feature}: no loop is running; nothing to stop.`);
    return { ok: true, feature, stop_requested: false, state: standing.state };
  }
  await loopStop.request(targetDir, feature);
  say(`phase:run — ${feature}: asked the loop (pid ${standing.pid}${standing.phase ? `, at phase ${standing.phase}` : ''}) to stop. It ends its running session within a few seconds and exits; what is on disk stays, and the open phase continues when the loop is started again.`);
  return { ok: true, feature, stop_requested: true, pid: standing.pid, phase: standing.phase };
}

/** `--status` and `--halt`: the loop of a feature seen from another process. */
async function controlLoop({ targetDir, options, say, refuse, stop }) {
  const named = featureOption(options, refuse);
  if (named.refused) return named.refused;
  const { feature } = named;
  const read = await planOf(targetDir, feature, refuse);
  if (read.refused) return read.refused;
  const standing = await loopStatus(targetDir, feature, read.plan.ids);
  if (stop) return askToStop({ targetDir, feature, standing, say });
  const tool = standing.tool || (await resolveKickoffTool(targetDir, options.tool)).tool || 'claude';
  const next = nextStep(standing, { start: loopStartCommand(feature, tool), qaKickoff: buildKickoff({ targetDir, agent: 'qa', feature, tool }) });
  say(`phase:run — ${feature}: ${next}`);
  return { ok: true, feature, ...standing, next };
}

async function runPhaseRun({ args = [], options = {}, logger, loop = {} } = {}) {
  // Either flag, wherever it was written, only reads or stops: it never starts a loop.
  // `--stop` is read as `--halt`: a slip in the word must not start one either. Unlike
  // those two it takes a value, so `--stop <dir>` holds the folder: put it back.
  const control = CONTROL_FLAGS.find((flag) => options[flag]);
  const targetDir = resolveTargetDir(control && !args.length && typeof options[control] === 'string' ? [options[control]] : args);
  const say = (line) => { if (!options.json && logger) logger.log(line); };
  const refuse = (reason, message, extra = {}) => {
    if (!options.json && logger) logger.error(message);
    return { ok: false, reason, message, ...extra };
  };
  if (control) return controlLoop({ targetDir, options, say, refuse, stop: control !== 'status' });

  const run = await resolveRun(targetDir, options, refuse);
  if (run.refused) return run.refused;
  const { feature, plan, tool, phases } = run;
  const kickoffFor = (phase) => buildKickoff({ targetDir, agent: 'dev', feature, phase, tool, headless: true });
  const qaKickoff = buildKickoff({ targetDir, agent: 'qa', feature, tool });
  const base = { feature, tool, model: optionText(options.model) || DEFAULT_MODEL, plan: plan.map(Number), selected: phases.map(Number) };
  const early = withoutSessions({ run, dryRun: Boolean(options['dry-run']), base, kickoffFor, qaKickoff, say });
  if (early) return early;
  const context = { targetDir, run, options, base, say, refuse };
  return options.detach === true ? detachLoop({ ...context, launch: loop.launch }) : runAttached({ ...context, kickoffFor, qaKickoff, loop });
}

module.exports = { runPhaseRun };
