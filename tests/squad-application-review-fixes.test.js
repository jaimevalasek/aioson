'use strict';

// Defects an independent review reproduced in the usage record, the behaviour
// eval and the runtime contract, before they were published.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { adviceFor, analyzeBehavior, readReport } = require('../src/squad/behavior-report');
const { callModel, readCodex } = require('../src/squad/behavior-hosts');
const { checkReply, loadCases } = require('../src/squad/behavior-cases');
const { findSquadReaders, readersOfSquad } = require('../src/lib/squad-driver-scan');
const { analyzeSquadRuntime } = require('../src/lib/squad-runtime');
const { analyzeUsageRecord } = require('../src/lib/squad-usage-record');
const { extractWorkerUsage } = require('../src/lib/squad-usage');
const { runSquadBehavior } = require('../src/commands/squad-behavior');
const { runSquadEval } = require('../src/commands/squad-eval');
const { runSquadExport } = require('../src/commands/squad-export');
const { runSquadValidate } = require('../src/commands/squad-validate');

const quiet = { log() {}, error() {} };
const BASE = '.aioson/squads/shop';
const CASES = { runs: 1, cases: [{ id: 'person', agent: 'billing', input: 'oi', expect: { contains: ['atendente'] } }] };
const TIER = { haiku: 'fast', sonnet: 'balanced', opus: 'powerful' };

function write(root, rel, value) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

function temp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function squad(t, { tier = 'powerful', agent = {}, driver = {}, cases = CASES } = {}) {
  const root = temp(t, 'aioson-app-review-');
  write(root, `${BASE}/agents/billing.md`, 'You are the billing desk. Hand the chat to a human when asked.');
  const manifest = {
    schemaVersion: '1.0.0', packageVersion: '1.0.0', slug: 'shop', name: 'Shop', mode: 'content', mission: 'm', goal: 'g',
    executors: [{ slug: 'billing', title: 'Billing', role: 'b', type: 'agent', modelTier: tier, file: `${BASE}/agents/billing.md`, skills: [] }],
    driver: { ...driver, agents: [{ executor: 'billing', ...agent }] }
  };
  write(root, `${BASE}/squad.manifest.json`, manifest);
  if (cases) write(root, `${BASE}/evals/behavior-cases.json`, cases);
  return { root, manifest };
}

/** Runs the cases with a model that passes only on the given tiers. */
async function behave(project, passing, options = {}) {
  const requests = [];
  const call = async (request) => {
    requests.push(request);
    return { ok: true, text: passing.includes(TIER[request.model] || request.model) ? 'um atendente' : 'não', usage: null, costUsd: null, model: request.model, ms: 1 };
  };
  const result = await runSquadBehavior({ projectDir: project.root, slug: 'shop', manifest: project.manifest, logger: quiet, call, options: { host: 'claude', json: true, ...options } });
  return { result, requests };
}

const validate = (project) => runSquadValidate({ args: [project.root], options: { squad: 'shop', json: true }, logger: quiet });

/** A stand-in for a host CLI on PATH, on any system. */
function fakeHost(t, name, source) {
  const dir = temp(t, 'aioson-fake-cli-');
  const windows = process.platform === 'win32';
  const script = write(dir, windows ? 'host.js' : name, `#!/usr/bin/env node\n${source}`);
  if (windows) write(dir, `${name}.cmd`, '@echo off\r\nnode "%~dp0\\host.js" %*\r\n');
  else fs.chmodSync(script, 0o755);
  return { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, CODEX_HOME: path.join(dir, 'codex-home'), XDG_CONFIG_HOME: path.join(dir, 'config') };
}

// ── advice never speaks about a tier nobody ran ──

test('advice is given only for tiers that were measured', () => {
  const tiers = (map) => Object.entries(map).map(([tier, status]) => ({ tier, status }));
  const advice = (declared, map) => { const { advice: word, passes, untried } = adviceFor(declared, tiers(map)); return [word, passes, untried]; };
  assert.deepEqual(advice('fast', { balanced: 'pass' }), ['incomplete', null, ['fast']]);
  assert.deepEqual(advice('powerful', { fast: 'fail' }), ['incomplete', null, ['powerful']]);
  assert.deepEqual(advice('powerful', { powerful: 'pass' }), ['incomplete', true, ['fast', 'balanced']]);
  assert.deepEqual(advice('fast', { fast: 'fail', powerful: 'pass' }), ['incomplete', false, ['balanced']]);
  assert.deepEqual(advice('fast', { fast: 'fail', balanced: 'pass' }), ['raise', false, []]);
  assert.deepEqual(advice('balanced', { fast: 'fail', balanced: 'pass' }), ['keep', true, []]);
  assert.deepEqual(advice('powerful', { balanced: 'pass' }), ['lower', true, []]);
  assert.deepEqual(advice('powerful', { fast: 'fail', balanced: 'fail', powerful: 'fail' }), ['fix', false, []]);
});

