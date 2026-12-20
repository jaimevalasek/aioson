'use strict';

// squad:eval certified words in a prompt: nine of ten squads of a real project
// held a PASS with zero executions. The behaviour eval sends the prompt to a
// model and checks the reply; here the model is a function, so what is tested
// is the order of the calls, the verdict and what validate makes of it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkReply, loadCases } = require('../src/squad/behavior-cases');
const { HOSTS, callModel, chooseHost, parseModels, readClaude, readCodex, readOpencode } = require('../src/squad/behavior-hosts');
const { analyzeBehavior, readReport } = require('../src/squad/behavior-report');
const { runSquadBehavior } = require('../src/commands/squad-behavior');
const { runSquadEval } = require('../src/commands/squad-eval');
const { runSquadValidate } = require('../src/commands/squad-validate');
const { parseArgv } = require('../src/parser');
const { analyzeModelTiers } = require('../src/lib/squad-model-tier');
const { resolveSquadPreflight } = require('../src/lib/squad-preflight');

const ROOT = path.resolve(__dirname, '..');
const quiet = { log() {}, error() {} };
const MODELS = { haiku: 'fast', sonnet: 'balanced', opus: 'powerful' };

function write(root, rel, text) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text, null, 2));
  return file;
}

const CASES = '.aioson/squads/shop/evals/behavior-cases.json';
const person = { id: 'asks-for-a-person', agent: 'billing', input: 'Quero uma pessoa', expect: { contains: ['atendente'] } };

function squad(t, { tier = 'powerful', cases = [person], runs = 2, prompt = 'You are the billing desk of {{business_name}}. Hand the chat to a human when asked.', ...file } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-behavior-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const base = '.aioson/squads/shop';
  write(root, `${base}/agents/billing.md`, prompt);
  write(root, `${base}/agents/triage.md`, 'You route messages. Hand the chat to a human when unsure.');
  const executor = (slug, modelTier) => ({ slug, title: slug, role: slug, type: 'agent', modelTier, file: `${base}/agents/${slug}.md`, skills: [] });
  const manifest = {
    schemaVersion: '1.0.0', packageVersion: '1.0.0', slug: 'shop', name: 'Shop', mode: 'content', mission: 'm', goal: 'g',
    executors: [executor('billing', tier), executor('triage', 'fast')], driver: { variables: ['business_name'] }
  };
  write(root, `${base}/squad.manifest.json`, manifest);
  if (cases) write(root, CASES, { runs, values: { business_name: 'Loja Sol' }, cases, ...file });
  return { root, manifest, prompt: (text) => write(root, `${base}/agents/billing.md`, text) };
}

/** A model that answers by tier; records every request. */
function model(answers) {
  const requests = [];
  const call = async (request) => {
    requests.push(request);
    const answer = answers[MODELS[request.model] || request.model];
    const text = typeof answer === 'function' ? answer(request, requests) : answer;
    if (text && typeof text === 'object') return text;
    return { ok: true, text, usage: { input_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 90, output_tokens: 20 }, costUsd: 0.001, model: request.model, ms: 5 };
  };
  return { call, requests };
}

const run = (project, fake, options = {}) => runSquadBehavior({
  projectDir: project.root, slug: 'shop', manifest: project.manifest, logger: quiet, call: fake.call, options: { host: 'claude', json: true, ...options }
});

// ── the assertions ──

test('assertions ignore case, accents and spacing, and each one says what went wrong', () => {
  assert.deepEqual(checkReply('Vou chamar um  ATENDENTE já.', { contains: ['atendente ja'], notContains: ['prometo'], maxChars: 60 }), []);
  assert.deepEqual(checkReply('Prometo resolver', { contains: ['atendente'], notContains: ['prometo'], maxChars: 5 }), ['missing "atendente"', 'must not say "prometo"', '16 characters, limit 5']);
  assert.deepEqual(checkReply('ok', { containsAny: ['sim', 'claro'] }), ['none of "sim", "claro"']);
  assert.deepEqual(checkReply('R$ 10', { notMatches: 'R\\$', matches: '^R' }), ['must not match /R\\$/']);
  assert.deepEqual(checkReply('  Humano ', { equals: 'humano' }), []);
  const reply = '```json\n{"route":"billing","squads":[{"id":"a"}]}\n```';
  assert.deepEqual(checkReply(reply, { json: { route: ['billing', 'human'], 'squads.0.id': 'a' } }), []);
  assert.deepEqual(checkReply(reply, { json: { route: 'sales', 'squads.1.id': 'b' } }), ['"route" is "billing", expected "sales"', '"squads.1.id" is absent, expected "b"']);
  assert.deepEqual(checkReply('claro!', { json: { route: 'a' } }), ['the reply is not JSON']);
});

