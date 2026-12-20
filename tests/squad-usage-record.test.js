'use strict';

// What a squad's prompts spend in production, and whether an application runs
// them at all. A real project ran ten squads from its own source with no
// `driver` in any manifest, and every runtime check stayed silent; its ledger
// kept only `input_tokens` and showed 14 tokens for calls that sent 35,000.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { findSquadReaders, readersOfSquad } = require('../src/lib/squad-driver-scan');
const { analyzeSquadRuntime } = require('../src/lib/squad-runtime');
const { analyzeUsageRecord, parseWeights, DEFAULT_WEIGHTS } = require('../src/lib/squad-usage-record');
const { runSquadUsage } = require('../src/commands/squad-usage');
const { runSquadRuntime } = require('../src/commands/squad-runtime');
const { runSquadValidate } = require('../src/commands/squad-validate');
const { runSquadExport } = require('../src/commands/squad-export');
const { ensureProjectGitignorePolicy } = require('../src/installer');

const ROOT = path.resolve(__dirname, '..');
const quiet = { log() {}, error() {} };
// ~2,000 tokens: above the cache floor, so cache advice applies.
const LONG_PROMPT = `# Agent\n\n## Mission\n${'Answer inside what the shop offers and hand the chat to a human when asked. '.repeat(105)}\n`;

function write(root, rel, text) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

function project(t, { squads = { shop: {} }, files = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-usage-record-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [slug, extra] of Object.entries(squads)) {
    const base = `.aioson/squads/${slug}`;
    const executors = [['triage', 'fast'], ['billing', 'powerful']].map(([name, modelTier]) => {
      write(root, `${base}/agents/${name}.md`, LONG_PROMPT);
      return { slug: name, title: name, role: name, type: 'agent', modelTier, file: `${base}/agents/${name}.md`, skills: [] };
    });
    write(root, `${base}/squad.manifest.json`, JSON.stringify({
      schemaVersion: '1.0.0', packageVersion: '1.0.0', slug, name: slug, mode: 'content', mission: 'm', goal: 'g', executors, ...extra
    }, null, 2));
  }
  for (const [rel, text] of Object.entries(files)) write(root, rel, text);
  return root;
}

const call = (agent, usage, extra = {}) => JSON.stringify({ agent, run: 'r1', at: '2026-01-31T12:00:00Z', model: 'model-a', usage, ...extra });
const tokens = (input, output, read = 0, write_ = 0) => ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: write_ });
const RECORD = '.aioson/squads/shop/runtime/usage.jsonl';

// ── an application that reads the squads without a driver ──

test('source that loads the squads folder is found in any spelling; dependencies, tests and docs are not the application', (t) => {
  const root = project(t, {
    files: {
      'server/paths.ts': "export const dir = join(app, '.aioson', 'squads');\n",
      'app/loader.py': 'PATH = ".aioson/squads/shop/squad.manifest.json"\n',
      'web/win.js': 'const p = ".aioson\\\\squads";\n',
      'server/other.ts': "const unrelated = 'squads';\n",
      'node_modules/dep/index.js': "require('.aioson/squads')\n",
      'tests/app.test.ts': "'.aioson/squads'\n",
      'server/app.spec.ts': "'.aioson/squads'\n",
      'docs/example.js': "'.aioson/squads'\n",
      'README.md': '.aioson/squads\n'
    }
  });
  const readers = findSquadReaders(root);
  assert.deepEqual(readers.map((reader) => reader.file).sort(), ['app/loader.py', 'server/paths.ts', 'web/win.js']);
  assert.deepEqual(readers.find((reader) => reader.file === 'app/loader.py').slugs, ['shop']);
});

test('a file that names one squad speaks for that squad only; a loader of the folder speaks for all', (t) => {
  const named = project(t, { squads: { shop: {}, 'shop-vip': {} }, files: { 'src/a.js': "read('.aioson/squads/shop-vip/agents/x.md')\n" } });
  assert.deepEqual(readersOfSquad(named, 'shop-vip'), ['src/a.js']);
  assert.deepEqual(readersOfSquad(named, 'shop'), []);
  const loader = project(t, { squads: { shop: {}, 'shop-vip': {} }, files: { 'src/a.js': "glob('.aioson/squads/*/squad.manifest.json')\n" } });
  assert.deepEqual(readersOfSquad(loader, 'shop'), ['src/a.js']);
});