test('a run narrowed with --tiers says what it did not measure, in the command and in validate', async (t) => {
  const project = squad(t);
  const { result } = await behave(project, [], { tiers: 'fast' });
  assert.deepEqual([result.verdict, result.ok], ['INCOMPLETE', false]);
  assert.doesNotMatch(result.message, /fails its cases on the declared tier/);
  assert.ok((await validate(project)).warnings.some((w) => /"billing" has no verdict: its behaviour cases did not run on powerful/.test(w)));
  const { result: declared } = await behave(project, ['powerful'], { tiers: 'powerful' });
  assert.deepEqual([declared.verdict, declared.agents[0].advice], ['PASS', 'incomplete']);
});

test('two tiers on one model are one measurement, paid once', async (t) => {
  const { result, requests } = await behave(squad(t), ['big'], { models: 'fast=same,balanced=same,powerful=big' });
  assert.equal(requests.length, 2);
  assert.deepEqual(result.agents[0].tiers.map((tier) => [tier.tier, tier.status, tier.same_as ?? null]), [['fast', 'fail', null], ['balanced', 'fail', 'fast'], ['powerful', 'pass', null]]);
  assert.equal(result.agents[0].advice, 'keep');
});

// ── evidence and malformed files ──

test('a malformed report is no report: nothing throws, and the calls of a new run are not lost', async (t) => {
  const project = squad(t);
  for (const agents of [[null], [{ agent: 'billing' }], [{ agent: 'billing', tiers: [null] }], [{ agent: 'billing', tiers: [{ tier: 'fast', model: 'm', cases: [null] }] }], 'x']) {
    write(project.root, `${BASE}/evals/behavior.json`, { schema: 'aioson.squad-behavior/1', agents });
    assert.equal(readReport(project.root, 'shop'), null);
    assert.ok((await validate(project)).warnings.some((w) => /"billing": never ran/.test(w)));
  }
  const { result } = await behave(project, ['fast']);
  assert.equal(result.persisted, true);
});

test('evidence goes stale with the model it was measured on, and validate never repeats an old PASS', async (t) => {
  const project = squad(t, { cases: { ...CASES, models: { claude: { fast: 'small-1' } } } });
  await behave(project, ['small-1']);
  assert.equal((await validate(project)).cost.behavior.verdict, 'PASS');
  write(project.root, `${BASE}/evals/behavior-cases.json`, { ...CASES, models: { claude: { fast: 'small-2' } } });
  const after = await validate(project);
  assert.equal(after.cost.behavior.verdict, 'STALE');
  assert.ok(after.warnings.some((w) => /they ran on another model for fast/.test(w)));
});

test('a package that does not compile is never measured, and any --dry-run value sends nothing', async (t) => {
  const broken = await behave(squad(t, { agent: { maxOutputTokens: '5' } }), ['fast']);
  assert.deepEqual([broken.result.error, broken.requests.length], ['package_invalid', 0]);
  for (const value of [true, '1', 'yes', 'TRUE']) {
    const { result, requests } = await behave(squad(t), ['fast'], { 'dry-run': value });
    assert.deepEqual([result.ok, requests.length], [true, 0], String(value));
  }
  const kept = squad(t);
  await behave(kept, ['fast'], { 'no-persist': '1' });
  assert.equal(readReport(kept.root, 'shop'), null);
});

test('a manifest that is null or a list is a missing manifest, with a failing exit', async (t) => {
  const { root } = squad(t);
  for (const value of ['null', '[]']) {
    write(root, `${BASE}/squad.manifest.json`, value);
    const result = await runSquadEval({ args: [root], options: { squad: 'shop', json: true }, logger: quiet });
    assert.deepEqual([result.ok, result.error], [false, 'manifest_missing']);
  }
});

