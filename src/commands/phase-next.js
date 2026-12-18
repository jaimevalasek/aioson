'use strict';

/**
 * aioson phase:next [dir] --feature=<slug> --finished=<n> --note="<text>" [--unproven="<why>"] [--tool=<harness>] [--json]
 *
 * Closes one phase of implementation-plan-<slug>.md, right after @dev's
 * checkpoint (focused verification, rules:check --changed, dev:state:write):
 *
 *  1. refuses without `--note` ("none"/"nenhuma" is a note) and refuses a
 *     `--finished` that is not a phase of the plan;
 *  1b. runs the boundary proof (provePhase below) and refuses a phase that
 *     turned a green check red, unless `--unproven` gives the reason;
 *  2. appends the note to the dossier Agent Trail — the decisions that live
 *     only in the conversation survive the conversation;
 *  3. computes the next phase in plan order (gaps such as 1, 3, 5 allowed), or
 *     next_stage `qa` after the last one;
 *  4. resolves the restart policy: project.context.md `phase_restart`
 *     (auto | suggest | off), else `auto` inside the Play (AIOSON_PLAY=1),
 *     else `suggest`. Inside a session the terminal phase loop started
 *     (`phase:run`, src/lib/phase-loop.js) it is `auto` with source `loop`:
 *     the loop opens the next session, so no event is recorded;
 *  5. with `auto`, records ONE `phase_restart_requested` event on the live
 *     session running this command — resolved as hooks:emit resolves it
 *     (AIOSON_LIVE_SESSION_KEY → that session's running run) — carrying the
 *     kickoff of the next agent for every registered harness. The Play's
 *     runtime watcher reads it and reopens the harness in a new conversation.
 *
 * `auto` means "stop here, the Play takes over". Outside the Play, with no live
 * session to carry the event, or with a note that could not be recorded, nobody
 * would take over, so the effective policy drops to `suggest` and says why
 * (`downgrade_reason`).
 *
 * After the last phase the next step is another agent's stage, and a stage
 * handoff belongs to Autopilot (src/autopilot-signal.js; pass the activation's
 * `--auto` or `--step` when it had one). With Autopilot off no event is
 * recorded and the directive stops DEV here, with the QA kickoff for the person.
 * The JSON `directive` is what the agent does next, per the effective policy.
 *
 * Every phase end also leaves one line in the local phase ledger
 * (appendPhaseRecord): the close, or the refusal of its proof with the failing
 * output. It is how the phase loop knows, without reading a conversation,
 * whether a session closed its phase.
 */

const fs = require('node:fs/promises');
const path = require('node:path');
const { resolveTargetDir } = require('../lib/project-root');
const { validateProjectContextFile } = require('../context');
const { openRuntimeDb, appendRunEvent } = require('../runtime-store');
const { buildKickoffMap } = require('../lib/session-kickoff');
const { listSupportedTools } = require('../lib/tool-capabilities');
const { resolveKickoffTool, resolvePlanPhase, launcherLiveSession, featureOption, optionText } = require('./session-kickoff');
const { resolveAutopilotSignal } = require('../autopilot-signal');
const { resolveChatIdentity } = require('../lib/chat-session');
const { insidePhaseLoop, appendPhaseRecord, loopStartCommand, LOOP_TOOLS } = require('../lib/phase-loop');

const EVENT_TYPE = 'phase_restart_requested';
const PHASE_RESTART_POLICIES = ['auto', 'suggest', 'off'];
// YAML reads a bare `off` or `no` as a boolean in some editors' rewrites.
const POLICY_ALIASES = { false: 'off', no: 'off' };
const NO_NOTE = /^(none|nenhuma|nenhum)$/i;

function flagOn(value) {
  return value === true || value === 'true';
}

function insidePlay(env) {
  const value = String((env && env.AIOSON_PLAY) || '').trim().toLowerCase();
  return Boolean(value) && value !== '0' && value !== 'false';
}

