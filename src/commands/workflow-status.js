'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { exists } = require('../utils');
const { validateProjectContextFile } = require('../context');
const { readHandoff, readHandoffProtocol } = require('../session-handoff');
const { runtimeStoreExists, openRuntimeDb, listPipelines } = require('../runtime-store');
const { readAutonomyProtocol, resolveEffectiveMode } = require('../autonomy-policy');
const { readAgentManifest, buildAgentCapabilitySummary } = require('../agent-manifests');
const { validateHandoffContract } = require('../handoff-contract');
const { listGenomes } = require('../genome-files');
const { loadOrCreateState, describeBinding } = require('./workflow-next');
const { withWorkflowLock } = require('../lib/workflow-binding');
const { describeHolder } = require('./feature-current');
const { resolveTargetDir } = require('../lib/project-root');
const { isUsableDesignDocFile } = require('../lib/design-doc-seed');

const STATE_RELATIVE_PATH = '.aioson/context/workflow.state.json';

async function scanSquads(targetDir) {
  const squadsDir = path.join(targetDir, '.aioson/squads');
  if (!(await exists(squadsDir))) return [];

  try {
    const entries = await fs.readdir(squadsDir, { withFileTypes: true });
    const squads = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const manifestPath = path.join(squadsDir, entry.name, 'squad.manifest.json');
      if (!(await exists(manifestPath))) continue;
      const agentsDir = path.join(squadsDir, entry.name, 'agents');
      let agentCount = 0;
      try {
        const agents = await fs.readdir(agentsDir);
        agentCount = agents.filter((file) => file.endsWith('.md')).length;
      } catch {
        agentCount = 0;
      }

      let status = 'invalid';
      try {
        const raw = await fs.readFile(manifestPath, 'utf8');
        const manifest = JSON.parse(raw);
        status = manifest.status || 'active';
      } catch {
        status = 'invalid';
      }

      squads.push({ slug: entry.name, agentCount, status });
    }
    return squads;
  } catch {
    return [];
  }
}

async function scanGenomes(targetDir) {
  try {
    return (await listGenomes(targetDir)).length;
  } catch {
    return 0;
  }
}

async function getPipelineCount(targetDir) {
  const hasDb = await runtimeStoreExists(targetDir);
  if (!hasDb) return { total: 0, active: 0 };
  const handle = await openRuntimeDb(targetDir, { mustExist: true });
  if (!handle) return { total: 0, active: 0 };
  try {
    const pipelines = listPipelines(handle.db);
    const active = pipelines.filter((pipeline) => pipeline.status === 'active').length;
    return { total: pipelines.length, active };
  } finally {
    handle.db.close();
  }
}

function getFocusStage(state) {
  if (!state || typeof state !== 'object') return null;
  return state.current || state.next || null;
}

function getQueuedNextStage(state) {
  if (!state || typeof state !== 'object') return null;
  if (state.detour && state.detour.active) return state.detour.returnTo || null;
  if (state.current && state.next && state.current !== state.next) return state.next;
  return null;
}

async function preferExistingArtifact(targetDir, candidates) {
  for (const candidate of candidates.filter(Boolean)) {
    if (await exists(path.join(targetDir, candidate))) return candidate;
  }
  return candidates.filter(Boolean)[0];
}

