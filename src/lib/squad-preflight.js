'use strict';

/**
 * Squad preflight — the deterministic loading map behind `aioson squad:preflight`.
 *
 * The @squad kernel used to carry a 17-row conditional table the model had to
 * evaluate by hand on every activation (and often misread: eval-gate skipped on
 * a standard-lane create, package-contract loaded for an export). The table now
 * lives here as data; the kernel runs one command and loads exactly what it
 * returns, with byte counts so the token cost of the activation is a number.
 *
 * Nothing here reads model output. Inputs are the operation the agent derived,
 * the delivery lane, the squad mode, and a handful of boolean signals from the
 * request. Output is the module list, the task file, the done-gate commands
 * for that lane, and a small digest of the package contract.
 */

const fs = require('node:fs');
const path = require('node:path');

const OPERATIONS = [
  'default-create', 'design', 'create', 'validate', 'eval', 'pilot', 'analyze',
  'extend', 'repair', 'refresh', 'export', 'investigate', 'plan',
  'configure-output', 'session-run', 'review', 'profile', 'learning-review', 'task-decompose', 'pipeline'
];
const OPERATION_ALIASES = { 'learning review': 'learning-review' };
const EXECUTION_BY_OPERATION = {
  review: { kind: 'agent-guided', commands: ['aioson squad:review . --squad=<slug> --output=<file>'],
    note: 'Follow the phase review task. Cross-AI review is CLI support for an existing output, not automatic phase acceptance.' },
  profile: { kind: 'agent-guided', commands: [],
    note: 'With user consent, follow profiler-researcher, profiler-enricher and profiler-forge. There is no squad:profile CLI command.' },
  'learning-review': { kind: 'agent-guided', commands: ['aioson squad:learning . --sub=list --squad=<slug>', 'aioson squad:learning . --sub=stats --squad=<slug>'],
    note: 'Inventory supports the review; consolidation and promotion still require the task protocol and evidence.' },
  'task-decompose': { kind: 'agent-authored', commands: ['aioson squad:validate . --squad=<slug> --strict --json'],
    note: 'Author executor task files using the task protocol. squad:plan manages the documented execution plan and is not an alias for this operation; squad:autorun decomposes goals.' },
  pipeline: { kind: 'guided', commands: ['aioson squad:pipeline . --sub=show --pipeline=<slug>', 'aioson squad:pipeline . --sub=run --pipeline=<slug>'],
    note: 'The CLI run command guides the next activation; it does not execute the squads. Verify actual delivery before reporting completion.' }
};
const LANES = ['quick', 'standard', 'premium', 'regulated'];
const MODES = ['content', 'software', 'research', 'mixed'];
const SIGNALS = [
  'regulated', 'customer-facing', 'content', 'workflow', 'session', 'genomes',
  'sources', 'quality-gate', 'refusal', 'new-domain', 'app-runtime'
];

const DOCS = '.aioson/docs/squad';
const TASKS = '.aioson/tasks';
const SKILL_ROUTER = '.aioson/skills/squad/SKILL.md';

const TASK_BY_OPERATION = {
  'default-create': ['squad-design.md', 'squad-create.md', 'squad-validate.md'],
  design: ['squad-design.md'],
  create: ['squad-create.md'],
  validate: ['squad-validate.md'],
  eval: ['squad-eval.md'],
  pilot: ['squad-pilot.md'],
  analyze: ['squad-analyze.md'],
  extend: ['squad-extend.md'],
  repair: ['squad-repair.md'],
  refresh: ['squad-refresh.md'],
  export: ['squad-export.md'],
  investigate: ['squad-investigate.md'],
  plan: ['squad-execution-plan.md'],
  'configure-output': ['squad-output-config.md'],
  review: ['squad-review.md'],
  profile: ['squad-profile.md'],
  'learning-review': ['squad-learning-review.md'],
  'task-decompose': ['squad-task-decompose.md'],
  pipeline: ['squad-pipeline.md'],
  'session-run': []
};