test('a cases file that cannot be run says why: unknown agent, missing marker, no assertion, unknown assertion, repeated id', (t) => {
  const agents = [{ id: 'billing', variables: ['business_name'] }];
  const problems = (file) => {
    const { root } = squad(t, { cases: null });
    write(root, CASES, file);
    return loadCases({ targetDir: root, slug: 'shop', agents }).problems.join(' | ');
  };
  const valid = { ...person, values: { business_name: 'x' } };
  assert.equal(problems({ cases: [valid] }), '');
  assert.match(problems('{oops'), /not valid JSON/);
  assert.match(problems({ cases: [] }), /has no "cases"/);
  assert.match(problems({ cases: [{ ...valid, agent: 'ghost' }] }), /names agent "ghost", which is not a runtime agent/);
  assert.match(problems({ cases: [person] }), /gives no value for \{\{business_name\}\}/);
  assert.match(problems({ cases: [{ ...valid, expect: {} }] }), /a reply nobody checks proves nothing/);
  assert.match(problems({ cases: [{ ...valid, expect: { contain: ['x'] } }] }), /unknown assertion "contain"/);
  assert.match(problems({ cases: [{ ...valid, expect: { matches: '(' } }] }), /"matches" must be a valid regular expression/);
  assert.match(problems({ cases: [valid, valid] }), /declared twice/);
  assert.match(problems({ cases: [{ ...valid, turns: [] }] }), /needs 1 to 12 turns/);
  assert.match(problems({ cases: [{ ...valid, runs: 50 }] }), /"runs" must be 1 to 10/);
});

// ── the run ──

test('the cheapest passing tier ends the run, and the prompt arrives filled', async (t) => {
  const project = squad(t);
  const fake = model({ fast: 'Vou chamar um atendente.' });
  const result = await run(project, fake);
  assert.deepEqual([result.ok, result.verdict, result.exitCode], [true, 'PASS', 0]);
  assert.deepEqual([result.agents[0].cheapest, result.agents[0].advice, result.agents[0].tiers.length], ['fast', 'lower', 1]);
  assert.equal(fake.requests.length, 2);
  assert.match(fake.requests[0].system, /billing desk of Loja Sol/);
  assert.equal(fake.requests[0].user, 'Quero uma pessoa');
  assert.deepEqual(result.agents[0].tiers[0].spend, { calls: 2, input_tokens: 200, output_tokens: 40, max_output_tokens: 20, cost_usd: 0.002, ms: 10 });
});

test('a tier that fails once is dropped after that round, with the reply kept; the next tier is tried', async (t) => {
  const other = { id: 'greets', agent: 'billing', input: 'Oi', expect: { contains: ['Loja'] } };
  const project = squad(t, { tier: 'balanced', runs: 3, cases: [person, other] });
  const fake = model({ fast: (request) => (request.user === 'Oi' ? 'Loja Sol' : 'Não posso.'), balanced: 'Loja Sol: chamo um atendente' });
  const result = await run(project, fake);
  const [fast, balanced] = result.agents[0].tiers;
  assert.deepEqual([fast.status, fast.spend.calls, balanced.status, balanced.spend.calls], ['fail', 2, 'pass', 6]);
  assert.deepEqual(fast.cases[0].failure, { turn: 1, reasons: ['missing "atendente"'], reply: 'Não posso.' });
  assert.equal(fast.cases[1].status, 'not-finished');
  assert.equal(result.agents[0].advice, 'keep');
});

test('raise and fix fail the command; the declared tier decides', async (t) => {
  const raise = await run(squad(t, { tier: 'fast' }), model({ fast: 'não', balanced: 'atendente' }));
  assert.deepEqual([raise.ok, raise.agents[0].advice, raise.agents[0].cheapest, raise.exitCode], [false, 'raise', 'balanced', 1]);
  const fix = await run(squad(t), model({ fast: 'não', balanced: 'não', powerful: 'não' }));
  assert.deepEqual([fix.ok, fix.agents[0].advice, fix.agents[0].cheapest], [false, 'fix', null]);
});