/**
 * `{ policy, source, warning }` — a phase-loop session first, then the project
 * option, then the Play, then the terminal default. An unknown option value is ignored with a warning.
 */
async function resolvePhaseRestartPolicy(targetDir, env = process.env) {
  // The loop opens the next session whatever the project chose for conversations.
  if (insidePhaseLoop(env)) return { policy: 'auto', source: 'loop', warning: null };
  let raw;
  try {
    const context = await validateProjectContextFile(targetDir);
    raw = context && context.data ? context.data.phase_restart : undefined;
  } catch {
    raw = undefined;
  }
  const written = raw === undefined || raw === null ? '' : String(raw).trim().toLowerCase();
  const value = POLICY_ALIASES[written] || written;
  if (PHASE_RESTART_POLICIES.includes(value)) return { policy: value, source: 'project', warning: null };
  const warning = value ? `project.context.md phase_restart: "${raw}" is not auto, suggest or off; ignored.` : null;
  if (insidePlay(env)) return { policy: 'auto', source: 'play', warning };
  return { policy: 'suggest', source: 'default', warning };
}

/** Appends the phase note to the dossier Agent Trail (bootstrapping the dossier from the PRD when missing). */
async function recordNote(targetDir, feature, content) {
  try {
    const { runDossierAddFinding } = require('./dossier');
    const result = await runDossierAddFinding({
      args: [targetDir],
      options: { slug: feature, agent: 'dev', section: 'Agent Trail', content, json: true }
    });
    return result && result.ok
      ? { recorded: true, added: Boolean(result.added), bootstrapped: Boolean(result.bootstrapped) }
      : { recorded: false, reason: (result && result.reason) || 'dossier_write_failed' };
  } catch (error) {
    return { recorded: false, reason: 'dossier_write_failed', error: error.message };
  }
}

const PAYLOAD_FIELD = (field) => `CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.${field}') END`;
const PRIOR_EVENT_SQL = `
  SELECT id FROM execution_events
  WHERE run_key = ? AND event_type = ? AND ${PAYLOAD_FIELD('feature')} = ? AND ${PAYLOAD_FIELD('finished')} = ?
  ORDER BY id DESC LIMIT 1
`;

/**
 * Writes the restart request on the live session's running run — agent_events
 * and execution_events (the latter carries session_key) through appendRunEvent
 * — once per run, feature and finished phase: a retried phase:next never asks
 * the Play for a second restart.
 */
async function recordRestartEvent(targetDir, live, payload, message) {
  const opened = await openRuntimeDb(targetDir, { mustExist: true });
  if (!opened) return { recorded: false, reason: 'no_runtime' };
  const binding = { run_key: live.runKey, session_key: live.sessionKey };
  try {
    const prior = opened.db.prepare(PRIOR_EVENT_SQL).get(live.runKey, EVENT_TYPE, payload.feature, payload.finished);
    if (prior) return { recorded: false, reason: 'already_recorded', id: prior.id, ...binding };
    appendRunEvent(opened.db, { runKey: live.runKey, eventType: EVENT_TYPE, phase: 'live', status: 'running', message, payload });
    const row = opened.db.prepare('SELECT id FROM execution_events WHERE run_key = ? AND event_type = ? ORDER BY id DESC LIMIT 1').get(live.runKey, EVENT_TYPE);
    return { recorded: true, id: row ? row.id : null, ...binding };
  } finally {
    opened.db.close();
  }
}

/** events.ndjson of the launched session, append-only (state.json belongs to live:*). */
async function appendLiveRecord(live, record) {
  if (!live || !live.sessionDir) return;
  await fs.appendFile(path.join(live.sessionDir, 'events.ndjson'), `${JSON.stringify(record)}\n`, 'utf8').catch(() => {});
}

function nextTarget(nextId) {
  return nextId ? `phase ${nextId}` : 'QA';
}

