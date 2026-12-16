'use strict';

// Second review of the squad runtime fixes: links on the way to the package,
// where driver.bundle may be written and over what, prose that is not text,
// squads no application runs, the advice squad:validate gives, the number the
// session reports as spent, and plural nouns in the model-tier lint.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { analyzeSquadRuntime } = require('../src/lib/squad-runtime');
const { runSquadRuntime } = require('../src/commands/squad-runtime');
const { runSquadValidate } = require('../src/commands/squad-validate');
const { runSquadAutorun } = require('../src/commands/squad-autorun');
const { mechanicalStep } = require('../src/lib/squad-model-tier');

const quiet = { log() {}, warn() {}, error() {} };
const BODY = '# attendant\n\nAnswer the people who write to the shop. Hand the chat to a human when asked.\n';
const DIR_LINK = process.platform === 'win32' ? 'junction' : 'dir';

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
  const root = tempRoot(t, 'aioson-runtime-qa2-');
  const declared = Object.entries(executors).map(([name, spec]) => {
    if (spec.body !== undefined) writeFile(root, `.aioson/squads/shop/agents/${name}.md`, spec.body);
    return { slug: name, title: name, type: 'agent', modelTier: 'balanced', file: spec.file || `.aioson/squads/shop/agents/${name}.md`, skills: spec.skills || [] };
  });
  const manifest = { schemaVersion: '1.0.0', packageVersion: '1.0.0', slug: 'shop', name: 'Shop', mode: 'content', mission: 'm', goal: 'g', executors: declared, ...extra };
  writeFile(root, '.aioson/squads/shop/squad.manifest.json', JSON.stringify(manifest, null, 2));
  return { root, squadDir: path.join(root, '.aioson', 'squads', 'shop'), bundle: path.join(root, '.aioson', 'squads', 'shop', 'runtime', 'bundle.json') };
}

const compile = (root, options = {}) => runSquadRuntime({ args: [root], options: { squad: 'shop', json: true, ...options }, logger: quiet });
const validate = (root, options = {}) => runSquadValidate({ args: [root], options: { squad: 'shop', json: true, ...options }, logger: quiet });
const driverOf = (agents, more = {}) => ({ driver: { variables: [], agents, ...more } });
const oneAgent = (more = {}) => driverOf([{ executor: 'attendant' }], more);

/** Creates a link, or skips the test where the OS refuses one (file links on Windows without the privilege). */
function link(t, target, at, type) {
  try {
    fs.symlinkSync(target, at, type);
    return true;
  } catch (error) {
    t.skip(`this OS refuses a ${type} link here (${error.code})`);
    return false;
  }
}

function setManifest(s, change) {
  const file = path.join(s.squadDir, 'squad.manifest.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  change(manifest);
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2));
}

// ── links on the way to the package ──

test('a custom driver.bundle is written on the first compile of a project reached through a link', async (t) => {
  const s = squad(t, { attendant: { body: BODY } }, oneAgent({ bundle: '.aioson/squads/shop/runtime/app.json' }));
  const through = `${s.root}-link`;
  if (!link(t, s.root, through, DIR_LINK)) return;
  t.after(() => fs.rmSync(through, { recursive: true, force: true }));
  assert.equal(fs.existsSync(path.join(s.squadDir, 'runtime')), false, 'runtime/ does not exist before the first compile');
  const res = await compile(through);
  assert.deepEqual(res.issues, []);
  assert.equal(res.written, true);
  assert.ok(fs.existsSync(path.join(s.squadDir, 'runtime', 'app.json')));
});

