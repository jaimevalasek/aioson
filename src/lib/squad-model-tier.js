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
// the words of the slug and of the title — accents folded, punctuation and
// separators split. Whole words only: "multi-format producer" names a
// deliverable, "formatter" names the step.
//   - `word`: the doer or the step in the singular names the step wherever it
//     sits ("Intent classifier: first contact", "Atendimento (triagem)").
//   - `last` / `first`: a plural or an activity noun names the step only as the
//     head of the name — the last word in English ("Ticket Routers"), the first
//     in pt-BR ("Classificações de risco"). Anywhere else it is what somebody
//     else works on: "Transcription Insights Analyst", "Pesquisador de
//     Classificações Fiscais" and "Dispatchers Union Negotiator" are not
//     mechanical steps.
const MECHANICAL_STEPS = [
  { step: 'routing', word: /^(?:router|routing|rotead[a-z]*|roteamento|dispatcher|despachante)$/, last: /^(?:routers|dispatchers)$/, first: /^(?:roteamentos|despachantes)$/ },
  { step: 'triage', word: /^(?:triage|triagem|triador[a-z]*)$/, last: /^(?:triages|triaging)$/, first: /^triagens$/ },
  { step: 'classification', word: /^(?:classifier|classification|classificad[a-z]*|classificacao|categorizer|categorizad[a-z]*|tagger)$/, last: /^(?:classifiers|classifications|categorizers|taggers)$/, first: /^classificacoes$/ },
  { step: 'formatting', word: /^(?:formatter|formatting|formatad[a-z]*|formatacao)$/, last: /^formatters$/, first: /^formatacoes$/ },
  { step: 'extraction', word: /^(?:extractor|extraction|extrator[a-z]*|extracao|transcriber|transcritor[a-z]*|transcricao)$/, last: /^(?:extractors|extractions|transcribers|transcriptions?)$/, first: /^(?:extracoes|transcricoes)$/ }
];

function usesModel(executor) {
  return Boolean(executor) && executor.usesLLM !== false && !NON_LLM_TYPES.has(executor.type);
}

/** The words of a name, accents folded: "Atendimento (triagem)" → ["atendimento", "triagem"]. */
function nameWords(text) {
  return String(text || '').normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/** True when one name (the slug, or the title) names the step. */
function namesStep(entry, words) {
  if (words.length === 0) return false;
  return words.some((word) => entry.word.test(word)) || entry.last.test(words[words.length - 1]) || entry.first.test(words[0]);
}

function mechanicalStep(executor) {
  const names = [nameWords(executor.slug), nameWords(executor.title)];
  const hit = MECHANICAL_STEPS.find((entry) => names.some((words) => namesStep(entry, words)));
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

/** `settled`: `{ executor, tier }` a behaviour eval proved to be the cheapest that passes. */
function analyzeModelTiers({ manifest, settled = [] } = {}) {
  // A proof on the tier the driver uses says nothing about another tier in the executor.
  const isSettled = (executor) => settled.some((item) => item.executor === executor.slug && item.tier === executor.modelTier);
  const warnings = [];
  const executors = (Array.isArray(manifest?.executors) ? manifest.executors : []).filter(usesModel);
  const tiers = { powerful: 0, balanced: 0, fast: 0, unset: 0 };
  const mechanical = [];
  for (const executor of executors) {
    const tier = MODEL_TIERS.includes(executor.modelTier) ? executor.modelTier : 'unset';
    tiers[tier]++;
    const step = mechanicalStep(executor);
    if (step && tier === 'powerful' && !isSettled(executor)) {
      mechanical.push({ slug: executor.slug, step });
      warnings.push(`Executor "${executor.slug}" reads as a ${step} step and runs on the "powerful" tier — a small model does this for a fraction of the cost; use "fast" unless the choice was measured`);
    }
  }
  const unproved = !executors.every(isSettled);
  if (executors.length >= 2 && tiers.powerful === executors.length && unproved) {
    warnings.push(`All ${executors.length} LLM executors run on the "powerful" tier — keep it for the steps that decide the outcome and move the rest to "balanced" or "fast"`);
  }
  warnings.push(...tierWarnings(executors));
  return { warnings, metrics: { llmExecutors: executors.length, tiers, mechanicalOnPowerful: mechanical } };
}

module.exports = { analyzeModelTiers, mechanicalStep };