// Inside a session of the terminal phase loop: the loop opens the next one and ends at the QA handoff.
function loopDirective(finished, nextId) {
  if (!nextId) return `Phase ${finished} was the last one and the phase loop ends at the QA handoff: do not start QA in this conversation. Say DEV is complete and end your reply; the loop shows how to start QA.`;
  return `Phase ${finished} is done; the phase loop continues with ${nextTarget(nextId)} in a new session. End your reply now with that one sentence and do no further work in this conversation.`;
}

/**
 * The command with which the agent starts the remaining phases in sessions of
 * their own, for the harness this conversation runs in (its chat id, else the
 * kickoff's). Empty after the last phase, when the loop cannot start that
 * harness, inside the Play (the restart is the Play's), or in a session an
 * engine started (a worker never opens a loop).
 */
function loopCommand(feature, nextId, tool, env) {
  if (!nextId || insidePlay(env) || String((env && env.AIOSON_LIVE_SESSION) || '').trim() === 'none') return '';
  const chat = resolveChatIdentity(env);
  const harness = chat && chat.hosts.length === 1 ? chat.hosts[0] : tool;
  return LOOP_TOOLS.includes(harness) ? loopStartCommand(feature, harness) : '';
}

// `suggest`: the conversation goes on; the loop is an offer the agent carries out, never a command the person types.
function suggestDirective(target, kickoff, loopHint) {
  if (!loopHint) return `Continue with ${target} in this conversation. Quote this once so the person can restart it in a new session instead: ${kickoff}`;
  return `Continue with ${target} in this conversation. Offer the person once to run each remaining phase in a new session of its own instead, outside this conversation and unattended (those sessions do not stop to ask for permissions): on a yes, run \`${loopHint}\` yourself, tell them it is running, and do no further work on this feature here. For the next phase only, they can paste this in a new session: ${kickoff}`;
}

function buildDirective({ policy, finished, nextId, kickoff, handoffStops, repeated, loop, loopHint = '', startsLoop = false }) {
  if (loop) return loopDirective(finished, nextId);
  if (startsLoop) {
    return `Phase ${finished} is done and this project restarts every phase in a new session. Run \`${loopHint}\` now: it runs each remaining phase in a session of its own, outside this conversation and unattended. Then tell the person in one sentence that it is running, and end your reply; do no further work on this feature in this conversation.`;
  }
  const target = nextTarget(nextId);
  if (handoffStops) {
    return `Phase ${finished} was the last one and Autopilot is off for this feature, so the handoff to QA is the person's: do not start QA in this conversation. Say DEV is complete and quote this once so they can start QA: ${kickoff}`;
  }
  if (policy === 'auto' && repeated) {
    return `Phase ${finished} was already closed in this run and the Play serves that request once. If this is a retry within the same reply, end your reply now: the Play continues with ${target}. If the conversation already went on after that request, continue with ${target} here.`;
  }
  if (policy === 'auto') {
    return `Phase ${finished} is done; the Play continues with ${target}. End your reply now with that one sentence and do no further work in this conversation.`;
  }
  if (policy === 'suggest') return suggestDirective(target, kickoff, loopHint);
  return `Continue with ${target} in this conversation.`;
}

/** The auto policy with what it needs to be honored: an event the Play will read, or a loop the agent starts. */
async function honorAuto({ targetDir, live, note, payload, message, env, loopStart }) {
  if (!note.recorded && note.text !== 'none') return { downgrade: 'note_not_recorded', event: null };
  // Only the Play reads the event: a terminal's live session would stop and wait for nobody.
  // There the agent starts the phase loop, when the loop can start its harness.
  if (!insidePlay(env)) return loopStart ? { downgrade: null, event: null, startsLoop: true } : { downgrade: 'not_in_play', event: null };
  if (!live) return { downgrade: 'no_live_session', event: { recorded: false, reason: 'no_live_session' } };
  const event = await recordRestartEvent(targetDir, live, payload, message)
    .catch((error) => ({ recorded: false, reason: 'event_write_failed', error: error.message }));
  if (event.recorded || event.reason === 'already_recorded') return { downgrade: null, event };
  return { downgrade: event.reason || 'event_not_recorded', event };
}