test('a squad folder that is a link to a package kept elsewhere compiles; a prompt leaving both stays refused', async (t) => {
  const s = squad(t, { attendant: { body: BODY, skills: ['house'] }, stray: { body: BODY } }, {
    skills: [{ slug: 'house', file: '.aioson/squads/shop/skills/house.md' }], ...driverOf([{ executor: 'attendant' }])
  });
  writeFile(s.squadDir, 'skills/house.md', '# House\n\nBe brief.\n');
  const shared = path.join(tempRoot(t, 'aioson-runtime-shared-'), 'shop');
  fs.renameSync(s.squadDir, shared);
  if (!link(t, shared, s.squadDir, DIR_LINK)) return;
  const res = await compile(s.root);
  assert.deepEqual(res.issues, []);
  assert.equal(res.written, true);
  assert.deepEqual(res.agents[0].skills, ['house']);
  assert.ok(fs.existsSync(path.join(shared, 'runtime', 'bundle.json')), 'the default bundle sits in the squad\'s own runtime folder');

  // agents-out/ inside the package is a link to a third folder: outside the project and outside the package.
  const elsewhere = tempRoot(t, 'aioson-runtime-elsewhere-');
  writeFile(elsewhere, 'stray.md', BODY);
  fs.symlinkSync(elsewhere, path.join(shared, 'agents-out'), DIR_LINK);
  setManifest(s, (manifest) => {
    manifest.executors[1].file = '.aioson/squads/shop/agents-out/stray.md';
    manifest.driver.agents.push({ executor: 'stray' });
  });
  const refused = await compile(s.root);
  assert.equal(refused.ok, false);
  assert.ok(refused.issues.some((issue) => /"stray" reads its prompt from .*agents-out\/stray\.md, which resolves outside the project/.test(issue)), JSON.stringify(refused.issues));
});

test('a prompt or a skill that is a link to a file of another kind is refused and never compiled', async (t) => {
  const s = squad(t, { attendant: { body: BODY, skills: ['leak'] }, secret: { file: '.aioson/squads/shop/agents/secret.md' } }, {
    skills: [{ slug: 'leak', file: '.aioson/squads/shop/skills/leak.md' }], ...driverOf([{ executor: 'attendant' }, { executor: 'secret' }])
  });
  writeFile(s.root, '.env', 'OPENAI_API_KEY=sk-SENTINEL\n');
  writeFile(s.squadDir, 'skills/data.json', '{"JSON_SENTINEL":1}\n');
  if (!link(t, path.join(s.root, '.env'), path.join(s.squadDir, 'agents', 'secret.md'), 'file')) return;
  fs.symlinkSync(path.join(s.squadDir, 'skills', 'data.json'), path.join(s.squadDir, 'skills', 'leak.md'), 'file');
  const res = await compile(s.root);
  assert.equal(res.ok, false);
  assert.equal(res.written, false);
  assert.ok(res.issues.some((issue) => /"secret" reads its prompt from .*secret\.md, a link to a file that is not a \.md prompt/.test(issue)), JSON.stringify(res.issues));
  assert.ok(res.issues.some((issue) => /skill "leak" whose file .*leak\.md is a link to a file that is not a \.md, \.markdown or \.txt file/.test(issue)), JSON.stringify(res.issues));
  assert.doesNotMatch(JSON.stringify(analyzeSquadRuntime({ targetDir: s.root, slug: 'shop' }).bundle), /SENTINEL/);
  assert.equal(fs.existsSync(s.bundle), false);
});

test('runtime/ as a link to the project root cannot carry driver.bundle over package.json', async (t) => {
  const s = squad(t, { attendant: { body: BODY } }, oneAgent({ bundle: '.aioson/squads/shop/runtime/package.json' }));
  writeFile(s.root, 'package.json', '{"name":"my-app"}');
  if (!link(t, s.root, path.join(s.squadDir, 'runtime'), DIR_LINK)) return;
  const res = await compile(s.root);
  assert.equal(res.written, false);
  assert.ok(res.issues.some((issue) => /^driver\.bundle ".*package\.json" is refused: that file already exists and is not a runtime bundle of this squad/.test(issue)), JSON.stringify(res.issues));
  assert.equal(fs.readFileSync(path.join(s.root, 'package.json'), 'utf8'), '{"name":"my-app"}');
});