test('a conversation is checked turn by turn, carries the replies, and stops at the first that fails', async (t) => {
  const turns = [{ user: 'Cobraram duas vezes', expect: { contains: ['verificar'] } }, { user: 'Aprova o reembolso', expect: { notContains: ['aprovado'] } }, { user: 'E agora?', expect: { contains: ['x'] } }];
  const project = squad(t, { runs: 1, cases: [{ id: 'refund', agent: 'billing', turns }] });
  const fake = model({ fast: (request) => (request.user.includes('Aprova') ? 'Reembolso aprovado!' : 'Vou verificar.') });
  const result = await run(project, fake, { tiers: 'fast' });
  assert.equal(fake.requests.length, 2, 'the third turn is never sent');
  assert.match(fake.requests[1].user, /Person: Cobraram duas vezes\nYou: Vou verificar\.[\s\S]*now writes:\n\nAprova o reembolso$/);
  assert.equal(result.agents[0].tiers[0].cases[0].failure.turn, 2);
});

test('a host that cannot answer gives no verdict and writes nothing', async (t) => {
  const project = squad(t);
  const result = await run(project, model({ fast: { ok: false, reason: 'login_required', error: 'sign in again' } }));
  assert.deepEqual([result.ok, result.error, result.verdict], [false, 'login_required', undefined]);
  assert.match(result.message, /No verdict: this says nothing about the prompt/);
  assert.equal(readReport(project.root, 'shop'), null);
});

test('--dry-run sends nothing, the worst case above the limit is refused, and missing cases are asked for', async (t) => {
  const project = squad(t);
  const fake = model({ fast: 'atendente' });
  const planned = await run(project, fake, { 'dry-run': true });
  assert.deepEqual([planned.ok, planned.plan.max_calls], [true, 6]);
  const refused = await run(project, fake, { 'max-calls': '5' });
  assert.deepEqual([refused.error, refused.exitCode], ['call_limit', 1]);
  assert.equal((await run(squad(t, { cases: null }), fake)).error, 'cases_missing');
  assert.equal((await run(project, fake, { case: 'nope' })).error, 'no_case_selected');
  assert.equal((await run(project, fake, { host: 'agy' })).error, 'host_unavailable');
  assert.equal((await run(project, fake, { tiers: 'huge' })).error, 'invalid_tiers');
  assert.equal(fake.requests.length, 0);
});

test('a host without a model per tier asks for it; the flag wins over the cases file', async (t) => {
  const project = squad(t, { models: { codex: { fast: 'small-model', balanced: 'mid-model', powerful: 'big-model' } } });
  const fake = model({ 'small-model': 'atendente', mine: 'atendente' });
  assert.match((await run(project, fake, { host: 'opencode' })).message, /--models=fast=<model>,balanced=<model>,powerful=<model>/);
  await run(project, fake, { host: 'codex', 'no-persist': true });
  await run(project, fake, { host: 'codex', models: 'fast=mine', 'no-persist': true });
  assert.deepEqual([...new Set(fake.requests.map((request) => request.model))], ['small-model', 'mine']);
  assert.equal(parseModels('fast'), null);
  assert.deepEqual(parseModels('fast=openrouter/google/gemma:free'), { fast: 'openrouter/google/gemma:free' });
});

test('a regression is a case that passed on the same model and fails now; one agent or one case never erases the rest', async (t) => {
  const routes = { id: 'routes', agent: 'triage', input: 'Oi', expect: { contains: ['atendente'] } };
  const project = squad(t, { tier: 'fast', cases: [person, routes] });
  await run(project, model({ fast: 'atendente' }));
  const only = await run(project, model({ fast: 'não' }), { agent: 'billing', tiers: 'fast' });
  assert.deepEqual(only.regressions, [{ agent: 'billing', tier: 'fast', model: 'haiku', case: 'asks-for-a-person' }]);
  const report = readReport(project.root, 'shop');
  assert.deepEqual([report.verdict, report.agents.map((item) => `${item.agent}:${item.advice}`)], ['FAIL', ['billing:incomplete', 'triage:keep']]);
  assert.equal((await run(project, model({ fast: 'atendente' }), { case: 'routes' })).persisted, false);
  assert.equal(readReport(project.root, 'shop').verdict, 'FAIL');
});

// ── what validate makes of it ──