/**
 * The effective policy of this phase end: the project's, the Play's or the
 * default one, dropped to `suggest` when `auto` has nobody to take over (in
 * the Play it is the Play, elsewhere the phase loop the agent starts), and
 * the Autopilot verdict when the next step is QA.
 */
async function decide({ targetDir, options, env, live, note, payload, loopStart }) {
  const { feature, finished, next_phase: nextPhase, next_stage: nextStage } = payload;
  const resolved = await resolvePhaseRestartPolicy(targetDir, env);
  // The loop reads the ledger, not an event, and stops at the QA handoff by itself.
  if (resolved.source === 'loop') return { resolved, policy: 'auto', event: null, downgrade: null, autopilot: null, handoffStops: false };
  // DEV → QA is a stage handoff, so Autopilot decides it; a phase inside DEV never asks.
  const autopilot = nextStage === 'qa'
    ? await resolveAutopilotSignal(targetDir, { slug: feature, auto: flagOn(options.auto), step: flagOn(options.step) })
    : null;
  const handoffStops = Boolean(autopilot && !autopilot.enabled);

  if (resolved.policy !== 'auto') return { resolved, policy: resolved.policy, event: null, downgrade: null, autopilot, handoffStops };
  if (handoffStops) return { resolved, policy: 'suggest', event: null, downgrade: 'autopilot_off', autopilot, handoffStops };

  const message = `Phase ${finished} of ${feature} done; next: ${nextTarget(nextPhase)}`;
  const { downgrade, event, startsLoop = false } = await honorAuto({ targetDir, live, note, payload, message, env, loopStart });
  if (event && event.recorded) await appendLiveRecord(live, { ts: new Date().toISOString(), type: EVENT_TYPE, message, feature, finished, next_phase: nextPhase, next_stage: nextStage });
  return { resolved, policy: downgrade ? 'suggest' : 'auto', event, downgrade, autopilot, handoffStops, startsLoop };
}

function logResult(logger, result) {
  const source = result.downgrade_reason ? `${result.policy_source}; auto dropped: ${result.downgrade_reason}` : result.policy_source;
  logger.log(`Phase ${result.finished} closed → next: ${nextTarget(result.next_phase)} · policy: ${result.policy} (${source})`);
  logger.log(result.note.recorded ? 'Note recorded in the dossier Agent Trail.' : `Note NOT recorded (${result.note.reason}).`);
  if (!['not_run', 'off'].includes(result.proof.status)) logger.log(proofLine(result.proof));
  if (result.event && result.event.recorded) logger.log(`Event ${EVENT_TYPE} #${result.event.id} on live session ${result.event.session_key}.`);
  for (const warning of result.warnings) logger.error(warning);
  logger.log(result.directive);
}