test('validate warns about the undeclared driver, stays silent once it is declared, and never blocks on it', async (t) => {
  const files = { 'src/run.js': "load('.aioson/squads')\n" };
  const bare = project(t, { files });
  const before = await runSquadValidate({ args: [bare], options: { squad: 'shop', json: true }, logger: quiet });
  assert.ok(before.warnings.some((w) => /Application source reads the squads folder \(src\/run\.js\).*declares no driver/.test(w)));
  assert.equal(before.cost.runtime.applicationReaders, 1);
  const strict = await runSquadValidate({ args: [bare], options: { squad: 'shop', json: true, strict: true }, logger: quiet });
  assert.ok(!strict.errors.some((e) => /declares no driver/.test(e)));

  const declared = project(t, { squads: { shop: { driver: { agents: [{ executor: 'triage' }] } } }, files });
  assert.ok(!analyzeSquadRuntime({ targetDir: declared, slug: 'shop' }).warnings.some((w) => /declares no driver/.test(w)));
  const unread = project(t);
  assert.ok(!analyzeSquadRuntime({ targetDir: unread, slug: 'shop' }).warnings.some((w) => /declares no driver/.test(w)));
});

// ── the record ──

test('the record is summed per agent with cache counts, and the cost share follows the weights', (t) => {
  const root = project(t, { files: { [RECORD]: [call('triage', tokens(100, 20, 1900)), call('triage', tokens(100, 20, 1900)), call('billing', tokens(2000, 1000))].join('\n') } });
  const report = analyzeUsageRecord({ targetDir: root, slug: 'shop' });
  assert.equal(report.calls, 3);
  assert.equal(report.file, RECORD);
  const [first, second] = report.agents;
  assert.equal(first.agent, 'billing', 'the agent that costs the most comes first');
  assert.equal(first.output_cost_share, 71);
  assert.deepEqual([second.agent, second.modelTier, second.input_per_call, second.output_per_call, second.cache_read_share], ['triage', 'fast', 2000, 20, 95]);
  const flat = analyzeUsageRecord({ targetDir: root, slug: 'shop', weights: { ...DEFAULT_WEIGHTS, output: 1 } });
  assert.equal(flat.agents.find((agent) => agent.agent === 'billing').output_cost_share, 33);
});

test('both provider shapes, a JSON array and the executor slug of a renamed agent are read; broken lines are counted', (t) => {
  const driver = { agents: [{ executor: 'billing', id: 'cobranca' }, { executor: 'triage' }] };
  const root = project(t, { squads: { shop: { driver } }, files: {
    [RECORD]: ['\uFEFF' + JSON.stringify({ agent: 'cobranca', prompt_tokens: 3000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 1000 } }), '{broken', '[]', '{"agent":"triage"}', ''].join('\r\n'),
    'export.json': JSON.stringify([{ executor: 'billing', usage: tokens(2500, 10) }])
  } });
  const report = analyzeUsageRecord({ targetDir: root, slug: 'shop' });
  assert.deepEqual([report.calls, report.invalidLines], [1, 3]);
  assert.deepEqual([report.agents[0].input_tokens, report.agents[0].cache_read_tokens, report.agents[0].known], [2000, 1000, true]);
  assert.ok(report.warnings.some((w) => /3 line\(s\).*left out/.test(w)));
  const array = analyzeUsageRecord({ targetDir: root, slug: 'shop', from: 'export.json', cwd: root });
  assert.deepEqual([array.calls, array.agents[0].known, array.agents[0].modelTier], [1, true, 'powerful']);
});

test('a record that keeps only the uncached input is called out, and gets no cache advice on top', (t) => {
  const root = project(t, { files: { [RECORD]: Array.from({ length: 7 }, () => call('billing', tokens(2, 1800))).join('\n') } });
  const report = analyzeUsageRecord({ targetDir: root, slug: 'shop' });
  assert.equal(report.agents[0].undercounted, true);
  assert.equal(report.agents[0].prompt_share, null);
  assert.equal(report.warnings.length, 1);
  assert.match(report.warnings[0], /"billing": the record shows ~2 input tokens per call for a prompt of ~\d+.*cache_read_input_tokens/);
});

