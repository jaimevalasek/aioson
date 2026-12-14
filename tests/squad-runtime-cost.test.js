'use strict';

// What running a squad costs and who it reaches: the bundle an application
// loads (squad:runtime), the model tier of each step, and the usage a worker
// measured. Before these, executor files travelled raw to the model with their
// frontmatter, a misspelled {{marker}} reached the customer as text, the
// declared tier steered nothing and the budget only knew an estimate.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { analyzeSquadRuntime, cleanPrompt, markersIn } = require('../src/lib/squad-runtime');
const { analyzeModelTiers, mechanicalStep } = require('../src/lib/squad-model-tier');
const {
  extractWorkerUsage, applyMeasurement, chargedTokens, recordSessionUsage, analyzeSquadUsage, describeUsage
} = require('../src/lib/squad-usage');
const { analyzeSquadExecutors } = require('../src/lib/squad-executor-lint');
const { resolveSquadPreflight } = require('../src/lib/squad-preflight');
const { runSquadRuntime } = require('../src/commands/squad-runtime');
const { runSquadValidate } = require('../src/commands/squad-validate');

const ROOT = path.resolve(__dirname, '..');
const quiet = { log() {}, error() {} };

function prompt(name, body) {
  return [
    '---', `slug: ${name}`, 'model_tier: balanced', '---', '',
    `<!-- identity: squad:shop/${name} | type: agent -->`,
    `# ${name}`, '', '## Mission',
    'Answer the people who write to the shop, from the first hello to a closed request, in the voice of the house.',
    'Keep every answer inside what the shop actually offers and say plainly when something needs a colleague.',
    '', '## Hard constraints',
    '- Never state a price, a date or a stock level the application did not supply.',
    '- Never keep a conversation the customer asked to leave.',
    '', '## Output contract',
    'One short message in plain language, ready to send.',
    '', body
  ].join('\n');
}

function writeSquad(executors, extraManifest = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-squad-runtime-'));
  const slug = 'shop';
  const squadDir = path.join(root, '.aioson', 'squads', slug);
  fs.mkdirSync(path.join(squadDir, 'agents'), { recursive: true });
  const declared = [];
  for (const [name, spec] of Object.entries(executors)) {
    fs.writeFileSync(path.join(squadDir, 'agents', `${name}.md`), spec.body);
    declared.push({ slug: name, title: spec.title || name, role: name, type: 'agent', modelTier: spec.tier, file: `.aioson/squads/${slug}/agents/${name}.md`, skills: [] });
  }
  const manifest = { schemaVersion: '1.0.0', packageVersion: '1.0.0', slug, name: 'Shop', mode: 'content', mission: 'm', goal: 'g', executors: declared, ...extraManifest };
  fs.writeFileSync(path.join(squadDir, 'squad.manifest.json'), JSON.stringify(manifest, null, 2));
  return { root, slug, squadDir, manifest };
}

// ── runtime bundle ──

test('the compiled prompt carries no frontmatter and no authoring comment', () => {
  const clean = cleanPrompt(prompt('attendant', 'Greet {{business_name}}.'));
  assert.ok(clean.startsWith('# attendant'));
  assert.doesNotMatch(clean, /model_tier|identity:|<!--/);
  assert.deepEqual(markersIn('a {{business_name}} b {{ opening_hours }} {{ENV:KEY}} {{HORÁRIO}}'), ['HORÁRIO', 'business_name', 'opening_hours']);
});

test('a marker the driver does not declare is a provable finding; an unused declaration is advisory', () => {
  const squad = writeSquad(
    { attendant: { tier: 'balanced', body: 'Greet {{business_name}} and quote {{invoice_amout}}. Hand the chat to a human when asked.' } },
    { driver: { variables: ['business_name', 'invoice_amount'], agents: [{ executor: 'attendant', id: 'billing', audience: 'customer' }] } }
  );
  const res = analyzeSquadRuntime({ targetDir: squad.root, slug: squad.slug });
  assert.equal(res.issues.length, 1);
  assert.match(res.issues[0], /"billing" uses \{\{invoice_amout\}\}/);
  assert.ok(res.warnings.some((w) => /declares "invoice_amount" but no runtime prompt uses it/.test(w)));
  assert.equal(res.metrics.undeclaredVariables, 1);
  assert.equal(res.bundle.agents[0].id, 'billing');
});

