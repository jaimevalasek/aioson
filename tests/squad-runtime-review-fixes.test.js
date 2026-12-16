'use strict';

// Review of the squad runtime wave: what the bundle used to drop or overwrite
// in silence, what the budget charged, what the export carried, what the tier
// lint missed and how a gitignored working folder was walked.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { analyzeSquadRuntime } = require('../src/lib/squad-runtime');
const { runSquadRuntime } = require('../src/commands/squad-runtime');
const { runSquadExport } = require('../src/commands/squad-export');
const { chargedTokens, applyMeasurement } = require('../src/lib/squad-usage');
const { createExecutionBudget, estimateAttemptTokens } = require('../src/squad/execution-budget');
const { sessionDirectory, readPlan } = require('../src/squad/plan-store');
const { analyzeModelTiers, mechanicalStep } = require('../src/lib/squad-model-tier');
const { collectSystemFiles } = require('../src/lib/system-runtime-package');
const { captureInputs } = require('../src/lib/system-runtime-inputs');

const ROOT = path.resolve(__dirname, '..');
const quiet = { log() {}, error() {} };
const BODY = '# attendant\n\nAnswer the people who write to the shop. Hand the chat to a human when asked.\n';

function tempRoot(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeFile(root, rel, content) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
}

/** A squad "shop" whose executors are `{ name: { file?, body?, skills? } }`. */
function squad(t, executors, extra = {}) {
  const root = tempRoot(t, 'aioson-runtime-fix-');
  const declared = Object.entries(executors).map(([name, spec]) => {
    if (spec.body !== undefined) writeFile(root, `.aioson/squads/shop/agents/${name}.md`, spec.body);
    return { slug: name, title: name, type: 'agent', modelTier: 'balanced', file: spec.file || `.aioson/squads/shop/agents/${name}.md`, skills: spec.skills || [] };
  });
  const manifest = { schemaVersion: '1.0.0', packageVersion: '1.0.0', slug: 'shop', name: 'Shop', mode: 'content', mission: 'm', goal: 'g', executors: declared, ...extra };
  writeFile(root, '.aioson/squads/shop/squad.manifest.json', JSON.stringify(manifest, null, 2));
  return { root, squadDir: path.join(root, '.aioson', 'squads', 'shop'), bundle: path.join(root, '.aioson', 'squads', 'shop', 'runtime', 'bundle.json') };
}

const compile = (s, options = {}) => runSquadRuntime({ args: [s.root], options: { squad: 'shop', json: true, ...options }, logger: quiet });
const driverOf = (agents, more = {}) => ({ driver: { variables: [], agents, ...more } });

// ── 1. nothing is dropped in silence ──

test('a runtime agent whose prompt file is gone is an issue, and the bundle is not rewritten without it', async (t) => {
  const s = squad(t, { triage: { body: BODY }, attendant: { body: BODY } }, driverOf([{ executor: 'triage' }, { executor: 'attendant' }]));
  assert.equal((await compile(s)).written, true);
  const before = fs.readFileSync(s.bundle, 'utf8');
  fs.unlinkSync(path.join(s.squadDir, 'agents', 'attendant.md'));
  const res = await compile(s);
  assert.equal(res.ok, false);
  assert.equal(res.written, false);
  assert.ok(res.issues.some((issue) => /"attendant" has no readable prompt at \.aioson\/squads\/shop\/agents\/attendant\.md/.test(issue)));
  assert.equal(fs.readFileSync(s.bundle, 'utf8'), before);
});

test('a prompt file outside the project is refused by name, not dropped', async (t) => {
  const s = squad(t, { attendant: { file: '../outside/attendant.md' } }, driverOf([{ executor: 'attendant' }]));
  writeFile(path.dirname(s.root), 'outside/attendant.md', BODY);
  t.after(() => fs.rmSync(path.join(path.dirname(s.root), 'outside'), { recursive: true, force: true }));
  const res = await compile(s);
  assert.equal(res.ok, false);
  assert.ok(res.issues.some((issue) => /"attendant" reads its prompt from \.\.\/outside\/attendant\.md, which resolves outside the project/.test(issue)));
  assert.equal(fs.existsSync(s.bundle), false);
});

