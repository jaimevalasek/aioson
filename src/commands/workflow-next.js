'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { getAgentDefinition, resolveInstructionPath, buildAgentPrompt, canonicalAgentId, isRetiredAgentId } = require('../agents');
const { normalizeInteractionLanguage } = require('../locales');
const { validateProjectContextFile, getInteractionLanguage } = require('../context');
const { exists, ensureDir } = require('../utils');
const { syncWorkflowRuntime } = require('../execution-gateway');
const { writeHandoff, buildWorkflowHandoff, buildWorkflowHandoffProtocol } = require('../session-handoff');
const { runTechnicalGate, formatGateError } = require('../workflow-gates');
const { buildTestBriefing } = require('../test-briefing');
const { validateHandoffContract, formatContractError, getBlockingRevisions, parseFrontmatterValue } = require('../handoff-contract');
const { buildPathGuardBlock } = require('../path-guard');
const { logError, buildHealingPrompt } = require('../self-healing');
const { validateHandoffProtocol } = require('../handoff-validator');
const { readAutonomyProtocol, resolveEffectiveMode } = require('../autonomy-policy');
const { readAgentManifest, buildAgentCapabilitySummary } = require('../agent-manifests');
const { resolveAutopilotSignal } = require('../autopilot-signal');
const { runMemoryReflectPrepare } = require('./memory-reflect-prepare');
const { runReviewCycle } = require('./review-cycle');
const { inspectStagedChanges } = require('../lib/git-commit-guard');
const { readDecisionCheckpoint } = require('../lib/decision-checkpoint');
const { emitSecurityRuntimeEvent } = require('../lib/security/runtime-events');
const { protectionLines } = require('../lib/security/app-protection');
const { buildChainActivationContext, inspectChainHandoffGate } = require('../neural-chain-activation');
const { buildAgentContextActivation } = require('../agent-context-activation');
const dossierBootstrap = require('../dossier/dossier-bootstrap');
const dossierStore = require('../dossier/store');
const { emitDossierEvent } = require('../lib/dossier-telemetry');
const {
  contractChecksSummary,
  evaluateContractIntegrityGate,
  formatContractIntegrityGateError
} = require('../harness/contract-integrity-gate');
const { recordRound, startCorrection, onlyOldMinorFindings, describeLastRound, recurringLine } = require('../lib/qa-rounds');
const { runSpecAnalyze } = require('./spec-analyze');
const { validateFeatureSlug } = require('../verification/path-policy');
const {
  FEATURE_WORKFLOW_BY_CLASSIFICATION,
  copyWorkflowMap
} = require('../workflow-profile');
const { reviewStatus } = require('../review-intelligence/engine');
const { validateCurrentSheldonReview } = require('../lib/sheldon-review');
const { inspectTemplateVersion } = require('../template-version-status');
const { resolveTargetDir } = require('../lib/project-root');

const { resolveActiveFeature, describeHolder } = require('./feature-current');
const { featureDevStateRel, readProjectPulse } = require('../preflight-engine');
const { withWorkflowLock, writeWorkflowState, featureStateArchivePath, hasWorkflowProgress, readArchivedFeatureState, archiveFeatureState, bindingMovedEvent, describeBindingRegistry } = require('../lib/workflow-binding');

const STATE_RELATIVE_PATH = '.aioson/context/workflow.state.json';
const CONFIG_RELATIVE_PATH = '.aioson/context/workflow.config.json';
const EVENTS_RELATIVE_PATH = '.aioson/context/workflow.events.jsonl';

const DEFAULT_FEATURE_WORKFLOW_BY_CLASSIFICATION = copyWorkflowMap(
  FEATURE_WORKFLOW_BY_CLASSIFICATION
);

// Stages eligible for autopilot handoff — the FULL feature chain (see
// .aioson/docs/autopilot-handoff.md). Activation = auto_handoff: true in
// project.context.md OR the seeded scheme (resolveAutopilotSignal). Two segments:
//   1. PRD → independent Sheldon review → plan → dev chain. Other specialists
//      remain explicit/evidence-triggered detours.
//   2. post-dev review cycle: @dev → initial @qa → enabled @tester/@pentester
//      (when their @qa triggers fire) → final @qa → enabled @validator → STOPS
//      before the feature closes.
const AUTOPILOT_HANDOFF_STAGES = new Set([
  'product', 'sheldon', 'planner', 'orchestrator',
  'dev', 'qa', 'tester', 'pentester', 'validator'
]);

function normalizeAgentName(input) {
  return String(input || '')
    .trim()
    .toLowerCase()
    .replace(/^@/, '');
}

function normalizeClassification(value, fallback = 'MICRO') {
  const text = String(value || '').trim().toUpperCase();
  if (text === 'MICRO' || text === 'SMALL' || text === 'MEDIUM') return text;
  return fallback;
}

function readExpectedFeature(options = {}) {
  const hasKebab = Object.prototype.hasOwnProperty.call(options, 'expect-feature');
  const hasCamel = Object.prototype.hasOwnProperty.call(options, 'expectFeature');
  if (!hasKebab && !hasCamel) return { provided: false, featureSlug: null };

  const raw = hasKebab ? options['expect-feature'] : options.expectFeature;
  const value = String(raw === true ? '' : raw || '').trim().toLowerCase();
  if (value === 'none' || value === 'project') {
    return { provided: true, featureSlug: null };
  }
  const validation = validateFeatureSlug(value);
  if (!validation.ok) {
    const error = new Error(
      `[workflow:next] Invalid --expect-feature value "${String(raw)}". Use a feature slug or "none" for project mode.`
    );
    error.code = 'WORKFLOW_EXPECT_FEATURE_INVALID';
    throw error;
  }
  return { provided: true, featureSlug: validation.feature_slug };
}

function assertExpectedFeature(state, options = {}, binding = null) {
  const expected = readExpectedFeature(options);
  if (!expected.provided) return expected;

  const activeFeature = state && state.mode === 'feature'
    ? String(state.featureSlug || '').trim() || null
    : null;
  if (expected.featureSlug === activeFeature) return expected;

  const registryLine = describeBindingRegistry(binding, activeFeature);
  const error = new Error(
    [
      '[workflow:next] Workflow binding mismatch — activation aborted before agent routing.',
      `Expected feature: ${expected.featureSlug || '(project mode)'}`,
      `Active workflow: ${activeFeature || '(project mode)'}`,
      registryLine,
      'Reclassify the current request first. Use Dev Simple Plan without workflow:next for unrelated bounded work, or pass the active feature slug only after confirming continuation.'
    ].filter(Boolean).join('\n')
  );
  error.code = 'WORKFLOW_FEATURE_MISMATCH';
  error.expectedFeature = expected.featureSlug;
  error.activeFeature = activeFeature;
  throw error;
}

function ensureSheldonBeforePlanner(sequence) {
  const normalized = (Array.isArray(sequence) ? sequence : [])
    .map(normalizeAgentName)
    .filter((stage) => stage && !isRetiredAgentId(stage));
  const productIndex = normalized.indexOf('product');
  const plannerIndex = normalized.indexOf('planner');
  if (productIndex === -1 || plannerIndex === -1 || plannerIndex < productIndex) return normalized;
  const withoutSheldon = normalized.filter((stage) => stage !== 'sheldon');
  withoutSheldon.splice(withoutSheldon.indexOf('planner'), 0, 'sheldon');
  return withoutSheldon;
}

function buildDefaultWorkflowConfig() {
  return {
    version: 1,
    project: {
      MICRO: ['setup', 'product', 'sheldon', 'planner', 'dev', 'qa'],
      SMALL: ['setup', 'product', 'sheldon', 'planner', 'dev', 'qa'],
      MEDIUM: ['setup', 'product', 'sheldon', 'planner', 'dev', 'qa']
    },
    feature: DEFAULT_FEATURE_WORKFLOW_BY_CLASSIFICATION,
    rules: {
      required: ['sheldon', 'dev'],
      allowDetours: true
    }
  };
}

function parseFeaturesMarkdown(markdown) {
  return String(markdown || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => line.startsWith('|'))
    .map((line) => line.split('|').map((part) => part.trim()))
    .filter((parts) => parts.length >= 5)
    .map((parts) => ({
      slug: parts[1],
      status: parts[2],
      started: parts[3],
      completed: parts[4]
    }))
    .filter((row) => row.slug && row.slug !== 'slug')
    .filter((row) => !/^-+$/ .test(row.slug));
}

function chooseActiveFeature(features, preferredSlug = null) {
  const activeFeatures = (features || []).filter((feature) => feature.status === 'in_progress');
  if (preferredSlug) {
    const preferred = activeFeatures.find((feature) => feature.slug === preferredSlug);
    if (preferred) return preferred;
  }
  return activeFeatures.length > 0 ? activeFeatures[activeFeatures.length - 1] : null;
}

async function readJsonIfExists(filePath) {
  if (!(await exists(filePath))) return null;
  const content = await fs.readFile(filePath, 'utf8');
  return JSON.parse(content);
}

async function collectHandoffArtifactUris(targetDir, state, completedStage, technicalGate = null) {
  const slug = state.featureSlug;
  const addedAt = new Date().toISOString();
  const candidate = (relativePath, kind) => ({
    path: relativePath,
    kind,
    agent: completedStage,
    added_at: addedAt
  });
  const candidates = [];

  if (slug) {
    const prd = `.aioson/context/prd-${slug}.md`;
    const briefing = `.aioson/briefings/${slug}/briefings.md`;
    const prototype = `.aioson/briefings/${slug}/prototype.html`;
    const prototypeManifest = `.aioson/briefings/${slug}/prototype-manifest.md`;
    const plan = `.aioson/context/implementation-plan-${slug}.md`;
    const dossier = `.aioson/context/features/${slug}/dossier.md`;
    const mapping = `mappings/${slug}/continuity.md`;

    if (completedStage === 'product' || completedStage === 'sheldon') {
      candidates.push(
        candidate(prd, 'prd'),
        candidate(briefing, 'briefing'),
        candidate(prototype, 'prototype'),
        candidate(prototypeManifest, 'manifest')
      );
      if (completedStage === 'sheldon') {
        try {
          const status = await reviewStatus({ rootDir: targetDir, featureSlug: slug });
          const sheldon = (status.agents || []).find((item) => item.agent === 'sheldon');
          if (sheldon?.report_path) candidates.push(candidate(sheldon.report_path, 'evidence'));
        } catch {
          // The handoff contract owns the blocking review check.
        }
      }
    } else if (completedStage === 'planner') {
      candidates.push(candidate(prd, 'prd'), candidate(plan, 'plan'));
    } else if (completedStage === 'dev') {
      candidates.push(
        candidate(plan, 'plan'),
        candidate('.aioson/context/dev-state.md', 'evidence'),
        candidate(dossier, 'dossier')
      );
    } else if (completedStage === 'qa') {
      candidates.push(candidate(`.aioson/context/qa-report-${slug}.md`, 'qa_report'));
      if (technicalGate?.evidence_path) {
        candidates.push(candidate(technicalGate.evidence_path, 'evidence'));
      }
    }
    candidates.push(candidate(mapping, 'mapping'));
  } else if (completedStage === 'setup') {
    candidates.push(candidate('.aioson/context/project.context.md', 'other'));
  } else if (completedStage === 'product') {
    candidates.push(candidate('.aioson/context/prd.md', 'prd'));
  } else if (completedStage === 'planner') {
    candidates.push(candidate('.aioson/context/implementation-plan.md', 'plan'));
  }

  const present = [];
  for (const item of candidates) {
    if (await exists(path.join(targetDir, item.path))) present.push(item);
  }
  return present;
}

async function appendJsonLine(filePath, payload) {
  await ensureDir(path.dirname(filePath));
  await fs.appendFile(filePath, `${JSON.stringify(payload)}\n`, 'utf8');
}

function buildWorkflowEventMessage({ created, state, activation, completedStage, options }) {
  const requestedAgent = options.requestedAgent ? normalizeAgentName(options.requestedAgent) : null;
  if (requestedAgent && activation.agent && requestedAgent !== activation.agent) {
    return `Workflow enforced @${activation.agent} after direct request for @${requestedAgent}.`;
  }
  if (completedStage && activation.agent) {
    return `Completed @${completedStage}. Next stage ready: @${activation.agent}.`;
  }
  if (completedStage && !activation.agent) {
    return `Completed @${completedStage}. Workflow has no pending stage.`;
  }
  if (state.detour && state.detour.active) {
    return `Detour started with @${state.detour.agent}. Return to ${
      state.detour.returnTo ? `@${state.detour.returnTo}` : 'the main flow'
    }.`;
  }
  if (options.skip && activation.agent) {
    return `Workflow advanced to @${activation.agent} after skip.`;
  }
  if (activation.agent) {
    return created
      ? `Workflow initialized at @${activation.agent}.`
      : `Stage @${activation.agent} is active.`;
  }
  return 'Workflow has no pending stage.';
}

function buildWorkflowEventType({ completedStage, state, activation, options }) {
  const requestedAgent = options.requestedAgent ? normalizeAgentName(options.requestedAgent) : null;
  if (requestedAgent && activation.agent && requestedAgent !== activation.agent) return 'routed';
  if (completedStage) return 'completed';
  if (state.detour && state.detour.active) return 'workflow';
  if (options.skip) return 'workflow';
  if (activation.agent) return 'start';
  return 'workflow';
}

async function appendWorkflowEvent(targetDir, payload) {
  const eventsPath = path.join(targetDir, EVENTS_RELATIVE_PATH);
  await appendJsonLine(eventsPath, payload);
  return eventsPath;
}

async function readWorkflowConfig(targetDir) {
  const configPath = path.join(targetDir, CONFIG_RELATIVE_PATH);
  const userConfig = await readJsonIfExists(configPath);
  const base = buildDefaultWorkflowConfig();
  if (!userConfig || typeof userConfig !== 'object') {
    return { configPath, config: base, exists: false };
  }

  const merged = {
    ...base,
    ...userConfig,
    project: {
      ...base.project,
      ...(userConfig.project || {})
    },
    feature: {
      ...base.feature,
      ...(userConfig.feature || {})
    },
    rules: {
      ...base.rules,
      ...(userConfig.rules || {})
    }
  };
  for (const classification of ['MICRO', 'SMALL', 'MEDIUM']) {
    merged.project[classification] = ensureSheldonBeforePlanner(merged.project[classification]);
    merged.feature[classification] = ensureSheldonBeforePlanner(merged.feature[classification]);
  }
  merged.rules.required = Array.from(new Set([
    ...((Array.isArray(merged.rules.required) ? merged.rules.required : []).map(normalizeAgentName)),
    'sheldon',
    'dev'
  ]));

  return { configPath, config: merged, exists: true };
}

async function resolveLocaleForTarget(targetDir, options) {
  const fromOption = options.language || options.lang;
  if (fromOption) return normalizeInteractionLanguage(fromOption);

  const context = await validateProjectContextFile(targetDir);
  if (context.parsed && context.data) {
    return getInteractionLanguage(context.data, 'en');
  }

  return 'en';
}

async function resolveExistingInstructionPath(targetDir, agent, locale) {
  const candidate = resolveInstructionPath(agent, locale);
  const candidateAbs = path.join(targetDir, candidate);
  if (await exists(candidateAbs)) return candidate;
  return agent.path;
}

// The feature this session or the pulse names waits for the owner: the last
// handoff and the registry order would bind whatever else is in progress in
// its place, so it travels with the features that can be picked instead.
function parkedBinding(registry, activeFeature) {
  const awaiting = (activeFeature && registry?.awaiting_validation) || null;
  return { awaiting, candidates: awaiting ? awaiting.in_progress : registry?.candidates };
}

