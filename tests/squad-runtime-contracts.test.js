'use strict';

// The answers were most of what a real squad cost, and the manifest had no
// place for an output limit, an output shape, a tool's parameters or the
// effort: its application declared tools with free parameters and read answers
// through four attempts at repairing JSON.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Ajv = require('ajv');
const { analyzeSquadRuntime } = require('../src/lib/squad-runtime');
const { contractFailures } = require('../src/lib/squad-runtime-contracts');
const { analyzeUsageRecord } = require('../src/lib/squad-usage-record');
const { analyzeBehavior } = require('../src/squad/behavior-report');
const { runSquadBehavior } = require('../src/commands/squad-behavior');
const { runSquadRuntime } = require('../src/commands/squad-runtime');

const ROOT = path.resolve(__dirname, '..');
const quiet = { log() {}, error() {} };
const closed = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const route = closed({ route: { enum: ['billing', 'person'] } });
const find = { name: 'find_invoice', description: 'Finds an invoice.', effect: 'read', input: closed({ number: { type: 'string' } }) };
const pay = { name: 'refund', description: 'Pays a refund.', effect: 'write', input: closed({ number: { type: 'string' } }) };

function write(root, rel, text) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text, null, 2));
}

function squad(t, { agent = {}, tools, driver = true, prompt = 'You are the billing desk. Hand the chat to a human when asked.' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-contracts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const base = '.aioson/squads/shop';
  write(root, `${base}/agents/billing.md`, prompt);
  const manifest = {
    schemaVersion: '1.0.0', packageVersion: '1.0.0', slug: 'shop', name: 'Shop', mode: 'content', mission: 'm', goal: 'g',
    executors: [{ slug: 'billing', title: 'Billing', role: 'b', type: 'agent', modelTier: 'fast', file: `${base}/agents/billing.md`, skills: [] }],
    ...(driver ? { driver: { ...(tools ? { tools } : {}), agents: [{ executor: 'billing', audience: 'customer', ...agent }] } } : {})
  };
  write(root, `${base}/squad.manifest.json`, manifest);
  return { root, manifest, analyze: () => analyzeSquadRuntime({ targetDir: root, slug: 'shop' }) };
}

test('the bundle carries the contract, and an agent without one keeps the bytes it had', (t) => {
  const { bundle, issues, warnings } = squad(t, { tools: [find, pay], agent: { tools: ['find_invoice', 'refund'], output: route, maxOutputTokens: 300, effort: 'low' } }).analyze();
  const [agent] = bundle.agents;
  assert.deepEqual([issues, warnings], [[], []]);
  assert.deepEqual([agent.maxOutputTokens, agent.effort, agent.outputSchema], [300, 'low', route]);
  assert.deepEqual(agent.tools.map((tool) => [tool.name, tool.effect, tool.approval, tool.inputSchema.required]), [['find_invoice', 'read', false, ['number']], ['refund', 'write', true, ['number']]]);
  assert.ok(agent.toolTokens > 50);
  const plain = squad(t).analyze().bundle.agents[0];
  assert.deepEqual(['tools', 'toolTokens', 'outputSchema', 'maxOutputTokens', 'effort'].filter((key) => key in plain), []);
});

test('what cannot be compiled is a finding that stops the bundle', async (t) => {
  const issues = (options) => squad(t, options).analyze().issues.join(' | ');
  assert.match(issues({ agent: { tools: ['ghost'] } }), /uses tool "ghost", which driver\.tools does not declare/);
  assert.match(issues({ tools: [find, find] }), /"find_invoice" is declared twice/);
  assert.match(issues({ tools: [{ ...find, name: 'find invoice' }] }), /without a valid "name".*"find invoice"/);
  assert.match(issues({ tools: [{ ...find, description: '', effect: 'send' }] }), /has no "description".*\| .*"read" or "write"/);
  assert.match(issues({ tools: [{ ...find, input: { type: 'objekt' } }] }), /"input" is not a valid JSON Schema/);
  assert.match(issues({ agent: { output: 'json' } }), /"output" is not a JSON Schema object/);
  assert.match(issues({ agent: { maxOutputTokens: 0, effort: 'turbo' } }), /"maxOutputTokens" must be a positive whole number \| .*"effort" is one of low/);
  const broken = squad(t, { agent: { effort: 'turbo' } });
  const compiled = await runSquadRuntime({ args: [broken.root], options: { squad: 'shop', json: true }, logger: quiet });
  assert.deepEqual([compiled.ok, compiled.written], [false, false]);
});

test('advice: an open schema, JSON asked in prose, an idle tool and a write tool no person approves', (t) => {
  const warnings = (options) => squad(t, options).analyze().warnings.join(' | ');
  assert.match(warnings({ agent: { output: { type: 'object', properties: { note: { type: 'string', maxLength: 20 } } } } }), /\/ accepts any extra key.*\/note uses maxLength/);
  assert.match(warnings({ prompt: 'Answer only with JSON. Hand the chat to a human when asked.' }), /prompt of "billing" asks for JSON and the manifest declares no "output"/);
  assert.doesNotMatch(warnings({ prompt: 'Answer only with JSON. Human when asked.', agent: { output: route } }), /asks for JSON/);
  assert.match(warnings({ tools: [find] }), /declares "find_invoice" and no runtime agent uses it/);
  assert.match(warnings({ tools: [{ ...pay, approval: false }], agent: { tools: ['refund'] } }), /answers customers and runs "refund" without a person's approval/);
  assert.equal(warnings({ driver: false, prompt: 'Answer only with JSON.' }), '', 'no application runs it: nothing to contract');
});

test('a reply is graded against the contract on every turn, and a limit is suggested where none exists', async (t) => {
  assert.deepEqual(contractFailures({}, undefined, 9999), []);
  assert.match(contractFailures({ outputSchema: route }, undefined, 1)[0], /not JSON/);
  assert.match(contractFailures({ outputSchema: route }, { route: 'x' }, 1)[0], /output schema: \/route must be equal to one of/);
  assert.match(contractFailures({ maxOutputTokens: 100 }, undefined, 100)[0], /would receive this reply cut/);

  const cases = { runs: 1, cases: [{ id: 'routes', agent: 'billing', input: 'oi', expect: { contains: ['route'] } }] };
  const measure = (project, text, output_tokens) => runSquadBehavior({
    projectDir: project.root, slug: 'shop', manifest: project.manifest, logger: quiet, options: { host: 'claude', tiers: 'fast', json: true },
    call: async (request) => { project.effort = request.effort; return { ok: true, text, usage: { input_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, output_tokens }, costUsd: null, model: 'm', ms: 1 }; }
  });
  const strict = squad(t, { agent: { output: route, maxOutputTokens: 200, effort: 'low' } });
  write(strict.root, '.aioson/squads/shop/evals/behavior-cases.json', cases);
  const wrong = await measure(strict, '{"route":"sales"}', 20);
  assert.match(wrong.agents[0].tiers[0].cases[0].failure.reasons[0], /output schema: \/route/);
  assert.equal((await measure(strict, '{"route":"person"}', 20)).ok, true);
  assert.deepEqual([strict.effort, (await measure(strict, '{"route":"person"}', 20)).agents[0].suggested_max_output_tokens], ['low', null]);

  const free = squad(t);
  write(free.root, '.aioson/squads/shop/evals/behavior-cases.json', cases);
  assert.equal((await measure(free, 'route', 130)).agents[0].suggested_max_output_tokens, 300);
  assert.match(analyzeBehavior({ targetDir: free.root, slug: 'shop' }).warnings.join(' | '), /has no "maxOutputTokens": its passing replies fit in 300/);
  free.manifest.driver.agents[0].maxOutputTokens = 300;
  write(free.root, '.aioson/squads/shop/squad.manifest.json', free.manifest);
  assert.match(analyzeBehavior({ targetDir: free.root, slug: 'shop' }).warnings.join(' | '), /the prompt or its contract changed since they ran/, 'the contract is part of what was measured');
});

test('production says when answers were cut, and which agent writes with no limit', (t) => {
  const line = (output) => JSON.stringify({ agent: 'billing', run: 'r', usage: { input_tokens: 100, output_tokens: output } });
  const record = '.aioson/squads/shop/runtime/usage.jsonl';
  const limited = squad(t, { agent: { maxOutputTokens: 300 } });
  write(limited.root, record, [line(300), line(120)].join('\n'));
  const report = analyzeUsageRecord({ targetDir: limited.root, slug: 'shop' });
  assert.deepEqual([report.agents[0].max_output_tokens, report.agents[0].calls_at_limit], [300, 1]);
  assert.match(report.warnings.join(' | '), /1 of 2 answers reached maxOutputTokens 300 and arrived cut/);
  const free = squad(t);
  write(free.root, record, line(300));
  assert.match(analyzeUsageRecord({ targetDir: free.root, slug: 'shop' }).warnings.join(' | '), /answers are most of what "billing" \(94%\) costs/);
});

test('the shipped schema accepts the documented contract, and the bundle compiles it without a finding', (t) => {
  const text = ['template', '.'].map((base) => fs.readFileSync(path.join(ROOT, base, '.aioson', 'docs', 'squad', 'runtime-agents.md'), 'utf8').replace(/\r\n/g, '\n'));
  assert.equal(text[0], text[1]);
  const section = text[0].slice(text[0].indexOf('## Close the contract'));
  const { driver } = JSON.parse(`{${/```json\n([\s\S]*?)\n```/.exec(section)[1]}}`);
  const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'template', '.aioson', 'schemas', 'squad-manifest.schema.json'), 'utf8'));
  const validate = new Ajv({ allErrors: true, strict: false }).compile(schema.properties.driver);
  assert.equal(validate(driver), true, JSON.stringify(validate.errors));
  assert.equal(validate({ tools: [{ name: 'a b' }], agents: [{ executor: 'x', effort: 'turbo' }] }), false);

  const project = squad(t);
  for (const slug of ['triage', 'billing-attendant']) write(project.root, `.aioson/squads/shop/agents/${slug}.md`, 'You answer people. Hand the chat to a human when asked.');
  project.manifest.executors = ['triage', 'billing-attendant'].map((slug) => ({ slug, title: slug, type: 'agent', modelTier: 'balanced', file: `.aioson/squads/shop/agents/${slug}.md`, skills: [] }));
  write(project.root, '.aioson/squads/shop/squad.manifest.json', { ...project.manifest, driver });
  const { issues, warnings } = project.analyze();
  assert.deepEqual([issues, warnings], [[], []]);
});
