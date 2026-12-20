'use strict';

/**
 * Contracts of a runtime agent — what the application sends beside the prompt:
 * the tools the model may call, the shape of its answer, the most it may write
 * and how hard it thinks.
 *
 * None of the four had a place in the manifest, so every driver invented them:
 * one declared each tool with free-form parameters and read answers through
 * four attempts at repairing JSON, and nothing capped an answer although the
 * answers were most of the cost. Declared here, they travel in the bundle and
 * the behaviour eval grades replies against them.
 *
 *   "driver": {
 *     "tools": [{ "name": "find_invoice", "description": "…", "effect": "read",
 *                 "input": { "type": "object", "properties": { … }, "required": [ … ], "additionalProperties": false } }],
 *     "agents": [{ "executor": "billing", "tools": ["find_invoice"], "output": { …JSON Schema… },
 *                  "maxOutputTokens": 600, "effort": "low" }] }
 */

const { isObject, isText } = require('./value-kind');

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFECTS = ['read', 'write'];
const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const BYTES_PER_TOKEN = 4;
const ASKS_FOR_JSON = /```json|\bJSON\b/;
// Keywords of JSON Schema that strict modes of the model providers refuse.
const UNSUPPORTED = [
  'oneOf', 'not', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minLength', 'maxLength', 'maxItems', 'uniqueItems', 'patternProperties'
];

/** A validator for the schema, or the reason it is not one. */
function compileSchema(schema) {
  if (!isObject(schema)) return { problem: 'is not a JSON Schema object' };
  const Ajv = require('ajv');
  // "$schema" names a draft this validator may not carry; the keywords used here are the same in all of them.
  const { $schema: _draft, ...rules } = schema;
  try { return { validate: new Ajv({ allErrors: true, strict: false, logger: false }).compile(rules) }; } catch (error) { return { problem: `is not a valid JSON Schema: ${error.message}` }; }
}

/** Every schema nested in a schema, with its path. */
function* subschemas(schema, at = '') {
  if (!isObject(schema)) return;
  yield { schema, at: at || '/' };
  for (const key of ['properties', '$defs', 'definitions']) {
    for (const [name, child] of Object.entries(isObject(schema[key]) ? schema[key] : {})) yield* subschemas(child, `${at}/${name}`);
  }
  yield* subschemas(schema.items, `${at}/items`);
  for (const key of ['anyOf', 'allOf', 'oneOf']) {
    for (const child of Array.isArray(schema[key]) ? schema[key] : []) yield* subschemas(child, at);
  }
}

/** What a provider's strict mode would refuse, as short notes; advice, since not every provider has one. */
function strictNotes(schema) {
  const notes = [];
  for (const { schema: part, at } of subschemas(schema)) {
    const isOpen = (part.type === 'object' || isObject(part.properties)) && part.additionalProperties !== false;
    if (isOpen) notes.push(`${at} accepts any extra key ("additionalProperties": false closes it)`);
    const refused = UNSUPPORTED.filter((key) => Object.hasOwn(part, key));
    if (refused.length) notes.push(`${at} uses ${refused.join(', ')}`);
  }
  return notes;
}

function strictWarning(what, schema, warnings) {
  const notes = strictNotes(schema);
  if (notes.length === 0) return;
  const more = notes.length > 2 ? `; and ${notes.length - 2} more` : '';
  warnings.push(`${what}: ${notes.slice(0, 2).join('; ')}${more} — the strict mode that guarantees the shape refuses this, and without it the application repairs answers by hand`);
}

function toolProblems(tool, seen) {
  if (!isObject(tool) || !TOOL_NAME.test(tool.name || '')) return [`driver.tools has an entry without a valid "name" (letters, digits, _ and -, up to 64): ${JSON.stringify(tool?.name ?? null)}`];
  const where = `Tool "${tool.name}"`;
  const schema = compileSchema(tool.input);
  return [
    ...(seen.has(tool.name) ? [`${where} is declared twice in driver.tools`] : []),
    ...(isText(tool.description) ? [] : [`${where} has no "description" — the model decides when to call it from that text alone`]),
    ...(EFFECTS.includes(tool.effect) ? [] : [`${where} needs "effect": "read" or "write"`]),
    ...(schema.problem ? [`${where}: "input" ${schema.problem}`] : []),
    ...(tool.approval === undefined || typeof tool.approval === 'boolean' ? [] : [`${where}: "approval" is true or false`])
  ];
}

/** driver.tools as the bundle carries them, by name; what is wrong goes to `issues`, and its name keeps a null. */
function compileTools(declared, issues, warnings) {
  const tools = new Map();
  if (declared === undefined) return tools;
  if (!Array.isArray(declared)) { issues.push('driver.tools is not a list'); return tools; }
  for (const tool of declared) {
    const problems = toolProblems(tool, tools);
    issues.push(...problems);
    if (problems.length) {
      if (isObject(tool) && TOOL_NAME.test(tool.name || '') && !tools.has(tool.name)) tools.set(tool.name, null);
      continue;
    }
    strictWarning(`Tool "${tool.name}"`, tool.input, warnings);
    tools.set(tool.name, {
      name: tool.name, description: tool.description.trim(), inputSchema: tool.input, effect: tool.effect,
      // A tool that changes something waits for a person unless the squad says otherwise.
      approval: tool.approval ?? tool.effect === 'write'
    });
  }
  return tools;
}

function agentTools(ctx, id, names) {
  if (names === undefined) return [];
  if (!Array.isArray(names)) { ctx.issues.push(`Runtime agent "${id}": "tools" is a list of names from driver.tools`); return []; }
  for (const name of names) if (!ctx.tools.has(name)) ctx.issues.push(`Runtime agent "${id}" uses tool "${name}", which driver.tools does not declare`);
  return names.map((name) => ctx.tools.get(name)).filter(Boolean);
}

function agentOutput(ctx, id, output) {
  if (output === undefined) return null;
  const { problem } = compileSchema(output);
  if (problem) { ctx.issues.push(`Runtime agent "${id}": "output" ${problem}`); return null; }
  strictWarning(`Output of runtime agent "${id}"`, output, ctx.warnings);
  return output;
}

function agentLimits(ctx, id, entry) {
  const limits = {};
  if (Number.isSafeInteger(entry.maxOutputTokens) && entry.maxOutputTokens > 0) limits.maxOutputTokens = entry.maxOutputTokens;
  else if (entry.maxOutputTokens !== undefined) ctx.issues.push(`Runtime agent "${id}": "maxOutputTokens" must be a positive whole number`);
  if (EFFORTS.includes(entry.effort)) limits.effort = entry.effort;
  else if (entry.effort !== undefined) ctx.issues.push(`Runtime agent "${id}": "effort" is one of ${EFFORTS.join(', ')}`);
  return limits;
}

/** The contract fields of one agent; a field nobody declared is absent, so older bundles keep their bytes. */
function compileContract(ctx, id, entry) {
  const tools = agentTools(ctx, id, entry.tools);
  const outputSchema = agentOutput(ctx, id, entry.output);
  return {
    ...(tools.length ? { tools, toolTokens: Math.round(Buffer.byteLength(JSON.stringify(tools), 'utf8') / BYTES_PER_TOKEN) } : {}),
    ...(outputSchema ? { outputSchema } : {}),
    ...agentLimits(ctx, id, entry)
  };
}

/** Advice that needs the prompt beside the contract. */
function lintContracts(agents, tools, warnings) {
  const used = new Set(agents.flatMap((agent) => (agent.tools || []).map((tool) => tool.name)));
  const idle = [...tools.keys()].filter((name) => !used.has(name));
  if (idle.length) warnings.push(`driver.tools declares ${idle.map((name) => `"${name}"`).join(', ')} and no runtime agent uses it`);
  const loose = agents.filter((agent) => !agent.outputSchema && ASKS_FOR_JSON.test(agent.system)).map((agent) => `"${agent.id}"`);
  if (loose.length) warnings.push(`The prompt of ${loose.join(', ')} asks for JSON and the manifest declares no "output" schema — the application cannot ask the provider to guarantee the shape, and a malformed answer reaches its parser`);
  for (const agent of agents) {
    const free = (agent.tools || []).filter((tool) => tool.effect === 'write' && !tool.approval).map((tool) => `"${tool.name}"`);
    if (agent.audience === 'customer' && free.length) warnings.push(`Runtime agent "${agent.id}" answers customers and runs ${free.join(', ')} without a person's approval — a message can talk the model into it; drop "approval": false unless the application limits the effect`);
  }
}

/** What an answer breaks in the agent's contract; an agent without one breaks nothing. */
function contractFailures(agent, data, outputTokens) {
  const failures = [];
  if (agent.outputSchema) {
    const { validate } = compileSchema(agent.outputSchema);
    if (data === undefined) failures.push('the reply is not JSON and the agent declares an output schema');
    else if (!validate(data)) failures.push(...validate.errors.slice(0, 3).map((error) => `output schema: ${error.instancePath || '/'} ${error.message}`));
  }
  if (agent.maxOutputTokens && outputTokens >= agent.maxOutputTokens) failures.push(`${outputTokens} output tokens, limit ${agent.maxOutputTokens}: the application would receive this reply cut`);
  return failures;
}

module.exports = { compileContract, compileTools, contractFailures, lintContracts };