test('markers with no driver block are reported once, and nothing blocks', () => {
  const squad = writeSquad({ attendant: { tier: 'balanced', body: 'Greet {{business_name}}.' } });
  const res = analyzeSquadRuntime({ targetDir: squad.root, slug: squad.slug });
  assert.deepEqual(res.issues, []);
  assert.equal(res.warnings.filter((w) => /declares no driver\.variables/.test(w)).length, 1);
  assert.equal(res.published, null);
});

test('a squad with no markers and no driver gets no runtime finding at all', () => {
  const squad = writeSquad({ writer: { tier: 'balanced', body: 'Write the post from the brief.' } });
  const res = analyzeSquadRuntime({ targetDir: squad.root, slug: squad.slug });
  assert.deepEqual(res.issues, []);
  assert.deepEqual(res.warnings, []);
});

test('a long prompt whose first marker sits early is told its cacheable prefix; a short prompt is left alone', () => {
  const reference = Array.from({ length: 160 }, (_, i) => `Regra ${i + 1}: responder com a informação fornecida pelo aplicativo e nada além dela.`).join('\n');
  const squad = writeSquad(
    {
      early: { tier: 'balanced', body: `Atenda os clientes de {{business_name}}.\n${reference}\nEncaminhe a um humano quando pedirem.` },
      late: { tier: 'balanced', body: `${reference}\nEncaminhe a um humano quando pedirem.\nLoja: {{business_name}}.` },
      short: { tier: 'fast', body: 'Devolva um rótulo para {{business_name}}. Na dúvida, humano.' }
    },
    { driver: { variables: ['business_name'], agents: [{ executor: 'early' }, { executor: 'late' }, { executor: 'short' }] } }
  );
  const res = analyzeSquadRuntime({ targetDir: squad.root, slug: squad.slug });
  const byId = Object.fromEntries(res.agents.map((agent) => [agent.id, agent]));
  assert.ok(byId.early.estimatedTokens >= 1024 && byId.early.stablePrefixTokens < 20 && !byId.early.cacheable);
  assert.ok(byId.late.cacheable && byId.late.stablePrefixTokens >= 1024);
  const cacheAdvice = res.warnings.filter((w) => /first marker/.test(w));
  assert.equal(cacheAdvice.length, 1);
  assert.match(cacheAdvice[0], /"early" sends ~\d+ tokens but its first marker \{\{business_name\}\} sits ~\d+ tokens in/);
  assert.equal(res.bundle.agents[0].stablePrefixTokens, byId.early.stablePrefixTokens);
  assert.equal(res.bundle.agents[0].cacheable, undefined);
});

test('a customer agent without a hand-off and an untiered agent are advisories of a declared driver', () => {
  const squad = writeSquad(
    { attendant: { body: 'Answer briefly.' } },
    { driver: { variables: [], agents: [{ executor: 'attendant', audience: 'customer' }] } }
  );
  const res = analyzeSquadRuntime({ targetDir: squad.root, slug: squad.slug });
  assert.deepEqual(res.issues, []);
  assert.ok(res.warnings.some((w) => /names no hand-off to a person/.test(w)));
  assert.ok(res.warnings.some((w) => /declares no modelTier/.test(w)));
  assert.ok(!res.warnings.some((w) => /cache|first marker/.test(w)), 'a short prompt gets no caching advice');
  assert.equal(res.published.level, 'warning');
});

test('a self-correction left in a prompt is reported with the line', () => {
  const squad = writeSquad({ attendant: { tier: 'balanced', body: '- Nunca prometer resultado — apenas o advogado... ops, apenas o personal define.' } });
  const res = analyzeSquadRuntime({ targetDir: squad.root, slug: squad.slug });
  assert.equal(res.warnings.filter((w) => /self-correction left over from authoring/.test(w)).length, 1);
  assert.match(res.warnings.join('\n'), /apenas o advogado/);
});

test('driver.agents naming a missing executor, a worker or a repeated id is refused', () => {
  const squad = writeSquad(
    { attendant: { tier: 'balanced', body: 'Answer.' } },
    { driver: { variables: [], agents: [{ executor: 'ghost' }, { executor: 'attendant', id: 'a' }, { executor: 'attendant', id: 'a' }] } }
  );
  const res = analyzeSquadRuntime({ targetDir: squad.root, slug: squad.slug });
  assert.ok(res.issues.some((i) => /names executor "ghost" which the manifest does not declare/.test(i)));
  assert.ok(res.issues.some((i) => /repeats the runtime id "a"/.test(i)));
  assert.equal(res.bundle.agents.length, 1);
});