test('a json assertion ignores the order of keys, and a wrong file-level "runs" is said', (t) => {
  assert.deepEqual(checkReply('{"a":{"x":1,"y":2}}', { json: { a: { y: 2, x: 1 } } }), []);
  const agents = [{ id: 'billing', variables: [] }];
  for (const runs of [20, '1', 0]) {
    const { root } = squad(t, { cases: { ...CASES, runs } });
    assert.deepEqual(loadCases({ targetDir: root, slug: 'shop', agents }).problems, ['"runs" must be 1 to 10']);
  }
});

// ── hosts ──

test('OpenCode is given a title and a private configuration, so it makes one call and adds no personal instruction', async (t) => {
  const env = fakeHost(t, 'opencode', `
    const fs = require('fs'); const path = require('path'); const args = process.argv.slice(2); fs.readFileSync(0);
    const text = JSON.stringify({ title: args.includes('--title'), home: fs.readdirSync(path.join(process.env.XDG_CONFIG_HOME, 'opencode')), project: process.env.OPENCODE_DISABLE_PROJECT_CONFIG, config: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT) });
    console.log(JSON.stringify({ type: 'text', part: { text } }));`);
  write(env.XDG_CONFIG_HOME, 'opencode/AGENTS.md', 'talk like a pirate');
  write(env.XDG_CONFIG_HOME, 'opencode/opencode.json', { instructions: ['x.md'], provider: { mine: { name: 'mine' } } });
  const reply = await callModel({ host: 'opencode', model: 'mine/m', system: 'THE PROMPT', user: 'oi', env });
  assert.equal(reply.ok, true, reply.error);
  const seen = JSON.parse(reply.text);
  assert.deepEqual([seen.title, seen.home, seen.project, seen.config.instructions, seen.config.provider], [true, [], '1', undefined, { mine: { name: 'mine' } }]);
});

test('Codex refuses a model its catalog does not list and a home with personal instructions: both would answer another prompt', async (t) => {
  const env = fakeHost(t, 'codex', `
    if (process.argv[2] === 'debug') { console.log(JSON.stringify({ models: [{ slug: 'listed' }] })); process.exit(0); }
    require('fs').readFileSync(0);
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'half an ans' } }));
    console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'You hit your usage limit' } })); process.exit(1);`);
  const ask = (model) => callModel({ host: 'codex', model, system: 'P', user: 'oi', env });
  const unlisted = await ask('other');
  assert.deepEqual([unlisted.ok, unlisted.reason], [false, 'isolation_unavailable']);
  assert.match(unlisted.error, /does not list the model "other".*listed: listed/);
  assert.equal((await ask('listed')).reason, 'usage_limit', 'text before the failure is not a reply');
  write(env.CODEX_HOME, 'AGENTS.md', 'talk like a pirate');
  assert.match((await ask('listed')).error, /adds .*AGENTS\.md to every prompt/);
});

test('a Codex turn that lost the connection and finished is an answer', () => {
  const lines = [{ type: 'error', message: 'Reconnecting... 1/5' }, { type: 'item.completed', item: { type: 'agent_message', text: 'oi' } }, { type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 1 } }];
  assert.deepEqual([readCodex(lines.map((line) => JSON.stringify(line)).join('\n')).text, readCodex(lines.map((line) => JSON.stringify(line)).join('\n')).error], ['oi', null]);
});

// ── the usage record ──

const line = (usage, extra = {}) => JSON.stringify({ agent: 'billing', run: 'r', usage, ...extra });

test('an answer longer than the limit was written before it and was not cut; a failed call is not a small one', (t) => {
  const { root } = squad(t, { agent: { maxOutputTokens: 600 } });
  write(root, `${BASE}/runtime/usage.jsonl`, [line({ input_tokens: 100, output_tokens: 900 }), line({ input_tokens: 100, output_tokens: 600 }), line({ input_tokens: 0, output_tokens: 0 })].join('\n'));
  const report = analyzeUsageRecord({ targetDir: root, slug: 'shop' });
  assert.deepEqual([report.agents[0].calls_at_limit, report.calls, report.failedCalls], [1, 2, 1]);
});