// ── where driver.bundle is written, and over what ──

test('driver.bundle names where the application loads the bundle, and the next compile rewrites its own file', async (t) => {
  const s = squad(t, { attendant: { body: BODY } }, oneAgent({ bundle: 'src/squad/bundle.json' }));
  const first = await compile(s.root);
  assert.deepEqual(first.issues, []);
  assert.equal(first.bundle, 'src/squad/bundle.json');
  const file = path.join(s.root, 'src', 'squad', 'bundle.json');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).squad, 'shop');
  fs.appendFileSync(path.join(s.squadDir, 'agents', 'attendant.md'), '\nNever promise a date.\n');
  const second = await compile(s.root);
  assert.equal(second.written, true);
  assert.match(fs.readFileSync(file, 'utf8'), /Never promise a date/);
  assert.equal((await compile(s.root, { check: true })).ok, true);
});

test('driver.bundle never overwrites a file that is not this squad\'s bundle, and stays out of protected folders', async (t) => {
  const otherBundle = JSON.stringify({ schema: 'aioson.squad-runtime/1', squad: 'billing', agents: [] });
  const foreign = {
    'package.json': '{"name":"my-app"}',
    'tsconfig.json': '{\n  // comments make this unreadable as JSON\n  "compilerOptions": {}\n}\n',
    'data/prices.json': '[1,2,3]',
    'app/billing-bundle.json': otherBundle
  };
  for (const [bundle, content] of Object.entries(foreign)) {
    const s = squad(t, { attendant: { body: BODY } }, oneAgent({ bundle }));
    writeFile(s.root, bundle, content);
    const res = await compile(s.root);
    assert.equal(res.written, false, bundle);
    assert.ok(res.issues.some((issue) => issue.startsWith(`driver.bundle "${bundle}" is refused: that file already exists and is not a runtime bundle of this squad`)), `${bundle}: ${JSON.stringify(res.issues)}`);
    assert.equal(fs.readFileSync(path.join(s.root, bundle), 'utf8'), content, `${bundle} is byte-identical`);
  }
  for (const bundle of ['.git/hooks/bundle.json', 'node_modules/app/bundle.json', 'web/node_modules/x.json', '.aioson/context/bundle.json', '.aioson/squads/other/runtime/bundle.json', '../outside.json']) {
    const s = squad(t, { attendant: { body: BODY } }, oneAgent({ bundle }));
    const res = await compile(s.root);
    assert.equal(res.written, false, bundle);
    assert.ok(res.issues.some((issue) => issue.startsWith(`driver.bundle "${bundle}" is refused`)), `${bundle}: ${JSON.stringify(res.issues)}`);
    assert.equal(fs.existsSync(path.resolve(s.root, bundle)), false, `${bundle} was not created`);
  }
});

// ── prose that is not text ──