test('squad:runtime writes a deterministic bundle, --check holds it, and an edited prompt makes it stale', async () => {
  const squad = writeSquad(
    {
      triage: { tier: 'fast', body: 'Return one label. Send anything uncertain to a human.' },
      attendant: { tier: 'balanced', body: 'Greet {{business_name}}. Transfer to a human on request.' }
    },
    { driver: { variables: ['business_name'], agents: [{ executor: 'triage', audience: 'system' }, { executor: 'attendant', audience: 'customer' }] } }
  );
  const probe = await runSquadRuntime({ args: [squad.root], options: { squad: squad.slug, 'no-persist': true, json: true }, logger: quiet });
  assert.equal(probe.ok, true);
  assert.equal(probe.written, false);
  const bundleFile = path.join(squad.squadDir, 'runtime', 'bundle.json');
  assert.equal(fs.existsSync(bundleFile), false);
  assert.equal((await runSquadRuntime({ args: [squad.root], options: { squad: squad.slug, check: true, json: true }, logger: quiet })).ok, false);

  const written = await runSquadRuntime({ args: [squad.root], options: { squad: squad.slug, json: true }, logger: quiet });
  assert.equal(written.ok, true);
  assert.equal(written.written, true);
  const first = fs.readFileSync(bundleFile, 'utf8');
  const bundle = JSON.parse(first);
  assert.equal(bundle.schema, 'aioson.squad-runtime/1');
  assert.deepEqual(bundle.agents.map((a) => [a.id, a.modelTier, a.audience]), [['triage', 'fast', 'system'], ['attendant', 'balanced', 'customer']]);
  assert.doesNotMatch(bundle.agents[1].system, /model_tier|identity:/);
  assert.deepEqual(bundle.agents[1].variables, ['business_name']);
  assert.equal(bundle.hash, written.hash);
  assert.equal(written.agents[0].system, undefined);

  // The bundle depends on the package alone: a reporting flag never changes its bytes.
  const refloored = await runSquadRuntime({ args: [squad.root], options: { squad: squad.slug, 'cache-floor': '5', json: true }, logger: quiet });
  assert.deepEqual(refloored.agents.map((agent) => agent.cacheable), [true, false], 'triage has no marker; the attendant has one in its first words');
  assert.equal(bundle.agents[0].cacheable, undefined);
  assert.equal(fs.readFileSync(bundleFile, 'utf8'), first);
  const held = await runSquadRuntime({ args: [squad.root], options: { squad: squad.slug, check: true, json: true }, logger: quiet });
  assert.equal(held.ok, true);
  assert.equal(held.exitCode, 0);

  fs.appendFileSync(path.join(squad.squadDir, 'agents', 'attendant.md'), '\n- Never discuss competitors.\n');
  const drifted = await runSquadRuntime({ args: [squad.root], options: { squad: squad.slug, check: true, json: true }, logger: quiet });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.exitCode, 1);
  assert.equal(fs.readFileSync(bundleFile, 'utf8'), first);

  const lenient = await runSquadValidate({ args: [squad.root], options: { squad: squad.slug, json: true }, logger: quiet });
  assert.ok(lenient.warnings.some((w) => /no longer matches the package/.test(w)));
  const strict = await runSquadValidate({ args: [squad.root], options: { squad: squad.slug, strict: true, skipEval: true, json: true }, logger: quiet });
  assert.ok(strict.errors.some((e) => /Runtime bundle .* no longer matches the package/.test(e)));
  assert.equal(strict.cost.runtime.bundle, 'stale');
  assert.equal(strict.cost.runtime.agents, 2);
});

test('squad:runtime refuses to publish a bundle with an undeclared marker', async () => {
  const squad = writeSquad(
    { attendant: { tier: 'balanced', body: 'Greet {{busines_name}}.' } },
    { driver: { variables: ['business_name'] } }
  );
  const res = await runSquadRuntime({ args: [squad.root], options: { squad: squad.slug, json: true }, logger: quiet });
  assert.equal(res.ok, false);
  assert.equal(res.written, false);
  assert.equal(fs.existsSync(path.join(squad.squadDir, 'runtime', 'bundle.json')), false);
});

