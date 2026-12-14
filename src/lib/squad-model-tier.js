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

// The noun of the step or of who does it, pt-BR and English, matched on
// slug + title with separators as spaces. Whole words only: "multi-format
// producer" names a deliverable, "formatter" names the step.
const MECHANICAL_STEPS = [
  { step: 'routing', pattern: /(?:^|\s)(?:router|routing|rotead\p{L}*|roteamento|dispatcher|despachante)(?=\s|$)/iu },
  { step: 'triage', pattern: /(?:^|\s)(?:triage|triagem|triador\p{L}*)(?=\s|$)/iu },
  { step: 'classification', pattern: /(?:^|\s)(?:classifier|classification|classificad\p{L}*|classifica[cç][aã]o|categorizer|categorizad\p{L}*|tagger)(?=\s|$)/iu },
  { step: 'formatting', pattern: /(?:^|\s)(?:formatter|formatting|formatad\p{L}*|formata[cç][aã]o)(?=\s|$)/iu },
  { step: 'extraction', pattern: /(?:^|\s)(?:extractor|extraction|extrator\p{L}*|extra[cç][aã]o|transcriber|transcritor\p{L}*)(?=\s|$)/iu }
];

function usesModel(executor) {
  return Boolean(executor) && executor.usesLLM !== false && !NON_LLM_TYPES.has(executor.type);
}

function mechanicalStep(executor) {
  const name = `${executor.slug || ''} ${executor.title || ''}`.replace(/[-_/]+/g, ' ');
  const hit = MECHANICAL_STEPS.find((entry) => entry.pattern.test(name));
  return hit ? hit.step : null;
}

function analyzeModelTiers({ manifest } = {}) {
  const warnings = [];
  const executors = (Array.isArray(manifest?.executors) ? manifest.executors : []).filter(usesModel);
  const tiers = { powerful: 0, balanced: 0, fast: 0, unset: 0 };
  const mechanical = [];
  for (const executor of executors) {
    const tier = Object.hasOwn(tiers, executor.modelTier) ? executor.modelTier : 'unset';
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
  if (tiers.unset > 0) {
    warnings.push(`${tiers.unset} LLM executor(s) declare no modelTier — whoever runs them cannot route cheap steps to a cheap model`);
  }
  return { warnings, metrics: { llmExecutors: executors.length, tiers, mechanicalOnPowerful: mechanical } };
}

module.exports = { analyzeModelTiers, mechanicalStep };