// Package-contract digest: the numbers a create/validate run needs without
// re-reading the 14 KB contract. Pinned against the doc by tests.
const PACKAGE_DIGEST = {
  root: '.aioson/squads/{slug}/',
  requiredFiles: [
    'agents/agents.md', 'agents/orquestrador.md', 'squad.manifest.json', 'squad.md',
    'docs/design-doc.md', 'docs/readiness.md'
  ],
  requiredDirs: ['agents/', 'workers/', 'workflows/', 'checklists/', 'skills/', 'templates/', 'docs/'],
  externalRoots: ['output/{slug}/', 'aioson-logs/{slug}/', 'media/{slug}/'],
  executorSections: [
    'Mission', 'Quick context', 'Active genomes', 'Focus', 'Response pattern',
    'Hard constraints', 'Output contract'
  ],
  executorBytes: { floor: 600, ceiling: 16000 },
  manifestMinimum: [
    'schemaVersion', 'packageVersion', 'slug', 'name', 'mode', 'mission', 'goal',
    'visibility', 'locale_scope', 'storagePolicy', 'package', 'rules', 'skills', 'mcps',
    'subagents', 'contentBlueprints', 'executors', 'checklists', 'workflows', 'genomes'
  ],
  manifestPersistent: [
    'deliveryLane', 'analysis', 'composition', 'researchPolicy', 'evaluation',
    'genomeBindings', 'pilot', 'uiCapability', 'domainClassification', 'sourceDocs'
  ]
};

function normalizeSignals(input) {
  const out = {};
  for (const key of SIGNALS) out[key] = false;
  if (!input) return out;
  const list = Array.isArray(input) ? input : String(input).split(',');
  for (const raw of list) {
    const key = String(raw || '').trim().toLowerCase();
    if (key && Object.prototype.hasOwnProperty.call(out, key)) out[key] = true;
  }
  return out;
}

function isCreateLike(op) {
  return op === 'default-create' || op === 'create';
}

const BEHAVIOR_OPERATIONS = ['default-create', 'create', 'extend', 'repair', 'refresh', 'eval'];

function runsBehavior(op) {
  return BEHAVIOR_OPERATIONS.includes(op);
}

/** Docs keyed on where the squad's output goes: content into files, prompts into an application. */
function addDeliveryDocs(op, sig, add) {
  if (sig.content || op === 'configure-output') add('content-output.md', 'content deliverables');
  if (sig['app-runtime']) add('runtime-agents.md', 'an application sends these prompts to a model');
  if (sig['app-runtime'] && runsBehavior(op)) add('behavior-eval.md', 'the prompts are measured on real replies');
}

/**
 * Once an application depends on the bundle, compiling it opens the done gate: validate refuses a stale one.
 * The behaviour cases follow, so validate reads a report of the prompts as they are.
 */
function runtimeGate(op, sig) {
  const touchesPackage = !['export', 'investigate', 'session-run', 'review', 'profile', 'learning-review', 'pipeline'].includes(op);
  if (!sig['app-runtime'] || !touchesPackage) return [];
  return ['aioson squad:runtime . --squad=<slug>', ...(runsBehavior(op) ? ['aioson squad:eval . --squad=<slug> --behavior --json'] : [])];
}

/**
 * Pure resolver: which modules an activation must load, and why.
 */
