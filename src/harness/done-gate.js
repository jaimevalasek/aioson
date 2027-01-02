'use strict';

// Who closes a harness contract: its own commands, or the Validator.
//
// Why this module exists: the documents call the Validator optional, and two
// gates asked for its verdict whenever a contract existed. DEV writes a contract
// only for a feature with a prototype or a migration, so the Validator came in
// for some features and not for others, and nobody could say why. In the 20
// contracts it judged, every criterion was a command or a pattern the engine
// had already run: it copied the results.
//
// One rule now. A criterion with a command is answered by the command, on the
// code as it is. The Validator is called for what no command answers: a
// criterion written without one, or a refusal of its own that still stands.
const fs = require('node:fs');
const path = require('node:path');
const { isStaticCriterion } = require('./static-criteria');
const { parseFrontmatter } = require('../preflight-engine');

const ERROR_ID = /^(?:error_streak_limit_reached: |max_steps_reached: )?([\w.-]+): /;
// The commands that claim the product itself works, and may prove something smaller.
const RUNTIME_PROOF = /^RG-(?:smoke|migrate)/i;

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function binaryCriteria(contract) {
  return (Array.isArray(contract?.criteria) ? contract.criteria : []).filter(item => item && item.binary !== false);
}

function hasCommand(criterion) {
  return isStaticCriterion(criterion) || Boolean(String(criterion.verification || '').trim());
}

// What the last verdict refused: the archived verdict, or the one line the
// progress keeps of it.
function lastRefusal(planDir, progress) {
  const runs = path.join(planDir, 'validator-runs');
  let names = [];
  try { names = fs.readdirSync(runs).filter(name => name.endsWith('.json')).sort(); } catch { /* no verdict yet */ }
  const verdict = names.length ? readJson(path.join(runs, names.at(-1))) : null;
  if (Array.isArray(verdict?.results)) return verdict.results.filter(item => !item.passed).map(item => String(item.id));
  const [, id] = String(progress?.last_error || '').match(ERROR_ID) || [];
  return id ? [id] : [];
}

/**
 * Whether the contract of a feature is closed, with every command of it green
 * on this code (the caller's word: the contract gate runs before this one).
 * `by`: `validator` or `checks`. Not closed: `judged` are the criteria only a
 * reader can answer, `refused` what the Validator refused and no command covers.
 */
function doneGate(planDir, { contract = readJson(path.join(planDir, 'harness-contract.json')), progress = readJson(path.join(planDir, 'progress.json')) } = {}) {
  if (progress?.ready_for_done_gate === true) return { ok: true, by: 'validator' };
  const criteria = binaryCriteria(contract);
  const answered = new Set(criteria.filter(hasCommand).map(item => String(item.id)));
  const judged = criteria.filter(item => !hasCommand(item)).map(item => String(item.id));
  const refused = lastRefusal(planDir, progress).filter(id => !answered.has(id) && !judged.includes(id));
  return { ok: answered.size > 0 && !judged.length && !refused.length, by: 'checks', judged, refused };
}

/** Why the Validator is needed, in one sentence. */
function whyValidator({ judged = [], refused = [] }) {
  if (refused.length) return `the Validator refused ${refused.join(', ')}, and no command of the contract answers that`;
  if (judged.length) return `${judged.join(', ')} ${judged.length === 1 ? 'has' : 'have'} no command in the contract, so the Validator judges ${judged.length === 1 ? 'it' : 'them'}`;
  return 'no criterion of the contract has a command';
}

/** The runtime criteria of the contract whose proof QA has to read. */
function runtimeProofs(contract) {
  return binaryCriteria(contract).map(item => String(item.id)).filter(id => RUNTIME_PROOF.test(id));
}

/**
 * The runtime criteria an approving QA report never mentions. Two of the 20
 * verdicts refused a smoke or a migration that was green and proved less than
 * it said; without the Validator, QA is the one who reads that.
 */
function unreadProofs(contract, report) {
  const verdict = String(parseFrontmatter(report).verdict || '').toLowerCase();
  if (!['pass', 'accepted_with_followups'].includes(verdict)) return [];
  return runtimeProofs(contract).filter(id => !report.toLowerCase().includes(id.toLowerCase()));
}

module.exports = { doneGate, whyValidator, runtimeProofs, unreadProofs };