test('a declared skill whose file is missing is an issue; an undeclared one stays a squad:validate warning', async (t) => {
  const s = squad(t, { attendant: { body: BODY, skills: ['refund-policy', 'undeclared'] } }, {
    skills: [{ slug: 'refund-policy', file: '.aioson/squads/shop/skills/refund-policy.md' }], ...driverOf([{ executor: 'attendant' }])
  });
  const res = await compile(s);
  assert.equal(res.written, false);
  assert.deepEqual(res.issues.filter((issue) => /skill/.test(issue)).length, 1);
  assert.match(res.issues[0], /skill "refund-policy" whose file .* is missing or unreadable/);
  writeFile(s.root, '.aioson/squads/shop/skills/refund-policy.md', '# Refunds\n\nRefund within 7 days.\n');
  const fixed = await compile(s);
  assert.equal(fixed.ok, true);
  assert.deepEqual(fixed.agents[0].skills, ['refund-policy']);
});

// ── 2. a Windows-scaffolded path reads the same everywhere ──

test('a manifest path written with a backslash compiles the same bundle as the forward-slash one', (t) => {
  const forward = squad(t, { attendant: { body: BODY } }, driverOf([{ executor: 'attendant' }]));
  const backslash = squad(t, { attendant: { body: BODY, file: '.aioson\\squads/shop/agents/attendant.md' } }, driverOf([{ executor: 'attendant' }], { bundle: '.aioson\\squads\\shop\\runtime\\bundle.json' }));
  const a = analyzeSquadRuntime({ targetDir: forward.root, slug: 'shop' });
  const b = analyzeSquadRuntime({ targetDir: backslash.root, slug: 'shop' });
  assert.deepEqual(b.issues, []);
  assert.deepEqual(b.bundle.agents.map((agent) => agent.id), ['attendant']);
  assert.equal(b.bundle.hash, a.bundle.hash);
  assert.equal(b.bundleFile, path.join(backslash.squadDir, 'runtime', 'bundle.json'));
  assert.doesNotMatch(JSON.stringify(b.bundle), /\\\\/, 'the bundle carries no Windows separator');
});

// ── 3. a skill is prose from the package, never any project file ──

test('a skill naming .env, a file outside the squad or a non-text file is refused and never compiled', async (t) => {
  for (const file of ['.env', 'docs/house-style.md', '.aioson/squads/shop/skills/house-style.json']) {
    const s = squad(t, { attendant: { body: BODY, skills: ['house-style'] } }, {
      skills: [{ slug: 'house-style', file }], ...driverOf([{ executor: 'attendant' }])
    });
    writeFile(s.root, '.env', 'OPENAI_API_KEY=sk-SENTINEL\n');
    writeFile(s.root, 'docs/house-style.md', 'DOCS_SENTINEL\n');
    writeFile(s.root, '.aioson/squads/shop/skills/house-style.json', '{"JSON_SENTINEL":1}\n');
    const res = await compile(s);
    assert.equal(res.ok, false, file);
    assert.equal(res.written, false, file);
    assert.ok(res.issues.some((issue) => issue.includes(`skill "house-style" whose file ${file}`)), file);
    const analysis = analyzeSquadRuntime({ targetDir: s.root, slug: 'shop' });
    assert.doesNotMatch(JSON.stringify(analysis.bundle), /SENTINEL/, file);
  }
});

// ── 4. the bundle is written only in the squad's runtime folder ──

