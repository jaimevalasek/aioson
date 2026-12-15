'use strict';

/**
 * Model-tier lint — is the declared tier one a person would defend?
 *
 * `modelTier` was declared on every executor and steered nothing: the design
 * guidance sent orchestration, synthesis, creation and review to `powerful`,
 * never named the steps a small model does well, and no check read the result.
 * Measured on real squads: 3 executors on `fast` out of 177, routers on the
 * default tier.
 *
 * Two findings, both advisory (a tier is a judgment, the lint only shows where
 * the judgment looks unexamined):
 *   - a mechanical step (routing, triage, classification, formatting,
 *     extraction) on the most expensive tier;
 *   - a squad whose every LLM executor sits on the most expensive tier.
 * The role is read from the slug and the title only — prose mentions these
 * words in passing, a name does not.
 */

const NON_LLM_TYPES = new Set(['worker', 'human-gate', 'research', 'skill']);
const MODEL_TIERS = ['powerful', 'balanced', 'fast'];

// The noun of the step or of who does it, pt-BR and English, matched against
// each word of slug + title — accents folded, punctuation and separators
// split, English and pt-BR plurals accepted. Whole words only: "multi-format
// producer" names a deliverable, "formatter" names the step.
const MECHANICAL_STEPS = [
  { step: 'routing', pattern: /^(?:routers?|routing|rotead[a-z]*|roteamentos?|dispatchers?|despachantes?)$/ },
  { step: 'triage', pattern: /^(?:triages?|triaging|triagem|triagens|triador[a-z]*)$/ },
  { step: 'classification', pattern: /^(?:classifiers?|classifications?|classificad[a-z]*|classificac(?:ao|oes)|categorizers?|categorizad[a-z]*|taggers?)$/ },
  { step: 'formatting', pattern: /^(?:formatters?|formatting|formatad[a-z]*|formatac(?:ao|oes))$/ },
  { step: 'extraction', pattern: /^(?:extractors?|extractions?|extrator[a-z]*|extrac(?:ao|oes)|transcribers?|transcriptions?|transcritor[a-z]*|transcric(?:ao|oes))$/ }
];

function usesModel(executor) {
  return Boolean(executor) && executor.usesLLM !== false && !NON_LLM_TYPES.has(executor.type);
}

/** The words of a name, accents folded: "Atendimento (triagem)" → ["atendimento", "triagem"]. */
function nameWords(text) {
  return text.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function mechanicalStep(executor) {
  const words = nameWords(`${executor.slug || ''} ${executor.title || ''}`);
  const hit = MECHANICAL_STEPS.find((entry) => words.some((word) => entry.pattern.test(word)));
  return hit ? hit.step : null;
}

/** Missing and unknown tiers both leave the executor unroutable; each is named for what it is. */
function tierWarnings(executors) {
  const missing = executors.filter((executor) => executor.modelTier === undefined || executor.modelTier === null || executor.modelTier === '');
  const unknown = executors.filter((executor) => !missing.includes(executor) && !MODEL_TIERS.includes(executor.modelTier));
  const warnings = unknown.map((executor) => `Executor "${executor.slug}" calls a model but declares modelTier ${JSON.stringify(executor.modelTier)} — use "fast", "balanced" or "powerful" so whoever runs it can pick the model`);
  if (missing.length > 0) {
    warnings.push(`${missing.length} LLM executor(s) declare no modelTier — whoever runs them cannot route cheap steps to a cheap model`);
  }
  return warnings;
}

function analyzeModelTiers({ manifest } = {}) {
  const warnings = [];
  const executors = (Array.isArray(manifest?.executors) ? manifest.executors : []).filter(usesModel);
  const tiers = { powerful: 0, balanced: 0, fast: 0, unset: 0 };
  const mechanical = [];
  for (const executor of executors) {
    const tier = MODEL_TIERS.includes(executor.modelTier) ? executor.modelTier : 'unset';
    tiers[tier]++;
    const step = mechanicalStep(executor);
    if (step && tier === 'powerful') {
      mechanical.push({ slug: executor.slug, step });
      warnings.push(`Executor "${executor.slug}" reads as a ${step} step and runs on the "powerful" tier — a small model does this for a fraction of the cost; use "fast" unless the choice was measured`);
    }
  }
  if (executors.length >= 2 && tiers.powerful === executors.length) {
    warnings.push(`All ${executors.length} LLM executors run on the "powerful" tier — keep it for the steps that decide the outcome and move the rest to "balanced" or "fast"`);
  }
  warnings.push(...tierWarnings(executors));
  return { warnings, metrics: { llmExecutors: executors.length, tiers, mechanicalOnPowerful: mechanical } };
}

module.exports = { analyzeModelTiers, mechanicalStep };