async function buildKeyArtifacts(targetDir, state) {
  const featureSlug = state && state.featureSlug ? String(state.featureSlug) : null;
  // The slug-less design-doc.md may be the retired installer seed (the
  // framework's own code layout) — it never stands in for the feature design doc.
  const designDocCandidates = featureSlug
    ? [`.aioson/context/design-doc-${featureSlug}.md`, '.aioson/context/design-doc.md']
    : ['.aioson/context/design-doc.md'];
  let designDocFile = designDocCandidates[0];
  for (const candidate of designDocCandidates) {
    if (await isUsableDesignDocFile(path.join(targetDir, candidate))) {
      designDocFile = candidate;
      break;
    }
  }
  const readinessFile = await preferExistingArtifact(targetDir, featureSlug
    ? [`.aioson/context/readiness-${featureSlug}.md`, '.aioson/context/readiness.md']
    : ['.aioson/context/readiness.md']);
  const artifacts = [
    {
      id: 'project_context',
      label: 'project.context.md',
      file: '.aioson/context/project.context.md'
    },
    {
      id: 'prd',
      label: featureSlug ? `prd-${featureSlug}.md` : 'prd.md',
      file: featureSlug ? `.aioson/context/prd-${featureSlug}.md` : '.aioson/context/prd.md'
    },
    {
      id: 'analysis',
      label: featureSlug ? `requirements-${featureSlug}.md` : 'discovery.md',
      file: featureSlug ? `.aioson/context/requirements-${featureSlug}.md` : '.aioson/context/discovery.md'
    },
    {
      id: 'architecture',
      label: 'architecture.md',
      file: '.aioson/context/architecture.md'
    },
    {
      id: 'design_doc',
      label: path.basename(designDocFile),
      file: designDocFile
    },
    {
      id: 'readiness',
      label: path.basename(readinessFile),
      file: readinessFile
    },
    {
      id: 'ui_spec',
      label: 'ui-spec.md',
      file: '.aioson/context/ui-spec.md'
    },
    {
      id: 'workflow_state',
      label: 'workflow.state.json',
      file: STATE_RELATIVE_PATH
    },
    {
      id: 'last_handoff',
      label: 'last-handoff.json',
      file: '.aioson/context/last-handoff.json'
    },
    {
      id: 'handoff_protocol',
      label: 'handoff-protocol.json',
      file: '.aioson/context/handoff-protocol.json'
    }
  ];

  if (featureSlug) {
    artifacts.splice(3, 0, {
      id: 'spec',
      label: `spec-${featureSlug}.md`,
      file: `.aioson/context/spec-${featureSlug}.md`
    });
  }

  const withPresence = [];
  for (const artifact of artifacts) {
    withPresence.push({
      ...artifact,
      exists: await exists(path.join(targetDir, artifact.file))
    });
  }
  return withPresence;
}

function extractPendingGates(contractCheck) {
  if (!contractCheck || !Array.isArray(contractCheck.missing)) return [];
  const gates = [];
  for (const item of contractCheck.missing) {
    const match = /^gate\s+([A-Z])/i.exec(String(item));
    if (match) gates.push(match[1].toUpperCase());
  }
  return Array.from(new Set(gates));
}

function isGateCPlanBlocker(contractCheck) {
  if (!contractCheck || !Array.isArray(contractCheck.missing)) return false;
  return contractCheck.missing.some((item) => {
    const text = String(item || '').toLowerCase();
    return (
      text.includes('gate c not approved') ||
      text.includes('gate_plan_not_approved') ||
      text.includes('implementation-plan')
    );
  });
}

function workflowBindingFlag(state) {
  return state && state.mode === 'feature' && state.featureSlug
    ? ` --expect-feature=${state.featureSlug}`
    : ' --expect-feature=none';
}

function buildSuggestion({
  contextValid,
  state,
  tool,
  focusStage,
  contractCheck
}) {
  const safeTool = String(tool || 'codex').trim().toLowerCase();
  if (!contextValid) {
    return {
      action: 'initialize_project',
      agent: 'setup',
      command: `aioson workflow:next . --tool=${safeTool}`,
      reason: 'Project context is missing or invalid.'
    };
  }

  if (!state || !Array.isArray(state.sequence)) {
    return {
      action: 'initialize_workflow',
      agent: null,
      command: `aioson workflow:next . --tool=${safeTool}`,
      reason: 'Workflow state is not initialized yet.'
    };
  }

  if (!focusStage) {
    return {
      action: 'workflow_complete',
      agent: null,
      command: null,
      reason: 'The workflow has no pending stage.'
    };
  }

  if (!state.current) {
    return {
      action: 'activate_stage',
      agent: focusStage,
      command: `aioson workflow:next .${workflowBindingFlag(state)} --tool=${safeTool}`,
      reason: `Next official stage is @${focusStage}.`
    };
  }

  if (contractCheck && Array.isArray(contractCheck.missing) && contractCheck.missing.length > 0) {
    if (focusStage === 'dev' && state.mode === 'feature' && state.featureSlug && isGateCPlanBlocker(contractCheck)) {
      return {
        action: 'resolve_gate_c',
        agent: 'planner',
        command: `aioson workflow:next .${workflowBindingFlag(state)} --agent=planner --tool=${safeTool}`,
        reason: `@dev is blocked by Gate C: implementation plan is missing or not approved. Run @planner first.`,
        details: [...contractCheck.missing]
      };
    }

    return {
      action: 'continue_stage',
      agent: focusStage,
      command: `aioson workflow:next .${workflowBindingFlag(state)} --agent=${focusStage} --tool=${safeTool}`,
      reason: `@${focusStage} still has pending deliverables before handoff.`,
      details: [...contractCheck.missing]
    };
  }

  if (contractCheck && Array.isArray(contractCheck.warnings) && contractCheck.warnings.length > 0) {
    return {
      action: 'continue_stage',
      agent: focusStage,
      command: `aioson workflow:next .${workflowBindingFlag(state)} --agent=${focusStage} --tool=${safeTool}`,
      reason: `@${focusStage} passed hard gates, but completion evidence is still incomplete.`,
      details: [...contractCheck.warnings]
    };
  }

  const autoHealFlag = focusStage === 'dev' || focusStage === 'qa' ? ' --auto-heal' : '';
  return {
    action: 'complete_stage',
    agent: focusStage,
    command: `aioson workflow:next .${workflowBindingFlag(state)} --complete=${focusStage}${autoHealFlag} --tool=${safeTool}`,
    reason: `@${focusStage} appears ready for the next handoff.`,
    details: []
  };
}