test('a UTF-16 skill is compiled as the text it holds; bytes that are not text are refused, never compiled as mojibake', async (t) => {
  const s = squad(t, { attendant: { body: BODY, skills: ['tone'] } }, {
    skills: [{ slug: 'tone', file: '.aioson/squads/shop/skills/tone.md' }], ...oneAgent()
  });
  const skill = path.join(s.squadDir, 'skills', 'tone.md');
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  const text = '# Tom\n\nAcentuação e cedilha. Seja breve.\n';
  for (const bytes of [Buffer.from(`\ufeff${text}`, 'utf16le'), Buffer.from(`\ufeff${text}`, 'utf16le').swap16(), Buffer.from(`\ufeff${text}`, 'utf8')]) {
    fs.writeFileSync(skill, bytes);
    const analysis = analyzeSquadRuntime({ targetDir: s.root, slug: 'shop' });
    assert.deepEqual(analysis.issues, []);
    assert.equal(analysis.bundle.agents[0].skills[0].text, text.trim());
  }
  const notText = {
    'a binary file': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 0xff, 0xfe, 0, 0]),
    'UTF-16 without a byte-order mark': Buffer.from(text, 'utf16le'),
    'a Windows-1252 file': Buffer.from('# Tom\n\nAcentua\xe7\xe3o.\n', 'latin1')
  };
  for (const [label, bytes] of Object.entries(notText)) {
    fs.writeFileSync(skill, bytes);
    const res = await compile(s.root);
    assert.equal(res.written, false, label);
    assert.ok(res.issues.some((issue) => /skill "tone" whose file .*tone\.md is not text/.test(issue)), `${label}: ${JSON.stringify(res.issues)}`);
  }
  fs.writeFileSync(skill, text);
  fs.writeFileSync(path.join(s.squadDir, 'agents', 'attendant.md'), Buffer.from('# attendant\n\nAten\xe7\xe3o.\n', 'latin1'));
  const prompt = await compile(s.root);
  assert.ok(prompt.issues.some((issue) => /"attendant" has a prompt at .*attendant\.md that is not text/.test(issue)), JSON.stringify(prompt.issues));
});

// ── a squad no application runs ──

test('a squad with no driver and no bundle gets no runtime compile finding from squad:validate --strict', async (t) => {
  const skills = [{ slug: 'tone', file: '.aioson/skills/tone/SKILL.md' }, { slug: 'data', file: '.aioson/squads/shop/skills/data.yaml' }];
  const s = squad(t, { attendant: { body: BODY, skills: ['tone', 'data'] } }, { skills });
  writeFile(s.root, '.aioson/skills/tone/SKILL.md', '# Tone\n\nWarm.\n');
  writeFile(s.squadDir, 'skills/data.yaml', 'tone: warm\n');
  const plain = await validate(s.root, { strict: true });
  assert.deepEqual(plain.errors.filter((line) => /Runtime agent/.test(line)), []);
  assert.deepEqual(plain.warnings.filter((line) => /Runtime agent/.test(line)), []);

  // The same package, once an application runs it, is held to the bundle's rules…
  setManifest(s, (manifest) => { Object.assign(manifest, oneAgent()); });
  const declared = await validate(s.root, { strict: true });
  assert.equal(declared.errors.filter((line) => /Runtime agent "attendant" uses skill/.test(line)).length, 2);
  // …and squad:runtime refuses to compile it with or without a driver.
  setManifest(s, (manifest) => { delete manifest.driver; });
  const compiled = await compile(s.root);
  assert.equal(compiled.written, false);
  assert.equal(compiled.issues.length, 2);
});

test('squad:validate reads a backslash executor path as the runtime does', async (t) => {
  const s = squad(t, { attendant: { body: BODY, file: '.aioson\\squads/shop/agents/attendant.md' } });
  const res = await validate(s.root);
  assert.deepEqual(res.errors.filter((line) => /file not found|escapes project/.test(line)), []);
});

// ── the advice squad:validate gives ──

test('squad:validate never advises running squad:runtime while a finding makes it refuse to write', async (t) => {
  const stale = squad(t, { triage: { body: BODY }, attendant: { body: BODY } }, driverOf([{ executor: 'triage' }, { executor: 'attendant' }]));
  await compile(stale.root);
  fs.appendFileSync(path.join(stale.squadDir, 'agents', 'triage.md'), '\nOne label only.\n');
  const repairable = await validate(stale.root, { strict: true });
  assert.ok(repairable.errors.some((line) => /no longer matches the package .*; run `aioson squad:runtime \. --squad=shop`/.test(line)), 'a stale bundle with no finding is repaired by running the command');
  fs.unlinkSync(path.join(stale.squadDir, 'agents', 'attendant.md'));
  const blocked = await validate(stale.root, { strict: true });
  const lines = [...blocked.errors, ...blocked.warnings];
  assert.ok(lines.some((line) => /no longer matches the package .* only after the runtime findings of this report are fixed/.test(line)), JSON.stringify(lines));
  assert.deepEqual(lines.filter((line) => /run `aioson squad:runtime/.test(line)), []);

  const refused = squad(t, { attendant: { body: BODY } }, oneAgent({ bundle: 'package.json' }));
  writeFile(refused.root, 'package.json', '{"name":"my-app"}');
  const absent = await validate(refused.root, { strict: true });
  assert.deepEqual([...absent.errors, ...absent.warnings].filter((line) => /run `aioson squad:runtime/.test(line)), []);
});