// The feature registry binds the workflow: project-pulse.md `active_feature`
// is the single source of truth `feature:current` answers from, and the
// workflow once kept its own — the pulse moved to a new feature, the
// workflow stayed on the previous one, and `workflow:next` without
// --expect-feature answered about the wrong feature with a true-looking
// "already completed". The pulse wins when it names a feature in progress;
// the last handoff, then the last feature in progress, are the fallbacks.
async function detectWorkflowMode(targetDir) {
  const featuresPath = path.join(targetDir, '.aioson/context/features.md');
  const handoffPath = path.join(targetDir, '.aioson/context/last-handoff.json');
  const featuresMarkdown = await fs.readFile(featuresPath, 'utf8').catch(() => '');
  const features = parseFeaturesMarkdown(featuresMarkdown);
  const lastHandoff = await readJsonIfExists(handoffPath).catch(() => null);
  let registry = null;
  try {
    registry = await resolveActiveFeature(targetDir);
  } catch {
    registry = null;
  }
  const registrySource = registryBindingSource(registry);
  const registrySlug = registrySource ? registry.slug : null;
  const registryFeature = registrySlug
    ? (features || []).find((feature) => feature.slug === registrySlug && feature.status === 'in_progress') || null
    : null;
  const preferredSlug = registryFeature
    ? registryFeature.slug
    : (lastHandoff && lastHandoff.feature_slug ? lastHandoff.feature_slug : null);
  const activeFeature = chooseActiveFeature(features, preferredSlug);
  const registryFields = { registry: registrySlug, registry_source: registrySource, ...parkedBinding(registry, activeFeature), held: heldBinding(registry) };

  if (activeFeature) {
    return {
      mode: 'feature',
      featureSlug: activeFeature.slug,
      features,
      binding_source: registryFeature ? registrySource : (lastHandoff && lastHandoff.feature_slug === activeFeature.slug ? 'last-handoff' : 'features.md'),
      ...registryFields,
      pulse_by: await bindingPulseWriter(targetDir, registryFeature, registrySource)
    };
  }

  return {
    mode: 'project',
    featureSlug: null,
    features,
    binding_source: null,
    ...registryFields,
    pulse_by: null
  };
}

// Where the registry's feature comes from, when it may bind the workflow.
// Inside a live session the registry is that session's own feature
// (feature:current, source `session`), and in a host chat the feature that
// chat named (`chat`): two chats on two features each move the binding to
// their own, and the other's progress waits archived. A lane worker's is
// the feature its session dispatched it for (`lane`, bound as that session's).
function registryBindingSource(registry) {
  if (!registry || !registry.slug || !['pulse', 'session', 'chat', 'lane'].includes(registry.source)) return null;
  return registry.source === 'lane' ? 'session' : registry.source;
}

// A session that named no feature, where the feature the project points at
// — the pulse, the single row in progress, or one of several — is another
// session's front (feature:current `held_by_*`): the fallbacks would hand it
// that front (the last handoff and features.md are one per project). The
// loader refuses to bind; this caller-neutral answer keeps the fallback's
// slug for callers that only compare against it. Null when nothing is held.
function heldBinding(registry) {
  const holder = registry && registry.ambiguous ? (registry.held_by_other_chat || registry.held_by_other_session) : null;
  if (!holder) return null;
  return {
    feature: holder.feature,
    kind: registry.held_by_other_chat ? 'chat' : 'live',
    ...(registry.held_by_other_chat ? { chat: holder.chat, hosts: holder.hosts } : { session: holder.session, agent: holder.agent }),
    minutes_ago: holder.minutes_ago,
    own_source: registry.source,
    candidates: Array.isArray(registry.candidates) ? registry.candidates : [],
    hint: registry.hint || null
  };
}

// Who last wrote the pulse the binding follows: a mismatch against it is,
// with two chats on one folder, the other chat having moved it.
function bindingPulseWriter(targetDir, registryFeature, registrySource) {
  return registryFeature && registrySource === 'pulse' ? readPulseWriter(targetDir) : null;
}

// The refusal a held binding gets wherever the loader would persist it.
function heldBindingError(held) {
  const free = held.candidates.length > 0 ? ` In progress and nobody else's: ${held.candidates.join(', ')}.` : '';
  const error = new Error([
    '[workflow:next] This session named no feature and another session has work in progress here. Select the feature before routing.',
    `Recent activity: ${held.feature} (${describeHolder(held)}).`,
    `Use the feature named in the request or kickoff, asking only if neither names one. Run \`aioson workflow:next . --expect-feature=<slug>\`: it binds this session to that feature first.${free}`
  ].join('\n'));
  error.code = 'WORKFLOW_FEATURE_HELD';
  error.jsonCode = 'workflow_feature_held';
  error.jsonDetails = { held_feature: held.feature, holder: { kind: held.kind, ...(held.kind === 'chat' ? { chat: held.chat, hosts: held.hosts } : { session: held.session, agent: held.agent }), minutes_ago: held.minutes_ago }, candidates: held.candidates, hint: held.hint };
  return error;
}

async function readPulseWriter(targetDir) {
  const pulse = await readProjectPulse(targetDir).catch(() => null);
  if (!pulse || !pulse.exists) return null;
  const pick = (value) => (value && !/^(none|null|-|—)$/i.test(String(value).trim()) ? String(value).trim() : null);
  const writer = { last_agent: pick(pulse.last_agent), active_work: pick(pulse.active_work), last_updated: pick(pulse.last_updated) };
  return writer.last_agent || writer.active_work ? writer : null;
}

function getSequenceForMode(config, mode, classification) {
  const group = mode === 'feature' ? config.feature : config.project;
  const sequence = group[normalizeClassification(classification, 'MICRO')];
  return Array.isArray(sequence) && sequence.length > 0 ? [...sequence] : [];
}

async function validateStageArtifacts(targetDir, state, stage) {
  const base = path.join(targetDir, '.aioson/context');
  const slug = state.featureSlug;
  const hasApprovedFrontmatter = async (filePath, field = 'status') => {
    const content = await fs.readFile(filePath, 'utf8').catch(() => '');
    if (!content) return false;
    const value = parseFrontmatterValue(content, field);
    return String(value || '').trim().toLowerCase() === 'approved';
  };

  if (stage === 'setup') {
    const context = await validateProjectContextFile(targetDir);
    return context.valid;
  }

  if (stage === 'product') {
    if (state.mode === 'feature' && slug) {
      const prdFeature = path.join(base, `prd-${slug}.md`);
      const prdFix = path.join(base, `prd-${slug}-fix.md`);
      return (await exists(prdFeature)) || (await exists(prdFix));
    }
    return await exists(path.join(base, 'prd.md'));
  }

  if (stage === 'planner') {
    const planPath = slug
      ? path.join(base, `implementation-plan-${slug}.md`)
      : path.join(base, 'implementation-plan.md');
    return (await exists(planPath)) && (await hasApprovedFrontmatter(planPath));
  }

  if (stage === 'sheldon') {
    // Sheldon enriches the PRD in place; tracked features also require the
    // current hash-bound review, not only the editable frontmatter marker.
    const prdPath = slug ? path.join(base, `prd-${slug}.md`) : path.join(base, 'prd.md');
    if (!(await exists(prdPath)) || !(await hasApprovedFrontmatter(prdPath, 'sheldon_review'))) {
      return false;
    }
    if (state.mode === 'feature' && slug) {
      const review = await validateCurrentSheldonReview(targetDir, slug, prdPath);
      return review.ok;
    }
    return true;
  }

  if (stage === 'orchestrator') {
    // Orchestrator is an optional coordination consultation with no canonical
    // document of its own.
    return true;
  }

  return true;
}

function isRequiredAgent(config, agentName) {
  return Array.isArray(config.rules?.required)
    ? config.rules.required.map(normalizeAgentName).includes(agentName)
    : false;
}

function buildStatePayload(input) {
  return {
    version: 1,
    mode: input.mode,
    classification: input.classification,
    sequence: input.sequence,
    current: input.current || null,
    next: input.next || null,
    completed: Array.isArray(input.completed) ? input.completed : [],
    skipped: Array.isArray(input.skipped) ? input.skipped : [],
    featureSlug: input.featureSlug || null,
    detour: input.detour || null,
    updatedAt: new Date().toISOString()
  };
}

function findNextFromSequence(sequence, completed, skipped) {
  const done = new Set([...(completed || []), ...(skipped || [])].map(normalizeAgentName));
  return sequence.find((stage) => !done.has(normalizeAgentName(stage))) || null;
}

// Retired agents (their work now lives in a main-cycle agent) are dropped from
// persisted progress rather than mapped: a completed `architect` detour is not
// evidence that `planner` ran. An active detour to a retired agent ends and the
// workflow resumes where the detour was going; reconcile infers the rest.
function dropRetiredStages(state) {
  if (!state || typeof state !== 'object') return state;
  const keep = (list) => (Array.isArray(list) ? list.filter((stage) => !isRetiredAgentId(stage)) : list);
  const next = { ...state, sequence: keep(state.sequence), completed: keep(state.completed), skipped: keep(state.skipped) };
  if (next.detour && next.detour.active && isRetiredAgentId(next.detour.agent)) {
    const returnTo = isRetiredAgentId(next.detour.returnTo) ? null : next.detour.returnTo || null;
    next.detour = null;
    next.current = null;
    next.next = returnTo;
  }
  if (isRetiredAgentId(next.current)) next.current = null;
  if (isRetiredAgentId(next.next)) next.next = null;
  return next;
}

function reconcileWorkflowState(state) {
  if (!state || typeof state !== 'object' || !Array.isArray(state.sequence)) {
    return { state, changed: false };
  }

  const sequence = state.sequence.map(normalizeAgentName);
  const completed = Array.from(new Set((state.completed || []).map(normalizeAgentName).filter(Boolean)));
  const skippedSet = new Set((state.skipped || []).map(normalizeAgentName).filter(Boolean));
  const detour = state.detour && typeof state.detour === 'object'
    ? {
        ...state.detour,
        agent: normalizeAgentName(state.detour.agent),
        returnTo: normalizeAgentName(state.detour.returnTo)
      }
    : null;
  let changed = false;

  // If a later stage is already completed, any unresolved earlier stage was
  // effectively bypassed outside the workflow and must not remain "active".
  const furthestCompletedIndex = sequence.reduce((max, stage, index) => (
    completed.includes(stage) ? Math.max(max, index) : max
  ), -1);

  if (furthestCompletedIndex >= 0) {
    for (let index = 0; index < furthestCompletedIndex; index += 1) {
      const stage = sequence[index];
      if (!completed.includes(stage) && !skippedSet.has(stage)) {
        skippedSet.add(stage);
        changed = true;
      }
    }
  }

  const skipped = sequence.filter((stage) => skippedSet.has(stage));
  const resolved = new Set([...completed, ...skipped]);
  let current = state.current ? normalizeAgentName(state.current) : null;
  let next = state.next ? normalizeAgentName(state.next) : null;
  const currentIsActiveDetour = Boolean(
    detour &&
    detour.active &&
    current &&
    current === detour.agent
  );

  if (current && ((!sequence.includes(current) && !currentIsActiveDetour) || resolved.has(current))) {
    current = null;
    changed = true;
  }

  if (!detour || !detour.active) {
    if (current) {
      const currentIndex = sequence.indexOf(current);
      const expectedQueuedNext = sequence.find(
        (stage, index) => index > currentIndex && !resolved.has(stage)
      ) || null;
      if (next && next !== current && next !== expectedQueuedNext) {
        next = expectedQueuedNext || current;
        changed = true;
      } else if (!next) {
        next = expectedQueuedNext || current;
        changed = true;
      }
    } else {
      const inferredNext = findNextFromSequence(sequence, completed, skipped);
      if (next !== inferredNext) {
        next = inferredNext;
        changed = true;
      }
    }
  }

  if (!changed) {
    return { state, changed: false };
  }

  return {
    changed: true,
    state: buildStatePayload({
      ...state,
      sequence,
      completed,
      skipped,
      current,
      next,
      detour
    })
  };
}

function isInferableStage(stage) {
  // Sheldon and Planner are inferable from the in-place PRD review marker and
  // approved implementation plan.
  return ['setup', 'product', 'planner', 'sheldon', 'orchestrator'].includes(
    normalizeAgentName(stage)
  );
}

function isSecurityGateBlocked(contractCheck, state, stageName) {
  if (normalizeAgentName(stageName) !== 'qa' || state.mode !== 'feature' || !state.featureSlug) {
    return false;
  }
  return contractCheck.missing.some((item) =>
    item.includes('security:') ||
    item.includes(`security-findings-${state.featureSlug}.json`)
  );
}

async function inferCompletedStages(targetDir, draftState) {
  const completed = [];
  for (const stage of draftState.sequence) {
    if (!isInferableStage(stage)) break;
    const valid = await validateStageArtifacts(targetDir, draftState, stage);
    if (!valid) break;
    const contractCheck = await validateHandoffContract(targetDir, draftState, normalizeAgentName(stage));
    if (!contractCheck.ok) break;
    completed.push(normalizeAgentName(stage));
  }
  return completed;
}

function mergeInferredCompletedStages(state, inferredCompleted) {
  if (!state || !Array.isArray(state.sequence) || !Array.isArray(inferredCompleted)) {
    return { state, changed: false };
  }

  const sequence = state.sequence.map(normalizeAgentName);
  const completedSet = new Set((state.completed || []).map(normalizeAgentName).filter(Boolean));
  const skippedSet = new Set((state.skipped || []).map(normalizeAgentName).filter(Boolean));
  let changed = false;

  for (const stage of inferredCompleted.map(normalizeAgentName).filter(Boolean)) {
    if (!sequence.includes(stage)) continue;
    if (!completedSet.has(stage)) {
      completedSet.add(stage);
      changed = true;
    }
    if (skippedSet.delete(stage)) {
      changed = true;
    }
  }

  if (!changed) return { state, changed: false };

  return {
    changed: true,
    state: buildStatePayload({
      ...state,
      sequence,
      completed: sequence.filter((stage) => completedSet.has(stage)),
      skipped: sequence.filter((stage) => skippedSet.has(stage))
    })
  };
}

