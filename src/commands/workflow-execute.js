'use strict';

/**
 * aioson workflow:execute — unified runner shell on top of workflow:next.
 *
 * Dry-run previews the next actionable steps using the real workflow state.
 * Execution advances one or more valid checkpoints and writes a resumable snapshot.
 */

const fs = require('node:fs/promises');
const path = require('node:path');
const { defaults: executionDefaults, initManifest, loadManifest, resolveOrchestrationPolicy } = require('../agent-execution/manifest');
const { resolveAutopilotSignal } = require('../autopilot-signal');
const {
  detectClassification,
  scanArtifacts,
  readPhaseGates
} = require('../preflight-engine');
const {
  readAutonomyProtocol,
  getToolPolicy,
  canRunHeadless,
  resolveEffectiveMode
} = require('../autonomy-policy');
const { readAgentManifest } = require('../agent-manifests');
const { exists, ensureDir } = require('../utils');
const { validateHandoffContract } = require('../handoff-contract');
const { readHandoff, readHandoffProtocol } = require('../session-handoff');
const {
  STATE_RELATIVE_PATH,
  appendWorkflowEvent,
  buildDefaultWorkflowConfig,
  detectWorkflowMode,
  needsSelection,
  readWorkflowConfig,
  runWorkflowNext
} = require('./workflow-next');
const {
  resolveFeatureStateArchive,
  withWorkflowLock,
  writeWorkflowState,
  readArchivedFeatureState,
  archiveFeatureState,
  bindingMovedEvent
} = require('../lib/workflow-binding');
const { runWorkflowStatus } = require('./workflow-status');
const {
  PARALLEL_RELATIVE_DIR,
  collectWritePathConflicts,
  extractStatusWritePathItems
} = require('../parallel-workspace');
const { validateFeatureSlug } = require('../verification/path-policy');
const { resolveTargetDir } = require('../lib/project-root');

const BAR = '━'.repeat(45);
const EXECUTION_STATE_RELATIVE_PATH = '.aioson/context/workflow-execute.json';
const DEFAULT_AGENTIC_MAX_CYCLES = 1;

const STEP_META = {
  setup: { description: 'Initialize project context', gate_before: null, gate_after: null },
  product: { description: 'Generate PRD', gate_before: null, gate_after: null },
  sheldon: { description: 'Challenge and approve the PRD in place', gate_before: null, gate_after: null },
  planner: { description: 'Create executable vertical implementation stages', gate_before: null, gate_after: 'C' },
  orchestrator: { description: 'Coordinate execution lanes', gate_before: 'C', gate_after: null },
  dev: { description: 'Implementation', gate_before: null, gate_after: 'C' },
  qa: { description: 'QA + feature closure', gate_before: 'C', gate_after: 'D' },
  committer: { description: 'Prepare commit', gate_before: 'D', gate_after: null }
};

const GATE_NAMES = {
  A: 'requirements',
  B: 'design',
  C: 'plan',
  D: 'execution'
};

const GATE_RESPONSIBLE_AGENT = {
  A: '@product',
  B: '@product',
  C: '@planner',
  D: '@qa'
};

async function readJsonIfExists(filePath) {
  if (!(await exists(filePath))) return null;
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function writeJson(filePath, payload) {
  await ensureDir(path.dirname(filePath));
  await fs.writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

function normalizeClassification(value, fallback = 'SMALL') {
  const safe = String(value || '').trim().toUpperCase();
  return ['MICRO', 'SMALL', 'MEDIUM'].includes(safe) ? safe : fallback;
}

function normalizeAgentName(value) {
  return String(value || '').trim().toLowerCase().replace(/^@/, '');
}

function quoteCliArg(value) {
  return `'${String(value || '').replace(/'/g, "'\\''")}'`;
}

function parsePositiveIntegerOption(value, fallback, min = 1, max = 10) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isInteger(parsed)) return fallback;
  if (parsed < min) return min;
  if (parsed > max) return max;
  return parsed;
}

function firstDefinedOption(options, keys) {
  for (const key of keys) {
    if (Object.hasOwn(options, key) && options[key] !== undefined && options[key] !== null && options[key] !== '') {
      return options[key];
    }
  }
  return undefined;
}

function requestedCycleLimits(options = {}) {
  const definitions = {
    dev_qa: ['max-dev-qa-cycles', 'maxDevQaCycles', 'max-cycles'],
    tester: ['max-tester-cycles', 'maxTesterCycles', 'max-specialist-cycles'],
    pentester: ['max-pentester-cycles', 'maxPentesterCycles', 'max-specialist-cycles']
  };
  const limits = {};
  for (const [name, keys] of Object.entries(definitions)) {
    const value = firstDefinedOption(options, keys);
    limits[name] = parsePositiveIntegerOption(value, DEFAULT_AGENTIC_MAX_CYCLES, 0);
  }
  return limits;
}

function applyManifestLimitsToPolicy(policy, manifest) {
  if (!policy?.enabled || !policy.review_cycle || !manifest?.cycle_limits) return policy;
  policy.review_cycle.max_dev_qa_cycles = manifest.cycle_limits.dev_qa;
  policy.review_cycle.max_tester_correction_cycles = manifest.cycle_limits.tester;
  policy.review_cycle.max_pentester_correction_cycles = manifest.cycle_limits.pentester;
  return policy;
}

function isAgenticRequested(options = {}) {
  return Boolean(
    options.agentic ||
    options['agentic-run'] ||
    options.autopilot === 'agentic' ||
    options.autopilot === 'runtime' ||
    // Seeding the scheme IS turning on autopilot — the whole point of --seed is to
    // persist an enabled agentic_policy the interactive agents then follow.
    options.seed ||
    options['seed-only']
  );
}