test('squad:runtime is a registered CLI command and exits 1 on a missing squad', () => {
  const { spawnSync } = require('node:child_process');
  const res = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'aioson.js'), 'squad:runtime', os.tmpdir(), '--squad=does-not-exist', '--json'], { encoding: 'utf8' });
  assert.equal(res.status, 1);
  assert.equal(JSON.parse(res.stdout).error, 'manifest_not_found');
});

// ── model tier ──

test('a mechanical step on the powerful tier is flagged; a deliverable that merely names a format is not', () => {
  assert.equal(mechanicalStep({ slug: 'roteador-de-atendimento', title: 'Roteador' }), 'routing');
  assert.equal(mechanicalStep({ slug: 'ticket-classifier', title: 'Classifier' }), 'classification');
  assert.equal(mechanicalStep({ slug: 'triagem', title: 'Triagem inicial' }), 'triage');
  assert.equal(mechanicalStep({ slug: 'content-producer', title: 'Multi-format Content Producer' }), null);
  assert.equal(mechanicalStep({ slug: 'source-strategist', title: 'Transcript Source Strategist' }), null);

  const res = analyzeModelTiers({ manifest: { executors: [
    { slug: 'router', title: 'Router', type: 'agent', modelTier: 'powerful' },
    { slug: 'writer', title: 'Writer', type: 'agent', modelTier: 'balanced' },
    { slug: 'packer', title: 'Formatter', type: 'worker', usesLLM: false, modelTier: 'none' }
  ] } });
  assert.equal(res.warnings.length, 1);
  assert.match(res.warnings[0], /"router" reads as a routing step and runs on the "powerful" tier/);
  assert.deepEqual(res.metrics.tiers, { powerful: 1, balanced: 1, fast: 0, unset: 0 });
});

test('a router on the default tier is left alone; an all-powerful squad and a missing tier are reported', () => {
  assert.deepEqual(analyzeModelTiers({ manifest: { executors: [{ slug: 'router', type: 'agent', modelTier: 'balanced' }] } }).warnings, []);
  // One executor has nothing to be tiered against.
  assert.deepEqual(analyzeModelTiers({ manifest: { executors: [{ slug: 'solo', type: 'agent', modelTier: 'powerful' }] } }).warnings, []);
  const all = analyzeModelTiers({ manifest: { executors: ['a', 'b', 'c'].map((slug) => ({ slug, type: 'agent', modelTier: 'powerful' })) } });
  assert.ok(all.warnings.some((w) => /All 3 LLM executors run on the "powerful" tier/.test(w)));
  const unset = analyzeModelTiers({ manifest: { executors: [{ slug: 'a', type: 'agent' }] } });
  assert.ok(unset.warnings.some((w) => /1 LLM executor\(s\) declare no modelTier/.test(w)));
});

// ── measured usage ──

test('worker usage is read in both provider shapes, one call or several', () => {
  assert.equal(extractWorkerUsage({ result: 'x' }), null);
  assert.equal(extractWorkerUsage({ usage: 'a lot' }), null);
  const anthropic = extractWorkerUsage({ usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 900, cache_creation_input_tokens: 10, model: 'm-1' } });
  assert.deepEqual(
    [anthropic.input_tokens, anthropic.output_tokens, anthropic.cache_read_tokens, anthropic.cache_write_tokens, anthropic.total_tokens, anthropic.calls, anthropic.models],
    [100, 40, 900, 10, 1050, 1, ['m-1']]
  );
  // prompt_tokens includes the cached part: uncached input is the difference.
  const openai = extractWorkerUsage({ _usage: [
    { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 800 }, model: 'm-2' },
    { prompt_tokens: 200, completion_tokens: 10, model: 'm-2' }
  ] });
  assert.deepEqual([openai.input_tokens, openai.cache_read_tokens, openai.output_tokens, openai.total_tokens, openai.calls, openai.models], [400, 800, 60, 1260, 2, ['m-2']]);
  assert.equal(extractWorkerUsage({ usage: { input_tokens: -5, output_tokens: 'many' } }), null);
});