async function runPhaseNext({ args = [], options = {}, logger, env = process.env } = {}) {
  const targetDir = resolveTargetDir(args);
  const refuse = (reason, message, extra = {}) => {
    if (!options.json && logger) logger.error(message);
    return { ok: false, reason, ...extra };
  };

  const inputs = readPhaseNextInputs(options, refuse);
  if (inputs.refused) return inputs.refused;
  const { feature, noteInput } = inputs;

  const checked = await resolvePlanPhase(targetDir, feature, options.finished, refuse, 'finished');
  if (checked.refused) return checked.refused;
  const finished = checked.id;
  const nextId = checked.phases[checked.phases.indexOf(finished) + 1] || null;
  const nextStage = nextId ? 'dev' : 'qa';

  const live = await launcherLiveSession(targetDir);
  const tool = await resolveKickoffTool(targetDir, options.tool, live, env);
  if (tool.error) {
    return refuse('unknown_tool', `Unknown harness: ${tool.error}. Known: ${listSupportedTools().join(', ')}.`, { tools: listSupportedTools() });
  }

  // Before anything is recorded: a phase that broke a green check is not closed.
  const proved = await provePhase(targetDir, options, env);
  if (proved.refused) {
    await appendPhaseRecord(targetDir, feature, { phase: Number(finished), ok: false, reason: 'phase_checks_failed', block: proved.proof.block });
    return refuse('phase_checks_failed', proved.proof.block, { proof: proofSummary(proved.proof), block: proved.proof.block });
  }

  const retained = await retainChecks(targetDir, feature, options, finished);
  if (retained.refused) return refuse('external_checks_invalid', retained.refused, { error: retained.refused });

  // One Agent Trail entry, one line: a line break in the note would open headings and entries of its own.
  const noteText = noteWithAcceptedRed(NO_NOTE.test(noteInput) ? 'none' : oneLine(noteInput), proved.acceptedNote);
  const note = { text: noteText, ...(await recordNote(targetDir, feature, `Phase ${finished} closed; next: ${nextTarget(nextId)}. Decisions not on disk: ${noteText}`)) };

  const kickoffs = buildKickoffMap({ targetDir, agent: nextStage, feature, phase: nextId });
  const payload = {
    feature,
    finished: Number(finished),
    next_phase: nextId ? Number(nextId) : null,
    next_stage: nextStage,
    kickoff: kickoffs
  };

  const loopStart = loopCommand(feature, nextId, tool.tool, env);
  const decided = await decide({ targetDir, options, env, live, note, payload, loopStart });

  const result = phaseNextResult({ feature, payload, finished, nextId, tool, kickoffs, note, loopStart, ...decided });
  addProofAndChecks(result, proved.proof, retained, feature);
  await appendPhaseRecord(targetDir, feature, { phase: payload.finished, ok: true, next_phase: payload.next_phase, next_stage: nextStage, proof: result.proof.status });
  if (!options.json && logger) logResult(logger, result);
  return result;
}

// What the proof left open and what final QA will test, on the result the agent reads.
function addProofAndChecks(result, proof, { checks, warning, replaced = [] }, feature) {
  result.proof = proofSummary(proof);
  for (const unproven of result.proof.unproven) result.warnings.push(`Phase proof: ${unproven}. The end of DEV decides.`);
  if (warning) result.warnings.push(warning);
  if (replaced.length) result.warnings.push(replacedNotice(replaced));
  if (!checks.length) return;
  result.external_checks = checks;
  result.warnings.push(`${checks.length} external check(s) retained for final QA. Continue independent work. See aioson feature:closure . --feature=${feature} --checks`);
}

function oneLine(text) {
  return text.replace(/\s*[\r\n]+\s*/g, ' ');
}

// The accepted red travels with the phase note: the next phase's capsule reads it.
function noteWithAcceptedRed(noteText, acceptedNote) {
  if (!acceptedNote) return noteText;
  return noteText === 'none' ? acceptedNote : `${noteText} ${acceptedNote}`;
}

/**
 * The mechanical proof of this boundary (runPhaseProof in src/workflow-gates.js):
 * the DEV checks whose last measure fits the budget, run by the engine. A check
 * that was green and is red now refuses the phase end; `--unproven="<why>"`
 * accepts that red once, with its reason in the note. Whatever the proof cannot
 * attribute to the phase is reported and never refuses, and neither does a
 * proof that could not run at all.
 */
async function provePhase(targetDir, options, env) {
  const { runPhaseProof, waivePhaseProof } = require('../workflow-gates');
  let proof;
  try {
    proof = await runPhaseProof(targetDir, { env });
  } catch (error) {
    return { proof: { status: 'unproven', checks: [], deferred: [], unproven: [`the proof could not run (${error.message})`] } };
  }
  if (proof.status !== 'fail') return { proof };
  const reason = oneLine(optionText(options.unproven));
  if (!reason) return { proof, refused: true };
  const accepted = await waivePhaseProof(targetDir).catch(() => proof.broken);
  return {
    proof: { ...proof, status: 'accepted', accepted, accepted_reason: reason },
    acceptedNote: `Red accepted at this boundary (${proof.broken.join(', ')}): ${reason}`
  };
}