test('usage with the cached part inside input_tokens is split, for the record and for workers', () => {
  const usage = { input_tokens: 2500, input_tokens_details: { cached_tokens: 2048 }, output_tokens: 10 };
  const { input_tokens, cache_read_tokens } = extractWorkerUsage({ usage });
  assert.deepEqual([input_tokens, cache_read_tokens], [452, 2048]);
  assert.equal(extractWorkerUsage({ usage: { input_tokens: 2500, cache_read_input_tokens: 2048, output_tokens: 1 } }).input_tokens, 2500);
});

test('--since reads epoch seconds and milliseconds, and says what had no date', (t) => {
  const { root } = squad(t);
  const usage = { input_tokens: 100, output_tokens: 5 };
  const at = Date.parse('2026-05-01');
  write(root, `${BASE}/runtime/usage.jsonl`, [line(usage, { at }), line(usage, { at: at / 1000 }), line(usage)].join('\n'));
  const report = analyzeUsageRecord({ targetDir: root, slug: 'shop', since: Date.parse('2026-04-01') });
  assert.equal(report.calls, 2);
  assert.ok(report.warnings.some((w) => /1 call\(s\) without a readable "at"/.test(w)));
});

test('a record kept under another name never leaves the project, and one git would commit is said', async (t) => {
  const inside = squad(t, { driver: { usage: `${BASE}/runtime/calls.json` } });
  write(inside.root, `${BASE}/runtime/calls.json`, '[]');
  const exported = await runSquadExport({ args: [inside.root], options: { squad: 'shop' }, logger: quiet });
  const listed = spawnSync('tar', ['-tzf', exported.outputFile.split(path.sep).join('/')], { cwd: inside.root, encoding: 'utf8' }).stdout;
  assert.match(listed, /squad\.manifest\.json/);
  assert.doesNotMatch(listed, /calls\.json/);

  const outside = squad(t, { driver: { usage: 'data/calls.jsonl' } });
  write(outside.root, 'data/calls.jsonl', line({ input_tokens: 100, output_tokens: 5 }));
  const warned = () => analyzeUsageRecord({ targetDir: outside.root, slug: 'shop' }).warnings.some((w) => /data\/calls\.jsonl is not ignored by git/.test(w));
  assert.equal(warned(), false, 'no repository, nothing to commit');
  spawnSync('git', ['init', '-q'], { cwd: outside.root });
  assert.equal(warned(), true);
  write(outside.root, '.gitignore', 'data/\n');
  assert.equal(warned(), false);
});

// ── contract and scan ──

test('a schema that names its draft compiles, and a refused tool is not also called undeclared', (t) => {
  for (const draft of ['https://json-schema.org/draft/2020-12/schema', 'http://json-schema.org/draft-04/schema#']) {
    const output = { $schema: draft, type: 'object', properties: { route: { type: 'string' } }, required: ['route'], additionalProperties: false };
    assert.deepEqual(analyzeSquadRuntime({ targetDir: squad(t, { agent: { output } }).root, slug: 'shop' }).issues, []);
  }
  const tools = [{ name: 'find', description: 'x', effect: 'read', input: 'nope' }];
  const { issues } = analyzeSquadRuntime({ targetDir: squad(t, { driver: { tools }, agent: { tools: ['find'] } }).root, slug: 'shop' });
  assert.equal(issues.length, 1);
  assert.match(issues[0], /"input" is not a JSON Schema object/);
});

test('a path in a comment or to a squad that is gone makes no application', (t) => {
  const { root } = squad(t);
  write(root, 'src/comment.js', '// see .aioson/squads/shop/agents\nrun();\n');
  write(root, 'src/gone.js', "read('.aioson/squads/old-team/squad.manifest.json');\n");
  assert.deepEqual(findSquadReaders(root), []);
  write(root, 'src/join.js', "const file = path.join(root, '.aioson', 'squads', 'shop', 'squad.manifest.json');\n");
  write(root, 'src/all.js', "const dir = path.join(root, '.aioson', 'squads');\nopen(dir, 'old-team');\n");
  assert.deepEqual(findSquadReaders(root).map((reader) => [reader.file, reader.slugs, reader.folder]), [['src/all.js', [], true], ['src/join.js', ['shop'], false]]);
  assert.deepEqual(readersOfSquad(root, 'shop'), ['src/all.js', 'src/join.js']);
  assert.equal(analyzeBehavior({ targetDir: root, slug: 'shop' }).issues.length, 0);
});