// A session that named no feature, in a folder whose feature is another
// session's front, has no state because nothing may be bound — not because
// the workflow was never started. "Not initialized" sent it to a plain
// workflow:next, which refuses a held binding; it must name its feature first.
async function suggestionFor(targetDir, params) {
  const { contextValid, binding, tool, delivery, awaitingValidation } = params;
  if (contextValid && params.state?.current === 'qa' && delivery?.state === 'validation_ready' && delivery.auto_close) {
    return { action: 'complete_stage', agent: 'qa', command: delivery.command, reason: 'Check eligibility for external validation without granting Gate D.' };
  }
  if (!contextValid || !(binding?.held || binding?.source === 'unbound')) return withWaitingFeatures(buildSuggestion(params), params.state, awaitingValidation);
  const held = binding.held;
  const candidates = held ? held.candidates : binding.candidates;
  const reason = held
    ? `This session named no feature, and ${held.feature} is the front of ${describeHolder(held)}.`
    : unboundReason(binding);
  const free = candidates.length ? ` Available features: ${candidates.join(', ')}.` : '';
  const checkpoint = held ? await lastDevCheckpoint(targetDir, held.feature) : null;
  return {
    action: 'choose_feature',
    agent: null,
    command: `aioson workflow:next . --expect-feature=<slug> --tool=${String(tool || 'codex').trim().toLowerCase()}`,
    reason: `${reason} Use the feature from the request or phase kickoff. Ask only if neither selects one.${free}`,
    checkpoint
  };
}

// With nothing in progress, "start at @product" hid the delivered features
// whose external checks the owner still owes. They come first in the reason.
function withWaitingFeatures(suggestion, state, waiting = []) {
  if (waiting.length === 0 || !state || state.featureSlug || state.current) return suggestion;
  const names = waiting.map((item) => `${item.feature} (report: ${item.report}; reopen: ${item.resume})`).join(', ');
  return {
    ...suggestion,
    reason: `Awaiting the owner's validation: ${names}. Only for new work: ${suggestion.reason}`,
    awaiting_validation: waiting.map((item) => item.feature)
  };
}

function unboundReason({ awaiting }) {
  if (!awaiting) return 'Several features are in progress and this session has selected none.';
  return `${awaiting.feature} is awaiting the owner's validation (reopen: ${awaiting.resume}).`;
}

async function lastDevCheckpoint(targetDir, feature) {
  const { readDevState } = require('../preflight-engine');
  const { isCurrentDevStateForFeature } = require('../lib/dev-resume');
  const state = await readDevState(targetDir, feature);
  if (!isCurrentDevStateForFeature(state, feature)) return null;
  return { feature, phase: state.active_phase || null, next_step: String(state.next_step || '').slice(0, 500) || null };
}

function printDevCheckpoint(logger, checkpoint) {
  if (!checkpoint) return;
  const { feature, phase, next_step } = checkpoint;
  logger.log(`Last DEV checkpoint for ${feature}${phase ? ' (phase ' + phase + ')' : ''}: ${next_step || 'no next step recorded'}`);
}