test('driver.bundle naming a project file, the manifest or a folder is refused; a .json in runtime/ is written', async (t) => {
  for (const bundle of ['package.json', '.aioson/squads/shop/squad.manifest.json', '.aioson/squads/shop/agents/attendant.json', 'src', '.', '.aioson/squads/shop/runtime']) {
    const s = squad(t, { attendant: { body: BODY } }, driverOf([{ executor: 'attendant' }], { bundle }));
    writeFile(s.root, 'package.json', '{"name":"my-app"}');
    fs.mkdirSync(path.join(s.root, 'src'), { recursive: true });
    fs.mkdirSync(path.join(s.squadDir, 'runtime'), { recursive: true });
    const manifestBefore = fs.readFileSync(path.join(s.squadDir, 'squad.manifest.json'), 'utf8');
    const res = await compile(s);
    assert.equal(res.ok, false, bundle);
    assert.equal(res.written, false, bundle);
    assert.ok(res.issues.some((issue) => issue.startsWith(`driver.bundle "${bundle}" is refused`)), bundle);
    assert.equal(fs.readFileSync(path.join(s.root, 'package.json'), 'utf8'), '{"name":"my-app"}');
    assert.equal(fs.readFileSync(path.join(s.squadDir, 'squad.manifest.json'), 'utf8'), manifestBefore);
  }
  const folder = squad(t, { attendant: { body: BODY } }, driverOf([{ executor: 'attendant' }], { bundle: '.aioson/squads/shop/runtime/app.json' }));
  fs.mkdirSync(path.join(folder.squadDir, 'runtime', 'app.json'), { recursive: true });
  const refused = await compile(folder);
  assert.ok(refused.issues.some((issue) => /names a folder, not a file/.test(issue)));

  const custom = squad(t, { attendant: { body: BODY } }, driverOf([{ executor: 'attendant' }], { bundle: '.aioson/squads/shop/runtime/app.json' }));
  const written = await compile(custom);
  assert.equal(written.written, true);
  assert.equal(written.bundle, '.aioson/squads/shop/runtime/app.json');
  assert.ok(fs.existsSync(path.join(custom.squadDir, 'runtime', 'app.json')));
});

// ── 8 + 9. the check names the real blocker; a padded id keeps its variables ──