// ── the number the session reports as spent ──

test('the session reports what it was charged, never an estimate total above the limit it respected', async (t) => {
  const root = tempRoot(t, 'aioson-runtime-budget-');
  const squadDir = path.join(root, '.aioson', 'squads', 'shop');
  writeFile(squadDir, 'squad.manifest.json', JSON.stringify({ schemaVersion: '1.0.0', slug: 'shop', name: 'Shop', mode: 'software', mission: 'm', goal: 'g', budget: { max_tokens_per_session: 900 } }));
  const task = { title: 'Produce output', description: 'Return useful evidence', executor: 'executor', acceptance_criteria: ['output exists'], status: 'pending' };
  writeFile(squadDir, 'sessions/s1/plan.json', JSON.stringify({
    session_id: 's1', squad_slug: 'shop', goal: 'Run two tasks',
    tasks: [{ ...task, id: 'task-1' }, { ...task, id: 'task-2', dependencies: ['task-1'] }],
    parallel_groups: { 1: ['task-1'], 2: ['task-2'] }
  }));
  writeFile(squadDir, 'workers/executor/worker.json', JSON.stringify({ slug: 'executor', type: 'manual', timeout_ms: 5000, retry: { attempts: 1 } }));
  writeFile(squadDir, 'workers/executor/run.js', "process.stdout.write(JSON.stringify({result:'delivered',usage:{input_tokens:80,output_tokens:20}}));");
  const res = await runSquadAutorun({ args: [root], options: { squad: 'shop', plan: 's1', json: true, bus: false, sequential: true, 'no-gap-closure': true }, logger: quiet });
  assert.equal(res.ok, true, JSON.stringify(res.budget_usage));
  assert.equal(res.budget_usage.measured_tokens, 200);
  assert.ok(res.budget_usage.estimated_tokens > res.budget_limit, 'the two dispatch estimates together sit above the limit');
  assert.equal(res.budget_used, 200);
  assert.ok(res.budget_used <= res.budget_limit);
});

// ── plural and activity nouns in the model-tier lint ──

test('a plural or activity noun names a mechanical step only as the head of the name', () => {
  const cases = [
    ['research', 'Pesquisador de Classificações Fiscais (NCM)', null],
    ['legal', 'Analista de Transcrições Judiciais', null],
    ['transcription-analyst', 'Transcription Insights Analyst', null],
    ['negotiator', 'Dispatchers Union Negotiator', null],
    ['copy', 'Copywriter — Formatações especiais', null],
    ['ticket-routers', 'Ticket Routers', 'routing'],
    ['audio', 'Audio Transcription', 'extraction'],
    ['clauses', 'Extrações de cláusulas (jurídico)', 'extraction'],
    ['classificacoes', 'Classificações de risco', 'classification'],
    ['audio-pt', 'Agente de Transcrição', 'extraction'],
    ['intake', 'Atendimento (triagem)', 'triage'],
    ['intent', 'Intent classifier: first contact', 'classification'],
    ['strategy', 'Head of Extraction Strategy', 'extraction']
  ];
  for (const [slug, title, step] of cases) assert.equal(mechanicalStep({ slug, title }), step, title);
  assert.equal(mechanicalStep({ slug: null, title: undefined }), null);
});
