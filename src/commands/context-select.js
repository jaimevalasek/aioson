'use strict';

const path = require('node:path');
const { selectContext } = require('../context-selector');
const { resolveTargetDir } = require('../lib/project-root');

// `--no-persist` (or `--dry-run`, its alias as in squad:eval): a measuring
// call — an eval, a benchmark, a person checking what an agent would get —
// reads the project and leaves it as it found it: no telemetry row, no
// activation recorded on a live session.
function persists(options = {}) {
  return !(options['no-persist'] || options.noPersist || options['dry-run'] || options.dryRun);
}

// One execution_events row per context call (context:brief and context:select
// share it), best-effort and silent, only when the runtime store already
// exists; it never blocks or fails the call. It carries the chat it ran in
// (lib/active-agent.js): the read guard answers an artifact's owner per chat.
// `describe()` returns `{ agentName, message, payload }` and runs inside the
// guard, so a failure building it is swallowed like any other telemetry error.
async function recordContextEvent(targetDir, options, kind, describe) {
  if (!persists(options)) return;
  let handle = null;
  try {
    const { openRuntimeDb, appendContextBriefEvent, appendContextSelectEvent } = require('../runtime-store');
    handle = await openRuntimeDb(targetDir, { mustExist: true });
    if (!handle || !handle.db) return;
    const { activationStamp } = require('../lib/active-agent');
    const activation = activationStamp(options.agent || options.a);
    const event = describe();
    const append = kind === 'select' ? appendContextSelectEvent : appendContextBriefEvent;
    append(handle.db, { ...event, payload: { ...event.payload, ...(activation ? { activation } : {}) } });
  } catch { /* telemetry is advisory */ } finally {
    if (handle && handle.db) { try { handle.db.close(); } catch { /* closed */ } }
  }
}

// The agent's selection call is its activation trace; a selection without
// --agent (recorded as dev) proves nothing.
async function recordSelectEvent(targetDir, result, options = {}) {
  await recordContextEvent(targetDir, options, 'select', () => ({
    agentName: result.agent,
    message: `selection_built:${result.mode}`,
    payload: { mode: result.mode, selected: (result.selected || []).length }
  }));
}

// An agent consults the brief (or this selection, the kernels' fallback
// channel) before acting, from any harness — so a call with an explicit
// `--agent` inside a live session says who took it over. The default agent
// (`dev` when the flag is absent) proves nothing.
async function recordActivation(targetDir, options) {
  const agent = options.agent || options.a;
  if (!agent || String(agent).trim() === 'auto' || !persists(options)) return;
  const { recordAgentActivation } = require('../lib/agent-activation');
  await recordAgentActivation(targetDir, agent, { via: 'context' });
}

async function withSelectTrace(targetDir, result, options = {}) {
  await recordSelectEvent(targetDir, result, options);
  await recordActivation(targetDir, options);
  return result;
}

async function runContextSelect({ args, options = {}, logger }) {
  const targetDir = resolveTargetDir(args);
  const result = await withSelectTrace(targetDir, await selectContext(targetDir, {
    agent: options.agent || options.a || 'dev',
    mode: options.mode || 'planning',
    task: options.task || options.goal || '',
    paths: options.paths || options.path || '',
    feature: options.feature || options.slug || '',
    semantic: options.semantic,
    noSemantic: options.noSemantic || options['no-semantic'],
    // `--explain=<path[,path2]>` prints WHY a named candidate was excluded
    // (agent/mode filter, score vs threshold) — the debugging channel
    // context:evals uses for its failure diagnosis.
    explain: typeof options.explain === 'string' ? options.explain : ''
  }), options);
  // @briefing and @refiner start here, not at context:brief: the ideas and
  // questions the hub holds for them reach them through this call.
  const { attachFan, printFan } = require('../lib/observations');
  await attachFan(targetDir, result, options);

  if (options.json) return result;

  logger.log(`Context selection for @${result.agent} (${result.mode})`);
  if (result.task) logger.log(`Task: ${result.task}`);
  if (result.paths.length > 0) logger.log(`Paths: ${result.paths.join(', ')}`);
  logger.log('Boundary: load only the selected files until the task, mode, feature, or touched paths change.');
  if (result.selected.length === 0 && (!result.memory || result.memory.length === 0)) {
    logger.log('No context files selected.');
    printFan(logger, result);
    return result;
  }

  for (const item of result.selected) {
    logger.log(`- ${item.path} [${item.surface}; ${item.load_tier}] ${item.reason}`);
  }

  if (result.memory && result.memory.length > 0) {
    logger.log('Memory matches:');
    for (const item of result.memory) {
      logger.log(`- [${item.target_type}] ${item.target_id} ${item.reason}`);
    }
  }

  if (result.explain && result.explain.length > 0) {
    logger.log('Explain:');
    for (const entry of result.explain) {
      if (entry.status === 'selected') logger.log(`- ${entry.path}: selected (${entry.reason})`);
      else logger.log(`- ${entry.path}: excluded — ${entry.cause}${entry.cause === 'below_threshold' ? ` (${entry.score}/${entry.threshold})` : ''}`);
    }
  }
  printFan(logger, result);

  return result;
}

module.exports = { runContextSelect, recordContextEvent, recordActivation };