// What the agent reads of the proof; the block text goes only with a refusal.
function proofSummary(proof) {
  const { block, ...summary } = proof;
  return { ...summary, checks: proof.checks || [], deferred: proof.deferred || [], unproven: proof.unproven || [] };
}

function proofLine(proof) {
  const ran = proof.checks.map(check => `${check.id} ${check.cached ? 'already green on this tree' : check.status}`);
  const waiting = proof.deferred.map(check => `${check.id} waits for the end of DEV (${check.reason})`);
  return `Proof: ${proof.status}${ran.length || waiting.length ? ` — ${[...ran, ...waiting].join('; ')}` : ''}`;
}

/**
 * Records `--defer` (an entry that cannot be recorded refuses the phase end,
 * so the person knows it is not kept), then lists what final QA will review.
 * A queue that cannot be read (a truncated run ledger) only warns: the phase
 * work is done and final QA reports the same reading as a blocker.
 */
async function retainChecks(targetDir, feature, options, finished) {
  let replaced = [];
  if (options.defer !== undefined) {
    try {
      ({ replaced } = await require('../lib/qa-handoff').deferChecks(targetDir, feature, options.defer, Number(finished)));
    } catch (error) { return { refused: error.message }; }
  }
  try {
    return { replaced, checks: await require('../lib/external-checks').externalChecks(targetDir, feature) };
  } catch (error) {
    return { replaced, checks: [], warning: `External checks could not be listed (${error.message}); final QA must account for them before approval. Check with aioson feature:closure . --feature=${feature} --checks` };
  }
}

// A later send under the same ID changes what final QA will test: say so.
function replacedNotice(ids) {
  return `External check ${ids.join(', ')}: this send replaced the recorded text (the earlier one is kept in history). Use a new ID when it is another check.`;
}

// The required flags, or the refusal that names the first one missing.
function readPhaseNextInputs(options, refuse) {
  const named = featureOption(options, refuse);
  if (named.refused) return named;
  const noteInput = optionText(options.note);
  if (!noteInput) return { refused: refuse('missing_note', '--note="<decisions that are not on disk>" is required; pass --note=none when there are none.') };
  if (!optionText(options.finished)) return { refused: refuse('missing_finished', '--finished=<n> (the phase that just ended) is required.') };
  return { feature: named.feature, noteInput };
}

function phaseNextResult({ feature, payload, finished, nextId, tool, kickoffs, note, resolved, policy, event, downgrade, autopilot, handoffStops, startsLoop, loopStart }) {
  const kickoff = kickoffs[tool.tool];
  // The loop is the agent's to start: offered under `suggest`, started at once under an explicit `auto`.
  const loopHint = policy === 'suggest' || startsLoop ? loopStart : '';
  return {
    ok: true,
    feature,
    finished: payload.finished,
    next_phase: payload.next_phase,
    next_stage: payload.next_stage,
    policy,
    policy_source: resolved.source,
    ...(downgrade ? { policy_requested: 'auto', downgrade_reason: downgrade } : {}),
    tool: tool.tool,
    kickoff,
    note,
    event,
    ...(autopilot ? { autopilot: { enabled: autopilot.enabled, source: autopilot.source } } : {}),
    ...(loopHint ? { loop_command: loopHint, loop_start: startsLoop ? 'now' : 'on_yes' } : {}),
    directive: buildDirective({ policy, finished, nextId, kickoff, handoffStops, repeated: Boolean(event && event.reason === 'already_recorded'), loop: resolved.source === 'loop', loopHint, startsLoop }),
    warnings: resolved.warning ? [resolved.warning] : []
  };
}

module.exports = {
  EVENT_TYPE,
  runPhaseNext,
  resolvePhaseRestartPolicy
};