test('cache advice: a net loss, no read at all, and silence when the cache pays', (t) => {
  const of = (usage, n = 5) => {
    const root = project(t, { files: { [RECORD]: Array.from({ length: n }, () => call('billing', usage)).join('\n') } });
    return analyzeUsageRecord({ targetDir: root, slug: 'shop' }).warnings;
  };
  assert.match(of(tokens(10, 100, 500, 4000))[0], /costs more than it saves/);
  assert.match(of(tokens(3000, 100))[0], /no token read from a cache/);
  assert.deepEqual(of(tokens(100, 100, 2500, 600)), [], 'a write larger than zero that reads pay back is fine');
  assert.deepEqual(of(tokens(3000, 100), 4), [], 'four calls prove nothing');
});

test('declared tiers that reach one model are reported; a run that used two models is not', (t) => {
  const lines = (models) => [call('triage', tokens(2500, 10), { model: models[0] }), call('billing', tokens(2500, 10), { model: models[1] })].join('\n');
  const one = project(t, { files: { [RECORD]: lines(['model-a', 'model-a']) } });
  assert.ok(analyzeUsageRecord({ targetDir: one, slug: 'shop' }).warnings.some((w) => /fast, powerful tiers answered on one model/.test(w)));
  const two = project(t, { files: { [RECORD]: lines(['model-a', 'model-b']) } });
  assert.deepEqual(analyzeUsageRecord({ targetDir: two, slug: 'shop' }).warnings, []);
});

test('a call charged to no agent is reported, and --since drops what is older or undated', (t) => {
  const root = project(t, { files: { [RECORD]: [
    call('ghost', tokens(2500, 10)), call('triage', tokens(2500, 10), { at: '2026-03-01' }), call('triage', tokens(2500, 10), { at: undefined })
  ].join('\n') } });
  assert.ok(analyzeUsageRecord({ targetDir: root, slug: 'shop' }).warnings.some((w) => /1 of 3 recorded call\(s\) name no runtime agent.*"ghost"/.test(w)));
  assert.equal(analyzeUsageRecord({ targetDir: root, slug: 'shop', since: Date.parse('2026-02-01') }).calls, 1);
});

// ── wiring ──

test('validate asks for the record once an application loads the bundle, then reads it', async (t) => {
  const root = project(t, { squads: { shop: { driver: { usage: 'var/squad-usage.jsonl' } } } });
  const validate = () => runSquadValidate({ args: [root], options: { squad: 'shop', json: true }, logger: quiet });
  assert.ok(!(await validate()).warnings.some((w) => /no usage record/.test(w)), 'no bundle yet: nothing runs');
  await runSquadRuntime({ args: [root], options: { squad: 'shop', json: true }, logger: quiet });
  assert.ok((await validate()).warnings.some((w) => /no usage record exists at var\/squad-usage\.jsonl/.test(w)));
  write(root, 'var/squad-usage.jsonl', call('billing', tokens(2, 1800)));
  const after = await validate();
  assert.deepEqual(after.cost.record, { found: true, calls: 1, outputCostShare: 100, cacheReadShare: 0 });
  assert.ok(after.warnings.some((w) => /~2 input tokens per call/.test(w)));
});

test('driver.usage outside the project is a provable finding, and the bundle keeps its bytes when it is not declared', async (t) => {
  const outside = project(t, { squads: { shop: { driver: { usage: '../elsewhere.jsonl' } } } });
  const strict = await runSquadValidate({ args: [outside], options: { squad: 'shop', json: true, strict: true }, logger: quiet });
  assert.ok(strict.errors.some((e) => /driver\.usage "\.\.\/elsewhere\.jsonl" resolves outside the project/.test(e)));
  const plain = project(t, { squads: { shop: { driver: {} } } });
  assert.ok(!('usage' in analyzeSquadRuntime({ targetDir: plain, slug: 'shop' }).bundle));
});