function resolveSquadPreflight({ operation, lane = 'standard', mode = 'mixed', signals = {} } = {}) {
  const requestedOperation = String(operation || '').trim();
  const op = Object.hasOwn(OPERATION_ALIASES, requestedOperation) ? OPERATION_ALIASES[requestedOperation] : requestedOperation;
  if (!OPERATIONS.includes(op)) {
    return { ok: false, error: 'invalid_operation', operation: op, operations: OPERATIONS };
  }
  const laneKey = LANES.includes(lane) ? lane : 'standard';
  const modeKey = MODES.includes(mode) ? mode : 'mixed';
  const sig = normalizeSignals(signals);
  const deliverable = modeKey === 'software' || modeKey === 'mixed';
  const modules = [];
  const add = (file, reason) => {
    if (!modules.some((m) => m.file === `${DOCS}/${file}`)) modules.push({ file: `${DOCS}/${file}`, reason });
  };

  if (['default-create', 'create', 'extend', 'repair', 'refresh', 'validate', 'task-decompose'].includes(op)) {
    add('package-contract.md', `operation ${op} touches the package`);
  }
  if (['default-create', 'design', 'create', 'extend', 'refresh', 'task-decompose'].includes(op)) {
    add('creation-flow.md', `operation ${op} shapes executors`);
  }
  if (op === 'default-create' || op === 'design' || sig.regulated || sig['new-domain'] || laneKey === 'regulated') {
    add('domain-classification.md', sig.regulated || laneKey === 'regulated' ? 'regulated domain' : 'new squad needs the tier gate');
  }
  if (['default-create', 'design', 'create', 'extend', 'refresh'].includes(op) || sig['customer-facing'] || sig.refusal) {
    add('domain-breadth.md', sig.refusal ? 'squad refusing adjacent requests' : 'executor breadth');
  }
  const researchOps = ['default-create', 'design', 'create', 'extend', 'analyze', 'plan', 'repair'];
  if (researchOps.includes(op) && laneKey !== 'quick') {
    add('research-loop.md', `lane ${laneKey} grounds executors in evidence`);
  }
  if (researchOps.includes(op) || op === 'review') {
    add('quality-lens.md', 'review scorecard');
  }
  if (op === 'eval' || sig['quality-gate'] || (laneKey !== 'quick' && (isCreateLike(op) || op === 'validate'))) {
    add('eval-gate.md', op === 'eval' ? 'operation eval' : `validate on lane ${laneKey} runs the source-grounded eval`);
  }
  if (op === 'pilot' || (isCreateLike(op) && deliverable) || (op === 'session-run' && deliverable)) {
    add('pilot-gate.md', op === 'pilot' ? 'operation pilot' : `mode ${modeKey} is deliverable-class`);
  }
  if ((['default-create', 'create', 'extend', 'refresh', 'profile'].includes(op) || sig.sources) && laneKey !== 'quick') {
    add('persona-grounding.md', 'executor expertise mined from sources');
  }
  addDeliveryDocs(op, sig, add);
  if (sig.workflow || isCreateLike(op) || ['review', 'pipeline', 'task-decompose'].includes(op)) {
    add('workflow-quality.md', sig.workflow ? 'workflows, gates or review loops requested' : 'create registers the default workflow');
  }
  if (sig.session || ['session-run', 'investigate', 'pipeline', 'learning-review', 'review'].includes(op)) {
    add('session-operations.md', op === 'session-run' ? 'session run' : 'session, investigation or routing');
  }
  if (sig.genomes || isCreateLike(op) || op === 'profile') {
    add('genome-bindings.md', sig.genomes ? 'genomes in play' : 'create-phase genome pass (Step 5.5)');
  }
  const skillRouter = researchOps.includes(op) || op === 'task-decompose' || sig.content || sig.workflow;

  const tasks = (TASK_BY_OPERATION[op] || []).map((name) => `${TASKS}/${name}`);

  const doneGate = runtimeGate(op, sig);
  if (!['export', 'investigate', 'session-run', 'review', 'profile', 'learning-review', 'pipeline'].includes(op)) {
    doneGate.push('aioson squad:validate . --squad=<slug> --strict --json');
    if (laneKey === 'quick') {
      doneGate.push('# quick lane: record evaluation.deferReason instead of running squad:eval');
    } else {
      doneGate.push('aioson squad:eval . --squad=<slug> --json');
    }
    if (deliverable) {
      doneGate.push('aioson verify:artifact . --kind=squad-pilot --slug=<slug> --advisory');
    }
    doneGate.push('aioson verify:artifact . --kind=squad-package --slug=<slug> --advisory');
  }
  doneGate.push(`aioson agent:done . --agent=squad --slug=<slug> --summary="Squad <slug>: ${op}; <verified outcome>"`);

  return {
    ok: true,
    operation: op,
    requestedOperation,
    execution: EXECUTION_BY_OPERATION[op] || null,
    lane: laneKey,
    mode: modeKey,
    signals: Object.keys(sig).filter((k) => sig[k]),
    tasks,
    modules,
    skillRouter: skillRouter ? SKILL_ROUTER : null,
    doneGate,
    digest: PACKAGE_DIGEST
  };
}

/**
 * Attach byte sizes from the workspace so the load is a number. Files that
 * do not exist (a project that trimmed its docs) are reported, not hidden.
 */
function measurePreflight(targetDir, resolved) {
  if (!resolved || !resolved.ok) return resolved;
  const root = path.resolve(targetDir || '.');
  const size = (rel) => {
    try { return fs.statSync(path.join(root, rel)).size; } catch { return null; }
  };
  const files = [
    { file: '.aioson/agents/squad.md', reason: 'kernel (always loaded)' },
    ...resolved.tasks.map((file) => ({ file, reason: 'task file' })),
    ...resolved.modules,
    ...(resolved.skillRouter ? [{ file: resolved.skillRouter, reason: 'skill router (then only the files it points to)' }] : [])
  ].map((entry) => ({ ...entry, bytes: size(entry.file) }));
  const totalBytes = files.reduce((sum, f) => sum + (f.bytes || 0), 0);
  return {
    ...resolved,
    load: files,
    missing: files.filter((f) => f.bytes === null).map((f) => f.file),
    totalBytes,
    estimatedTokens: Math.round(totalBytes / 4)
  };
}

module.exports = {
  OPERATIONS,
  OPERATION_ALIASES,
  LANES,
  MODES,
  SIGNALS,
  PACKAGE_DIGEST,
  resolveSquadPreflight,
  measurePreflight
};