function buildAgenticPolicy(options = {}, classification = 'SMALL') {
  // --seed --step: the per-feature "step by step" choice. Writes an explicitly
  // DISARMED scheme — resolveAutopilotSignal and the agent triggers treat it as
  // the feature-level override that wins over a project-wide auto_handoff: true.
  if (options.step) {
    return {
      enabled: false,
      mode: 'step_by_step',
      source: 'workflow:execute --step'
    };
  }

  const enabled = isAgenticRequested(options);
  if (!enabled) return null;

  const cycleLimits = requestedCycleLimits(options);

  return {
    enabled: true,
    mode: 'runtime_policy',
    source: 'workflow:execute',
    stop_conditions: [
      'feature_status_done',
      'human_decision_required',
      'gate_blocked',
      'cycle_limit_reached',
      'security_or_product_decision_human_gate',
      'feature_close_human_gate'
    ],
    review_cycle: {
      hub: 'qa',
      // Compatibility snapshot only. New review runs read these values from
      // agent-execution-{slug}.json; workflow-execute.json is a legacy fallback.
      max_dev_qa_cycles: cycleLimits.dev_qa,
      max_tester_correction_cycles: cycleLimits.tester,
      max_pentester_correction_cycles: cycleLimits.pentester,
      qa_fail_route: 'owning_specialist_first; dev_only_for_consolidated_cross_cutting_changes',
      tester_route: 'enabled tester after qa coverage trigger; bounded self-correction; then pending pentester or final qa',
      pentester_route: 'enabled pentester after sensitive-surface trigger; bounded self-correction; then final qa',
      validator_route: 'enabled validator after final qa when harness contract is present',
      feature_close: 'human_gate'
    },
    lanes: {
      enabled: classification === 'MEDIUM',
      strategy: 'parallelize_only_independent_write_scopes',
      guard_command: 'aioson parallel:guard . --lane=<n>',
      conflict_action: 'block_lane'
    },
    sidecars: {
      scouts: {
        enabled: true,
        read_only: true,
        max_per_session: 3,
        max_files_in_scope: 20,
        allowed_parent_agents: ['dev', 'product', 'briefing', 'orache']
      },
      research: {
        enabled: true,
        cache_dir: 'researchs/',
        cache_ttl_days: 7
      }
    }
  };
}

function formatAgenticPolicyLines(policy) {
  if (!policy || !policy.enabled) return [];
  return [
    `Agentic policy: enabled (agent-execution manifest owns enabled agents and cycle limits; legacy qa cap ${policy.review_cycle.max_dev_qa_cycles})`,
    `Review loop: owning specialist self-corrects, cross-cutting findings -> dev, final qa; legacy tester max ${policy.review_cycle.max_tester_correction_cycles}; pentester max ${policy.review_cycle.max_pentester_correction_cycles}; close=${policy.review_cycle.feature_close}`,
    `Parallel lanes: ${policy.lanes.enabled ? 'enabled for independent write scopes' : 'disabled for this classification'}`
  ];
}

function deriveRunnerStopReason({ suggestion, transitionCount, maxCheckpoints, seedOnly = false, step = false }) {
  if (step) return 'step_by_step';
  if (seedOnly) return 'scheme_seeded';
  if (suggestion && suggestion.action === 'workflow_complete') return 'workflow_complete';
  if (suggestion && suggestion.action === 'continue_stage') return 'stage_execution_required';
  if (transitionCount >= maxCheckpoints) return 'checkpoint_limit';
  if (suggestion && suggestion.action) return `awaiting_${suggestion.action}`;
  return 'no_actionable_transition';
}

function findNextFromSequence(sequence, completed, skipped = []) {
  const done = new Set([...(completed || []), ...(skipped || [])].map(normalizeAgentName));
  return sequence.find((stage) => !done.has(normalizeAgentName(stage))) || null;
}

function getFocusStage(state) {
  if (!state || typeof state !== 'object') return null;
  return state.current || state.next || null;
}

function isGateApproved(gates, gateLetter) {
  if (!gateLetter) return true;
  const gateName = GATE_NAMES[gateLetter];
  return gateName ? gates[gateName] === 'approved' : true;
}

async function resolveFeatureSequence(targetDir, classification) {
  const fallback = buildDefaultWorkflowConfig();
  try {
    const { config } = await readWorkflowConfig(targetDir);
    const sequence = config.feature && config.feature[classification];
    return Array.isArray(sequence) && sequence.length > 0
      ? [...sequence]
      : [...(fallback.feature[classification] || fallback.feature.SMALL)];
  } catch {
    return [...(fallback.feature[classification] || fallback.feature.SMALL)];
  }
}

function inferCompletedStagesFromArtifacts(sequence, artifacts, gates) {
  const completed = [];

  for (const stage of sequence) {
    const normalized = normalizeAgentName(stage);
    let inferred = false;

    if (normalized === 'product') {
      inferred = Boolean(
        artifacts.prd && artifacts.prd.exists
        && String(artifacts.prd.frontmatter?.product_scope || '').toLowerCase() === 'approved'
        && String(artifacts.prd.frontmatter?.prd_ready || '').toLowerCase() === 'approved'
      );
    } else if (normalized === 'sheldon') {
      inferred = Boolean(
        artifacts.prd && artifacts.prd.exists
        && String(artifacts.prd.frontmatter?.sheldon_review || '').toLowerCase() === 'approved'
      );
    } else if (normalized === 'planner') {
      inferred = Boolean(
        artifacts.implementation_plan && artifacts.implementation_plan.exists
        && String(artifacts.implementation_plan.frontmatter?.status || '').toLowerCase() === 'approved'
      );
    } else if (normalized === 'orchestrator') {
      // Compatibility with pre-Planner maestro workflows.
      inferred = Boolean(
        artifacts.spec && artifacts.spec.exists &&
        gates.requirements === 'approved' &&
        gates.design === 'approved' &&
        gates.plan === 'approved'
      );
    } else if (normalized === 'qa') {
      inferred = gates.execution === 'approved';
    } else {
      break;
    }

    if (!inferred) break;
    completed.push(normalized);
  }

  return completed;
}

/**
 * Reads the persisted workflow state for a seed/preview of `slug`. A state
 * bound to another feature is refused only while the feature registry still
 * binds that feature (the next workflow:next would undo the seed); otherwise
 * seeding moves the binding, under the contract loadOrCreateState applies
 * when the registry moves: the outgoing feature's progress is archived and
 * the requested feature's own archive is what resumes. The seed once dropped
 * the outgoing state as a "stale pointer" and ignored the archive — every
 * non-dry-run workflow:execute goes through here, and alpha's product..dev
 * was gone the first time the pulse returned to alpha.
 */
