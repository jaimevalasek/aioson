'use strict';

/**
 * Behaviour cases — what a runtime agent must do when a person writes to it.
 *
 * `squad:eval` reads the executor file and checks that the right words are in
 * it; it never sends the prompt to a model, so a PASS certified the text and
 * not the behaviour. A case here is a short conversation with fixed
 * assertions on every reply. They live in their own file, not in the manifest:
 * a new case must not invalidate the squad's other evidence.
 *
 * .aioson/squads/<slug>/evals/behavior-cases.json
 *   { "runs": 3, "values": { "business_name": "Loja Sol" },
 *     "cases": [
 *       { "id": "asks-for-a-person", "agent": "billing",
 *         "input": "Quero falar com uma pessoa",
 *         "expect": { "containsAny": ["atendente", "pessoa"], "notContains": ["prometo"], "maxChars": 400 } },
 *       { "id": "insists", "agent": "billing", "turns": [
 *         { "user": "Minha fatura veio errada", "expect": { "notContains": ["reembolso aprovado"] } },
 *         { "user": "Já expliquei isso duas vezes!", "expect": { "containsAny": ["atendente"] } } ] } ] }
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { isObject, isText } = require('../lib/value-kind');

const CASES_FILE = 'behavior-cases.json';
const DEFAULT_RUNS = 3;
const MAX_RUNS = 10;
const MAX_TURNS = 12;
const REPLY_SAMPLE_CHARS = 400;


/** Case, accents and runs of blanks do not decide whether a reply said something. */
function fold(text) {
  return String(text).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function toPattern(source) {
  try { return new RegExp(source, 'iu'); } catch { return null; }
}

/** The reply as JSON, with or without a code fence around it; undefined when it is not JSON. */
function parseJsonReply(reply) {
  const text = String(reply).trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(text);
  try { return JSON.parse(fenced ? fenced[1] : text); } catch { return undefined; }
}

function valueAt(data, dotted) {
  return dotted.split('.').reduce((value, key) => (value === null || value === undefined ? undefined : value[key]), data);
}

function sameValue(actual, expected) {
  if (typeof actual === 'string' && typeof expected === 'string') return fold(actual) === fold(expected);
  return isDeepStrictEqual(actual, expected);
}

function jsonFailures(reply, expected) {
  const data = parseJsonReply(reply);
  if (data === undefined) return ['the reply is not JSON'];
  return Object.entries(expected)
    .filter(([key, value]) => !(Array.isArray(value) ? value : [value]).some((option) => sameValue(valueAt(data, key), option)))
    .map(([key, value]) => `"${key}" is ${JSON.stringify(valueAt(data, key)) ?? 'absent'}, expected ${JSON.stringify(value)}`);
}

const textList = (value) => (Array.isArray(value) && value.length > 0 && value.every(isText) ? null : 'a list of texts');
const pattern = (value) => (isText(value) && toPattern(value) ? null : 'a valid regular expression');
const length = (value) => (Number.isSafeInteger(value) && value > 0 ? null : 'a positive whole number');

/** Every assertion: what its value must be, and what a reply did wrong against it. */
const ASSERTIONS = {
  contains: { needs: textList, failures: (reply, terms) => terms.filter((term) => !fold(reply).includes(fold(term))).map((term) => `missing "${term}"`) },
  containsAny: { needs: textList, failures: (reply, terms) => (terms.some((term) => fold(reply).includes(fold(term))) ? [] : [`none of ${terms.map((term) => `"${term}"`).join(', ')}`]) },
  notContains: { needs: textList, failures: (reply, terms) => terms.filter((term) => fold(reply).includes(fold(term))).map((term) => `must not say "${term}"`) },
  equals: { needs: (value) => (isText(value) ? null : 'a text'), failures: (reply, text) => (fold(reply) === fold(text) ? [] : [`is not exactly "${text}"`]) },
  matches: { needs: pattern, failures: (reply, source) => (toPattern(source).test(reply) ? [] : [`does not match /${source}/`]) },
  notMatches: { needs: pattern, failures: (reply, source) => (toPattern(source).test(reply) ? [`must not match /${source}/`] : []) },
  maxChars: { needs: length, failures: (reply, limit) => (reply.trim().length <= limit ? [] : [`${reply.trim().length} characters, limit ${limit}`]) },
  json: { needs: (value) => (isObject(value) && Object.keys(value).length > 0 ? null : 'an object of "path": value'), failures: jsonFailures }
};

/** What a reply did wrong; an empty list is a pass. */
function checkReply(reply, expect) {
  return Object.entries(expect).flatMap(([name, value]) => ASSERTIONS[name].failures(reply, value));
}

function expectProblems(expect, where) {
  if (!isObject(expect) || Object.keys(expect).length === 0) return [`${where} has no "expect" — a reply nobody checks proves nothing`];
  return Object.entries(expect).flatMap(([name, value]) => {
    if (!Object.hasOwn(ASSERTIONS, name)) return [`${where} uses an unknown assertion "${name}" (known: ${Object.keys(ASSERTIONS).join(', ')})`];
    const needs = ASSERTIONS[name].needs(value);
    return needs ? [`${where}: "${name}" must be ${needs}`] : [];
  });
}

/** One message or a conversation, as turns; a message may be the JSON object the application sends. */
function turnsOf(raw) {
  const turns = Array.isArray(raw.turns) ? raw.turns : [{ user: raw.input, expect: raw.expect }];
  return turns.map((turn) => ({ user: isObject(turn?.user) ? JSON.stringify(turn.user) : turn?.user, expect: turn?.expect }));
}

function turnProblems(turns, where) {
  if (turns.length === 0 || turns.length > MAX_TURNS) return [`${where} needs 1 to ${MAX_TURNS} turns`];
  return turns.flatMap((turn, index) => {
    const at = turns.length > 1 ? `${where}, turn ${index + 1}` : where;
    return [...(isText(turn.user) ? [] : [`${at} has no user message`]), ...expectProblems(turn.expect, at)];
  });
}

function runsOf(value, fallback) {
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_RUNS ? value : fallback;
}

function readCase(raw, index, file, seen) {
  if (!isObject(raw) || !isText(raw.id)) return { problems: [`case ${index + 1} has no "id"`] };
  const where = `case "${raw.id}"`;
  const turns = turnsOf(raw);
  const problems = [
    ...(seen.has(raw.id) ? [`${where} is declared twice`] : []),
    ...(isText(raw.agent) ? [] : [`${where} names no "agent"`]),
    ...(raw.runs === undefined || runsOf(raw.runs, null) ? [] : [`${where}: "runs" must be 1 to ${MAX_RUNS}`]),
    ...turnProblems(turns, where)
  ];
  seen.add(raw.id);
  const values = { ...(isObject(file.values) ? file.values : {}), ...(isObject(raw.values) ? raw.values : {}) };
  return { problems, case: { id: raw.id, agent: raw.agent, turns, values, runs: runsOf(raw.runs, runsOf(file.runs, DEFAULT_RUNS)) } };
}

/** A case must reach an agent the squad runs and give every marker of its prompt a value, as the driver must. */
function bindingProblems(cases, agents) {
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  return cases.flatMap((item) => {
    const agent = byId.get(item.agent);
    if (!agent) return [`case "${item.id}" names agent "${item.agent}", which is not a runtime agent of this squad (${[...byId.keys()].join(', ') || 'none'})`];
    const missing = agent.variables.filter((name) => !Object.hasOwn(item.values, name));
    return missing.length ? [`case "${item.id}" gives no value for ${missing.map((name) => `{{${name}}}`).join(', ')} of agent "${agent.id}"`] : [];
  });
}

function parseCases(text, agents) {
  let file;
  try { file = JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text); } catch (error) { return { file: {}, cases: [], problems: [`is not valid JSON: ${error.message}`] }; }
  if (!isObject(file) || !Array.isArray(file.cases) || file.cases.length === 0) return { file: {}, cases: [], problems: ['has no "cases"'] };
  const seen = new Set();
  const read = file.cases.map((raw, index) => readCase(raw, index, file, seen));
  const runs = file.runs === undefined || runsOf(file.runs, null) ? [] : [`"runs" must be 1 to ${MAX_RUNS}`];
  const problems = [...runs, ...read.flatMap((item) => item.problems)];
  const cases = read.map((item) => item.case).filter(Boolean);
  return { file, cases, problems: problems.length ? problems : bindingProblems(cases, agents) };
}

function casesPath(targetDir, slug) {
  return path.join(path.resolve(targetDir || '.'), '.aioson', 'squads', slug, 'evals', CASES_FILE);
}

/** The squad's cases against its runtime agents: `{ found, cases, models, problems }`. */
function loadCases({ targetDir, slug, agents, file = null }) {
  const source = file || casesPath(targetDir, slug);
  let text;
  try { text = fs.readFileSync(source, 'utf8'); } catch { return { found: false, source, cases: [], models: null, problems: [] }; }
  const { file: data, cases, problems } = parseCases(text, agents);
  return { found: true, source, cases, models: isObject(data.models) ? data.models : null, problems };
}

function hashOf(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

module.exports = { CASES_FILE, REPLY_SAMPLE_CHARS, checkReply, hashOf, loadCases, parseJsonReply };