test('a measurement outweighs the estimate against the limit and survives in the per-executor history', () => {
  const state = { estimated_tokens: 600, attempts: 1, task_estimates: { t1: 600 }, measured_tokens: null, measurement: 'unavailable' };
  const measured = extractWorkerUsage({ usage: { input_tokens: 4000, output_tokens: 1000 } });
  applyMeasurement(state, 't1', 'writer', measured);
  assert.equal(state.measured_tokens, 5000);
  assert.equal(state.measurement, 'worker_reported');
  assert.deepEqual(chargedTokens(state, 't1'), { task: 5000, session: 5000 });
  assert.deepEqual(chargedTokens(state, 'other'), { task: 0, session: 5000 });
  assert.match(describeUsage(state, 20000), /^5,000 measured \(worker-reported, every attempt\) \/ 20,000 budget/);
  assert.match(describeUsage({ estimated_tokens: 560, measured_tokens: null }), /provider measurement unavailable/);

  const squad = writeSquad({ writer: { tier: 'balanced', body: 'Write.' } });
  assert.equal(recordSessionUsage(squad.root, squad.slug, 's1', { measured_by_executor: {} }), null);
  recordSessionUsage(squad.root, squad.slug, 's1', state, new Date('2026-12-14T10:00:00Z'));
  recordSessionUsage(squad.root, squad.slug, 's1', state, new Date('2026-12-14T11:00:00Z'));
  const file = JSON.parse(fs.readFileSync(path.join(squad.squadDir, 'token-usage.json'), 'utf8'));
  assert.equal(file.agents.writer.sessions.length, 1, 'a resumed session replaces its own entry');
  assert.deepEqual(file.agents.writer.sessions[0].breakdown, { input_tokens: 4000, output_tokens: 1000, cache_write: 0, cache_read: 0 });
  assert.equal(file.agents.writer.totalTokens, 5000);

  const advice = analyzeSquadUsage({ targetDir: squad.root, slug: squad.slug, manifest: squad.manifest });
  assert.match(advice.warnings[0], /1 measured session\(s\) of this squad spent up to 5000 tokens.*10000 leaves room/);
  assert.deepEqual(analyzeSquadUsage({ targetDir: squad.root, slug: squad.slug, manifest: { budget: { max_tokens_per_session: 9000 } } }).warnings, []);
});

// ── wiring ──

test('the app-runtime signal loads the runtime module and opens the done gate with the compile', () => {
  const create = resolveSquadPreflight({ operation: 'create', signals: 'app-runtime' });
  assert.ok(create.modules.some((m) => m.file === '.aioson/docs/squad/runtime-agents.md'));
  assert.equal(create.doneGate[0], 'aioson squad:runtime . --squad=<slug>');
  const plain = resolveSquadPreflight({ operation: 'create' });
  assert.ok(!plain.modules.some((m) => m.file.endsWith('runtime-agents.md')));
  assert.ok(!plain.doneGate.some((cmd) => cmd.includes('squad:runtime')));
  const run = resolveSquadPreflight({ operation: 'session-run', signals: 'app-runtime' });
  assert.ok(!run.doneGate.some((cmd) => cmd.includes('squad:runtime')));
  for (const base of ['template', '.']) {
    assert.ok(fs.existsSync(path.join(ROOT, base, '.aioson', 'docs', 'squad', 'runtime-agents.md')), `${base} ships the module`);
  }
});

test('the shipped manifest schema accepts the driver and budget blocks, and the driver rule names the bundle', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'template', '.aioson', 'schemas', 'squad-manifest.schema.json'), 'utf8'));
  assert.deepEqual(schema.properties.driver.properties.agents.items.required, ['executor']);
  assert.deepEqual(schema.properties.driver.properties.agents.items.properties.audience.enum, ['customer', 'operator', 'system']);
  assert.deepEqual(schema.properties.budget.properties.action_on_exceed.enum, ['pause', 'abort']);
  for (const base of ['template', '.']) {
    const rule = fs.readFileSync(path.join(ROOT, base, '.aioson', 'rules', 'squad-driver-pattern.md'), 'utf8');
    assert.match(rule, /runtime\/bundle\.json/);
    assert.match(rule, /squad:runtime \. --squad=<slug> --check/);
  }
});

test('the stub text squad:agent-create writes is a placeholder the lint refuses', () => {
  const squad = writeSquad({ attendant: { tier: 'balanced', body: prompt('attendant', '[Define the delivery format — tone, structure, length, level of detail]') } });
  const res = analyzeSquadExecutors({ targetDir: squad.root, slug: squad.slug });
  assert.equal(res.issues.filter((i) => /still carries placeholder text/.test(i)).length, 1);
  const filled = writeSquad({ attendant: { tier: 'balanced', body: prompt('attendant', 'Define the tone with the owner before the first reply.') } });
  assert.deepEqual(analyzeSquadExecutors({ targetDir: filled.root, slug: filled.slug }).issues, []);
});