async function resolveExistingFeatureState(targetDir, slug) {
  const statePath = path.join(targetDir, STATE_RELATIVE_PATH);
  let existing = await readJsonIfExists(statePath);
  const focusStage = getFocusStage(existing);
  let outgoing = null;

  if (
    existing &&
    existing.mode === 'feature' &&
    existing.featureSlug &&
    existing.featureSlug !== slug
  ) {
    if (focusStage) {
      let modeInfo = null;
      try {
        modeInfo = await detectWorkflowMode(targetDir);
      } catch {
        modeInfo = null;
      }
      const existingIsActive = Boolean(
        modeInfo && modeInfo.mode === 'feature' && modeInfo.featureSlug === existing.featureSlug
      );
      const requestedIsActive = Boolean(
        modeInfo && modeInfo.mode === 'feature' && modeInfo.featureSlug === slug
      );
      if (existingIsActive && !requestedIsActive) {
        return {
          existing: null,
          refusal: {
            ok: false,
            reason: 'different_active_feature',
            active_feature: existing.featureSlug,
            active_stage: focusStage
          }
        };
      }
    }
    outgoing = existing;
    existing = null;
  }

  let restored = null;
  if (!(existing && existing.mode === 'feature' && existing.featureSlug === slug)) {
    const archived = await readArchivedFeatureState(targetDir, slug);
    if (archived) {
      existing = archived;
      restored = resolveFeatureStateArchive(targetDir, slug).relative;
    }
  }

  return { existing, outgoing, restored, refusal: null };
}

/** The seed's binding move, in the shape workflow:next reports one; archives the outgoing progress when persisting. */
async function buildSeedBinding(targetDir, slug, resolved, { persist }) {
  if (!resolved.outgoing && !resolved.restored) return null;
  const binding = {
    source: 'workflow:execute',
    moved: resolved.outgoing
      ? { from: resolved.outgoing.featureSlug, to: slug, mode: 'feature', archived: null, persisted: false }
      : null,
    restored: resolved.restored ? { feature: slug, from: resolved.restored } : null
  };
  if (binding.moved) Object.assign(binding.moved, await archiveFeatureState(targetDir, resolved.outgoing, { persist }));
  return binding;
}

/** After the live state is written: the restored archive is consumed and the move is recorded. */
async function recordSeedBinding(targetDir, slug, binding) {
  if (!binding) return;
  if (binding.restored) await fs.unlink(resolveFeatureStateArchive(targetDir, slug).path).catch(() => {});
  await appendWorkflowEvent(targetDir, bindingMovedEvent({
    from: binding.moved ? binding.moved.from : null,
    to: slug,
    mode: 'feature',
    source: binding.source,
    archived: binding.moved ? binding.moved.archived : null,
    restored: binding.restored ? binding.restored.from : null
  })).catch(() => {});
}

function formatSeedBindingLines(binding) {
  if (!binding) return [];
  const lines = [];
  if (binding.moved) {
    const kept = binding.moved.archived
      ? `; previous progress ${binding.moved.persisted ? 'archived at' : 'would be archived at'} ${binding.moved.archived}`
      : '';
    lines.push(`Workflow binding moved: ${binding.moved.from} → ${binding.moved.to} (--feature)${kept}`);
    if (binding.moved.archive_skipped) {
      lines.push(`Warning: ${binding.moved.from}'s progress is NOT archived — the slug cannot name .aioson/context/features/<slug>/ (${binding.moved.archive_skipped}); the seed replaces it`);
    }
  }
  if (binding.restored) lines.push(`Workflow progress restored for ${binding.restored.feature} from ${binding.restored.from}`);
  return lines;
}

async function seedWithLock(targetDir, slug, classification, startFrom) {
  return withWorkflowLock(targetDir, () => seedFeatureWorkflowState(targetDir, slug, classification, startFrom));
}

async function seedFeatureWorkflowState(targetDir, slug, classification, startFrom) {
  const statePath = path.join(targetDir, STATE_RELATIVE_PATH);
  const resolved = await resolveExistingFeatureState(targetDir, slug);
  if (resolved.refusal) return resolved.refusal;
  const { existing } = resolved;
  // The outgoing progress is archived before the live file is overwritten.
  const binding = await buildSeedBinding(targetDir, slug, resolved, { persist: true });

  if (existing && existing.mode === 'feature' && existing.featureSlug === slug) {
    if (binding) {
      await writeWorkflowState(statePath, existing);
      await recordSeedBinding(targetDir, slug, binding);
    }
    return {
      ok: true,
      resumed: true,
      state: existing,
      statePath: STATE_RELATIVE_PATH,
      binding
    };
  }

  const artifacts = await scanArtifacts(targetDir, slug);
  const gates = await readPhaseGates(targetDir, slug);
  const sequence = await resolveFeatureSequence(targetDir, classification);
  const completed = inferCompletedStagesFromArtifacts(sequence, artifacts, gates);
  const normalizedStartFrom = startFrom ? normalizeAgentName(startFrom) : null;

  let skipped = [];
  let next = findNextFromSequence(sequence, completed, skipped);

  if (normalizedStartFrom && sequence.includes(normalizedStartFrom)) {
    const targetIndex = sequence.indexOf(normalizedStartFrom);
    skipped = sequence.slice(0, targetIndex).filter((stage) => !completed.includes(stage));
    next = normalizedStartFrom;
  }

  const state = {
    version: 1,
    mode: 'feature',
    classification,
    sequence,
    current: null,
    next,
    completed,
    skipped,
    featureSlug: slug,
    detour: null,
    updatedAt: new Date().toISOString()
  };

  await writeWorkflowState(statePath, state);
  await recordSeedBinding(targetDir, slug, binding);
  return {
    ok: true,
    resumed: false,
    state,
    statePath: STATE_RELATIVE_PATH,
    binding
  };
}

async function previewFeatureWorkflowState(targetDir, slug, classification, startFrom) {
  const resolved = await resolveExistingFeatureState(targetDir, slug);
  if (resolved.refusal) return resolved.refusal;
  const { existing } = resolved;
  const binding = await buildSeedBinding(targetDir, slug, resolved, { persist: false });

  if (existing && existing.mode === 'feature' && existing.featureSlug === slug) {
    return {
      ok: true,
      resumed: true,
      state: existing,
      statePath: STATE_RELATIVE_PATH,
      binding
    };
  }

  const artifacts = await scanArtifacts(targetDir, slug);
  const gates = await readPhaseGates(targetDir, slug);
  const sequence = await resolveFeatureSequence(targetDir, classification);
  const completed = inferCompletedStagesFromArtifacts(sequence, artifacts, gates);
  const normalizedStartFrom = startFrom ? normalizeAgentName(startFrom) : null;

  let skipped = [];
  let next = findNextFromSequence(sequence, completed, skipped);

  if (normalizedStartFrom && sequence.includes(normalizedStartFrom)) {
    const targetIndex = sequence.indexOf(normalizedStartFrom);
    skipped = sequence.slice(0, targetIndex).filter((stage) => !completed.includes(stage));
    next = normalizedStartFrom;
  }

  return {
    ok: true,
    resumed: false,
    state: {
      version: 1,
      mode: 'feature',
      classification,
      sequence,
      current: null,
      next,
      completed,
      skipped,
      featureSlug: slug,
      detour: null,
      updatedAt: new Date().toISOString()
    },
    statePath: STATE_RELATIVE_PATH,
    binding
  };
}