test('--check on a current bundle with a finding reports the finding, never "out of date"', async (t) => {
  const s = squad(t, { attendant: { body: BODY } }, driverOf([{ executor: 'attendant' }]));
  await compile(s);
  const manifestFile = path.join(s.squadDir, 'squad.manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  manifest.driver.agents.push({ executor: 'ghost' });
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
  const res = await compile(s, { check: true });
  assert.equal(res.state, 'current');
  assert.equal(res.ok, false);
  assert.doesNotMatch(res.message, /out of date|run aioson squad:runtime to rewrite/);
  assert.match(res.message, /fix the findings above/);
});

test('per-agent variables are found under the trimmed runtime id', (t) => {
  const s = squad(t, { attendant: { body: `${BODY}Order {{order_id}}.\n` } }, driverOf([{ executor: 'attendant', id: 'billing ', variables: ['order_id'] }]));
  const res = analyzeSquadRuntime({ targetDir: s.root, slug: 'shop' });
  assert.equal(res.agents[0].id, 'billing');
  assert.deepEqual(res.issues, []);
});

// ── 5. the budget charges each attempt what it measured, else its estimate ──

function budgetFor(t, tasks, limits) {
  const root = tempRoot(t, 'aioson-budget-fix-');
  const dir = sessionDirectory(root, 'shop', 's1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify({ tasks: tasks.map((id) => ({ id, status: 'pending' })), revision: 0 }));
  const budget = createExecutionBudget(root, 'shop', 's1', { maxTokensPerSession: Infinity, maxTokensPerTask: Infinity, actionOnExceed: 'pause', ...limits });
  return { budget, dir };
}

const usage = (total) => ({ input_tokens: total, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, total_tokens: total, calls: 1, models: ['m'] });

test('one large measured task leaves the unmeasured ones charged at their estimates against the session limit', (t) => {
  const ids = Array.from({ length: 12 }, (_, i) => `t${i + 1}`);
  const { budget, dir } = budgetFor(t, ids, { maxTokensPerSession: 10000 });
  const input = { description: 'x' };
  const estimate = estimateAttemptTokens(input);
  assert.equal(budget.reserve('t1', input).ok, true);
  budget.record('t1', 'writer', usage(8000));
  let admitted = 0;
  for (const id of ids.slice(1)) {
    const result = budget.reserve(id, input);
    if (!result.ok) {
      assert.equal(result.budget_pause.used_estimate, 8000 + admitted * estimate);
      break;
    }
    admitted++;
  }
  assert.equal(admitted, Math.floor((10000 - 8000) / estimate));
  const state = readPlan(dir).budget_state;
  assert.ok(chargedTokens(state, 't1').session <= 10000);
});

test('a task that measured far less than its estimate frees the difference for the next one', (t) => {
  const { budget } = budgetFor(t, ['t1', 't2'], { maxTokensPerSession: 60000 });
  assert.equal(budget.reserve('t1', { documents: 'x'.repeat(200000) }).ok, true);
  budget.record('t1', 'summarizer', usage(3500));
  assert.equal(budget.reserve('t2', { documents: 'x'.repeat(40000) }).ok, true);
});

test('a failed attempt stays charged at its estimate when the retry is measured', (t) => {
  const { budget, dir } = budgetFor(t, ['t1'], {});
  const input = { description: 'x' };
  const estimate = estimateAttemptTokens(input);
  budget.reserve('t1', input);
  budget.reserve('t1', input);
  budget.record('t1', 'writer', usage(100));
  const state = readPlan(dir).budget_state;
  assert.deepEqual(chargedTokens(state, 't1'), { task: estimate + 100, session: estimate + 100 });
  assert.deepEqual(state.task_last_reserve, {});
});

test('accounting written before attempts were settled keeps charging the larger of estimate and measurement', () => {
  const legacy = { estimated_tokens: 900, attempts: 2, task_estimates: { a: 600, b: 300 }, task_measured: { a: 5000 }, measured_tokens: 5000 };
  assert.deepEqual(chargedTokens(legacy, 'a'), { task: 5000, session: 5300 });
  const fresh = { estimated_tokens: 600, attempts: 1, task_estimates: { a: 600 }, task_last_reserve: { a: 600 } };
  applyMeasurement(fresh, 'a', 'writer', usage(200));
  assert.deepEqual(chargedTokens(fresh, 'a'), { task: 200, session: 200 });
});

// ── 6. the driver example fills the markers where they live ──

/** Runs the rule's CORRECT example as an application would: its own code, a real bundle, a stubbed provider. */
async function runDriverExample(rule, root, values) {
  const code = rule.slice(rule.indexOf('// CORRECT'), rule.indexOf('// WRONG'));
  const calls = [];
  const sandbox = {
    fs: { readFileSync: (rel) => fs.readFileSync(path.join(root, rel), 'utf8') },
    config: { smallModel: 'small', defaultModel: 'default', largeModel: 'large' },
    llm: { call: async (request) => { calls.push(request); return { text: 'hi', usage: { input_tokens: 10, output_tokens: 2 } }; } },
    usage: { record() {} }
  };
  vm.runInNewContext(`${code}\nglobalThis.Service = GreetingService;`, sandbox);
  await new sandbox.Service().respond('Vocês abrem domingo?', values);
  return calls[0];
}

test('the driver rule\'s example, run against a compiled bundle, fills every marker of the prompt and its skills', async (t) => {
  const copies = ['template', '.'].map((base) => fs.readFileSync(path.join(ROOT, base, '.aioson', 'rules', 'squad-driver-pattern.md'), 'utf8'));
  assert.equal(copies[0], copies[1]);
  const docs = ['template', '.'].map((base) => fs.readFileSync(path.join(ROOT, base, '.aioson', 'docs', 'squad', 'runtime-agents.md'), 'utf8'));
  assert.equal(docs[0], docs[1]);

  const root = tempRoot(t, 'aioson-driver-example-');
  const base = '.aioson/squads/squad-greeting';
  writeFile(root, `${base}/agents/greeting.md`, '# Greeting\n\nYou greet customers of {{business_name}}. Open {{ opening_hours }}; feriados: {{horário}}.\nHand the chat to a human when asked.\n');
  writeFile(root, `${base}/skills/tone.md`, '# Tone\n\nSign as {{signature}}.\n');
  writeFile(root, `${base}/squad.manifest.json`, JSON.stringify({
    schemaVersion: '1.0.0', packageVersion: '1.0.0', slug: 'squad-greeting', name: 'Greeting', mode: 'content', mission: 'm', goal: 'g',
    executors: [{ slug: 'greeting', title: 'Greeting', type: 'agent', modelTier: 'fast', file: `${base}/agents/greeting.md`, skills: ['tone'] }],
    skills: [{ slug: 'tone', file: `${base}/skills/tone.md` }],
    driver: { variables: ['business_name', 'opening_hours', 'horário', 'signature'], agents: [{ executor: 'greeting', id: 'greeting', audience: 'customer' }] }
  }));
  const compiled = await runSquadRuntime({ args: [root], options: { squad: 'squad-greeting', json: true }, logger: quiet });
  assert.deepEqual(compiled.issues, []);

  const values = { business_name: 'Farmácia Sol', opening_hours: '8h-20h', 'horário': '9h-13h', signature: 'Equipe Sol' };
  const call = await runDriverExample(copies[0], root, values);
  assert.equal(call.model, 'small', 'the declared tier picks the model');
  assert.doesNotMatch(call.system, /\{\{/, 'no marker reaches the model as literal text');
  assert.match(call.system, /customers of Farmácia Sol\. Open 8h-20h; feriados: 9h-13h\./);
  assert.match(call.system, /Sign as Equipe Sol\./, 'the skill travels with the prompt');
  assert.equal(call.user, 'Vocês abrem domingo?');
  const { signature: _missing, ...incomplete } = values;
  await assert.rejects(runDriverExample(copies[0], root, incomplete), /no value for \{\{signature\}\}/);
});

// ── 7. the export leaves every piece of run state behind ──

function tarAvailable() {
  return spawnSync('tar', ['--version'], { stdio: 'pipe' }).status === 0;
}

test('the export leaves STATE.md, the inbox, the recovery note, the bus and the worktrees behind', { skip: !tarAvailable() }, async (t) => {
  const s = squad(t, { writer: { body: BODY } });
  for (const rel of ['STATE.md', 'inbox/evt-1.json', 'recovery-context.md', 'bus/s1.jsonl', 'worktrees/writer/file.txt', 'sessions/s1/plan.json', 'skills/style.md']) {
    writeFile(s.squadDir, rel, 'run state');
  }
  const res = await runSquadExport({ args: [s.root], options: { squad: 'shop' }, logger: quiet });
  assert.equal(res.ok, true);
  const listing = spawnSync('tar', ['-tzf', res.outputFile.split(path.sep).join('/')], { cwd: s.root, encoding: 'utf8' }).stdout;
  assert.match(listing, /shop\/squad\.manifest\.json/);
  assert.match(listing, /shop\/skills\/style\.md/);
  assert.doesNotMatch(listing, /STATE\.md|inbox|recovery-context|shop\/bus|worktrees|sessions/);
});

// ── 10. the tier lint reads names the way people write them ──

test('a mechanical step is found through punctuation, plurals and accents; a non-tier value is named as such', () => {
  const cases = [
    ['intake', 'Atendimento (triagem)', 'triage'],
    ['intent', 'Intent classifier: first contact', 'classification'],
    ['ticket-routers', 'Ticket Routers', 'routing'],
    ['extractors', 'Data Extractors', 'extraction'],
    ['transcricao', 'Transcrição de áudio', 'extraction'],
    ['classificacoes', 'Classificações de risco', 'classification'],
    ['roteirista', 'Roteirista de Vídeos', null],
    ['content-producer', 'Multi-format Content Producer', null],
    ['source-strategist', 'Transcript Source Strategist', null]
  ];
  for (const [slug, title, step] of cases) assert.equal(mechanicalStep({ slug, title }), step, title);
  const res = analyzeModelTiers({ manifest: { executors: [
    { slug: 'writer', type: 'agent', modelTier: 'none' },
    { slug: 'editor', type: 'agent' }
  ] } });
  assert.ok(res.warnings.some((w) => /"writer" calls a model but declares modelTier "none"/.test(w)));
  assert.ok(res.warnings.some((w) => /^1 LLM executor\(s\) declare no modelTier/.test(w)));
  assert.equal(res.metrics.tiers.unset, 2);
});

// ── 11. a gitignored working folder is one line, never a walk ──

test('a gitignored root plans/ is left out with one gitignore line, in the package and in the build inputs', async (t) => {
  const root = tempRoot(t, 'aioson-working-fix-');
  writeFile(root, 'system.json', JSON.stringify({ slug: 'p', name: 'P', version: '1.0.0' }));
  writeFile(root, 'package.json', JSON.stringify({ name: 'p', version: '1.0.0' }));
  writeFile(root, 'server.js', 'console.log(1);');
  writeFile(root, '.gitignore', 'plans/\n');
  for (let i = 0; i < 30; i++) writeFile(root, `plans/ref/f${i}.md`, 'x');
  const collected = await collectSystemFiles(root, { buildMode: false });
  assert.deepEqual(collected.excluded.filter((item) => item.path.startsWith('plans')), [{ path: 'plans', reason: 'gitignore' }]);
  const snapshot = await captureInputs(root, { outputDirs: new Set(), aiosonIncludes: [] });
  t.after(() => snapshot.dispose());
  assert.deepEqual(snapshot.excluded.filter((item) => item.path.startsWith('plans')), [{ path: 'plans', reason: 'gitignore' }]);
});