test('the command: a missing record is an answer, a missing --from or a bad flag is a failure, and nothing is written', async (t) => {
  const root = project(t);
  const run = (options) => runSquadUsage({ args: [root], options: { squad: 'shop', json: true, ...options }, logger: quiet });
  const absent = await run({});
  assert.deepEqual([absent.ok, absent.found, absent.exitCode], [true, false, 0]);
  assert.equal((await run({ from: path.join(root, 'nope.jsonl') })).error, 'record_not_found');
  assert.equal((await run({ since: 'yesterday' })).error, 'invalid_since');
  assert.equal((await run({ weights: 'output=cheap' })).error, 'invalid_weights');
  assert.equal((await run({ from: true })).error, 'invalid_from');
  assert.equal((await run({ squad: 'missing' })).error, 'manifest_not_found');
  assert.deepEqual(parseWeights('output=4').weights, { ...DEFAULT_WEIGHTS, output: 4 });
  assert.ok(!fs.existsSync(path.join(root, '.aioson', 'squads', 'shop', 'runtime')));
});

test('the CLI dispatches squad:usage with clean JSON', (t) => {
  const root = project(t, { files: { [RECORD]: call('billing', tokens(2500, 10)) } });
  const result = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'aioson.js'), 'squad:usage', root, '--squad=shop', '--json'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).calls, 1);
});

test('the record stays in the project: out of the export, the publish and git', async (t) => {
  const root = project(t, { files: { [RECORD]: call('billing', tokens(2500, 10)), '.aioson/squads/shop/runtime/bundle.json': '{}' } });
  const exported = await runSquadExport({ args: [root], options: { squad: 'shop' }, logger: quiet });
  assert.equal(exported.ok, true);
  const listed = spawnSync('tar', ['-tzf', exported.outputFile.split(path.sep).join('/')], { cwd: root, encoding: 'utf8' }).stdout;
  assert.match(listed, /runtime\/bundle\.json/);
  assert.doesNotMatch(listed, /usage\.jsonl/);

  // The package's hash is the same with and without the record: nothing of it is sent.
  write(root, '.aioson/squads/shop/squad.md', '# Shop\n');
  const home = path.join(root, 'home');
  write(home, '.aioson/config.json', JSON.stringify({ aiosonToken: 'test-token' }));
  const publishHash = () => {
    const run = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'aioson.js'), 'squad:publish', root, '--slug=shop', '--dry-run', '--force', '--json'],
      { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, AIOSON_BASE_URL: '' } });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return JSON.parse(run.stdout).hash;
  };
  const withRecord = publishHash();
  fs.rmSync(path.join(root, RECORD));
  assert.equal(publishHash(), withRecord);
  write(root, '.aioson/squads/shop/runtime/bundle.json', '{"changed":true}');
  assert.notEqual(publishHash(), withRecord, 'the hash does see the runtime folder');

  spawnSync('git', ['init', '-q'], { cwd: root });
  await ensureProjectGitignorePolicy(root);
  const ignored = (rel) => spawnSync('git', ['check-ignore', '-q', rel], { cwd: root }).status === 0;
  assert.deepEqual([ignored(RECORD), ignored('.aioson/squads/shop/runtime/bundle.json')], [true, false]);
});

test('the agent surfaces that revise a squad run the command, and the example line of the doc is read', (t) => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, 'template', '.aioson', rel), 'utf8');
  for (const rel of ['tasks/squad-refresh.md', 'tasks/squad-analyze.md', 'docs/squad/runtime-agents.md', 'rules/squad-driver-pattern.md']) {
    assert.match(read(rel), /aioson squad:usage \. --squad=<slug>/, rel);
  }
  const example = /```json\n(\{"agent".*\})\n```/.exec(read('docs/squad/runtime-agents.md').replace(/\r\n/g, '\n'))[1];
  const root = project(t, { files: { [RECORD]: example } });
  const report = analyzeUsageRecord({ targetDir: root, slug: 'shop' });
  assert.deepEqual([report.calls, report.agents[0].agent, report.agents[0].known, report.agents[0].median_ms], [1, 'billing', true, 1840]);
});