// "project" is what the state-less fallback reads as; with a held binding the
// session is bound to nothing, and the held feature is what it must decide on.
function modeLine(mode, featureSlug, binding) {
  if (binding && binding.held) return `Mode: not bound — held feature: ${binding.held.feature} (the front of ${describeHolder(binding.held)})`;
  if (binding?.source === 'unbound') {
    const parked = binding.awaiting ? `${binding.awaiting.feature} awaiting validation; ` : '';
    return `Mode: not bound — ${parked}features in progress: ${binding.candidates.join(', ') || 'none free'}`;
  }
  return `Mode: ${mode}${featureSlug ? ` — feature: ${featureSlug}` : ''}`;
}

function timeSince(isoString) {
  const now = Date.now();
  const then = new Date(isoString).getTime();
  const diffMs = now - then;
  const minutes = Math.floor(diffMs / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

function handoffMatchesState(handoff, state) {
  if (!handoff || !state) return false;
  const stateMode = state.mode || null;
  const handoffMode = handoff.workflow_mode || null;
  if (stateMode && handoffMode && stateMode !== handoffMode) return false;

  const stateFeature = state.featureSlug || null;
  const handoffFeature = handoff.feature_slug || null;
  if ((stateFeature || handoffFeature) && stateFeature !== handoffFeature) return false;

  const focusStage = getFocusStage(state);
  if (!focusStage || !Object.prototype.hasOwnProperty.call(handoff, 'next_agent')) return true;
  const handoffNext = String(handoff.next_agent || '').trim().replace(/^@/, '').toLowerCase();
  return handoffNext === String(focusStage).trim().replace(/^@/, '').toLowerCase();
}

async function loadOverview(targetDir, options) {
  try {
    const load = () => loadOrCreateState(targetDir, {
      ...options,
      persist: Boolean(options.repair)
    }, { overview: true });
    return await (options.repair ? withWorkflowLock(targetDir, load) : load());
  } catch (error) {
    if (error.code === 'EFEATURELOCK') throw error;
    const statePath = path.join(targetDir, STATE_RELATIVE_PATH);
    try {
      const raw = await fs.readFile(statePath, 'utf8');
      return { state: JSON.parse(raw) };
    } catch {
      return { state: null };
    }
  }

}

async function runWorkflowStatus({ args, options, logger, t }) {
  const targetDir = resolveTargetDir(args);
  const tool = options.tool || require('../lib/project-tool').defaultProjectTool(targetDir);
  const { state, binding = null, created: stateCreated = false, persisted, changed } = await loadOverview(targetDir, options);
  const stateInitializationAvailable = Boolean(stateCreated && !persisted);
  const stateInitialized = Boolean(stateCreated && persisted);
  const stateNeedsRepair = Boolean(!stateCreated && changed && !persisted);
  const stateRepaired = Boolean(!stateCreated && changed && persisted);
  const context = await validateProjectContextFile(targetDir);
  const projectName = (context.data && context.data.project_name) || path.basename(targetDir);
  const classification = (state && state.classification)
    || (context.data && context.data.classification)
    || 'unknown';
  const mode = (state && state.mode) || 'project';
  const featureSlug = (state && state.featureSlug) || null;
  const focusStage = getFocusStage(state);
  const queuedNextStage = getQueuedNextStage(state);

  const rawHandoff = await readHandoff(targetDir);
  const handoff = handoffMatchesState(rawHandoff, state) ? rawHandoff : null;
  const rawHandoffProtocol = await readHandoffProtocol(targetDir);
  const handoffProtocol = handoffMatchesState({
    workflow_mode: rawHandoffProtocol && rawHandoffProtocol.workflow_mode,
    feature_slug: rawHandoffProtocol && rawHandoffProtocol.feature_slug,
    next_agent: rawHandoffProtocol && rawHandoffProtocol.to && rawHandoffProtocol.to.agent_id
  }, state)
    ? rawHandoffProtocol
    : null;
  const artifacts = await buildKeyArtifacts(targetDir, state);
  const squads = await scanSquads(targetDir);
  const genomeCount = await scanGenomes(targetDir);
  const pipelines = await getPipelineCount(targetDir);

  let effectiveMode = null;
  let capabilitySummary = '';
  if (focusStage) {
    const protocol = await readAutonomyProtocol(targetDir);
    const manifest = await readAgentManifest(targetDir, focusStage);
    effectiveMode = resolveEffectiveMode({
      protocol,
      tool,
      agentId: focusStage,
      manifest
    });
    capabilitySummary = buildAgentCapabilitySummary(manifest, tool);
  }

  const contractCheck = focusStage
    ? await validateHandoffContract(targetDir, state, focusStage)
    : { ok: true, missing: [], warnings: [] };
  const pendingGates = extractPendingGates(contractCheck);
  const delivery = await require('../lib/delivery-lifecycle').deliveryStatus(targetDir, featureSlug);
  const awaitingValidation = await require('../lib/qa-handoff').awaitingValidation(targetDir);
  let followupError = null;
  const followupPlans = await require('./feature-closure').listFollowups(targetDir).catch(error => { followupError = error.message; return []; });
  const pendingFollowups = followupPlans.filter(plan => !['done', 'dismissed'].includes(plan.status));
  // The owner's triage fan: what agents noticed outside their scope and
  // nobody has settled yet. A count here is what keeps a cracked tile from
  // living only in the conversation that saw it.
  const openObservations = await require('../lib/observations').summarizeOpen(targetDir)
    .catch(error => ({ total: 0, by_kind: {}, stale: 0, items: [], error: error.message }));
  const suggestion = await suggestionFor(targetDir, { contextValid: context.valid, state, tool, focusStage, contractCheck, binding, delivery, awaitingValidation });

  if (options.suggest) {
    logger.log(`Suggested next action: ${suggestion.action}${suggestion.agent ? ` (@${suggestion.agent})` : ''}`);
    logger.log(`Reason: ${suggestion.reason}`);
    if (suggestion.command) {
      logger.log('Command:');
      logger.log(`  ${suggestion.command}`);
    }
    if (Array.isArray(suggestion.details) && suggestion.details.length > 0) {
      logger.log('Details:');
      for (const detail of suggestion.details) logger.log(`  - ${detail}`);
    }
  } else {
    logger.log('');
    logger.log(`Project: ${projectName} (${classification})`);
    logger.log(modeLine(mode, featureSlug, binding));
    if (binding && binding.source) logger.log(`Binding: ${binding.source === 'pulse' ? 'project-pulse.md active_feature' : binding.source}${binding.registry && binding.registry !== featureSlug ? ` (registry names ${binding.registry}, not in progress in features.md)` : ''}`);
    for (const line of describeBinding(binding)) logger.log(line.replace('[workflow:next] ', ''));
    logger.log(`Tool: ${String(tool).toLowerCase()}`);
    if (stateInitialized) logger.log('State: initialized from current artifacts');
    else if (stateRepaired) logger.log('State: repaired from current artifacts');
    else if (stateNeedsRepair) logger.log('State: repair available with --repair (status remained read-only)');
    else if (stateInitializationAvailable) logger.log('State: previewed from current artifacts (not persisted)');
    logger.log('');

    if (state && state.sequence) {
      const completed = new Set(state.completed || []);
      const skipped = new Set(state.skipped || []);
      const current = getFocusStage(state);

      logger.log('Workflow:');
      for (const stage of state.sequence) {
        let marker = 'pending';
        if (completed.has(stage)) marker = 'done';
        else if (skipped.has(stage)) marker = 'skip';
        else if (stage === current) marker = 'now';

        const icon = marker === 'done'
          ? '[v]'
          : marker === 'skip'
            ? '[-]'
            : marker === 'now'
              ? '[>]'
              : '[ ]';
        logger.log(`  ${icon} @${stage}`);
      }
      if (state.detour && state.detour.active) {
        logger.log(`  Detour: @${state.detour.agent} (returns to @${state.detour.returnTo})`);
      }
      logger.log('');
    }

    logger.log('Current Status:');
    for (const item of awaitingValidation) logger.log(`  Awaiting validation: ${item.feature} — ${item.report} — ${item.resume}`);
    logger.log(`  Pending delivery followups: ${followupError ? 'unavailable: ' + followupError : pendingFollowups.length} (aioson feature:closure . --list)`);
    {
      const { describeByKind } = require('../lib/observations');
      const detail = openObservations.error
        ? `unavailable: ${openObservations.error}`
        : `${openObservations.total}${openObservations.total ? ` (${describeByKind(openObservations.by_kind)})` : ''}${openObservations.stale ? `, ${openObservations.stale} stale` : ''}`;
      logger.log(`  Open observations: ${detail} (aioson observation:list .)`);
    }
    if (delivery) logger.log(`  Delivery: ${delivery.state}${delivery.reason ? ' — ' + delivery.reason : ''}`);
    if (!focusStage && delivery?.command) logger.log(`  Close: ${delivery.command}`);
    logger.log(`  Active stage: ${focusStage ? `@${focusStage}` : 'none'}`);
    logger.log(`  Queued next: ${queuedNextStage ? `@${queuedNextStage}` : 'none'}`);
    logger.log(`  Autonomy mode: ${effectiveMode || 'n/a'}`);
    logger.log(`  Pending gate: ${pendingGates.length > 0 ? pendingGates.join(', ') : 'none'}`);
    logger.log(`  Handoff contract: ${contractCheck.ok ? 'ready' : 'blocked'}`);
    if (capabilitySummary) logger.log(`  Capabilities: ${capabilitySummary}`);
    logger.log('');

    logger.log('Artifacts:');
    for (const artifact of artifacts) {
      const icon = artifact.exists ? '[v]' : '[ ]';
      logger.log(`  ${icon} ${artifact.label}`);
    }
    logger.log('');

    if (pipelines.total > 0) {
      logger.log(`Pipelines: ${pipelines.total} (${pipelines.active} active)`);
      logger.log('');
    }

    if (squads.length > 0) {
      logger.log(`Squads (${squads.length}):`);
      for (const squad of squads) {
        logger.log(`  ${squad.slug} — ${squad.agentCount} agents [${squad.status}]`);
      }
      logger.log('');
    }

    if (genomeCount > 0) {
      logger.log(`Genomes: ${genomeCount}`);
      logger.log('');
    }

    if (handoff) {
      logger.log('Last handoff:');
      if (handoff.last_agent) logger.log(`  Agent: ${handoff.last_agent}`);
      if (handoff.what_was_done) logger.log(`  Done: ${handoff.what_was_done}`);
      if (handoff.what_comes_next) logger.log(`  Next: ${handoff.what_comes_next}`);
      if (Array.isArray(handoff.optional_handoffs) && handoff.optional_handoffs.length > 0) {
        logger.log('  Optional handoffs:');
        for (const optional of handoff.optional_handoffs) {
          const label = optional.agent || '@unknown';
          const mode = optional.mode ? ` (${optional.mode})` : '';
          const command = optional.command ? ` — ${optional.command}` : '';
          logger.log(`    - ${label}${mode}${command}`);
        }
      }
      if (handoff.session_ended_at) logger.log(`  When: ${timeSince(handoff.session_ended_at)} ago`);
      logger.log('');
    }

    if (handoffProtocol) {
      logger.log('Handoff protocol:');
      if (handoffProtocol.from && handoffProtocol.from.agent_id) {
        logger.log(`  From: @${handoffProtocol.from.agent_id}`);
      }
      if (handoffProtocol.to && handoffProtocol.to.agent_id) {
        logger.log(`  To: @${handoffProtocol.to.agent_id}`);
      }
      if (handoffProtocol.autonomy_mode) {
        logger.log(`  Autonomy: ${handoffProtocol.autonomy_mode}`);
      }
      if (handoffProtocol.validation) {
        logger.log(
          `  Validation: contract=${handoffProtocol.validation.handoff_contract_ok !== false ? 'ok' : 'failed'}, technical=${handoffProtocol.validation.technical_gate_ok !== false ? 'ok' : 'failed'}`
        );
      }
      logger.log('');
    }

    logger.log('Suggestion:');
    logger.log(`  ${suggestion.reason}`);
    if (suggestion.command) logger.log(`  ${suggestion.command}`);
  }

  printDevCheckpoint(logger, suggestion.checkpoint);

  return {
    ok: true,
    projectName,
    classification,
    mode,
    featureSlug,
    tool: String(tool).toLowerCase(),
    state,
    binding,
    stateCreated,
    stateNeedsRepair,
    stateRepaired,
    stateInitializationAvailable,
    stateInitialized,
    activeStage: focusStage,
    queuedNextStage,
    effectiveMode,
    capabilitySummary,
    pendingGates,
    delivery,
    awaitingValidation,
    pendingFollowups,
    followupError,
    openObservations,
    contractCheck,
    artifacts,
    squads,
    genomeCount,
    pipelines,
    handoff,
    handoffProtocol,
    suggestion
  };
}

module.exports = { runWorkflowStatus, workflowBindingFlag };