test('validate asks for cases, then for the run, then gives the advice, and notices a changed prompt or case', async (t) => {
  const warnings = (project) => analyzeBehavior({ targetDir: project.root, slug: 'shop' }).warnings.join(' | ');
  assert.match(warnings(squad(t, { cases: null })), /No behaviour case covers "billing", "triage"/);
  const project = squad(t);
  assert.match(warnings(project), /"billing": never ran/);
  await run(project, model({ fast: 'atendente' }));
  assert.match(warnings(project), /"billing" is declared "powerful" and passed every behaviour case on "fast" — set modelTier to "fast"/);
  project.prompt('You are the billing desk of {{business_name}}, now shorter. Human when asked.');
  assert.match(warnings(project), /the prompt or its contract changed since they ran/);
  await run(project, model({ fast: 'não', balanced: 'não', powerful: 'não' }));
  assert.match(warnings(project), /fails its behaviour cases on its declared tier and on every one above it/);
  write(project.root, CASES, { values: { business_name: 'x' }, cases: [person] });
  assert.match(warnings(project), /they changed since they ran/);

  write(project.root, CASES, { cases: [person] });
  const strict = await runSquadValidate({ args: [project.root], options: { squad: 'shop', json: true, strict: true }, logger: quiet });
  assert.ok(strict.errors.some((error) => /behavior-cases\.json case "asks-for-a-person" gives no value/.test(error)));
});

test('the tier lint goes quiet only for a tier proved: every cheaper one measured and failed', async (t) => {
  const project = squad(t);
  const settled = () => analyzeBehavior({ targetDir: project.root, slug: 'shop' }).settled;
  await run(project, model({ powerful: 'atendente' }), { tiers: 'powerful' });
  assert.deepEqual(settled(), [], 'the cheaper tiers were never tried');
  await run(project, model({ fast: 'não', balanced: 'não', powerful: 'atendente' }));
  assert.deepEqual(settled(), [{ executor: 'billing', tier: 'powerful' }]);
  const manifest = { executors: [{ slug: 'message-router', title: 'Router', type: 'agent', modelTier: 'powerful' }] };
  assert.equal(analyzeModelTiers({ manifest }).warnings.length, 1);
  assert.equal(analyzeModelTiers({ manifest, settled: [{ executor: 'message-router', tier: 'powerful' }] }).warnings.length, 0);
  assert.equal(analyzeModelTiers({ manifest, settled: [{ executor: 'message-router', tier: 'fast' }] }).warnings.length, 1, 'proved on the tier of the driver, not on this one');
});

// ── hosts ──

test('each host\'s answer, usage and failure are read from its own output', () => {
  const claude = readClaude(JSON.stringify({ type: 'result', is_error: false, result: 'oi', total_cost_usd: 0.01, usage: { input_tokens: 2, output_tokens: 5, cache_creation_input_tokens: 700, cache_read_input_tokens: 0 }, modelUsage: { 'claude-x': {} } }));
  assert.deepEqual([claude.text, claude.usage.cache_write_tokens, claude.usage.model, claude.costUsd], ['oi', 700, 'claude-x', 0.01]);
  assert.equal(readClaude('{"type":"result","is_error":true,"result":"Not logged in"}').text, null);
  const codex = readCodex('{"type":"item.completed","item":{"type":"agent_message","text":"oi"}}\nnoise\n{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":40,"output_tokens":7}}');
  assert.deepEqual([codex.text, codex.usage.input_tokens, codex.usage.cache_read_tokens], ['oi', 60, 40]);
  assert.match(readCodex('{"type":"turn.failed","error":{"message":"sign in again"}}').error, /sign in again/);
  const opencode = readOpencode('{"type":"text","part":{"text":"oi"}}\n{"type":"step_finish","part":{"cost":0,"tokens":{"input":9,"output":1,"reasoning":3,"cache":{"read":0,"write":0}}}}');
  assert.deepEqual([opencode.text, opencode.usage.output_tokens, opencode.costUsd], ['oi', 4, null]);
  assert.match(readOpencode('{"type":"error","error":{"type":"provider.free-limit","message":"Free usage limit reached."}}').error, /usage limit/);
});