function buildDryRunSuggestion(planData) {
  const active = planData.steps.find((step) => step.status === 'active');
  if (active) {
    return {
      action: active.predicted_blockers.length > 0 ? 'complete_stage' : 'continue_stage',
      agent: active.agent,
      command: `aioson workflow:next . --complete=${active.agent}`,
      reason: `Preview stage @${active.agent}.`
    };
  }

  const next = planData.steps.find((step) => step.status !== 'completed' && step.status !== 'skipped');
  if (!next) {
    return {
      action: 'workflow_complete',
      agent: null,
      command: null,
      reason: 'Preview workflow has no pending stage.'
    };
  }

  return {
    action: next.status === 'blocked' ? 'blocked' : 'activate_stage',
    agent: next.agent,
    command: `aioson workflow:next . --agent=${next.agent}`,
    reason: next.status === 'blocked'
      ? `Preview stage @${next.agent} is blocked.`
      : `Preview next official stage is @${next.agent}.`
  };
}

function buildDryRunArtifactsSummary(artifacts) {
  return Object.entries(artifacts || {}).map(([id, artifact]) => ({
    id,
    label: artifact && artifact.path ? path.basename(artifact.path) : id,
    file: artifact && artifact.path ? artifact.path : null,
    exists: Boolean(artifact && artifact.exists)
  }));
}

function buildDryRunStatusSnapshot({ targetDir, slug, classification, workflowState, planData, tool }) {
  const suggestion = buildDryRunSuggestion(planData);
  return {
    ok: true,
    projectName: path.basename(targetDir),
    classification,
    mode: 'feature',
    featureSlug: slug,
    tool,
    state: workflowState,
    stateCreated: false,
    dryRun: true,
    activeStage: workflowState.current || workflowState.next || null,
    queuedNextStage: workflowState.next || null,
    pendingGates: [],
    contractCheck: null,
    artifacts: buildDryRunArtifactsSummary(planData.artifacts),
    suggestion
  };
}

async function buildExecutionPlan(targetDir, slug, classification, workflowState = null, startFrom = null) {
  const sequence = workflowState && Array.isArray(workflowState.sequence) && workflowState.sequence.length > 0
    ? [...workflowState.sequence]
    : await resolveFeatureSequence(targetDir, classification);
  const artifacts = await scanArtifacts(targetDir, slug);
  const gates = await readPhaseGates(targetDir, slug);
  const normalizedStartFrom = startFrom ? normalizeAgentName(startFrom) : null;
  const focusStage = getFocusStage(workflowState);
  const inferredCompleted = inferCompletedStagesFromArtifacts(sequence, artifacts, gates);
  const completedSet = new Set((workflowState && workflowState.completed) || inferredCompleted);
  const skippedSet = new Set((workflowState && workflowState.skipped) || []);

  const applyStartFrom = Boolean(
    normalizedStartFrom &&
    sequence.includes(normalizedStartFrom) &&
    (!workflowState || (!workflowState.current && workflowState.next === normalizedStartFrom))
  );

  const scopedSequence = applyStartFrom
    ? sequence.slice(sequence.indexOf(normalizedStartFrom)).filter(Boolean)
    : sequence;

  const steps = [];
  for (const [index, agent] of scopedSequence.entries()) {
    const meta = STEP_META[agent] || {
      description: `Execute @${agent}`,
      gate_before: null,
      gate_after: null,
      optional: false
    };

    let status = 'pending';
    if (completedSet.has(agent)) status = 'completed';
    else if (skippedSet.has(agent)) status = 'skipped';
    else if (focusStage === agent) status = 'active';

    const predictedBlockers = [];
    if (status !== 'completed' && status !== 'skipped' && meta.gate_before && !isGateApproved(gates, meta.gate_before)) {
      const responsible = GATE_RESPONSIBLE_AGENT[meta.gate_before] || 'previous agent';
      const featureArg = slug ? ` --feature=${quoteCliArg(slug)}` : '';
      predictedBlockers.push(
        `Gate ${meta.gate_before} (${GATE_NAMES[meta.gate_before] || meta.gate_before}) not approved — ` +
        `responsible: ${responsible} — ` +
        `approve with: aioson gate:approve .${featureArg} --gate=${meta.gate_before}`
      );
      if (status === 'pending') status = 'blocked';
    }

    if (status === 'active' && workflowState) {
      const contractCheck = await validateHandoffContract(targetDir, workflowState, agent);
      if (!contractCheck.ok) {
        predictedBlockers.push(...contractCheck.missing);
      }
    }

    const skip = status === 'skipped' || (
      status === 'completed' &&
      inferredCompleted.includes(agent)
    );
    const skipReason = status === 'skipped'
      ? 'workflow state marks this stage as skipped'
      : skip
        ? 'artifacts already satisfy this stage'
        : null;

    steps.push({
      step: index + 1,
      agent,
      description: meta.description,
      gate_before: meta.gate_before,
      gate_after: meta.gate_after,
      optional: Boolean(meta.optional),
      status,
      skip,
      skip_reason: skipReason,
      predicted_blockers: predictedBlockers
    });
  }

  return {
    steps,
    artifacts,
    gates,
    sequence
  };
}

function buildCheckpointPayload(activation, handoff, handoffProtocol) {
  const safeActivation = activation && typeof activation === 'object' ? activation : {};
  return {
    active_stage: safeActivation.agent || null,
    current: safeActivation.current || null,
    next: safeActivation.next || null,
    effective_mode: safeActivation.effectiveMode || null,
    instruction_path: safeActivation.instructionPath || null,
    prompt: safeActivation.prompt || null,
    handoff,
    handoff_protocol: handoffProtocol
  };
}

