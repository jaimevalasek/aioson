'use strict';

/**
 * Validates the JSON output emitted by @validator (per validator.md output spec).
 * Returns null if valid; a human-readable error message otherwise.
 *
 * Expected shape:
 *   {
 *     "phase": <number>,
 *     "validation_at": "<ISO-8601 string>",
 *     "results": [{ "id": "<string>", "passed": <bool>, "reason": <string|null> }, ...],
 *     "overall_score": 0 | 1,
 *     "ready_for_done_gate": <bool>
 *   }
 */
function validatorOutputError(output) {
  if (!output || typeof output !== 'object') return 'output must be an object';
  if (typeof output.phase !== 'number') return 'phase must be a number';
  if (typeof output.validation_at !== 'string' || !output.validation_at) return 'validation_at must be a non-empty ISO-8601 string';
  if (!Array.isArray(output.results)) return 'results must be an array';
  if (output.overall_score !== 0 && output.overall_score !== 1) return 'overall_score must be 0 or 1';
  if (typeof output.ready_for_done_gate !== 'boolean') return 'ready_for_done_gate must be boolean';
  return resultsError(output.results);
}

function resultsError(results) {
  for (const [i, r] of results.entries()) {
    if (!r || typeof r !== 'object') return `results[${i}] must be an object`;
    if (typeof r.id !== 'string' || !r.id) return `results[${i}].id must be a non-empty string`;
    if (typeof r.passed !== 'boolean') return `results[${i}].passed must be boolean`;
    if (r.reason != null && typeof r.reason !== 'string') return `results[${i}].reason must be string or null`;
  }
  return null;
}

function isValidatorMessage(text) {
  if (!text.trimStart().startsWith('{')) return false;
  try {
    return validatorOutputError(JSON.parse(text)) === null;
  } catch {
    return false;
  }
}

module.exports = { validatorOutputError, isValidatorMessage };