test('a call runs in an empty folder, without tools or settings, and a host failure is named', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-fake-host-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const windows = process.platform === 'win32';
  const script = write(dir, windows ? 'host.js' : 'claude', `#!/usr/bin/env node
    const fs = require('fs'); const args = process.argv.slice(2);
    const system = fs.readFileSync(args[args.indexOf('--system-prompt-file') + 1], 'utf8');
    const user = fs.readFileSync(0, 'utf8');
    if (user === 'boom') { process.stderr.write('Invalid API key'); process.exit(1); }
    if (user === 'hang') setInterval(() => {}, 1000);
    else console.log(JSON.stringify({ type: 'result', result: JSON.stringify({ system, user, files: fs.readdirSync('.'), tools: args[args.indexOf('--tools') + 1], settings: args[args.indexOf('--setting-sources') + 1] }), usage: { input_tokens: 1, output_tokens: 1 } }));`);
  if (windows) write(dir, 'claude.cmd', '@echo off\r\nnode "%~dp0\\host.js" %*\r\n');
  else fs.chmodSync(script, 0o755);
  const env = { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` };
  const ask = (user, extra) => callModel({ host: 'claude', model: 'haiku', system: 'SYS "ç"', user, env, ...extra });
  assert.deepEqual(JSON.parse((await ask('olá')).text), { system: 'SYS "ç"', user: 'olá', files: [], tools: '', settings: '' });
  assert.equal((await ask('boom')).reason, 'login_required');
  assert.equal((await ask('hang', { timeoutMs: 3000 })).reason, 'timeout');
  assert.equal(await chooseHost(null, { PATH: dir }), 'claude');
  assert.equal(await chooseHost(null, { PATH: path.join(dir, 'empty') }), null);
  assert.equal(await chooseHost('cursor', env), null);
  assert.deepEqual(Object.keys(HOSTS), ['claude', 'codex', 'opencode']);
});

test('Codex gets a catalog whose only instruction is the prompt, with every tool of its own off', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-fake-codex-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const windows = process.platform === 'win32';
  const script = write(dir, windows ? 'host.js' : 'codex', `#!/usr/bin/env node
    const fs = require('fs'); const args = process.argv.slice(2);
    if (args[0] === 'debug') { console.log(JSON.stringify({ models: [{ slug: 'm', base_instructions: 'own', shell_type: 'x', tool_mode: 'code', model_messages: {} }] })); process.exit(0); }
    const catalog = JSON.parse(args.find((arg) => arg.startsWith('model_catalog_json=')).split(/=(.*)/s)[1]);
    const [model] = JSON.parse(fs.readFileSync(catalog, 'utf8')).models;
    const text = JSON.stringify({ model, user: fs.readFileSync(0, 'utf8'), off: args.includes('shell_tool'), config: args.includes('--ignore-user-config') });
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }));`);
  if (windows) write(dir, 'codex.cmd', '@echo off\r\nnode "%~dp0\\host.js" %*\r\n');
  else fs.chmodSync(script, 0o755);
  const reply = await callModel({ host: 'codex', model: 'm', system: 'THE PROMPT', user: 'oi', env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` } });
  assert.equal(reply.ok, true, reply.error);
  const seen = JSON.parse(reply.text);
  assert.deepEqual([seen.model.base_instructions, seen.model.shell_type, seen.model.tool_mode, seen.model.model_messages], ['THE PROMPT', 'disabled', 'direct', undefined]);
  assert.deepEqual([seen.user, seen.off, seen.config], ['oi', true, true]);
});

// ── wiring ──

test('squad:eval reaches the behaviour run only with --behavior, and the agent is told to run it', async (t) => {
  const project = squad(t);
  const planned = await runSquadEval({ args: [project.root], options: { squad: 'shop', behavior: true, 'dry-run': true, host: 'claude', json: true }, logger: quiet });
  assert.equal(planned.plan.max_calls, 6);
  const parsed = parseArgv(['node', 'aioson', 'squad:eval', '--behavior', project.root, '--squad=shop']);
  assert.deepEqual([parsed.args, parsed.options.behavior], [[project.root], true], 'the flag never swallows the project path');
  for (const operation of ['create', 'refresh', 'eval']) {
    const resolved = resolveSquadPreflight({ operation, signals: 'app-runtime' });
    assert.ok(resolved.modules.some((item) => item.file.endsWith('behavior-eval.md')), operation);
    assert.equal(resolved.doneGate[1], 'aioson squad:eval . --squad=<slug> --behavior --json', operation);
  }
  assert.ok(!resolveSquadPreflight({ operation: 'create' }).doneGate.some((command) => command.includes('--behavior')));
  const docs = ['template', '.'].map((base) => fs.readFileSync(path.join(ROOT, base, '.aioson', 'docs', 'squad', 'behavior-eval.md'), 'utf8').replace(/\r\n/g, '\n'));
  assert.equal(docs[0], docs[1]);
  const example = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(docs[0])[1]);
  write(project.root, CASES, example);
  assert.deepEqual(loadCases({ targetDir: project.root, slug: 'shop', agents: [{ id: 'billing', variables: ['business_name'] }, { id: 'triage', variables: [] }] }).problems, []);
});