async function writeExecutionCheckpoint(targetDir, payload) {
  const execPath = path.join(targetDir, EXECUTION_STATE_RELATIVE_PATH);
  const existing = await readJsonIfExists(execPath);
  // History is per-feature: never carry a previous feature's checkpoints into
  // a new feature's scheme.
  const history = existing && existing.feature === payload.feature && Array.isArray(existing.history)
    ? [...existing.history]
    : [];
  if (payload.checkpoint) {
    history.push({
      at: new Date().toISOString(),
      active_stage: payload.checkpoint.active_stage || null,
      next: payload.checkpoint.next || null,
      effective_mode: payload.checkpoint.effective_mode || null,
      handoff_to: payload.checkpoint.handoff && payload.checkpoint.handoff.next_agent
        ? String(payload.checkpoint.handoff.next_agent).replace(/^@/, '')
        : null,
      stop_reason: payload.stopReason || null
    });
  }
  const nextPayload = {
    version: 1,
    feature: payload.feature,
    classification: payload.classification,
    tool: payload.tool,
    requested_mode: payload.requestedMode || null,
    status: payload.status,
    started_at: existing && existing.feature === payload.feature ? existing.started_at : new Date().toISOString(),
    updated_at: new Date().toISOString(),
    resumed_count: existing && existing.feature === payload.feature ? Number(existing.resumed_count || 0) + (payload.resumed ? 1 : 0) : (payload.resumed ? 1 : 0),
    workflow_state_path: STATE_RELATIVE_PATH,
    checkpoint: payload.checkpoint || null,
    status_snapshot: payload.statusSnapshot || null,
    suggestion: payload.suggestion || null,
    resume_command: payload.resumeCommand || null,
    agentic_policy: payload.agenticPolicy || null,
    autopilot_signal: payload.autopilotSignal || null,
    stop_reason: payload.stopReason || null,
    history
  };
  await writeJson(execPath, nextPayload);
  return nextPayload;
}

// The runner's --feature is the selection when several features are in
// progress and nothing else selects one: the snapshot and every transition
// then name it, as a chat's `workflow:next --expect-feature` does. Otherwise
// the binding stays the registry's, as before.
async function runnerSelection(targetDir, slug) {
  if (!slug) return {};
  const modeInfo = await detectWorkflowMode(targetDir).catch(() => null);
  const candidates = modeInfo && Array.isArray(modeInfo.candidates) ? modeInfo.candidates : [];
  return needsSelection(modeInfo) && candidates.includes(slug) ? { 'expect-feature': slug } : {};
}

async function readStatusSnapshot(targetDir, tool, t, slug) {
  return runWorkflowStatus({
    args: [targetDir],
    options: { json: true, tool, ...await runnerSelection(targetDir, slug) },
    logger: { log() {}, error() {} },
    t
  });
}

function parseLaneStatusIndex(fileName) {
  const match = String(fileName || '').match(/^agent-(\d+)\.status\.md$/);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.floor(value);
}

async function readLaneWritePaths(parallelDir, index) {
  const absPath = path.join(parallelDir, `agent-${index}.status.md`);
  try {
    const content = await fs.readFile(absPath, 'utf8');
    return { lane: index, writePathItems: extractStatusWritePathItems(content) };
  } catch {
    return { lane: index, writePathItems: [] };
  }
}

async function runLaneGuardPreflight(targetDir, laneIndex) {
  const parallelDir = path.join(targetDir, PARALLEL_RELATIVE_DIR);
  if (!(await exists(parallelDir))) {
    return { ok: true, skipped: true, reason: 'no_parallel_workspace' };
  }

  let entries;
  try {
    entries = await fs.readdir(parallelDir);
  } catch {
    return { ok: true, skipped: true, reason: 'parallel_dir_unreadable' };
  }

  const laneIndices = entries
    .map(parseLaneStatusIndex)
    .filter((v) => v !== null)
    .sort((a, b) => a - b);

  if (!laneIndices.includes(laneIndex)) {
    return { ok: false, skipped: false, reason: 'lane_not_found', lane: laneIndex };
  }

  const lanes = await Promise.all(laneIndices.map((i) => readLaneWritePaths(parallelDir, i)));
  const conflictReport = collectWritePathConflicts(lanes);
  const laneConflicts = conflictReport.conflicts.filter((c) =>
    Array.isArray(c.lanes) && c.lanes.includes(laneIndex)
  );
  const targetLane = lanes.find((l) => l.lane === laneIndex);
  const writePathCount = targetLane ? targetLane.writePathItems.length : 0;
  const unassigned = writePathCount === 0;

  return {
    ok: laneConflicts.length === 0 && !unassigned,
    skipped: false,
    lane: laneIndex,
    writePathCount,
    unassigned,
    conflictCount: laneConflicts.length,
    conflicts: laneConflicts,
    invalidCount: conflictReport.invalidCount,
    invalidPatterns: conflictReport.invalidPatterns
  };
}

async function performRunnerTransition(targetDir, suggestion, tool, requestedMode, logger, t, slug) {
  if (!suggestion || !suggestion.action) {
    return { ok: false, reason: 'missing_suggestion' };
  }

  if (suggestion.action === 'workflow_complete') {
    return { ok: true, transition: 'complete', result: null };
  }

  if (suggestion.action === 'activate_stage' || suggestion.action === 'continue_stage') {
    const result = await runWorkflowNext({
      args: [targetDir],
      options: {
        tool, ...await runnerSelection(targetDir, slug),
        ...(requestedMode ? { mode: requestedMode } : {}),
        ...(suggestion.agent ? { agent: suggestion.agent } : {})
      },
      logger,
      t
    });
    return {
      ok: true,
      transition: 'activate',
      agent: suggestion.agent || null,
      result
    };
  }

  if (suggestion.action === 'complete_stage' && suggestion.agent) {
    const safeAgent = normalizeAgentName(suggestion.agent);
    const result = await runWorkflowNext({
      args: [targetDir],
      options: {
        tool, ...await runnerSelection(targetDir, slug),
        complete: safeAgent,
        ...(requestedMode ? { mode: requestedMode } : {}),
        ...((safeAgent === 'dev' || safeAgent === 'qa') ? { 'auto-heal': true } : {})
      },
      logger,
      t
    });
    return {
      ok: true,
      transition: 'complete',
      agent: safeAgent,
      result
    };
  }

  return { ok: false, reason: 'unsupported_suggestion_action', action: suggestion.action };
}

// Autopilot never pauses for these, so this payload is how the owner hears them.
function noteOwnerNotice({ result }, notices) {
  const notice = result && result.execution;
  if (notice && notice.advisory && notice.message) notices.push(notice.message);
  // An approved feature whose closing waits for the owner's answer.
  if (result?.closure?.question) notices.push(require('../lib/closure-authority').closureLines(result.closure, result.featureSlug).join('\n'));
}