// SF-project-18: cross-check workflow.state.json#completed against runtime
// telemetry. Stages claimed as completed without a corresponding agent_done
// event in .aioson/runtime/aios.sqlite are surfaced as a warning. Detection
// is best-effort — if the runtime DB is unavailable, the check is silently
// skipped (the framework still works in environments without telemetry).
async function detectUnsubstantiatedCompletions(targetDir, completedStages, logger = null) {
  if (!Array.isArray(completedStages) || completedStages.length === 0) return [];
  let runtimeStore;
  try {
    runtimeStore = require('../runtime-store');
  } catch {
    return [];
  }
  if (!runtimeStore.runtimeStoreExists) return [];
  let dbExists;
  try { dbExists = await runtimeStore.runtimeStoreExists(targetDir); } catch { return []; }
  if (!dbExists) return [];
  let handle;
  try {
    handle = await runtimeStore.openRuntimeDb(targetDir);
  } catch {
    return [];
  }
  // openRuntimeDb resolves to { db, dbPath, runtimeDir } — the raw better-sqlite3
  // handle lives on `.db`.
  const db = handle && handle.db;
  if (!db || typeof db.prepare !== 'function') {
    try { if (db && typeof db.close === 'function') db.close(); } catch { /* ignore */ }
    return [];
  }
  let unsubstantiated = [];
  try {
    let stmt;
    try {
      // agent identity lives on execution_events.agent_name (agent_events has no
      // agent column). agent_done/stage_completed events are written there by
      // appendRunEvent for every tracked run.
      stmt = db.prepare(
        "SELECT 1 FROM execution_events WHERE agent_name = ? AND event_type IN ('agent_done', 'stage_completed') LIMIT 1"
      );
    } catch {
      // schema differences across versions — abort the cross-check.
      return [];
    }
    const missing = [];
    let substantiated = 0;
    for (const stage of completedStages) {
      try {
        if (stmt.get(stage)) substantiated += 1;
        else missing.push(stage);
      } catch {
        return [];
      }
    }
    // Only treat missing stages as suspicious when the workflow demonstrably
    // emits per-stage telemetry (≥1 completed stage has an agent_done event).
    // Projects that never emit per-stage telemetry would otherwise warn on every
    // run — keep the cross-check best-effort and silent for them.
    unsubstantiated = substantiated > 0 ? missing : [];
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
  if (unsubstantiated.length > 0 && logger && typeof logger.warn === 'function') {
    logger.warn(
      `[workflow:next] state-file integrity warning — completed stages without agent_done telemetry: ${unsubstantiated.join(', ')}. ` +
      `If you did not just edit workflow.state.json by hand, this may indicate tampering.`
    );
  }
  return unsubstantiated;
}

// The feature the project points at is another session's front and this
// session named none: nothing is bound, archived or written. A read-only
// caller (workflow:status) gets no state and the held binding; a caller
// that would persist gets the refusal that says how to name a feature.
function heldStateResult(statePath, held, shouldPersist) {
  if (shouldPersist) throw heldBindingError(held);
  return {
    statePath,
    state: null,
    created: false,
    changed: false,
    persisted: false,
    held: true,
    binding: { source: 'held', registry: null, registry_source: held.own_source || null, pulse_by: null, moved: null, restored: null, held }
  };
}

function modeBinding(modeInfo) {
  return { source: modeInfo.binding_source || null, registry: modeInfo.registry || null, registry_source: modeInfo.registry_source || null, pulse_by: modeInfo.pulse_by || null, moved: null, restored: null };
}

// One `binding_moved` event when the binding moved or a feature's archived
// progress came back. Best-effort.
async function recordBindingMove(targetDir, binding, modeInfo) {
  try {
    await appendWorkflowEvent(targetDir, {
      at: new Date().toISOString(),
      event: 'binding_moved',
      from: binding.moved ? binding.moved.from : null,
      to: modeInfo.featureSlug || null,
      mode: modeInfo.mode,
      source: binding.source,
      archived: binding.moved ? binding.moved.archived : null,
      restored: binding.restored ? binding.restored.from : null
    });
  } catch { /* the events log is best-effort */ }
}

function bindingChanged(existing, modeInfo) {
  if (!existing) return false;
  if (existing.mode !== modeInfo.mode) return true;
  return modeInfo.mode === 'feature' ? existing.featureSlug !== modeInfo.featureSlug : Boolean(existing.featureSlug);
}

// The caller must name its feature: several are in progress, or the one it
// was on awaits validation while another is in progress.
function needsSelection(modeInfo) {
  return Boolean(modeInfo && (modeInfo.awaiting || modeInfo.candidates?.length > 1));
}

function unselectedState(statePath, modeInfo, shouldPersist, overview) {
  if (modeInfo.held) return heldStateResult(statePath, modeInfo.held, shouldPersist && !overview);
  // An overview must not present the legacy last-row fallback as a selection
  // by the caller. Even --repair needs a selected feature before it writes.
  if (overview && needsSelection(modeInfo) && modeInfo.binding_source !== 'expect-feature') {
    return { statePath, state: null, created: false, changed: false, persisted: false,
      binding: { source: 'unbound', candidates: modeInfo.candidates, ...(modeInfo.awaiting ? { awaiting: modeInfo.awaiting } : {}) } };
  }
  return null;
}

function selectForRouting(modeInfo, expected) {
  if (modeInfo.held || !needsSelection(modeInfo)) return;
  // Terminals without a host chat cannot persist a session binding.
  if (modeInfo.candidates.includes(expected.featureSlug)) {
    modeInfo.featureSlug = expected.featureSlug;
    modeInfo.binding_source = 'expect-feature';
    return;
  }
  const { awaiting } = modeInfo;
  const parked = awaiting ? `${awaiting.feature} is awaiting the owner's validation; reopen it with \`${awaiting.resume}\`. ` : '';
  const error = new Error(`[workflow:next] ${parked}Choose a feature with --expect-feature=<slug>. Available features: ${modeInfo.candidates.join(', ') || 'none free'}.`);
  error.code = 'WORKFLOW_FEATURE_REQUIRED';
  error.jsonCode = 'workflow_feature_required';
  error.jsonDetails = { candidates: modeInfo.candidates, ...(awaiting ? { awaiting_validation: awaiting } : {}) };
  throw error;
}

// An overview selects nothing by itself, but a caller that names its feature
// (workflow:execute's snapshot of the feature it just seeded) is a selection:
// a candidate it names binds the overview as it binds the routing path.
function selectForOverview(modeInfo, options) {
  let expected;
  try {
    expected = readExpectedFeature(options);
  } catch {
    return;
  }
  if (expected.provided && !modeInfo.held && needsSelection(modeInfo) && modeInfo.candidates.includes(expected.featureSlug)) {
    selectForRouting(modeInfo, expected);
  }
}

function selectBinding(modeInfo, options, { routing, overview }) {
  if (routing) selectForRouting(modeInfo, routing);
  else if (overview) selectForOverview(modeInfo, options);
}

async function loadOrCreateState(targetDir, options = {}, { overview = false, routing = null } = {}) {
  const statePath = path.join(targetDir, STATE_RELATIVE_PATH);
  const shouldPersist = options.persist !== false;
  const modeInfo = await detectWorkflowMode(targetDir);
  selectBinding(modeInfo, options, { routing, overview });
  const unselected = unselectedState(statePath, modeInfo, shouldPersist, overview);
  if (unselected) return unselected;
  let existing = await readJsonIfExists(statePath);
  const binding = modeBinding(modeInfo);

  // Mode/feature-transition guard: if the persisted state no longer matches
  // the feature the registry binds (or the mode), it is stale. This covers
  // both directions: a feature was paused/closed and project mode should
  // resume, or another feature became active while a workflow state for the
  // previous one still exists. The previous feature's progress is archived
  // beside it — regenerating over it once erased `completed` silently.
  if (bindingChanged(existing, modeInfo)) {
    binding.moved = { from: existing.featureSlug || null, to: modeInfo.featureSlug || null, mode: modeInfo.mode, archived: null, persisted: false };
    Object.assign(binding.moved, await archiveFeatureState(targetDir, existing, { persist: shouldPersist }));
    existing = null;
  }

  // A feature the workflow was bound to before returns with its progress.
  if (!existing && modeInfo.mode === 'feature' && modeInfo.featureSlug) {
    const archived = await readArchivedFeatureState(targetDir, modeInfo.featureSlug);
    if (archived) {
      existing = archived;
      binding.restored = { feature: modeInfo.featureSlug, from: path.relative(targetDir, featureStateArchivePath(targetDir, modeInfo.featureSlug)).split(path.sep).join('/') };
    }
  }
  if ((binding.moved || binding.restored) && shouldPersist) await recordBindingMove(targetDir, binding, modeInfo);

  if (existing && typeof existing === 'object' && Array.isArray(existing.sequence)) {
    // A delivered workflow is history and keeps its original stage names.
    const deliveredAsSaved = !existing.detour?.active
      && (existing.completed || []).map(normalizeAgentName).includes(normalizeAgentName(existing.sequence.at(-1)));
    if (!deliveredAsSaved) existing = dropRetiredStages(existing);
    const currentSequence = existing.sequence.map(normalizeAgentName);
    // A saved sequence is derived state, not a standing request for specialists.
    // Rebase live AND restored progress onto today's defaults or the owner's
    // explicit workflow.config.json route. Detours remain separately owned.
    const { config } = await readWorkflowConfig(targetDir);
    // A delivered historical workflow stays terminal. New defaults govern
    // unfinished work; they must not manufacture retroactive delivery debt.
    const terminal = !existing.detour?.active
      && (existing.completed || []).map(normalizeAgentName).includes(currentSequence.at(-1));
    const upgradedSequence = terminal
      ? currentSequence
      : getSequenceForMode(config, existing.mode, existing.classification);
    let upgradedStateChanged = false;
    if (JSON.stringify(upgradedSequence) !== JSON.stringify(currentSequence)) {
      existing.sequence = upgradedSequence;
      existing.completed = (existing.completed || []).map(normalizeAgentName)
        .filter((stage) => upgradedSequence.includes(stage));
      existing.skipped = (existing.skipped || []).map(normalizeAgentName)
        .filter((stage) => upgradedSequence.includes(stage) && stage !== 'sheldon');
      // Reconciliation normally infers skipped predecessors from downstream
      // completion. A newly required PRD/review/plan must have real evidence
      // before it can be crossed, even when the old route had already run Dev.
      for (const stage of upgradedSequence) {
        if (currentSequence.includes(stage) || !['setup', 'product', 'sheldon', 'planner'].includes(stage)) continue;
        const valid = await validateStageArtifacts(targetDir, existing, stage);
        const contract = valid && await validateHandoffContract(targetDir, existing, stage);
        if (valid && contract.ok) {
          existing.completed.push(stage);
          continue;
        }
        const downstream = new Set(upgradedSequence.slice(upgradedSequence.indexOf(stage)));
        existing.completed = existing.completed.filter((item) => !downstream.has(item));
        existing.skipped = existing.skipped.filter((item) => !downstream.has(item));
        existing.current = null;
        existing.next = stage;
        break;
      }
      existing.completed = upgradedSequence.filter((stage) => existing.completed.includes(stage));
      upgradedStateChanged = true;
    }

    if (existing.featureSlug && !(terminal && !currentSequence.includes('planner'))) {
      const sheldonIndex = upgradedSequence.indexOf('sheldon');
      const currentIndex = upgradedSequence.indexOf(normalizeAgentName(existing.current));
      const nextIndex = upgradedSequence.indexOf(normalizeAgentName(existing.next));
      const completed = (existing.completed || []).map(normalizeAgentName);
      const skipped = (existing.skipped || []).map(normalizeAgentName);
      const progressedPastSheldon = sheldonIndex !== -1 && (
        completed.some((stage) => upgradedSequence.indexOf(stage) >= sheldonIndex)
        || skipped.includes('sheldon')
        || currentIndex > sheldonIndex
        || nextIndex > sheldonIndex
      );
      if (progressedPastSheldon) {
        const prdPath = path.join(targetDir, '.aioson/context', `prd-${existing.featureSlug}.md`);
        const currentReview = await validateCurrentSheldonReview(
          targetDir,
          existing.featureSlug,
          prdPath
        );
        if (!currentReview.ok) {
          const downstream = new Set(upgradedSequence.slice(sheldonIndex));
          existing.completed = completed.filter((stage) => !downstream.has(stage));
          existing.skipped = skipped.filter((stage) => !downstream.has(stage));
          existing.current = null;
          existing.next = 'sheldon';
          upgradedStateChanged = true;
        }
      }
    }
    if (upgradedStateChanged && existing.detour?.active) {
      existing.current = normalizeAgentName(existing.detour.agent);
      if (!upgradedSequence.includes(normalizeAgentName(existing.detour.returnTo))) {
        existing.detour = {
          ...existing.detour,
          returnTo: findNextFromSequence(upgradedSequence, existing.completed, existing.skipped)
        };
      }
      existing.next = existing.detour.returnTo;
    }
    // SF-project-18: warn-on-mismatch only, never refuse — preserves
    // backwards-compat with environments that lack runtime telemetry.
    if (Array.isArray(existing.completed) && existing.completed.length > 0 && options.logger) {
      await detectUnsubstantiatedCompletions(targetDir, existing.completed, options.logger);
    }
    const reconciled = reconcileWorkflowState(existing);
    const inferredCompleted = (reconciled.state.current || (reconciled.state.detour && reconciled.state.detour.active))
      ? []
      : await inferCompletedStages(targetDir, reconciled.state);
    const merged = mergeInferredCompletedStages(reconciled.state, inferredCompleted);
    const finalReconciled = merged.changed ? reconcileWorkflowState(merged.state) : reconciled;
    const changed = upgradedStateChanged || reconciled.changed || merged.changed || finalReconciled.changed || Boolean(binding.restored);
    if (changed && shouldPersist) {
      await writeWorkflowState(statePath, finalReconciled.state);
      if (binding.restored) await fs.unlink(featureStateArchivePath(targetDir, modeInfo.featureSlug)).catch(() => {});
    }
    return {
      statePath,
      state: finalReconciled.state,
      created: false,
      changed,
      persisted: changed && shouldPersist,
      binding
    };
  }

  const context = await validateProjectContextFile(targetDir);

  // Feature classification (from prd-{slug}.md frontmatter) takes precedence
  // over the project classification. A MICRO feature inside a MEDIUM project
  // must be sequenced and gated as MICRO.
  let featurePrdClassification = null;
  if (modeInfo.mode === 'feature' && modeInfo.featureSlug) {
    const prdPath = path.join(targetDir, '.aioson/context', `prd-${modeInfo.featureSlug}.md`);
    const prdContent = await fs.readFile(prdPath, 'utf8').catch(() => '');
    if (prdContent) {
      const parsed = parseFrontmatterValue(prdContent, 'classification');
      if (parsed) featurePrdClassification = parsed;
    }
  }

  const classification = normalizeClassification(
    options.classification
      || featurePrdClassification
      || (context.data && context.data.classification)
      || 'MICRO',
    'MICRO'
  );
  const { config } = await readWorkflowConfig(targetDir);
  const sequence = getSequenceForMode(config, modeInfo.mode, classification);
  const draftState = buildStatePayload({
    mode: modeInfo.mode,
    classification,
    sequence,
    current: null,
    next: null,
    completed: [],
    skipped: [],
    featureSlug: modeInfo.featureSlug,
    detour: null
  });
  const completed = await inferCompletedStages(targetDir, draftState);
  const next = findNextFromSequence(sequence, completed, []);
  const state = buildStatePayload({
    mode: modeInfo.mode,
    classification,
    sequence,
    current: null,
    next,
    completed,
    skipped: [],
    featureSlug: modeInfo.featureSlug,
    detour: null
  });

  if (shouldPersist) await writeWorkflowState(statePath, state);
  return {
    statePath,
    state,
    created: true,
    changed: true,
    persisted: shouldPersist,
    binding
  };
}

/** One line per binding move/restore for the operator; nothing when the binding stood still. */
function describeBinding(binding) {
  if (!binding) return [];
  const lines = [];
  if (binding.held) {
    lines.push(`[workflow:next] not bound: this session named no feature, and ${binding.held.feature} is the front of ${describeHolder(binding.held)} — use the feature from the request or kickoff with \`aioson workflow:next . --expect-feature=<slug>\``);
  }
  if (binding.moved) lines.push(...describeBindingMove(binding));
  if (binding.restored) {
    lines.push(`[workflow:next] workflow progress restored for ${binding.restored.feature} from ${binding.restored.from}`);
  }
  return lines;
}

// Where the feature registry that moved the binding read its feature from.
function bindingRegistryLabel(source) {
  if (source === 'pulse') return 'project-pulse.md active_feature';
  return source === 'session' ? 'the feature of this live session' : (source || 'features.md');
}

function describeBindingMove(binding) {
  const from = binding.moved.from || '(project mode)';
  const to = binding.moved.to || '(project mode)';
  const lines = [`[workflow:next] workflow binding moved: ${from} → ${to} (feature registry: ${bindingRegistryLabel(binding.source)})${binding.moved.archived ? `; previous progress ${binding.moved.persisted ? 'archived at' : 'would be archived at'} ${binding.moved.archived}` : ''}`];
  if (binding.moved.archive_skipped) lines.push(`[workflow:next] warning: ${from}'s progress is NOT archived — "${from}" cannot name .aioson/context/features/<slug>/ (${binding.moved.archive_skipped}); the move replaces it`);
  return lines;
}

async function persistState(targetDir, nextState) {
  const statePath = path.join(targetDir, STATE_RELATIVE_PATH);
  await writeWorkflowState(statePath, nextState);
  return statePath;
}

function ensureAgentInSequence(state, agentName) {
  if (state.sequence.includes(agentName)) return;
  throw new Error(`Agent ${agentName} is not part of the active workflow sequence.`);
}

function ensureSkippableTarget(config, state, targetAgent) {
  const normalizedTarget = normalizeAgentName(targetAgent);
  ensureAgentInSequence(state, normalizedTarget);

  const currentIndex = state.next ? state.sequence.indexOf(state.next) : -1;
  const targetIndex = state.sequence.indexOf(normalizedTarget);
  const devIndex = state.sequence.indexOf('dev');

  if (currentIndex === -1) {
    throw new Error('No next stage is available to skip from.');
  }
  if (targetIndex === -1 || targetIndex < currentIndex) {
    throw new Error(`Cannot skip backwards to ${targetAgent}.`);
  }
  if (normalizedTarget === 'dev') return;
  if (devIndex !== -1 && targetIndex > devIndex) {
    throw new Error('Cannot skip past @dev because @dev is mandatory.');
  }
  if (isRequiredAgent(config, normalizedTarget) && normalizedTarget !== 'dev') {
    return;
  }
}

function isInactiveCompletedStage(state, stageName) {
  const normalizedStage = normalizeAgentName(stageName || state.current || state.next);
  if (!normalizedStage) return false;
  const completedStages = new Set((state.completed || []).map(normalizeAgentName));
  const activeStage = normalizeAgentName(state.current || state.next);
  const activeDetour = state.detour && state.detour.active
    ? normalizeAgentName(state.detour.agent)
    : null;
  return completedStages.has(normalizedStage)
    && normalizedStage !== activeStage
    && normalizedStage !== activeDetour;
}

/**
 * Keep a lightweight context cache for every feature classification. The
 * dossier is intelligence infrastructure, not a canonical artifact or gate:
 * initialization is best-effort and can never block stage activation.
 */
async function ensureFeatureDossier(targetDir, state) {
  if (state.mode !== 'feature' || !state.featureSlug) return;

  const classification = normalizeClassification(state.classification, 'MICRO');
  const contextDir = path.join(targetDir, '.aioson', 'context');
  const dossierFile = path.join(contextDir, 'features', state.featureSlug, 'dossier.md');
  if (await exists(dossierFile)) return;

  let mode = null;
  try {
    await dossierBootstrap.initFromExisting({
      slug: state.featureSlug,
      contextDir,
      classification,
      targetDir
    });
    mode = 'from-existing';
  } catch (err) {
    if (!err || err.code !== 'EBOOTSTRAPEMPTY') return;
    try {
      await dossierStore.init({
        slug: state.featureSlug,
        contextDir,
        classification,
        whyText: '(lightweight workflow context cache)',
        whatText: '(populated as evidence becomes available)'
      });
      mode = 'minimal-fallback';
    } catch {
      return;
    }
  }

  if (!mode) return;
  try {
    await emitDossierEvent(targetDir, {
      agent: 'workflow-next',
      type: 'dossier_auto_initialized',
      summary: `${state.featureSlug} ${mode}`,
      meta: {
        feature_slug: state.featureSlug,
        classification,
        trigger_source: 'workflow_next_context_cache',
        mode,
        blocking: false
      }
    });
  } catch {
    // Context-cache telemetry is deliberately non-blocking.
  }
}

function qaReportRelativePath(featureSlug) {
  return `.aioson/context/qa-report-${featureSlug}.md`;
}

async function readQaVerdict(targetDir, featureSlug) {
  if (!featureSlug) return null;
  const reportPath = path.join(targetDir, qaReportRelativePath(featureSlug));
  const report = await fs.readFile(reportPath, 'utf8').catch(() => '');
  if (!report) return null;
  const raw = parseFrontmatterValue(report, 'verdict')
    || parseFrontmatterValue(report, 'status')
    || ((report.match(/(?:\*\*)?verdict(?:\*\*)?\s*:\s*([A-Za-z_-]+)/i) || [])[1]);
  const normalized = String(raw || '').trim().toLowerCase();
  if (['pass', 'passed', 'approved'].includes(normalized)) return 'pass';
  if (['fail', 'failed'].includes(normalized)) {
    const cause = parseFrontmatterValue(report, 'failure_kind');
    return ['external', 'product', 'critical'].includes(cause) ? 'blocked' : 'fail';
  }
  return normalized || null;
}

async function advanceQaDevCycle(targetDir, featureSlug) {
  return runReviewCycle({
    args: [targetDir],
    options: {
      sub: 'advance',
      json: true,
      feature: featureSlug,
      plan: qaReportRelativePath(featureSlug),
      source: 'qa',
      to: 'dev',
      summary: 'QA verdict FAIL; consolidated correction cycle'
    },
    logger: { log() {}, error() {} }
  });
}

async function resolveQaDevCycle(targetDir, featureSlug) {
  return runReviewCycle({
    args: [targetDir],
    options: {
      sub: 'resolve',
      json: true,
      feature: featureSlug,
      source: 'qa',
      to: 'dev'
    },
    logger: { log() {}, error() {} }
  });
}

async function resetQaDevCycle(targetDir, featureSlug) {
  return runReviewCycle({
    args: [targetDir],
    options: {
      sub: 'reset',
      json: true,
      feature: featureSlug,
      source: 'qa',
      to: 'dev'
    },
    logger: { log() {}, error() {} }
  });
}

// The findings QA itself marked as already there before the correction, none of
// them serious: the owner decides whether they are worth one more round.
function refuseOldMinorFindings(slug, history) {
  if (!onlyOldMinorFindings(history)) return;
  const error = new Error(
    `[QA Old Findings Only] ${describeLastRound(history).join(' ')} The last correction holds, and nothing serious is new, so no DEV round was started. `
    + 'Record each finding with aioson observe. If every criterion still delivers its promise, change the verdict and keep the findings as followups (.aioson/docs/delivery-followups.md). '
    + `Otherwise ask the owner in the chat; on an explicit yes, run aioson review-cycle:reset . --feature=${slug} and complete QA again.`
  );
  error.code = 'WORKFLOW_QA_OLD_FINDINGS_ONLY';
  throw error;
}

async function routeQaDecision(targetDir, state, qaVerdict) {
  const history = await recordRound(targetDir, state.featureSlug, qaVerdict || 'none').catch(() => ({ rounds: [], released: 0 }));
  if (qaVerdict === 'awaiting_validation') return { state, validationHandoff: true };
  if (qaVerdict === 'blocked') {
    const error = new Error('[QA Blocked] No DEV retry. Record external checks for validation, route a scope decision to Product or resolve the blocker with the owner.');
    error.code = 'WORKFLOW_QA_BLOCKED';
    throw error;
  }
  if (qaVerdict === 'fail') {
    refuseOldMinorFindings(state.featureSlug, history);
    // DEV is about to change the code those checks prove; what ended green stays.
    require('../harness/check-run').haltRun(targetDir, state.featureSlug);
    const reviewCycle = await advanceQaDevCycle(targetDir, state.featureSlug);
    if (!reviewCycle.ok) {
      throw new Error(`[QA Correction Cycle] Cannot route QA findings: ${reviewCycle.reason || 'unknown error'}.`);
    }
    if (reviewCycle.action === 'stop_no_progress') {
      const error = new Error('[QA No Progress] Same failed criteria and unchanged planned files. Stop retries. Assess minor followups, external validation or a material blocker with the owner.');
      error.code = 'WORKFLOW_QA_NO_PROGRESS';
      throw error;
    }
    if (reviewCycle.action === 'stop_cycle_limit') {
      const error = new Error(
        `[QA Cycle Limit Reached] ${state.featureSlug} exhausted ${reviewCycle.cycle}/${reviewCycle.max_cycles} QA→DEV correction cycle(s). `
        + 'Stop automatic review. Check verified minor followups and external validation first. Escalate material defects to the owner. Never reset automatically.'
        + [' For the decision:', ...describeLastRound(history)].join(' ')
      );
      error.code = 'WORKFLOW_QA_CYCLE_LIMIT';
      error.reviewCycle = reviewCycle;
      throw error;
    }
    if (reviewCycle.action !== 'invoke_dev') {
      throw new Error(`[QA Correction Cycle] Unexpected action: ${reviewCycle.action || 'none'}.`);
    }
    await startCorrection(targetDir, state.featureSlug).catch(() => {});
    const completed = (state.completed || [])
      .map(normalizeAgentName)
      .filter((stage) => stage && stage !== 'dev' && stage !== 'qa');
    return {
      state: buildStatePayload({
        ...state,
        completed,
        current: null,
        next: 'dev',
        detour: null
      }),
      completedStage: null,
      attemptedStage: 'qa',
      correctionCycle: { ...reviewCycle, recurring: recurringLine(history.rounds) }
    };
  }
  return null;
}

// What the engine itself proved when the stage completed: the checks it ran
// or reused, and the ones that proved nothing. Without it a DEV that completes
// cannot tell "the suite ran and is green" from "this stack has no gate".
function technicalGateSummary(evidence) {
  const gate = evidence && evidence.technicalGate;
  if (!gate || !Array.isArray(gate.results) || !gate.results.length) return null;
  return {
    status: gate.status,
    checks: gate.results.map((result) => ({
      id: result.check, status: result.status, cached: result.cached === true, duration_ms: result.duration_ms ?? null
    })),
    warnings: gate.warnings || []
  };
}

function technicalGatePayload(evidence) {
  const technical = technicalGateSummary(evidence);
  return technical ? { technicalGate: technical } : {};
}

function logContractChecks(logger, contract) {
  if (!contract) return;
  const how = contract.reused
    ? `already green${contract.unaffected ? '' : ' on this code'} (run ${contract.ran_at})`
    : `ran in ${Math.round(contract.duration_ms / 1000)}s${contract.kept_green ? `, ${contract.kept_green} of them already green` : ''}`;
  logger.log(`[Contract Checks] ${contract.passed}/${contract.total} ${how}`);
  if (contract.unaffected) logger.log(`  - ${contract.unaffected} kept because nothing they read changed; the QA completion proves every check on the final code`);
  for (const note of contract.notes) logger.log(`  - ${note}`);
}

// What the security baseline still asks of the application, said while the
// agent that can answer it is here. Nothing blocks: a proxy may already do it.
function logProtection(logger, rulesCheck) {
  const lines = (rulesCheck && rulesCheck.protection) || [];
  if (lines.length === 0) return;
  logger.log('[Security] the baseline asks this of the application; fix what this change brought and tell the owner, in plain words, what remains:');
  for (const line of lines) logger.log(`  - ${line}`);
}

function logCompletedStage(logger, t, completedStage, completionEvidence) {
  if (!completedStage) return;
  logger.log(t('workflow_next.completed', { agent: `@${completedStage}` }));
  logContractChecks(logger, completionEvidence && completionEvidence.contractChecks);
  logProtection(logger, completionEvidence && completionEvidence.rulesCheck);
  const technical = technicalGateSummary(completionEvidence);
  if (!technical) return;
  const checks = technical.checks.map((check) => `${check.id} ${check.cached ? 'already green on this tree' : check.status}`);
  logger.log(`[Technical Gate] ${checks.join('; ')}`);
  for (const warning of technical.warnings) logger.log(`  - ${warning}`);
}

async function finalizeCurrentStage(targetDir, config, state, stageName, options = {}) {
  const normalizedStage = normalizeAgentName(stageName || state.current || state.next);
  if (!normalizedStage) {
    throw new Error('No stage is active to complete.');
  }

  if (isInactiveCompletedStage(state, normalizedStage)) {
    return {
      state,
      completedStage: normalizedStage,
      alreadyCompleted: true
    };
  }
  let qaVerdict = null;
  if (normalizedStage === 'qa' && state.mode === 'feature' && state.featureSlug) {
    qaVerdict = await readQaVerdict(targetDir, state.featureSlug);
    const decision = await routeQaDecision(targetDir, state, qaVerdict);
    if (decision) return decision;
  }
  let auditCodeSummary = null;
  let rulesCheckSummary = null;
  let scopeDriftSummary = null;
  let executionSummary = null;
  let contractChecks = null;

  // ── Harness Done Gate ───────────────────────────────────────────────────
  if (state.mode === 'feature' && state.featureSlug) {
    // ── Orchestrated execution gate ─────────────────────────────────────────
    // With orchestrated execution selected in the manifest, the planner stage
    // cannot complete on a missing or stale compiled plan — "does not run
    // without models per role" is an engine gate here, not a prompt line. DEV
    // gets an advisory when the compiled lanes never ran to completion.
    const executionGate = await inspectExecutionGate(targetDir, state.featureSlug, normalizedStage);
    if (executionGate.blocking) {
      throw new Error(executionGate.message);
    }
    if (executionGate.mode === 'orchestrated' || executionGate.advisory) executionSummary = executionGate;
    if (normalizedStage === 'dev') {
      refuseOpenLanes(targetDir, state.featureSlug);
      const chainGate = await inspectChainHandoffGate(targetDir, {
        featureSlug: state.featureSlug,
        agent: normalizedStage
      });
      if (!chainGate.ok) {
        const ids = chainGate.items.map((item) => item.work_item_id).join(', ');
        throw new Error(
          `[Neural Chain Gate BLOCKED] @dev has ${chainGate.items.length} unresolved actionable impact item(s): ${ids}. `
          + 'Claim, inspect, and resolve them with evidence before completing DEV.'
        );
      }
    }
    if (normalizedStage === 'dev' || normalizedStage === 'qa') {
      // Reject missing/abbreviated delivery paths and other cheap handoff
      // structure before running the feature's potentially expensive commands.
      const structuralContract = await validateHandoffContract(
        targetDir,
        state,
        normalizedStage,
        { structuralOnly: true }
      );
      if (!structuralContract.ok) {
        if (isSecurityGateBlocked(structuralContract, state, normalizedStage)) {
          await emitSecurityRuntimeEvent({
            targetDir,
            eventType: 'security_gate_blocked',
            message: `Gate D blocked for ${state.featureSlug} at @qa`,
            status: 'failed',
            agentName: 'qa',
            source: 'workflow',
            workflowState: state,
            workflowStage: 'qa',
            payload: {
              feature_slug: state.featureSlug,
              classification: state.classification,
              blockers: structuralContract.missing
            }
          });
        }
        const errMsg = formatContractError(structuralContract);
        await logError(targetDir, normalizedStage, errMsg, 'contract-structure');
        throw new Error(errMsg);
      }

      const harnessContractPath = path.join(
        targetDir,
        '.aioson',
        'plans',
        state.featureSlug,
        'harness-contract.json'
      );
      // Harnesses are optional specialist evidence on NON-runtime features.
      // But when the framework detects a runtime surface deterministically
      // (prototype-manifest / migrations), §2c makes the contract mandatory —
      // and feature:close enforces exactly that. Evaluate the same gate here,
      // missing-contract case included, so the block lands at @dev-done with
      // an actionable message instead of surfacing four gates later at close
      // (A5: the close-time discovery was the root cause of the rework).
      const hasHarnessContract = await exists(harnessContractPath);
      const integrityGate = await evaluateContractIntegrityGate(targetDir, state.featureSlug, { runChecks: hasHarnessContract, timeout: options.timeout, onProgress: options.onProgress, acceptUnaffected: normalizedStage === 'dev' });
      contractChecks = contractChecksSummary(integrityGate);
      if (!integrityGate.ok) {
        const errMsg = formatContractIntegrityGateError(integrityGate, normalizedStage);
        await logError(targetDir, normalizedStage, errMsg, 'harness-contract');
        throw new Error(errMsg);
      }

      // ── Scope drift gate (the deterministic spec:analyze pass) ──
      // This is the drift check every dev/qa completion runs. It used to run only when a LEGACY artifact
      // (spec-/design-doc-/readiness-{slug}.md) existed — artifacts every
      // canonical kernel forbids — so in the PRD → plan route it never fired and
      // no gate ever compared the delivered code with the plan. It now runs for
      // the canonical artifacts too, post-implementation (`--stage`): planned
      // paths must exist and the delivered diff is compared with the plan.
      //
      // Honest tiering. BLOCK on what the completing stage owns or what is
      // broken beyond doubt: execution-stage completeness errors (a planned
      // file missing, a retired file still present), an invalid harness
      // contract, a readiness declared blocked. Upstream-stage completeness
      // errors (a malformed PRD or plan table) are surfaced with their owner —
      // they were sheldon's or planner's seal to refuse, feature:close still
      // blocks on them, and a dev completion is the wrong place to pay that
      // debt. Warnings (drift, staleness, wave overlap) are advisory: they ride
      // the finalize result, a guard event, and the persisted
      // spec-analyze-{slug}.json, and never block. Defensive: never crashes.
      const scopeArtifacts = [
        path.join(targetDir, '.aioson', 'context', `implementation-plan-${state.featureSlug}.md`),
        path.join(targetDir, '.aioson', 'context', `prd-${state.featureSlug}.md`),
        path.join(targetDir, '.aioson', 'context', `spec-${state.featureSlug}.md`),
        path.join(targetDir, '.aioson', 'context', `design-doc-${state.featureSlug}.md`),
        path.join(targetDir, '.aioson', 'context', `readiness-${state.featureSlug}.md`)
      ];
      if (await Promise.any(scopeArtifacts.map(async (filePath) => {
        if (await exists(filePath)) return true;
        throw new Error('missing');
      })).catch(() => false)) try {
        const drift = await runSpecAnalyze({
          args: [targetDir],
          options: { feature: state.featureSlug, stage: normalizedStage },
          logger: { log() {}, error() {} }
        });
        if (drift && Array.isArray(drift.findings)) {
          const ownedError = (f) => f.severity === 'error' && (!f.stage || f.stage === 'execution');
          const blocking = drift.findings.filter(ownedError);
          const upstream = drift.findings.filter((f) => f.severity === 'error' && !ownedError(f));
          const advisories = drift.findings.filter((f) => f.severity === 'warning');
          scopeDriftSummary = {
            stage: normalizedStage,
            blocking: blocking.map((f) => `${f.check}: ${f.message}`),
            upstream: upstream.map((f) => `[${f.stage}] ${f.check}: ${f.message}`),
            advisories: advisories.map((f) => `${f.check}: ${f.message}`),
            report: `.aioson/context/spec-analyze-${state.featureSlug}.json`
          };
          if (blocking.length > 0) {
            const errs = blocking.map((f) => `  - ${f.check}: ${f.message}`).join('\n');
            const driftMsg = `[Scope Drift Gate] @${normalizedStage} blocked — spec:analyze found ${blocking.length} drift error(s):\n${errs}\nResolve the drift (classification: .aioson/docs/qa/scope-drift.md) before completing this stage.`;
            await logError(targetDir, normalizedStage, driftMsg, 'scope-drift');
            throw new Error(driftMsg);
          }
          if (advisories.length > 0 || upstream.length > 0) {
            try {
              const { emitGuardEvent } = require('../harness/guard-events');
              await emitGuardEvent(targetDir, {
                eventType: 'scope_drift_findings',
                agent: normalizedStage,
                message: `${advisories.length} drift advisory(ies), ${upstream.length} upstream error(s) — advisory`,
                payload: { slug: state.featureSlug, advisories: advisories.map((f) => f.check), upstream: upstream.map((f) => f.check) }
              });
            } catch { /* telemetry best-effort */ }
          }
        }
      } catch (driftErr) {
        if (driftErr && driftErr.message && driftErr.message.includes('[Scope Drift Gate]')) throw driftErr;
        // spec:analyze unavailable or non-analyzable — non-blocking
      }

      // ── Code-quality gate (deterministic audit:code) ───────────────────────
      // Build-free scan of the changed files for the non-security categories
      // (anti-patterns / TODOs / dead code / duplication). Unlike the integrity
      // and drift gates above — which enforce the feature's DECLARED contract /
      // spec — audit:code is a heuristic opinion, so it defaults to ADVISORY: the
      // report is persisted (.aioson/context/audit-code.json), a guard event is
      // emitted, and a summary rides the finalize result, but the stage is NOT
      // blocked. Set verification.json `audit_code.tracked_gate: "block"` to make a
      // HIGH finding in scope a hard gate, or "off" to skip. Defensive: only a
      // deliberate block-mode throw escapes; any other error is swallowed.
      try {
        const { readVerificationConfig, getAuditCodePolicy } = require('../verification-policy');
        const auditPolicy = getAuditCodePolicy(await readVerificationConfig(targetDir));
        if (auditPolicy.tracked_gate !== 'off') {
          const { runAuditCode } = require('./audit-code');
          const codeAudit = await runAuditCode({
            args: [targetDir],
            options: { changed: auditPolicy.scope !== 'full', json: true, suppressExitCode: true },
            logger: { log() {}, error() {} }
          });
          const high = codeAudit && codeAudit.by_severity ? (codeAudit.by_severity.HIGH || 0) : 0;
          const med = codeAudit && codeAudit.by_severity ? (codeAudit.by_severity.MED || 0) : 0;
          const categories = Object.keys((codeAudit && codeAudit.by_category) || {});
          auditCodeSummary = { gate: auditPolicy.tracked_gate, scope: auditPolicy.scope, high, med, categories };
          if (high > 0 && auditPolicy.tracked_gate === 'block') {
            const msg = `[Code-Quality Gate] @${normalizedStage} blocked — audit:code found ${high} HIGH finding(s) in the ${auditPolicy.scope} files (${categories.join(', ')}). Fix them, or relax verification.json audit_code.tracked_gate to "advisory"/"off". See .aioson/context/audit-code.json`;
            await logError(targetDir, normalizedStage, msg, 'audit-code');
            throw new Error(msg);
          }
          if (high > 0) {
            try {
              const { emitGuardEvent } = require('../harness/guard-events');
              await emitGuardEvent(targetDir, {
                eventType: 'audit_code_findings',
                agent: normalizedStage,
                message: `${high} HIGH / ${med} MED in ${auditPolicy.scope} files (${categories.join(', ')}) — advisory`,
                payload: { slug: state.featureSlug, high, med, scope: auditPolicy.scope }
              });
            } catch { /* telemetry best-effort */ }
          }
        }
      } catch (auditErr) {
        if (auditErr && auditErr.message && auditErr.message.includes('[Code-Quality Gate]')) throw auditErr;
        // audit:code unavailable / non-git — non-blocking
      }

      // ── Rule-compliance gate (deterministic rules:check) ───────────────────
      // The gate above asks "is this code any good?"; this one asks "is this
      // code obeying the rules the project itself declared?". That is why it
      // defaults to BLOCK: a rule outranks every feature-scoped artifact, so a
      // PRD, plan, or dossier deviation can never resolve a conflict in its own
      // favour. The escape hatch is the rule file — edit it, scope it, or delete
      // it — or relax verification.json rules_check.tracked_gate.
      try {
        const { readVerificationConfig, getRulesCheckPolicy } = require('../verification-policy');
        const rulesPolicy = getRulesCheckPolicy(await readVerificationConfig(targetDir));
        if (rulesPolicy.tracked_gate !== 'off') {
          const { runRulesCheck } = require('./rules-check');
          const rulesReport = await runRulesCheck({
            args: [targetDir],
            options: { changed: rulesPolicy.scope !== 'full', json: true, suppressExitCode: true },
            logger: { log() {}, error() {} }
          });
          const high = rulesReport && rulesReport.by_severity ? (rulesReport.by_severity.HIGH || 0) : 0;
          const med = rulesReport && rulesReport.by_severity ? (rulesReport.by_severity.MED || 0) : 0;
          const broken = (rulesReport && rulesReport.rules_enforced || [])
            .filter((rule) => !rule.ok).map((rule) => rule.name);
          rulesCheckSummary = { gate: rulesPolicy.tracked_gate, scope: rulesPolicy.scope, high, med, rules: broken, protection: protectionLines(rulesReport) };
          if (high > 0 && rulesPolicy.tracked_gate === 'block') {
            // An established divergence is not this slice's fault, and the fix
            // is a decision about the whole codebase. Say so, instead of asking
            // the agent to migrate a tree it was never sent to migrate.
            const legacy = rulesReport && rulesReport.divergence
              ? ` This project already breaks the rule in ${rulesReport.divergence.offending_files} of ${rulesReport.divergence.scanned_files} source files, so it is an established convention, not this slice's drift — the human decides once: migrate, run \`aioson rules:check . --baseline\` to accept the existing code as counted debt while new violations still block, or edit the rule.`
              : '';
            const msg = `[Rule-Compliance Gate] @${normalizedStage} blocked — rules:check found ${high} violation(s) of ${broken.join(', ')} in the ${rulesPolicy.scope} files. A project rule outranks the PRD, the plan, and any recorded deviation: fix the code, or change the rule itself.${legacy} See .aioson/context/rules-check.json`;
            await logError(targetDir, normalizedStage, msg, 'rules-check');
            throw new Error(msg);
          }
          if (high > 0 || med > 0) {
            try {
              const { emitGuardEvent } = require('../harness/guard-events');
              await emitGuardEvent(targetDir, {
                eventType: 'rules_check_violations',
                agent: normalizedStage,
                message: `${high} HIGH / ${med} MED against ${broken.join(', ') || 'enforced rules'} in ${rulesPolicy.scope} files`,
                payload: { slug: state.featureSlug, high, med, scope: rulesPolicy.scope, rules: broken }
              });
            } catch { /* telemetry best-effort */ }
          }
        }
      } catch (rulesErr) {
        if (rulesErr && rulesErr.message && rulesErr.message.includes('[Rule-Compliance Gate]')) throw rulesErr;
        // rules:check unavailable / non-git — non-blocking
      }
    }

    if (normalizedStage === 'qa') await requireDoneGate(targetDir, state.featureSlug);
  }

  if (state.detour && state.detour.active && normalizeAgentName(state.detour.agent) === normalizedStage) {
    const validDetour = await validateStageArtifacts(targetDir, state, normalizedStage);
    if (!validDetour) {
      throw new Error(`Cannot complete detour ${normalizedStage}; expected artifacts are missing.`);
    }
    const nextState = buildStatePayload({
      ...state,
      current: null,
      next: state.detour.returnTo,
      detour: null
    });
    return { state: nextState, completedStage: normalizedStage };
  }

  ensureAgentInSequence(state, normalizedStage);
  const valid = await validateStageArtifacts(targetDir, state, normalizedStage);
  if (!valid) {
    throw new Error(`Cannot complete ${normalizedStage}; expected artifacts are missing.`);
  }

  // ── Handoff Contract Gate ───────────────────────────────────────────────
  const contractCheck = await validateHandoffContract(targetDir, state, normalizedStage);
  if (!contractCheck.ok) {
    if (isSecurityGateBlocked(contractCheck, state, normalizedStage)) {
      await emitSecurityRuntimeEvent({
        targetDir,
        eventType: 'security_gate_blocked',
        message: `Gate D blocked for ${state.featureSlug} at @qa`,
        status: 'failed',
        agentName: 'qa',
        source: 'workflow',
        workflowState: state,
        workflowStage: 'qa',
        payload: {
          feature_slug: state.featureSlug,
          classification: state.classification,
          blockers: contractCheck.missing
        }
      });
    }
    const errMsg = formatContractError(contractCheck);
    await logError(targetDir, normalizedStage, errMsg, 'contract');
    throw new Error(errMsg);
  }

  // ── Revision Gate (Phase 2) ─────────────────────────────────────────────
  const blockingRevisions = await getBlockingRevisions(targetDir, state.featureSlug);
  if (blockingRevisions.length > 0) {
    const ids = blockingRevisions.map((r) => r.id).join(', ');
    const errMsg = [
      `[Revision Gate BLOCKED]`,
      `Feature: ${state.featureSlug}`,
      ``,
      `Pending blocking revision(s): ${ids}`,
      ``,
      `Resolve each revision before completing this stage:`,
      ...blockingRevisions.map((r) => `  aioson revision:resolve . --slug=${state.featureSlug} --rev-id=${r.id} --approve|--reject`)
    ].join('\n');
    await logError(targetDir, normalizedStage, errMsg, 'revision');
    throw new Error(errMsg);
  }

  // ── Technical Compilation/Test Gate ─────────────────────────────────────
  const techGate = await runTechnicalGate(targetDir, normalizedStage, { onProgress: options.onProgress });
  if (!techGate.ok) {
    const errMsg = formatGateError(techGate);
    await logError(targetDir, normalizedStage, errMsg, 'technical');
    throw new Error(errMsg);
  }

  let correctionCycleResolution = null;
  if (normalizedStage === 'dev' && state.mode === 'feature' && state.featureSlug) {
    const resolved = await resolveQaDevCycle(targetDir, state.featureSlug);
    if (resolved.action === 'invoke_qa') correctionCycleResolution = resolved;
  }

  const completed = Array.from(new Set([...(state.completed || []), normalizedStage]));
  const next = findNextFromSequence(state.sequence, completed, state.skipped || []);
  const nextState = buildStatePayload({
    ...state,
    completed,
    current: null,
    next,
    detour: null
  });

  // Reconcile eagerly: completing a later stage must never leave `next` pointing
  // at an earlier unresolved stage (e.g. lean-lane sheldon that only chained via
  // prompt). Without this, `--complete=dev` re-activated the spec agent and the
  // reconcile only healed on the NEXT load — after the backwards activation had
  // already been printed and persisted.
  const reconciled = reconcileWorkflowState(nextState);
  let correctionCycleReset = null;
  if (normalizedStage === 'qa' && ['pass', 'accepted_with_followups'].includes(qaVerdict) && state.featureSlug) {
    correctionCycleReset = await resetQaDevCycle(targetDir, state.featureSlug);
  }

  return {
    state: reconciled.changed ? reconciled.state : nextState,
    completedStage: normalizedStage,
    handoffContractOk: contractCheck.ok,
    technicalGate: techGate,
    ...(contractChecks ? { contractChecks } : {}),
    ...(correctionCycleResolution ? { correctionCycleResolution } : {}),
    ...(correctionCycleReset ? { correctionCycleReset } : {}),
    ...(auditCodeSummary ? { auditCode: auditCodeSummary } : {}),
    ...(rulesCheckSummary ? { rulesCheck: rulesCheckSummary } : {}),
    ...(scopeDriftSummary ? { scopeDrift: scopeDriftSummary } : {}),
    ...(executionSummary ? { execution: executionSummary } : {})
  };
}

/**
 * Detects whether the current feature has a harness contract awaiting
 * validation. Used by runWorkflowNext to route to @validator (as a detour)
 * before any other agent. Implements AC-HD-14 of harness-driven-aioson.
 *
 * Returns true only when ALL of the following hold:
 *   - state.mode === 'feature' AND state.featureSlug is set
 *   - .aioson/plans/<slug>/harness-contract.json exists
 *   - .aioson/plans/<slug>/progress.json exists, parses, and reports
 *     status === 'waiting_validation'
 *
 * Without these conditions the function returns false and the workflow
 * routing proceeds exactly as before (zero behavior change for MICRO/SMALL
 * or any MEDIUM feature without a contract).
 */
function shouldRouteToValidator(targetDir, state) {
  if (!state || state.mode !== 'feature' || !state.featureSlug) return false;
  const fsLocal = require('node:fs');
  const planDir = path.join(targetDir, '.aioson', 'plans', state.featureSlug);
  const contractPath = path.join(planDir, 'harness-contract.json');
  const progressPath = path.join(planDir, 'progress.json');
  if (!fsLocal.existsSync(contractPath) || !fsLocal.existsSync(progressPath)) return false;
  try {
    const progress = JSON.parse(fsLocal.readFileSync(progressPath, 'utf8'));
    return progress && progress.status === 'waiting_validation';
  } catch {
    // Corrupted progress: do NOT override routing — fail safe to default flow.
    return false;
  }
}

function applySkip(config, state, target) {
  const normalizedTarget = normalizeAgentName(target);
  ensureSkippableTarget(config, state, normalizedTarget);
  const currentIndex = state.sequence.indexOf(state.next);
  const targetIndex = state.sequence.indexOf(normalizedTarget);
  const toSkip = state.sequence.slice(currentIndex, targetIndex);
  if (toSkip.some((agent) => normalizeAgentName(agent) === 'dev')) {
    throw new Error('Cannot skip @dev because it is mandatory.');
  }
  const required = new Set((config.rules?.required || []).map(normalizeAgentName));
  const skippedRequired = toSkip.find((agent) => required.has(normalizeAgentName(agent)));
  if (skippedRequired) {
    throw new Error(`Cannot skip @${normalizeAgentName(skippedRequired)} because it is mandatory.`);
  }

  const skipped = Array.from(new Set([...(state.skipped || []), ...toSkip]));
  return buildStatePayload({
    ...state,
    skipped,
    current: null,
    next: normalizedTarget
  });
}

async function readTextIfExists(filePath) {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function parseDevStateContextPackage(raw) {
  if (!raw) return [];
  const section = raw.match(/## Context package\r?\n\r?\n([\s\S]*?)(?:\r?\n\r?\n## |\s*$)/);
  if (!section) return [];
  return section[1]
    .split(/\r?\n/)
    .map((line) => {
      const match = line.trim().match(/^\d+\.\s+(.+)$/);
      return match ? match[1].trim() : null;
    })
    .filter(Boolean);
}

function parseDevStateFrontmatter(raw) {
  if (!raw) return {};
  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch) return {};
  const fm = {};
  for (const line of fmMatch[1].split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
    if (key) fm[key] = value;
  }
  return fm;
}

function shouldUseDevStateForFeature(raw, featureSlug) {
  if (!raw) return false;
  const fm = parseDevStateFrontmatter(raw);
  if (!fm.active_feature) return false;
  const status = String(fm.status || '').toLowerCase();
  if (status === 'done' || status === 'abandoned') return false;
  if (fm.active_feature !== featureSlug) return false;
  return true;
}

function normalizeContextDependency(relPath) {
  const cleaned = String(relPath || '').trim().replace(/\\/g, '/');
  if (!cleaned) return null;
  if (cleaned.startsWith('.aioson/')) return cleaned;
  return `.aioson/context/${cleaned}`;
}

async function resolveStageDependencies(targetDir, state, stageName, agent) {
  if (stageName !== 'dev' || state.mode !== 'feature' || !state.featureSlug) {
    return agent.dependsOn;
  }

  const contextDir = path.join(targetDir, '.aioson', 'context');
  // The feature's own resume state first; the project-level dev-state.md is
  // a copy of the last one written, which may be another feature's.
  const ownStateRel = featureDevStateRel(state.featureSlug);
  const ownStateRaw = ownStateRel ? await readTextIfExists(path.join(contextDir, ownStateRel)) : null;
  const devStateRel = ownStateRaw ? ownStateRel : 'dev-state.md';
  const devStateRaw = ownStateRaw || await readTextIfExists(path.join(contextDir, 'dev-state.md'));
  const devStatePackage = shouldUseDevStateForFeature(devStateRaw, state.featureSlug)
    ? parseDevStateContextPackage(devStateRaw)
      .map(normalizeContextDependency)
      .filter(Boolean)
    : [];

  if (devStatePackage.length > 0) {
    return Array.from(new Set([`.aioson/context/${devStateRel}`, ...devStatePackage]));
  }

  const slug = state.featureSlug;
  const candidates = [
    'project.context.md',
    `prd-${slug}.md`,
    `requirements-${slug}.md`,
    `spec-${slug}.md`,
    `design-doc-${slug}.md`,
    `readiness-${slug}.md`,
    'design-doc.md',
    'readiness.md',
    `implementation-plan-${slug}.md`
  ];
  const existing = [];
  for (const candidate of candidates) {
    if (await exists(path.join(contextDir, candidate))) {
      existing.push(normalizeContextDependency(candidate));
    }
  }
  return existing.length > 0 ? existing : agent.dependsOn;
}

function isDevStateDependency(relPath) {
  return /^\.aioson\/context\/(?:features\/[^/]+\/)?dev-state\.md$/.test(String(relPath || ''));
}

function buildStageActivationContext(state, stageName, dependencies) {
  if (stageName !== 'dev' || state.mode !== 'feature' || !state.featureSlug) return '';
  return [
    `Feature slug: ${state.featureSlug}`,
    `Workflow mode: ${state.mode}`,
    `Classification: ${state.classification || 'unknown'}`,
    dependencies.some(isDevStateDependency)
      ? `Resume source: ${dependencies.find(isDevStateDependency)}`
      : 'Resume source: active feature artifacts'
  ].join('\n');
}

/**
 * Orchestrated execution — deterministic pins for the stages that touch it.
 *
 *   planner:            the offer (roles unlocked + every role signed) → ask
 *                       once, tables, compile; a stale compiled plan → recompile.
 *                       NOT unlocked → for MEDIUM and larger features, one line
 *                       naming the locked state and the unlock step. Silence
 *                       here was the incident: a 77-file plan written for one
 *                       context because the option was invisible until a file
 *                       nobody had created existed. MICRO/SMALL stay
 *                       byte-identical — the lean lane never carries it.
 *   dev / orchestrator: the manifest says orchestrated → run the engine, answer
 *                       decisions, integrate from the ledger. The routed doc
 *                       carries the protocol; the pin carries the STATE.
 *
 * Never throws: an unreadable roles file or plan yields no pin, not a broken
 * activation.
 */
async function buildExecutionActivationContext(targetDir, state, stageName) {
  if (state.mode !== 'feature' || !state.featureSlug) return '';
  if (!['planner', 'dev', 'orchestrator'].includes(stageName)) return '';
  const slug = state.featureSlug;
  try {
    if (stageName === 'planner') {
      const { offerExecution, describeOnboarding, installedExecutionHosts } = require('../lib/execution-roles');
      const { readExecutionPlan, verifyExecutionPlan } = require('../agent-execution/execution-plan');
      const offer = await offerExecution(targetDir);
      if (!offer.available) {
        // MICRO, SMALL and an unknown classification stay silent (the lean
        // default); MEDIUM and anything larger carry the state line.
        if (['', 'MICRO', 'SMALL'].includes(String(state.classification || '').trim().toUpperCase())) return '';
        const installed = await installedExecutionHosts();
        const onboarding = describeOnboarding(offer, { feature: slug, installed });
        return `Orchestrated execution: NOT UNLOCKED here (${offer.reason}; execution hosts installed on this machine: ${installed.join(', ') || 'none'}). `
          + `After writing the plan, \`aioson execution:offer . --feature=${slug} --json\` measures \`plan.scale\` — a split candidate earns the one question: single DEV (recommended default) or orchestrated lanes. Scale and availability never change the recommendation. Honor explicit orchestration and complete its model/effort wizard; \`onboarding.next\` names the next step (now: ${onboarding.next}).`;
      }
      const roles = Object.entries(offer.roles.roles)
        .map(([key, role]) => `${key}=${role.host}/${role.model}${role.reasoning_effort ? `/${role.reasoning_effort}` : ''}`)
        .join(', ');
      const lines = [
        `Orchestrated execution: AVAILABLE (roles signed on this machine: ${roles}).`,
        `Ask the user once (AskUserQuestion): single DEV (recommended default) or orchestrated lanes. Existing roles never imply the choice. On explicit orchestration, ask model AND effort per role in the main monitoring chat with \`aioson execution:configure . --feature=${slug} --json\`; confirm the full summary. `
        + 'Add the `## Development execution lanes` and `## Execution Sequence` tables to the plan, then run '
        + `\`aioson execution:compile . --feature=${slug}\` before completing — with orchestrated execution selected, the planner stage cannot complete on a missing or stale compiled plan.`
      ];
      const compiled = await readExecutionPlan(targetDir, slug);
      if (compiled.exists) {
        const verified = await verifyExecutionPlan(targetDir, slug);
        lines.push(verified.ok
          ? `Compiled execution plan: fresh (${compiled.plan?.summary?.units ?? '?'} units, ${compiled.plan?.summary?.waves ?? '?'} waves). Editing the plan tables requires recompiling.`
          : `Compiled execution plan: STALE — ${verified.issues[0] || 'recompile'}`);
      }
      return lines.join('\n');
    }
    const { loadManifest, resolveExecutionMode } = require('../agent-execution/manifest');
    const loaded = await loadManifest(targetDir, slug);
    if (!loaded.exists || !loaded.ok || resolveExecutionMode(loaded.manifest) !== 'orchestrated') return '';
    const { statusExecution } = require('../agent-execution/execution-run');
    const status = await statusExecution({ projectDir: targetDir, feature: slug });
    const lines = [
      "Orchestrated execution: this feature's lanes run as external processes — follow `.aioson/docs/dev/execution-lanes.md` § Compiled orchestrated execution."
    ];
    if (!status.run) {
      lines.push(`Run state: ${status.compiled ? 'compiled, not started' : `NOT COMPILED — run: aioson execution:compile . --feature=${slug}`}.`);
      lines.push(`Before the first run, open the wizard in this main monitoring chat: aioson execution:configure . --feature=${slug} --json. Ask model AND reasoning effort explicitly per role (including QA and integration supervisor); confirm the full summary before applying. Then aioson execution:run . --feature=${slug} --preflight --json and aioson execution:run . --feature=${slug}; answer decisions with execution:decide; integrate from aioson execution:status . --feature=${slug} --json.`);
    } else {
      const run = status.run;
      lines.push(`Run state: ${run.status}${run.reason ? ` (${run.reason})` : ''} — lane units passed ${run.units.passed}/${run.units.lane}, qa passed ${run.units.qa_passed}, findings ${status.findings.length}, decisions pending ${run.decisions_pending.length}.`);
      for (const decision of run.decisions_pending) {
        lines.push(`Decision pending: ${decision.unit} [${decision.stage}] ${decision.reason} → ${decision.hint}`);
      }
      if (status.resume_command) lines.push(`Resume: ${status.resume_command}`);
      if (run.status === 'completed') {
        lines.push(`Integration units for dev: ${(status.integration?.units || []).join(', ') || 'none'}; resolve every finding in the ledger before completing DEV.`);
      }
    }
    return lines.join('\n');
  } catch {
    return '';
  }
}

function undecidedScaleNotice(slug, scale, large, largeNotice) {
  const { formatPlanScale, formatRecommendation, recommendExecution } = require('../lib/plan-scale');
  const recommendation = recommendExecution(scale);
  return {
    blocking: false,
    advisory: true,
    mode: 'single',
    check: 'execution_scale',
    scale,
    recommendation,
    ...(large ? { large } : {}),
    message: `[Execution Scale] the plan for "${slug}" touches ${formatPlanScale(scale)} — a split candidate (floor ${scale.threshold.min_files} files for one context) — and records no execution choice. Ask the owner once: single DEV (recommended default) or orchestrated lanes. Recommendation: ${formatRecommendation(recommendation)}. Scale and availability never change it. Record the answer: \`execution: single\` in the plan frontmatter, or the \`## Development execution lanes\` table + aioson execution:configure . --feature=${slug} --json (explicit model/effort choices and confirmed summary).${large ? ` ${largeNotice}` : ''}`
  };
}

// Orchestrated in name only: one unit per wave, or a unit one context cannot carry.
function orchestratedFindings(content, scale) {
  const { formatUnit } = require('../lib/plan-scale');
  const { parseDevelopmentLanes } = require('../harness/plan-waves');
  const over = scale.units.filter((unit) => unit.over_budget);
  const serial = scale.parallelism.serial;
  const lanesTable = serial ? parseDevelopmentLanes(content) : null;
  const laneCount = lanesTable ? lanesTable.rows.length : 0;
  const findings = [];
  if (serial) findings.push(`serial by construction (${laneCount} lane(s), ${scale.parallelism.waves} wave(s) of one unit each, critical path ${scale.parallelism.critical_path_processes} processes)`);
  if (over.length > 0) findings.push(`over the unit ceiling (${scale.ceiling.max_files} files / ${scale.ceiling.max_acs} ACs per context): ${over.map(formatUnit).join(', ')}`);
  return findings;
}

/**
 * The planner's scale advisory under single-DEV execution: a plan at or above
 * the split floor (`AIOSON_EXECUTION_SPLIT_MIN_FILES`, 12 files) that records
 * no execution choice — no `## Development execution lanes` table and no
 * `execution:` line in its frontmatter — is the measured shape of a question
 * never asked. Advisory, never blocking: the answer may legitimately be single
 * DEV; what the gate charges is that nobody recorded it. A plan above the
 * large-plan limit is named whatever the choice: the choice answers who runs it,
 * not whether the owner knows how long it is.
 */
async function inspectExecutionScale(targetDir, slug) {
  const none = { blocking: false, advisory: false };
  const { assessLargePlan, formatLargePlan, largePlanLimits, measurePlanScale, resolveExecutionChoice, splitMinFiles, unitCeiling } = require('../lib/plan-scale');
  let content;
  try {
    content = await fs.readFile(path.join(targetDir, '.aioson', 'context', `implementation-plan-${slug}.md`), 'utf8');
  } catch {
    return none;
  }
  const scale = measurePlanScale(content, { minFiles: splitMinFiles(process.env), ceiling: unitCeiling(process.env) });
  const choice = resolveExecutionChoice(content);
  const large = assessLargePlan(scale, largePlanLimits(process.env));
  const largeNotice = large ? formatLargePlan(large, slug) : '';
  const largeAdvisory = (mode = 'single') => ({ blocking: false, advisory: true, mode, check: 'execution_scale', scale, large, message: `[Execution Scale] ${largeNotice}` });
  const quiet = (mode = 'single') => (large ? largeAdvisory(mode) : none);
  if (!scale.split_candidate) return quiet(choice.choice === 'orchestrated' ? 'orchestrated' : 'single');
  if (!choice.choice) return undecidedScaleNotice(slug, scale, large, largeNotice);
  if (choice.choice !== 'orchestrated') return quiet();
  const findings = orchestratedFindings(content, scale);
  if (findings.length === 0) return quiet('orchestrated');
  return {
    blocking: false,
    advisory: true,
    mode: 'orchestrated',
    check: 'execution_scale',
    scale,
    ...(large ? { large } : {}),
    message: `[Execution Scale] the plan for "${slug}" is orchestrated but ${findings.join('; ')}. Cut the rows per lane/surface inside a wave (\`plan.scale.units\` and \`plan.split_proposal\` in aioson execution:offer . --feature=${slug} --json) and join the halves with Interface Contract rows — lanes are the model axis, one \`{lane}_dev\` role each.${large ? ` ${largeNotice}` : ''}`
  };
}

/**
 * The orchestrated-execution stage gate. Only when the manifest selects
 * `orchestration.execution: orchestrated`:
 *   planner completion → BLOCKS on a missing/stale compiled plan (the plan
 *                        must be recompiled after every table edit);
 *   dev completion     → ADVISORY when the compiled lanes never ran to
 *                        completion (the ledger may hold unresolved findings).
 * Any other manifest → no gate, no output (the single-DEV route is untouched).
 */
async function inspectExecutionGate(targetDir, slug, stage) {
  const none = { blocking: false, advisory: false };
  if (!['planner', 'dev'].includes(stage)) return none;
  try {
    const { loadManifest, resolveExecutionMode } = require('../agent-execution/manifest');
    const loaded = await loadManifest(targetDir, slug);
    if (!loaded.exists || !loaded.ok || resolveExecutionMode(loaded.manifest) !== 'orchestrated') {
      // A manifest that DECLARES orchestrated but fails validation must never
      // silently take the single-DEV route — one unknown field or a version
      // skew would erase the whole gate. It blocks the planner and advises DEV.
      if (loaded.exists && !loaded.ok) {
        const details = (loaded.errors || []).map((e) => `${e.path}: ${e.message}`);
        if (loaded.manifest?.orchestration?.execution === 'orchestrated') {
          return {
            blocking: stage === 'planner',
            advisory: stage !== 'planner',
            mode: 'orchestrated',
            plan: 'invalid_manifest',
            issues: details,
            message: `[Execution Manifest BLOCKED] agent-execution-${slug}.json declares orchestrated execution but fails validation: ${details.slice(0, 3).join('; ')}. Fix the manifest (or recompile: aioson execution:compile . --feature=${slug}).`
          };
        }
        return {
          blocking: false,
          advisory: true,
          plan: 'invalid_manifest',
          issues: details,
          message: `[Execution] agent-execution-${slug}.json exists but cannot be validated (${details.slice(0, 2).join('; ')}) — the workflow proceeds on the single-DEV route; fix or remove the file if that is not intended`
        };
      }
      return stage === 'planner' ? inspectExecutionScale(targetDir, slug) : none;
    }
    const { verifyExecutionPlan } = require('../agent-execution/execution-plan');
    const verified = await verifyExecutionPlan(targetDir, slug);
    if (stage === 'planner') {
      if (verified.ok) {
        // Compiled and fresh — the shape is still measured: one unit per wave
        // or a unit above the ceiling is an advisory even when the roles file
        // and the compile are both green.
        const scale = await inspectExecutionScale(targetDir, slug);
        return scale.advisory ? { ...scale, plan: 'fresh' } : { blocking: false, advisory: false, mode: 'orchestrated', plan: 'fresh' };
      }
      return {
        blocking: true,
        advisory: false,
        mode: 'orchestrated',
        plan: 'stale',
        issues: verified.issues,
        message: `[Execution Plan BLOCKED] orchestrated execution is selected for "${slug}" but the compiled plan is missing or stale: ${verified.issues[0]}. Run: aioson execution:compile . --feature=${slug} (or set orchestration.execution back to single in agent-execution-${slug}.json).`
      };
    }
    const { statusExecution } = require('../agent-execution/execution-run');
    const status = await statusExecution({ projectDir: targetDir, feature: slug });
    const runStatus = status.run ? status.run.status : 'not_started';
    if (runStatus === 'completed' && verified.ok) {
      return { blocking: false, advisory: false, mode: 'orchestrated', plan: 'fresh', run: 'completed', findings: status.findings.length };
    }
    return {
      blocking: false,
      advisory: true,
      mode: 'orchestrated',
      plan: verified.ok ? 'fresh' : 'stale',
      run: runStatus,
      decisions_pending: (status.decisions_pending || []).map((item) => item.unit),
      message: `orchestrated execution is selected but the run is ${runStatus}${verified.ok ? '' : ' and the compiled plan is stale'} — DEV is completing without the compiled lanes; the ledger (aioson execution:status . --feature=${slug}) may hold unresolved findings`
    };
  } catch (error) {
    return { blocking: false, advisory: true, mode: 'orchestrated', error: error.message };
  }
}

// The contract of a delivery QA approves is closed here: by its own commands,
// which the contract gate just proved, or by the Validator when a criterion has
// none. DEV is not asked for a verdict its next correction would undo.
async function requireDoneGate(targetDir, slug) {
  const { doneGate, whyValidator, unreadProofs } = require('../harness/done-gate');
  const planDir = path.join(targetDir, '.aioson', 'plans', slug);
  const read = async file => JSON.parse(await fs.readFile(path.join(planDir, file), 'utf8').catch(() => 'null'));
  let contract;
  let progress;
  // A file cut short never locks the workflow; the contract gate names it.
  try { [contract, progress] = [await read('harness-contract.json'), await read('progress.json')]; } catch { return; }
  if (!contract || !progress) return;
  const gate = doneGate(planDir, { contract, progress });
  if (!gate.ok) {
    throw new Error(`[Harness Block] @qa cannot complete "${slug}": ${whyValidator(gate)}. Run aioson harness:validate . --slug=${slug} and have the Validator answer it in a fresh context, then complete QA again.`);
  }
  const report = await fs.readFile(path.join(targetDir, '.aioson', 'context', `qa-report-${slug}.md`), 'utf8').catch(() => '');
  const unread = gate.by === 'checks' ? unreadProofs(contract, report) : [];
  if (unread.length) {
    throw new Error(`[Contract Proof] The QA report of "${slug}" approves and does not say what ${unread.join(', ')} prove. Open each command in .aioson/plans/${slug}/harness-contract.json and write one line in the report: what it drives, and that it is what its description promises. One that proves less is a finding of this review.`);
  }
}

// Corrections still in the copies are not in the project: completing now would
// send QA a code without them.
function refuseOpenLanes(targetDir, slug) {
  const open = require('./correction-lanes').openLanes(targetDir, slug);
  if (!open) return;
  throw new Error(`[Correction Lanes Open] ${open.lanes.length} correction lane(s) of ${slug} are still open, and what they changed is not in the project. `
    + `Bring it back with aioson correction:lanes . --feature=${slug} --collect, or give it up with --drop, then complete DEV again.`);
}

// What the correction does not have to repeat (the DEV completion runs the
// contract checks the fix touches), and whether its findings can be corrected
// at the same time.
async function correctionScopeLine(targetDir, slug) {
  if (!slug) return [];
  const lines = [];
  lines.push(...await require('./correction-lanes').correctionLines(targetDir, slug));
  if (await exists(path.join(targetDir, '.aioson', 'plans', slug, 'harness-contract.json'))) {
    lines.push(`Do not run the whole contract again: \`aioson harness:check . --slug=${slug} --changed\` repeats only the checks the fix touches, and the DEV completion does the same. The QA completion proves the rest on the final code.`);
  }
  return lines;
}

async function reviewBriefing(targetDir, stageName, slug) {
  if (!['qa', 'tester'].includes(stageName)) return '';
  const briefing = await buildTestBriefing(targetDir).catch(() => '');
  if (stageName !== 'qa' || !slug) return briefing;
  return [await qaGuidanceOrWarning(targetDir, slug), briefing].filter(Boolean).join('\n\n');
}

// The guidance reads hand-edited side files (closure-policy.json, the
// execution state). One of them malformed costs QA its guidance, never its
// activation: the prompt says what could not be read and where to fix it.
async function qaGuidanceOrWarning(targetDir, slug) {
  try {
    return await require('../lib/delivery-lifecycle').qaGuidance(targetDir, slug);
  } catch (error) {
    return `[QA guidance unavailable] ${error && error.message ? error.message : String(error)} — the remaining DEV corrections, the closure policy and the external checks were not read; fix that file and activate @qa again for them. Before returning work to DEV, read .aioson/docs/delivery-followups.md.`;
  }
}

async function activateStage(
  targetDir,
  state,
  locale,
  tool,
  explicitAgent = null,
  requestedMode = null,
  autopilotOptions = {}
) {
  const stageName = normalizeAgentName(explicitAgent || state.current || state.next);
  if (!stageName) {
    return {
      state,
      agent: null,
      instructionPath: null,
      prompt: null
    };
  }

  await ensureFeatureDossier(targetDir, state);

  // ── Committer Safety Gate ───────────────────────────────────────────────
  if (stageName === 'committer') {
    const guard = await inspectStagedChanges(targetDir, { allowWarnings: false, quality: false });
    if (guard.summary.stagedCount === 0) {
      throw new Error(
        `[Committer Gate BLOCKED] Nenhum arquivo no stage para commit. ` +
        `Execute primeiro: aioson commit:prepare . --agent-safe --staged-only --mode=headless`
      );
    }
    if (!guard.ok) {
      throw new Error(
        `[Committer Gate BLOCKED] Arquivos proibidos detectados no stage ` +
        `(node_modules, build artifacts, secrets, etc.). ` +
        `Execute 'aioson git:guard .' para ver detalhes, corrija e rode 'aioson commit:prepare . --agent-safe --staged-only --mode=headless' antes de ativar @committer.`
      );
    }
  }

  const testBriefing = await reviewBriefing(targetDir, stageName, state.featureSlug);

  // ── Path Guard Injection for implementation agents ────────────────────────
  let pathGuardBlock = '';
  if (['dev', 'pentester', 'qa', 'tester', 'committer'].includes(stageName)) {
    try {
      pathGuardBlock = await buildPathGuardBlock(targetDir);
    } catch {
      pathGuardBlock = '';
    }
  }

  const agent = getAgentDefinition(stageName);
  if (!agent) {
    throw new Error(`Unknown agent: ${stageName}`);
  }

  const autonomyProtocol = await readAutonomyProtocol(targetDir);
  const agentManifest = await readAgentManifest(targetDir, agent.id);
  const effectiveMode = resolveEffectiveMode({
    protocol: autonomyProtocol,
    tool,
    agentId: agent.id,
    manifest: agentManifest,
    requestedMode
  });

  let autoHandoff = false;
  if (
    AUTOPILOT_HANDOFF_STAGES.has(stageName) &&
    state.mode === 'feature' &&
    (state.classification === 'SMALL' || state.classification === 'MEDIUM')
  ) {
    // Frontmatter flag OR the seeded scheme (slug-scoped) — the per-feature
    // "Autopilot" choice only seeds workflow-execute.json and never writes
    // auto_handoff, so reading the frontmatter alone silently disabled it.
    try {
      const signal = await resolveAutopilotSignal(targetDir, {
        slug: state.featureSlug,
        auto: autopilotOptions.auto === true,
        step: autopilotOptions.step === true
      });
      autoHandoff = signal.enabled;
    } catch {
      autoHandoff = false;
    }
  }

  const instructionPath = await resolveExistingInstructionPath(targetDir, agent, locale);
  const dependencies = await resolveStageDependencies(targetDir, state, stageName, agent);
  const stageContextTasks = {
    setup: 'repair and validate project context',
    product: 'define the active feature PRD and current-system fit',
    sheldon: 'review and enrich the active PRD before planning',
    planner: 'create the executable implementation plan from the approved PRD',
    dev: 'implement the approved PRD and plan with focused tests',
    qa: 'verify the delivered behavior against the approved PRD and normal production path'
  };
  const contextTask = [
    stageContextTasks[stageName] || `execute the ${stageName} stage`,
    state.featureSlug ? `for feature ${state.featureSlug}` : 'for the current project request'
  ].join(' ');
  const generatedContext = await buildAgentContextActivation(targetDir, {
    agent: stageName,
    mode: 'planning',
    task: contextTask,
    feature: state.featureSlug || ''
  });
  const chainActivationContext = await buildChainActivationContext(targetDir, {
    agent: stageName,
    featureSlug: state.featureSlug || null
  });
  const executionActivationContext = await buildExecutionActivationContext(targetDir, state, stageName);
  const activationContext = [
    buildStageActivationContext(state, stageName, dependencies),
    executionActivationContext,
    generatedContext,
    chainActivationContext
  ].filter(Boolean).join('\n\n');
  let prompt = buildAgentPrompt(agent, tool, {
    instructionPath,
    targetDir,
    interactionLanguage: locale,
    autonomyMode: effectiveMode,
    capabilitySummary: buildAgentCapabilitySummary(agentManifest, tool),
    dependsOn: dependencies,
    autoHandoff,
    activationContext
  });

  if (testBriefing) {
    prompt += '\n\n' + testBriefing;
  }

  if (pathGuardBlock) {
    prompt += '\n\n' + pathGuardBlock;
  }

  let nextState = state;
  if (explicitAgent && stageName !== normalizeAgentName(state.next)) {
    nextState = buildStatePayload({
      ...state,
      current: stageName,
      detour: {
        active: true,
        agent: stageName,
        returnTo: state.next
      }
    });
  } else {
    nextState = buildStatePayload({
      ...state,
      current: stageName
    });
  }

  return {
    state: nextState,
    agent: stageName,
    instructionPath,
    prompt,
    effectiveMode
  };
}

/**
 * F3 (workflow-handoff-integrity v1.9.6) — pending-decisions guard.
 *
 * Reads `.aioson/plans/{slug}/manifest.md` frontmatter. If `status` matches
 * `pending-<X>-decisions`, throws a hard error recommending the agent that
 * resolves those decisions. `--force` overrides.
 *
 * Whitelist (DD-02): known agents are [planner, product, qa]; retired owners
 * (architect, pm) resolve to the agent that absorbed them. Unknown
 * captured groups still block but are flagged as unrecognized so typos don't
 * silently route to nonexistent agents.
 *
 * Errors:
 *   - WORKFLOW_NEXT_PENDING_DECISIONS — pending state detected, advance blocked.
 *
 * @param {string} targetDir   Project root.
 * @param {string|null} slug   Feature slug (null in project mode → no-op).
 * @param {boolean} force      When true, skip the check (--force override).
 * @returns {Promise<void>}    Resolves silently when no pending decisions block; throws otherwise.
 */
const PENDING_STATE_WHITELIST = ['planner', 'product', 'qa'];

async function assertManifestNotPending(targetDir, slug, force) {
  if (force) return; // AC-F3-03 — explicit override.
  if (!slug) return; // AC-F3-04 — no feature context, nothing to guard.

  // The durable checkpoint is independent of the optional phased manifest, so
  // lean SMALL workflows cannot lose a blocking product decision merely
  // because no manifest was created.
  const decisionCheckpoint = await readDecisionCheckpoint(targetDir, slug);
  if (decisionCheckpoint.exists && (!decisionCheckpoint.ok || decisionCheckpoint.pending.length > 0)) {
    const detail = decisionCheckpoint.ok
      ? `pending decision(s): ${decisionCheckpoint.pending.map((item) => item.id).join(', ')}`
      : `invalid checkpoint: ${decisionCheckpoint.errors.join('; ')}`;
    const err = new Error(
      `[workflow:next] Gate blocked: ${slug} decision checkpoint has ${detail}. Resolve it in .aioson/context/features/${slug}/decision-checkpoint.json before advancing. Use --force for override.`
    );
    err.code = 'WORKFLOW_NEXT_PENDING_DECISIONS';
    err.slug = slug;
    err.pendingState = 'product';
    err.knownState = true;
    throw err;
  }

  const manifestPath = path.join(targetDir, '.aioson', 'plans', slug, 'manifest.md');
  let content;
  try {
    content = await fs.readFile(manifestPath, 'utf8');
  } catch {
    return; // AC-F3-04 — no manifest (e.g. MICRO without Sheldon stage), skip.
  }
  const status = parseFrontmatterValue(content, 'status');
  if (!status) return; // No status field → nothing to assert.
  const match = String(status).match(/^pending-(.+)-decisions$/);
  if (!match) return; // AC-F3-02 — only pending-*-decisions pattern blocks.
  const captured = canonicalAgentId(match[1].toLowerCase());
  const known = PENDING_STATE_WHITELIST.includes(captured);
  const recommendation = known
    ? `Próximo agente recomendado: @${captured}.`
    : `Estado desconhecido '${captured}' — whitelist atual: ${PENDING_STATE_WHITELIST.map((a) => `@${a}`).join(', ')}.`;
  const err = new Error(
    `[workflow:next] Gate blocked: ${slug} manifest tem status 'pending-${captured}-decisions'. ${recommendation} Use --force para override.`
  );
  err.code = 'WORKFLOW_NEXT_PENDING_DECISIONS';
  err.slug = slug;
  err.pendingState = captured;
  err.knownState = known;
  throw err;
}

// `--expect-feature=<slug>` bound this session before the command ran
// (src/cli.js): still held here means it named none (`none`, `project`).
function assertNotHeld(loaded) {
  if (loaded.held) throw heldBindingError(loaded.binding.held);
}

/**
 * workflow:next's own load, for every command that routes through the
 * workflow: two features in progress with none selected, a binding held by
 * another session, or an --expect-feature the binding does not match refuse
 * before anything is written. `probe` (agent:prompt deciding whether to route)
 * writes nothing at all — the routing it hands over to persists, under the
 * workflow lock.
 */
async function loadRoutedState(targetDir, options = {}, { probe = false } = {}) {
  const expectedFeature = readExpectedFeature(options);
  const loaded = await loadOrCreateState(targetDir, {
    ...options,
    persist: probe || expectedFeature.provided ? false : options.persist
  }, { routing: expectedFeature });
  assertNotHeld(loaded);
  assertExpectedFeature(loaded.state, options, loaded.binding);
  if (!probe && expectedFeature.provided && loaded.changed && !loaded.persisted) await persistExpectedMove(targetDir, loaded);
  return loaded;
}

async function persistExpectedMove(targetDir, { state, binding }) {
  const { moved = null, restored = null } = binding || {};
  await archiveOutgoingState(targetDir, moved);
  await persistState(targetDir, state);
  if (restored) await fs.unlink(featureStateArchivePath(targetDir, state.featureSlug)).catch(() => {});
  // This late persist IS the move on the --expect-feature path: it gets the
  // event the loader appends when it persists (the move once left no trace
  // in workflow.events.jsonl), and the lines below speak in the past tense.
  if (moved || restored) await appendWorkflowEvent(targetDir, expectedMoveEvent(state, binding)).catch(() => {});
}

// The preview never archived the previous feature's progress; persisting
// the moved state now must, or the move would be the silent discard again.
async function archiveOutgoingState(targetDir, moved) {
  if (!moved || !moved.archived || moved.persisted) return;
  const previous = await readJsonIfExists(path.join(targetDir, STATE_RELATIVE_PATH)).catch(() => null);
  if (previous && previous.featureSlug === moved.from) Object.assign(moved, await archiveFeatureState(targetDir, previous));
}

function expectedMoveEvent(state, { moved, restored, source }) {
  return bindingMovedEvent({ from: moved ? moved.from : null, to: state.featureSlug || null, mode: state.mode, source,
    archived: moved ? moved.archived : null, restored: restored ? restored.from : null });
}

// What earlier stages noticed and left for this one — a defect beside the
// feature for @dev/@qa, an idea for @product — travels with the handoff
// instead of staying in the session that saw it. The end of @dev's task is
// also where improvements noticed while building reach the owner with their
// three destinations (feature, Simple Plan, draft). Advisory, never a gate.
async function printHandoffObservations(logger, payload, { targetDir, agent, featureSlug, completedStage }) {
  try {
    const { fanFor, handoffFields, printHandoff } = require('../lib/observations');
    const fan = await fanFor(targetDir, agent, { feature: featureSlug });
    // agent:done runs this silenced and re-prints the block from the payload.
    if (fan.items.length > 0 || fan.answered.length > 0) printHandoff(logger, Object.assign(payload, handoffFields(fan)));
  } catch { /* the hub is advisory; a broken store never blocks the handoff */ }
  if (completedStage !== 'dev' || !featureSlug) return;
  try {
    const routing = require('../lib/observation-routing');
    routing.printImprovements(logger, Object.assign(payload, await routing.improvementFields(targetDir, featureSlug)));
  } catch { /* advisory */ }
}


async function routeWorkflowNext({ args, options, logger, t }) {
  if (options.status || options.suggest) {
    const { runWorkflowStatus } = require('./workflow-status');
    return runWorkflowStatus({ args, options, logger, t });
  }

  const targetDir = resolveTargetDir(args);
  return withWorkflowLock(targetDir, () => runWorkflowNext({ targetDir, options, logger, t }));
}

async function runWorkflowNext({ targetDir, options, logger, t }) {
  const logErrorLine = typeof logger.error === 'function'
    ? logger.error.bind(logger)
    : typeof logger.log === 'function'
      ? logger.log.bind(logger)
      : () => {};

  const tool = options.tool || require('../lib/project-tool').defaultProjectTool(targetDir);
  const locale = await resolveLocaleForTarget(targetDir, options);
  const templateVersion = await inspectTemplateVersion(targetDir);
  if (templateVersion.warning && logger && typeof logger.warn === 'function') {
    logger.warn(templateVersion.warning);
  }
  const { config } = await readWorkflowConfig(targetDir);
  const loaded = await loadRoutedState(targetDir, options);
  let state = loaded.state;
  for (const line of describeBinding(loaded.binding)) logger.log(line);
  let completedStage = null;
  let reviewCycleTransition = null;
  let reviewCycleResolution = null;
  let completionEvidence = null;

  if (options.complete || options['complete-current']) {
    // F3 (workflow-handoff-integrity v1.9.6) — pending-decisions guard.
    // Hard error if sheldon manifest has unresolved decisions; --force overrides.
    const completionTarget = options.complete === true ? state.current || state.next : options.complete;
    if (!isInactiveCompletedStage(state, completionTarget)) {
      try {
        await assertManifestNotPending(targetDir, state.featureSlug, Boolean(options.force));
      } catch (err) {
        if (err && err.code === 'WORKFLOW_NEXT_PENDING_DECISIONS') {
          logErrorLine(err.message);
        }
        throw err;
      }
    }

    let finalized;
    try {
      finalized = await finalizeCurrentStage(
        targetDir,
        config,
        state,
        options.complete === true ? state.current || state.next : options.complete,
        { timeout: options.timeout, onProgress: logErrorLine }
      );
    } catch (err) {
      // ── Auto-heal intercept ───────────────────────────────────────────────
      const autoHeal = Boolean(options['auto-heal'] || options.autoHeal);
      const isHealabled = autoHeal && (
        err.message.includes('[Technical Gate BLOCKED]') ||
        err.message.includes('[Handoff Contract BLOCKED]') ||
        err.message.includes('[Harness Contract Gate BLOCKED]')
      );
      if (isHealabled) {
        const failedStage = normalizeAgentName(options.complete === true ? state.current || state.next : options.complete);
        await logError(targetDir, failedStage, err.message, 'technical');
        const retryCount = await require('../self-healing').getRetryCount(targetDir, failedStage);
        if (retryCount < require('../self-healing').MAX_RETRIES) {
          await require('../self-healing').incrementRetryCount(targetDir, failedStage, err.message.substring(0, 200));
          // Build healing activation
          const baseActivation = await activateStage(
            targetDir,
            state,
            locale,
            tool,
            failedStage,
            options.mode || null,
            options
          );
          const healingPrompt = buildHealingPrompt(
            baseActivation.prompt || '',
            failedStage,
            { error: err.message },
            retryCount + 1
          );
          const healedState = {
            ...baseActivation.state,
            current: failedStage,
            detour: null
          };
          await persistState(targetDir, healedState);
          const eventPayload = {
            id: Date.now(),
            kind: 'workflow',
            createdAt: new Date().toISOString(),
            eventType: 'heal',
            message: `Auto-heal @${failedStage} — retry ${retryCount + 1}/3`,
            mode: state.mode,
            classification: state.classification,
            featureSlug: state.featureSlug,
            current: failedStage,
            next: state.next,
            completed: state.completed,
            skipped: state.skipped,
            sequence: state.sequence,
            healing: true,
            retryCount: retryCount + 1,
            autonomyMode: baseActivation.effectiveMode || null
          };
          await appendWorkflowEvent(targetDir, eventPayload);
          const runtime = await syncWorkflowRuntime(targetDir, {
            state: healedState,
            eventPayload,
            activationAgent: failedStage,
            completedStage: null
          });
          const healingHandoff = buildWorkflowHandoff(healedState, null, failedStage);
          healingHandoff.protocol = buildWorkflowHandoffProtocol(healedState, null, failedStage, {
            autonomyMode: baseActivation.effectiveMode || null,
            handoffContractOk: true,
            technicalGateOk: false,
            artifactUris: []
          });
          const healingValidation = await validateHandoffProtocol(targetDir, healingHandoff.protocol);
          if (!healingValidation.ok) {
            // SF-project-17: the current validator error set is intentionally
            // soft (missing manifests / unknown capabilities are common during
            // bootstrap), so we WARN and continue. Blocking would require a
            // validator that distinguishes warnings from hard contract
            // violations — see SF-17 dev_session_note for the deferred fix.
            logErrorLine('Handoff protocol warning:');
            for (const err of healingValidation.errors) logErrorLine(`  - ${err}`);
          }
          await writeHandoff(targetDir, healingHandoff);
          logger.log(t('workflow_heal.title', { stage: `@${failedStage}`, count: retryCount + 1 }));
          logger.log(healingPrompt);
          return {
            ok: true,
            targetDir,
            locale,
            tool,
            statePath: STATE_RELATIVE_PATH,
            configPath: CONFIG_RELATIVE_PATH,
            created: loaded.created,
            mode: state.mode,
            classification: state.classification,
            current: healedState.current,
            next: healedState.next,
            detour: healedState.detour,
            completed: healedState.completed,
            skipped: healedState.skipped,
            completedStage: null,
            featureSlug: state.featureSlug,
            runtime,
            agent: failedStage,
            instructionPath: baseActivation.instructionPath,
            prompt: healingPrompt,
            autoHealed: true,
            effectiveMode: baseActivation.effectiveMode || null
          };
        }
      }
      throw err;
    }
    if (finalized.validationHandoff) {
      return require('../lib/qa-handoff').handoffValidation(targetDir, state, options, locale, logger);
    }
    state = finalized.state;
    completedStage = finalized.completedStage;
    completionEvidence = finalized;
    reviewCycleTransition = finalized.correctionCycle || null;
    reviewCycleResolution = finalized.correctionCycleResolution || null;
    if (finalized.alreadyCompleted) {
      logger.log(`@${completedStage} is already completed; no gates or handoff were repeated.`);
      return {
        ok: true,
        targetDir,
        locale,
        tool,
        statePath: STATE_RELATIVE_PATH,
        configPath: CONFIG_RELATIVE_PATH,
        created: loaded.created,
        mode: state.mode,
        classification: state.classification,
        current: state.current,
        next: state.next,
        detour: state.detour,
        completed: state.completed,
        skipped: state.skipped,
        completedStage,
        featureSlug: state.featureSlug,
        agent: state.current || state.next || null,
        instructionPath: null,
        prompt: null,
        alreadyCompleted: true,
        idempotent: true
      };
    }
    if (!reviewCycleTransition && completedStage) {
      await require('../self-healing').incrementRetryCount(targetDir, completedStage, '');
      const { getRetryCount } = require('../self-healing');
      const retries = await getRetryCount(targetDir, completedStage);
      if (retries > 0) {
        // Reset retry count on successful completion after healing
        const retriesPath = path.join(targetDir, '.aioson/context/pipeline-retries', `${completedStage}.json`);
        try { await fs.unlink(retriesPath); } catch { /* ignore */ }
      }

      // ── Living Memory: reflect bootstrap if the completed stage produced
      //    a relevant diff (routes/models/contracts/volume). Best-effort —
      //    never fail the workflow on reflection errors.
      try {
        await runMemoryReflectPrepare({
          args: [targetDir],
          options: { agent: completedStage, json: true },
          logger: { log: () => {}, error: () => {} }
        });
      } catch { /* reflection is advisory; never block the workflow */ }
    }
  }

  if (options.skip) {
    state = applySkip(config, state, options.skip);
  }

  let requestedAgent = options.agent ? normalizeAgentName(options.agent) : null;

  // ── Harness Validator Routing (AC-HD-14) ────────────────────────────────
  // When the active feature has a harness-contract and progress is
  // `waiting_validation`, route to @validator as a detour. Explicit user
  // override (--agent=…) is preserved; auto-routing only fires when no agent
  // was requested. Without contract or in MICRO/SMALL, this is a no-op.
  if (!requestedAgent && shouldRouteToValidator(targetDir, state)) {
    requestedAgent = 'validator';
  }

  const requestedAutonomyMode = options.mode || null;
  const activation = await activateStage(
    targetDir,
    state,
    locale,
    tool,
    requestedAgent,
    requestedAutonomyMode,
    options
  );
  state = activation.state;

  if (reviewCycleTransition && activation.agent === 'dev' && activation.prompt) {
    const cycle = `${reviewCycleTransition.cycle}/${reviewCycleTransition.max_cycles}`;
    activation.prompt = [
      `## Bounded QA correction cycle (${cycle})`,
      `Read \`${reviewCycleTransition.plan}\` and correct only its reproducible implementation findings.`,
      'Keep product intent unchanged, run focused evidence for the affected paths, then complete DEV normally; the workflow will return to one final QA pass.',
      ...(await correctionScopeLine(targetDir, state.featureSlug)),
      ...(reviewCycleTransition.recurring ? [reviewCycleTransition.recurring] : []),
      '',
      activation.prompt
    ].join('\n');
  }

  // ── Living Memory: if a reflect manifest is pending (created above by the
  //    completed agent), prepend a one-line instruction so the next agent
  //    consumes it before any other action.
  try {
    const reflectPath = path.join(targetDir, '.aioson/runtime/reflect-prompt.json');
    if (await exists(reflectPath) && activation.prompt) {
      activation.prompt =
        'ℹ [memory] reflect-prompt.json pending — before any other action, read .aioson/runtime/reflect-prompt.json and run `aioson memory:reflect-commit . --agent=' + (activation.agent || 'dev') + ' --output=<path>` per your Memory Reflection section.\n\n' +
        activation.prompt;
    }
  } catch { /* ignore */ }
  const statePath = await persistState(targetDir, state);
  const eventPayload = {
    id: Date.now(),
    kind: 'workflow',
    createdAt: new Date().toISOString(),
    eventType: buildWorkflowEventType({ completedStage, state, activation, options }),
    message: buildWorkflowEventMessage({
      created: loaded.created,
      state,
      activation,
      completedStage,
      options
    }),
    mode: state.mode,
    classification: state.classification,
    featureSlug: state.featureSlug,
    current: state.current,
    next: state.detour && state.detour.active ? state.detour.returnTo : state.next,
    completedStage,
    detour: state.detour,
    requestedAgent: options.requestedAgent ? normalizeAgentName(options.requestedAgent) : null,
    completed: state.completed,
    skipped: state.skipped,
    sequence: state.sequence,
    autonomyMode: activation.effectiveMode || null,
    verification: activation.verification || null,
    reviewCycle: reviewCycleTransition || reviewCycleResolution || null
  };
  await appendWorkflowEvent(targetDir, eventPayload);
  const runtime = await syncWorkflowRuntime(targetDir, {
    state,
    eventPayload,
    activationAgent: activation.agent,
    completedStage
  });

  // Generate session handoff when a stage completes or workflow finishes
  if (completedStage || reviewCycleTransition || !activation.agent) {
    const handoffData = buildWorkflowHandoff(state, completedStage, activation.agent);
    handoffData.autonomyMode = activation.effectiveMode || null;
    const artifactUris = completedStage
      ? await collectHandoffArtifactUris(
          targetDir,
          state,
          completedStage,
          completionEvidence?.technicalGate || null
        )
      : [];
    handoffData.protocol = buildWorkflowHandoffProtocol(state, completedStage, activation.agent, {
      autonomyMode: activation.effectiveMode || null,
      handoffContractOk: completionEvidence?.handoffContractOk === true,
      technicalGateOk: completionEvidence?.technicalGate?.ok === true,
      artifactUris
    });
    const handoffValidation = await validateHandoffProtocol(targetDir, handoffData.protocol);
    if (!handoffValidation.ok) {
      if (completedStage) {
        throw new Error(
          `[Handoff Protocol BLOCKED]\n${handoffValidation.errors.map((item) => `  - ${item}`).join('\n')}`
        );
      }
      for (const err of handoffValidation.errors) logErrorLine(`Handoff protocol pending: ${err}`);
    }
    await writeHandoff(targetDir, handoffData);
  }

  const payload = {
    ok: true,
    targetDir,
    locale,
    tool,
    statePath: STATE_RELATIVE_PATH,
    configPath: CONFIG_RELATIVE_PATH,
    created: loaded.created,
    mode: state.mode,
    classification: state.classification,
    current: state.current,
    next: state.detour && state.detour.active ? state.detour.returnTo : state.next,
    detour: state.detour,
    completed: state.completed,
    skipped: state.skipped,
    completedStage,
    featureSlug: state.featureSlug,
    binding: loaded.binding || null,
    runtime,
    agent: activation.agent,
    effectiveMode: activation.effectiveMode || null,
    verification: activation.verification || null,
    instructionPath: activation.instructionPath,
    prompt: activation.prompt,
    reviewCycle: reviewCycleTransition || reviewCycleResolution || null,
    // Completion evidence travels in the payload too: a --json caller (the
    // Autopilot engine included) is blind to logger advisories, and an
    // advisory that exists only as a log line does not exist for automation.
    ...(completionEvidence && completionEvidence.auditCode ? { auditCode: completionEvidence.auditCode } : {}),
    ...(completionEvidence && completionEvidence.rulesCheck ? { rulesCheck: completionEvidence.rulesCheck } : {}),
    ...(completionEvidence && completionEvidence.scopeDrift ? { scopeDrift: completionEvidence.scopeDrift } : {}),
    ...(completionEvidence && completionEvidence.execution ? { execution: completionEvidence.execution } : {}),
    ...technicalGatePayload(completionEvidence),
    templateVersion
  };

  logger.log(t('workflow_next.title', {
    mode: state.mode,
    classification: state.classification
  }));
  logCompletedStage(logger, t, completedStage, completionEvidence);
  // Drift that did not block still has to be SEEN: the plan is the contract
  // and a delivered diff that walked away from it is news for the owner even
  // when the walk was the right call — it gets recorded, not discovered at
  // close. Upstream errors name their owner instead of blocking the wrong one.
  const scopeDrift = completionEvidence && completionEvidence.scopeDrift;
  if (scopeDrift && (scopeDrift.advisories.length > 0 || scopeDrift.upstream.length > 0)) {
    logger.log(`[Scope Drift] advisory for @${scopeDrift.stage} — ${scopeDrift.advisories.length} drift warning(s), ${scopeDrift.upstream.length} upstream error(s) (owner: product/sheldon/planner); full report: ${scopeDrift.report}`);
    for (const line of [...scopeDrift.advisories, ...scopeDrift.upstream].slice(0, 5)) logger.log(`  - ${line}`);
  }
  // The execution advisories have to be SEEN too: a split-candidate plan
  // with no recorded choice, or a DEV completing beside an unfinished
  // orchestrated run, is news for the owner, not a JSON field.
  const executionEvidence = completionEvidence && completionEvidence.execution;
  if (executionEvidence && executionEvidence.advisory && executionEvidence.message) {
    logger.log(executionEvidence.message.startsWith('[') ? executionEvidence.message : `[Execution] ${executionEvidence.message}`);
  }
  if (reviewCycleTransition) {
    logger.log(`QA correction cycle ${reviewCycleTransition.cycle}/${reviewCycleTransition.max_cycles}: @qa → @dev`);
  }
  if (state.detour && state.detour.active) {
    logger.log(
      t('workflow_next.detour', {
        agent: `@${state.detour.agent}`,
        returnTo: `@${state.detour.returnTo}`
      })
    );
  }
  if (activation.agent) {
    logger.log(t('workflow_next.current_agent', { agent: `@${activation.agent}` }));
    if (payload.next) {
      logger.log(t('workflow_next.next_agent', { agent: `@${payload.next}` }));
    }
    await printHandoffObservations(logger, payload, { targetDir, agent: activation.agent, featureSlug: state.featureSlug, completedStage });
    logger.log(activation.prompt);
  } else {
    logger.log(t('workflow_next.done'));
  }
  logger.log(t('workflow_next.state_file', { path: STATE_RELATIVE_PATH }));

  // Close only after the final workflow/handoff writes, so they cannot recreate
  // the active feature state that feature:close just retired.
  const closure = await require('../lib/delivery-lifecycle').closeAfterQa(targetDir, {
    completedStage, featureSlug: state.featureSlug, nextAgent: activation.agent, auto: options.auto === true, step: options.step === true
  }, logger);
  if (closure) {
    payload.closure = closure;
    for (const line of require('../lib/closure-authority').closureLines(closure, state.featureSlug)) logger.log(line);
  }

  return payload;
}

module.exports = {
  AUTOPILOT_HANDOFF_STAGES,
  STATE_RELATIVE_PATH,
  CONFIG_RELATIVE_PATH,
  EVENTS_RELATIVE_PATH,
  buildDefaultWorkflowConfig,
  parseFeaturesMarkdown,
  readWorkflowConfig,
  detectWorkflowMode,
  needsSelection,
  loadOrCreateState,
  loadRoutedState,
  persistState,
  appendWorkflowEvent,
  resolveLocaleForTarget,
  resolveExistingInstructionPath,
  reconcileWorkflowState,
  finalizeCurrentStage,
  isInactiveCompletedStage,
  applySkip,
  activateStage,
  runWorkflowNext: routeWorkflowNext,
  buildExecutionActivationContext,
  inspectExecutionGate,
  assertManifestNotPending,
  PENDING_STATE_WHITELIST,
  shouldRouteToValidator,
  detectUnsubstantiatedCompletions,
  readExpectedFeature,
  assertExpectedFeature,
  describeBinding,
  featureStateArchivePath,
  hasWorkflowProgress
};