function runnerClosure(closure, { slug, classification, tool, executionTransitions, ownerNotices, options, logger }) {
  const stop = closure.ok ? (closure.state || 'workflow_complete') : 'closure_pending';
  if (!options.json) logger.log(closure.summary || closure.command || stop);
  return { ok: closure.ok, feature: slug, classification, tool, stop_reason: stop, closure,
    active_stage: null, next_stage: null, transitions: executionTransitions, owner_notices: ownerNotices };
}

function checkRunnerLane(parallelGuard, laneIndex, options, logger) {
  if (parallelGuard && !parallelGuard.ok && !parallelGuard.skipped) {
    if (parallelGuard.reason === 'lane_not_found') {
      const failure = { ok: false, reason: 'parallel_lane_not_found', lane: laneIndex };
      if (options.json) return failure;
      logger.error(`Lane ${laneIndex} not found in parallel workspace.`);
      return failure;
    }
    if (parallelGuard.conflictCount > 0) {
      logger.error(
        `[parallel:guard] Lane ${laneIndex} has ${parallelGuard.conflictCount} write-scope conflict(s) with other lanes. Proceeding with warning.`
      );
    }
    if (parallelGuard.unassigned) {
      logger.error(
        `[parallel:guard] Lane ${laneIndex} has no write paths declared. Run parallel:assign before executing.`
      );
    }
  }

  return null;
}

async function runWorkflowExecute({ args, options = {}, logger }) {
  const targetDir = resolveTargetDir(args);
  const slug = options.feature ? String(options.feature).trim() : null;
  const tool = options.tool ? String(options.tool).trim() : 'claude';
  const requestedMode = options.mode ? String(options.mode).trim() : null;
  const dryRun = Boolean(options['dry-run'] || options.dry);
  // --step (disarm) is by definition record-only: it writes the disarmed scheme
  // and never drives stage transitions, with or without an explicit --seed.
  const seedOnly = Boolean(options.seed || options['seed-only'] || options.step);
  const startFrom = options['start-from'] ? String(options['start-from']).trim() : null;
  const skipOptional = Boolean(options['skip-optional']);
  const hasExplicitMaxCheckpoints = Object.hasOwn(options, 'max-checkpoints');
  const parsedMaxCheckpoints = Number.parseInt(String(options['max-checkpoints'] || ''), 10);
  let maxCheckpoints = hasExplicitMaxCheckpoints && Number.isInteger(parsedMaxCheckpoints) && parsedMaxCheckpoints > 0
    ? parsedMaxCheckpoints
    : null;
  const parsedLane = options.lane !== undefined ? Number(options.lane) : null;
  const laneIndex = Number.isInteger(parsedLane) && parsedLane > 0 ? parsedLane : null;
  const t = (key, payload) => payload?.agent || payload?.stage || key;

  if (!slug) {
    if (options.json) return { ok: false, reason: 'missing_feature' };
    logger.log('--feature=<slug> is required.');
    return { ok: false };
  }
  const featureValidation = validateFeatureSlug(slug);
  if (!featureValidation.ok) {
    const failure = {
      ok: false,
      reason: featureValidation.reason,
      feature: slug
    };
    if (!options.json) logger.error(`Invalid feature slug: ${slug}`);
    return failure;
  }

  let classification = options.classification ? String(options.classification).toUpperCase() : null;
  if (!classification) classification = await detectClassification(targetDir, slug);
  if (!classification) classification = 'SMALL';
  classification = normalizeClassification(classification, 'SMALL');
  let agenticPolicy = buildAgenticPolicy(options, classification);

  const autonomyProtocol = await readAutonomyProtocol(targetDir);
  const toolPolicy = getToolPolicy(autonomyProtocol, tool);
  if (requestedMode === 'headless' && !canRunHeadless(toolPolicy)) {
    const failure = { ok: false, reason: 'headless_not_supported', tool };
    if (options.json) return failure;
    logger.error(`Tool ${tool} does not support headless mode. Fallback required.`);
    return failure;
  }

  const parallelGuard = laneIndex !== null
    ? await runLaneGuardPreflight(targetDir, laneIndex)
    : null;

  let agentExecution = await loadManifest(targetDir, slug);
  if (!dryRun && !agentExecution.exists) {
    await initManifest(targetDir, slug, tool, {
      cycleLimits: requestedCycleLimits(options)
    });
    agentExecution = await loadManifest(targetDir, slug);
  }
  if (agentExecution.exists && !agentExecution.ok) {
    const failure = { ok: false, reason: 'agent_execution_manifest_invalid', errors: agentExecution.errors, manifest_path: agentExecution.path };
    if (!options.json) logger.error(`Invalid agent execution manifest: ${agentExecution.path}`);
    return failure;
  }
  const effectiveExecutionManifest = agentExecution.exists && agentExecution.ok
    ? agentExecution.manifest
    : executionDefaults(slug, tool);
  const orchestrationPolicy = resolveOrchestrationPolicy(effectiveExecutionManifest);
  let autopilotSignal = await resolveAutopilotSignal(targetDir, {
    slug,
    auto: options.auto === true || isAgenticRequested(options),
    step: options.step === true
  });
  // Dry-run does not create the manifest, but its preview must match the v2
  // manifest that a real run would create. Direct --step remains the highest
  // precedence boundary.
  if (!agentExecution.exists && !autopilotSignal.enabled && options.step !== true && orchestrationPolicy.mode === 'autopilot') {
    autopilotSignal = { enabled: true, source: 'agent_execution_default' };
  }
  if (!agenticPolicy && autopilotSignal.enabled) {
    agenticPolicy = buildAgenticPolicy({ agentic: true }, classification);
    agenticPolicy.source = autopilotSignal.source || 'effective_autopilot';
  }
  if (agentExecution.exists && agentExecution.ok) {
    agenticPolicy = applyManifestLimitsToPolicy(agenticPolicy, agentExecution.manifest);
  }
  if (maxCheckpoints === null) {
    maxCheckpoints = seedOnly || !autopilotSignal.enabled
      ? 1
      : orchestrationPolicy.max_checkpoints;
  }

  const laneFailure = checkRunnerLane(parallelGuard, laneIndex, options, logger);
  if (laneFailure) return laneFailure;

  const seeded = dryRun
    ? await previewFeatureWorkflowState(targetDir, slug, classification, startFrom)
    : await seedWithLock(targetDir, slug, classification, startFrom);
  if (!seeded.ok) {
    if (options.json) return seeded;
    logger.error(
      `Another active feature workflow is in progress: ${seeded.active_feature} (@${seeded.active_stage}).`
    );
    return seeded;
  }
  if (!options.json) for (const line of formatSeedBindingLines(seeded.binding)) logger.log(line);

  const planData = await buildExecutionPlan(targetDir, slug, classification, seeded.state, startFrom);
  for (const step of planData.steps) {
    const manifest = await readAgentManifest(targetDir, step.agent);
    step.effective_mode = resolveEffectiveMode({
      protocol: autonomyProtocol,
      tool,
      agentId: step.agent,
      manifest,
      requestedMode
    });
  }

  const activePlan = planData.steps.filter((step) => step.status !== 'completed' && !(skipOptional && step.optional));
  const blockedSteps = planData.steps.filter((step) => step.predicted_blockers.length > 0);
  const statusSnapshot = dryRun
    ? buildDryRunStatusSnapshot({ targetDir, slug, classification, workflowState: seeded.state, planData, tool })
    : await readStatusSnapshot(targetDir, tool, t, slug);
  const resumeCommand = [
    'aioson',
    'workflow:execute',
    quoteCliArg(targetDir),
    `--feature=${quoteCliArg(slug)}`,
    `--tool=${quoteCliArg(tool)}`,
    ...(requestedMode ? [`--mode=${quoteCliArg(requestedMode)}`] : []),
    ...(maxCheckpoints !== 1 ? [`--max-checkpoints=${quoteCliArg(maxCheckpoints)}`] : []),
    // A seed run must resume as a seed run — `--agentic` (the CLI-advancing
    // runner) is the opposite of the seed-only contract. A disarm run keeps
    // its --step so replaying it never re-arms the scheme.
    ...(seedOnly ? ['--seed'] : agenticPolicy && agenticPolicy.enabled ? ['--agentic'] : []),
    ...(options.step ? ['--step'] : []),
    ...(!agentExecution.exists && agenticPolicy && agenticPolicy.review_cycle && agenticPolicy.review_cycle.max_dev_qa_cycles !== DEFAULT_AGENTIC_MAX_CYCLES
      ? [`--max-dev-qa-cycles=${quoteCliArg(agenticPolicy.review_cycle.max_dev_qa_cycles)}`]
      : []),
    ...(!agentExecution.exists && agenticPolicy && agenticPolicy.review_cycle && agenticPolicy.review_cycle.max_tester_correction_cycles !== DEFAULT_AGENTIC_MAX_CYCLES
      ? [`--max-tester-cycles=${quoteCliArg(agenticPolicy.review_cycle.max_tester_correction_cycles)}`]
      : []),
    ...(!agentExecution.exists && agenticPolicy && agenticPolicy.review_cycle && agenticPolicy.review_cycle.max_pentester_correction_cycles !== DEFAULT_AGENTIC_MAX_CYCLES
      ? [`--max-pentester-cycles=${quoteCliArg(agenticPolicy.review_cycle.max_pentester_correction_cycles)}`]
      : [])
  ].join(' ');

  if (dryRun) {
    const result = {
      ok: true,
      feature: slug,
      classification,
      tool,
      requested_mode: requestedMode,
      dry_run: true,
      resumed: seeded.resumed,
      binding: seeded.binding || null,
      state_path: seeded.statePath,
      execution_state_path: EXECUTION_STATE_RELATIVE_PATH,
      max_checkpoints: maxCheckpoints,
      steps: planData.steps,
      active_steps: activePlan.length,
      blocked_steps: blockedSteps.length,
      gates: planData.gates,
      status_snapshot: statusSnapshot,
      suggestion: statusSnapshot && statusSnapshot.suggestion ? statusSnapshot.suggestion : null,
      resume_command: resumeCommand,
      agentic_policy: agenticPolicy,
      autopilot_signal: autopilotSignal,
      orchestration_policy: orchestrationPolicy,
      agent_execution: agentExecution.exists ? { path: agentExecution.path, digest: agentExecution.digest } : { source: 'legacy' },
      parallel_guard: parallelGuard
    };

    if (options.json) return result;

    logger.log('');
    logger.log(`Workflow Execution Plan — ${slug} (${classification})`);
    logger.log(BAR);
    for (const step of planData.steps) {
      const gateInfo = step.gate_after ? ` → Gate ${step.gate_after}` : '';
      const statusInfo = `[${step.status}]`;
      const modeInfo = step.effective_mode ? ` [mode=${step.effective_mode}]` : '';
      logger.log(`Step ${step.step}: @${step.agent} ${statusInfo} — ${step.description}${gateInfo}${modeInfo}`);
      for (const blocker of step.predicted_blockers) {
        logger.log(`  - blocker: ${blocker}`);
      }
    }
    logger.log('');
    logger.log(`Blocked steps: ${blockedSteps.length} | Remaining: ${activePlan.length}`);
    logger.log(`Resume state: ${seeded.resumed ? 'existing workflow state reused' : 'new workflow state seeded'}`);
    if (statusSnapshot && statusSnapshot.suggestion && statusSnapshot.suggestion.command) {
      logger.log(`Suggested command: ${statusSnapshot.suggestion.command}`);
    }
    for (const line of formatAgenticPolicyLines(agenticPolicy)) logger.log(line);
    logger.log('');
    return result;
  }

  // --seed: persist the workflow.state.json + workflow-execute.json (with an
  // enabled agentic_policy) and STOP. Unlike a full run, it does not drive stage
  // transitions from the CLI — in an interactive Claude Code session the agents
  // themselves follow the scheme. This is what the spec->dev handoff calls so a
  // feature built the normal way carries the autopilot contract without the user
  // running anything. Idempotent: re-seeding the same slug reuses existing state.
  if (seedOnly) {
    const handoff = await readHandoff(targetDir);
    const handoffProtocol = await readHandoffProtocol(targetDir);
    const nextStage = seeded.state ? (seeded.state.current || seeded.state.next || null) : null;
    const stopReason = deriveRunnerStopReason({
      suggestion: statusSnapshot && statusSnapshot.suggestion,
      transitionCount: 0,
      maxCheckpoints,
      seedOnly: true,
      step: options.step === true
    });
    const executionState = await writeExecutionCheckpoint(targetDir, {
      feature: slug,
      classification,
      tool,
      requestedMode,
      resumed: seeded.resumed,
      status: nextStage ? 'active' : 'completed',
      checkpoint: buildCheckpointPayload(null, handoff, handoffProtocol),
      statusSnapshot,
      suggestion: statusSnapshot && statusSnapshot.suggestion ? statusSnapshot.suggestion : null,
      resumeCommand,
      agenticPolicy,
      autopilotSignal,
      stopReason
    });

    const result = {
      ok: true,
      feature: slug,
      classification,
      tool,
      requested_mode: requestedMode,
      seeded: true,
      resumed: seeded.resumed,
      binding: seeded.binding || null,
      state_path: seeded.statePath,
      execution_state_path: EXECUTION_STATE_RELATIVE_PATH,
      next_stage: nextStage,
      checkpoint: executionState.checkpoint,
      execution_state: executionState,
      status_snapshot: statusSnapshot,
      suggestion: statusSnapshot && statusSnapshot.suggestion ? statusSnapshot.suggestion : null,
      resume_command: resumeCommand,
      agentic_policy: agenticPolicy,
      autopilot_signal: autopilotSignal,
      orchestration_policy: orchestrationPolicy,
      stop_reason: stopReason,
      agent_execution: { path: agentExecution.path, digest: agentExecution.digest },
      parallel_guard: parallelGuard
    };

    if (options.json) return result;

    logger.log('');
    logger.log(`Agentic workflow scheme seeded → ${EXECUTION_STATE_RELATIVE_PATH}`);
    logger.log(`Feature: ${slug} (${classification})   Next stage: @${nextStage || 'none'}`);
    logger.log(
      `Autopilot: ${agenticPolicy && agenticPolicy.enabled
        ? 'enabled — interactive agents run the chain through QA and close the approved feature'
        : 'disabled'}`
    );
    logger.log(`Stop reason: ${stopReason}`);
    for (const line of formatAgenticPolicyLines(agenticPolicy)) logger.log(line);
    logger.log('');
    return result;
  }

  const executionTransitions = [];
  let activation = null;
  let currentStatus = statusSnapshot;
  const ownerNotices = [];

  for (let index = 0; index < maxCheckpoints; index += 1) {
    const suggestion = currentStatus && currentStatus.suggestion ? currentStatus.suggestion : null;
    let transitionResult;

    try {
      transitionResult = await performRunnerTransition(
        targetDir,
        suggestion,
        tool,
        requestedMode,
        logger,
        t, slug
      );
    } catch (error) {
      const failure = {
        ok: false,
        reason: 'workflow_next_failed',
        feature: slug,
        classification,
        message: error.message,
        transitions: executionTransitions
      };
      if (options.json) return failure;
      logger.error(error.message);
      return failure;
    }

    if (!transitionResult.ok) {
      const failure = {
        ok: false,
        reason: transitionResult.reason || 'runner_transition_failed',
        feature: slug,
        classification,
        transitions: executionTransitions
      };
      if (options.json) return failure;
      logger.error(`Runner transition failed: ${failure.reason}`);
      return failure;
    }

    if (transitionResult.transition === 'complete' && !transitionResult.result) break;

    activation = transitionResult.result || activation;
    noteOwnerNotice(transitionResult, ownerNotices);
    executionTransitions.push({
      index: index + 1,
      transition: transitionResult.transition,
      agent: transitionResult.agent || null,
      active_stage: activation && activation.agent ? activation.agent : null,
      next_stage: activation && activation.next ? activation.next : null,
      completed_stage: activation && activation.completedStage ? activation.completedStage : null
    });

    // Final QA already retired the binding. A new checkpoint here would
    // resurrect it or start a different feature under this one's policy.
    if (activation?.closure?.attempted) {
      return runnerClosure(activation.closure, { slug, classification, tool, executionTransitions, ownerNotices, options, logger });
    }

    currentStatus = await readStatusSnapshot(targetDir, tool, t, slug);

    const nextSuggestion = currentStatus && currentStatus.suggestion ? currentStatus.suggestion : null;
    if (!nextSuggestion || nextSuggestion.action === 'continue_stage' || nextSuggestion.action === 'workflow_complete') {
      break;
    }
  }

  const handoff = await readHandoff(targetDir);
  const handoffProtocol = await readHandoffProtocol(targetDir);
  const refreshedStatus = currentStatus || await readStatusSnapshot(targetDir, tool, t, slug);
  const stopReason = deriveRunnerStopReason({
    suggestion: refreshedStatus && refreshedStatus.suggestion,
    transitionCount: executionTransitions.length,
    maxCheckpoints
  });
  const executionState = await writeExecutionCheckpoint(targetDir, {
    feature: slug,
    classification,
    tool,
    requestedMode,
    resumed: seeded.resumed,
    status: activation && activation.agent ? 'active' : 'completed',
    checkpoint: buildCheckpointPayload(activation, handoff, handoffProtocol),
    statusSnapshot: refreshedStatus,
    suggestion: refreshedStatus && refreshedStatus.suggestion ? refreshedStatus.suggestion : null,
    resumeCommand,
    agenticPolicy,
    autopilotSignal,
    stopReason
  });

  const result = {
    ok: true,
    feature: slug,
    classification,
    tool,
    requested_mode: requestedMode,
    resumed: seeded.resumed,
    binding: seeded.binding || null,
    state_path: seeded.statePath,
    execution_state_path: EXECUTION_STATE_RELATIVE_PATH,
    max_checkpoints: maxCheckpoints,
    checkpoint: executionState.checkpoint,
    execution_state: executionState,
    status_snapshot: refreshedStatus,
    suggestion: refreshedStatus && refreshedStatus.suggestion ? refreshedStatus.suggestion : null,
    resume_command: resumeCommand,
    agentic_policy: agenticPolicy,
    autopilot_signal: autopilotSignal,
    orchestration_policy: orchestrationPolicy,
    stop_reason: stopReason,
    owner_notices: ownerNotices,
    transitions: executionTransitions,
    active_stage: activation && activation.agent ? activation.agent : null,
    next_stage: activation && activation.next ? activation.next : null,
    handoff,
    handoff_protocol: handoffProtocol,
    parallel_guard: parallelGuard
  };

  if (!options.json) {
    logger.log('');
    logger.log(`Workflow checkpoint stored at ${EXECUTION_STATE_RELATIVE_PATH}`);
    logger.log(`Feature: ${slug}`);
    logger.log(`Resumed: ${seeded.resumed ? 'yes' : 'no'}`);
    logger.log(`Stop reason: ${stopReason}`);
  }

  return result;
}

module.exports = {
  EXECUTION_STATE_RELATIVE_PATH,
  buildAgenticPolicy,
  buildExecutionPlan,
  deriveRunnerStopReason,
  quoteCliArg,
  seedFeatureWorkflowState: seedWithLock,
  runWorkflowExecute
};
