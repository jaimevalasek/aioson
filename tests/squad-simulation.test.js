'use strict';

// Two test squads walked through the real commands from an empty folder, the
// way the @squad agent and an application would use them: a customer-service
// squad an application runs, and a content squad run in a session.
//
// Unit tests prove each command against a hand-written fixture. This walk
// proves the commands against EACH OTHER: what one generates, the next must
// accept. The first run of it found a scaffold the strict schema rejected,
// manifest paths written with the separator of the machine that created them,
// and a CLI hint naming a worker command that does not exist — none of which a
// fixture could show, because a fixture is written to pass.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runSquadScaffold } = require('../src/commands/squad-scaffold');
const { runSquadAgentCreate } = require('../src/commands/squad-agent-create');
const { runSquadValidate } = require('../src/commands/squad-validate');
const { runSquadRuntime } = require('../src/commands/squad-runtime');
const { runSquadWorker } = require('../src/commands/squad-worker');
const { runSquadSession } = require('../src/commands/squad-session');
const { resolveSquadPreflight } = require('../src/lib/squad-preflight');

const quiet = { log() {}, warn() {}, error() {} };
const t = (key) => key;

function project() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-squad-sim-'));
}
function squadDir(root, slug) {
  return path.join(root, '.aioson', 'squads', slug);
}
function readManifest(root, slug) {
  return JSON.parse(fs.readFileSync(path.join(squadDir(root, slug), 'squad.manifest.json'), 'utf8'));
}
function writeManifest(root, slug, manifest) {
  fs.writeFileSync(path.join(squadDir(root, slug), 'squad.manifest.json'), JSON.stringify(manifest, null, 2));
}
function executor(title, { mission, context, constraints, output }) {
  return [`# ${title}`, '', '## Mission', mission, '', '## Quick context', context, '', '## Hard constraints',
    ...constraints.map((line) => `- ${line}`), '', '## Output contract', output, ''].join('\n');
}
function stringsIn(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (value && typeof value === 'object') for (const item of Object.values(value)) stringsIn(item, out);
  return out;
}
const run = {
  scaffold: (root, options) => runSquadScaffold({ args: [root], options: { ...options, json: true }, logger: quiet }),
  agent: (root, options) => runSquadAgentCreate({ args: [root], options, logger: quiet }),
  validate: (root, slug, options = {}) => runSquadValidate({ args: [root], options: { squad: slug, json: true, ...options }, logger: quiet }),
  runtime: (root, slug, options = {}) => runSquadRuntime({ args: [root], options: { squad: slug, json: true, ...options }, logger: quiet }),
  worker: (root, options) => runSquadWorker({ args: [root], options, logger: quiet, t }),
  session: (action, root, options) => runSquadSession({ args: [action, root], options: { json: true, bus: false, ...options }, logger: quiet, t })
};

test('a customer-service squad goes from an empty folder to a bundle an application loads', async (context) => {
  const root = project();
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const slug = 'atendimento-loja';

  // 1. The scaffold is born inside the contract its own validator enforces.
  assert.equal((await run.scaffold(root, { slug, name: 'Atendimento Loja', mode: 'content' })).ok, true);
  const born = await run.validate(root, slug, { strict: true, skipEval: true });
  assert.deepEqual(born.errors.filter((error) => /Canonical schema/.test(error)), [], 'a fresh scaffold satisfies the canonical schema');
  assert.deepEqual(stringsIn(readManifest(root, slug)).filter((value) => value.includes('\\')), [], 'manifest paths are portable across operating systems');

  // 2. Generated executors are stubs until the author writes them, and the lint says so.
  for (const [name, type, tier] of [['triagem', 'agent', 'fast'], ['atendente-financeiro', 'assistant', 'balanced'], ['revisor', 'reviewer', 'powerful']]) {
    assert.equal((await run.agent(root, { name, squad: slug, type, 'model-tier': tier })).ok, true, `${type} is an executor type the generator creates`);
  }
  const stubs = await run.validate(root, slug, { strict: true, skipEval: true });
  assert.equal(stubs.errors.filter((error) => /still carries placeholder text/.test(error)).length, 3);
  assert.deepEqual(readManifest(root, slug).executors.map((entry) => [entry.slug, entry.modelTier]),
    [['orquestrador', 'balanced'], ['triagem', 'fast'], ['atendente-financeiro', 'balanced'], ['revisor', 'powerful']]);

  // 3. The author writes the prompts. One of them misspells a marker.
  const agents = path.join(squadDir(root, slug), 'agents');
  fs.writeFileSync(path.join(agents, 'triagem.md'), executor('Triagem', {
    mission: 'Ler a mensagem do cliente de {{business_name}} e devolver um único rótulo de uma lista fechada: financeiro, suporte, comercial ou humano.',
    context: 'Reclamação, cancelamento, ameaça jurídica e qualquer mensagem ambígua recebem o rótulo humano. Áudio transcrito chega como texto e segue a mesma regra.',
    constraints: ['Nunca escreve texto para o cliente.', 'Na dúvida entre dois rótulos, devolve humano.'],
    output: 'JSON com os campos label e confidence, sem texto adicional.'
  }));
  const attendant = path.join(agents, 'atendente-financeiro.md');
  fs.writeFileSync(attendant, `---\nslug: atendente-financeiro\nmodel_tier: balanced\n---\n\n<!-- identity: squad:${slug}/atendente-financeiro -->\n${executor('Atendente financeiro', {
    mission: 'Responder dúvidas de boleto e PIX dos clientes de {{business_name}}, no tom da casa, em uma mensagem curta.',
    context: 'O aplicativo entrega o valor em {{invoice_amount}} e o vencimento em {{invoice_due_date}}. Fora desses dois dados, nenhum número é conhecido.',
    constraints: ['Nunca informa valor, data ou desconto que o aplicativo não forneceu.', 'Contestação de cobrança é transferida para um atendente humano.'],
    output: 'Uma mensagem em português, pronta para envio. Usa {{invoice_amout}} quando citar o valor.'
  })}`);
  fs.writeFileSync(path.join(agents, 'revisor.md'), executor('Revisor', {
    mission: 'Revisar, em sessão de autoria, as respostas simuladas do atendente contra as regras de cobrança antes de qualquer mudança de prompt ir para produção.',
    context: 'Recebe a conversa simulada e a regra aplicável. Não atende clientes e não é executado pelo aplicativo.',
    constraints: ['Nunca aprova resposta que cite número ausente da entrada.', 'Nunca reescreve a resposta: devolve o veredito e o motivo.'],
    output: 'Veredito pass ou revise, com a frase e a regra de cada falha.'
  }));
  const manifest = readManifest(root, slug);
  manifest.driver = {
    variables: ['business_name', 'invoice_amount', 'invoice_due_date'],
    agents: [{
      executor: 'triagem', audience: 'system', maxOutputTokens: 100, effort: 'low',
      output: { type: 'object', properties: { label: { type: 'string' }, confidence: { type: 'number' } }, required: ['label', 'confidence'], additionalProperties: false }
    }, { executor: 'atendente-financeiro', id: 'financeiro', audience: 'customer' }]
  };
  writeManifest(root, slug, manifest);

  // 4. The misspelled marker never reaches a bundle.
  const refused = await run.runtime(root, slug);
  assert.equal(refused.ok, false);
  assert.match(refused.issues.join('\n'), /\{\{invoice_amout\}\}/);
  assert.equal(fs.existsSync(path.join(squadDir(root, slug), 'runtime', 'bundle.json')), false);
  fs.writeFileSync(attendant, fs.readFileSync(attendant, 'utf8').replace('{{invoice_amout}}', '{{invoice_amount}}'));

  // 5. The bundle carries only what the application runs, clean, tiered and measured.
  const built = await run.runtime(root, slug);
  assert.equal(built.ok, true);
  const bundle = JSON.parse(fs.readFileSync(path.join(root, built.bundle), 'utf8'));
  assert.deepEqual(bundle.agents.map((agent) => [agent.maxOutputTokens, agent.effort, agent.outputSchema?.required]), [[100, 'low', ['label', 'confidence']], [undefined, undefined, undefined]]);
  assert.deepEqual(bundle.agents.map((agent) => [agent.id, agent.modelTier, agent.audience]), [['triagem', 'fast', 'system'], ['financeiro', 'balanced', 'customer']]);
  assert.ok(bundle.agents[1].system.startsWith('# Atendente financeiro'));
  assert.doesNotMatch(bundle.agents[1].system, /model_tier|identity:/);
  assert.ok(bundle.agents.every((agent) => agent.estimatedTokens > 0));
  assert.deepEqual(built.warnings, [], 'a short, well-formed prompt is not nagged about caching');

  // 6. The strict gate accepts the current bundle and refuses a stale one.
  const current = await run.validate(root, slug, { strict: true, skipEval: true });
  assert.deepEqual(current.errors.filter((error) => /bundle|marker|Canonical schema|placeholder/.test(error)), []);
  assert.equal(current.cost.runtime.bundle, 'current');
  fs.appendFileSync(attendant, '\n- Nunca comenta sobre concorrentes.\n');
  assert.equal((await run.runtime(root, slug, { check: true })).ok, false);
  assert.equal((await run.validate(root, slug, { strict: true, skipEval: true })).errors.filter((error) => /no longer matches the package/.test(error)).length, 1);
  assert.equal((await run.runtime(root, slug)).written, true);
  assert.equal((await run.runtime(root, slug, { check: true })).ok, true);

  // 7. The create gate of an application-run squad opens with the compile.
  const gate = resolveSquadPreflight({ operation: 'create', mode: 'content', signals: 'customer-facing,app-runtime' }).doneGate;
  assert.ok(gate.indexOf('aioson squad:runtime . --squad=<slug>') < gate.indexOf('aioson squad:validate . --squad=<slug> --strict --json'));
});

test('a session whose worker calls a model ends with measured usage, a history and a limit to set', async (context) => {
  const root = project();
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const slug = 'conteudo-social';
  assert.equal((await run.scaffold(root, { slug, name: 'Conteúdo Social', mode: 'content' })).ok, true);

  const goal = 'Escrever três posts a partir do briefing';
  const planOf = (session) => JSON.parse(fs.readFileSync(path.join(squadDir(root, slug), 'sessions', session.session_id, 'plan.json'), 'utf8'));

  // No executor of this squad writes: the plan names a task-specific specialist with a slug a worker can carry.
  const uncovered = await run.session('run', root, { squad: slug, goal });
  assert.equal(uncovered.ok, false);
  assert.equal(uncovered.tasks.escalated, 1);
  const specialist = planOf(uncovered).tasks[0].specialist;
  assert.match(specialist.slug, /^specialist-[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*$/u);
  assert.deepEqual(specialist.evidence, ['escrever', 'três', 'posts']);

  // With a writer on the roster, the task is the writer's — and a session with no worker says how to add one, with a command that exists.
  assert.equal((await run.agent(root, { name: 'writer', squad: slug, type: 'agent', 'model-tier': 'balanced' })).ok, true);
  const idle = await run.session('run', root, { squad: slug, goal });
  assert.equal(idle.ok, false);
  const idleTask = planOf(idle).tasks[0];
  assert.equal(idleTask.executor, 'writer');
  assert.equal(idleTask.specialist, null);
  assert.match(JSON.stringify(idleTask.result), /squad:worker \. --sub=scaffold --squad=conteudo-social --worker=writer/);

  // Following the hint produces a worker; the generated script shows how to report usage and refuses to pass unimplemented.
  const scaffolded = await run.worker(root, { sub: 'scaffold', squad: slug, worker: 'writer' });
  assert.equal(scaffolded.ok, true);
  const script = path.join(squadDir(root, slug), 'workers', 'writer', 'run.js');
  assert.match(fs.readFileSync(script, 'utf8'), /usage: \{ input_tokens/);
  assert.equal((await run.worker(root, { sub: 'bogus', squad: slug })).error, 'unknown_sub');

  fs.writeFileSync(script, [
    "const fs = require('node:fs');",
    "const file = process.env.AIOSON_WORKER_INPUT_FILE;",
    "const input = file ? JSON.parse(fs.readFileSync(file, 'utf8')) : JSON.parse(process.argv[2] || '{}');",
    "process.stdout.write(JSON.stringify({ result: 'três posts escritos', task: input.task_id || null, usage: [",
    "  { input_tokens: 2100, output_tokens: 300, cache_read_input_tokens: 1800, model: 'small-model' },",
    "  { prompt_tokens: 900, completion_tokens: 150, model: 'other-model' }",
    "] }));"
  ].join('\n'));

  // The worker ran and delivered; nobody evaluated the delivery, so the session does not call it done.
  const measured = await run.session('run', root, { squad: slug, goal });
  assert.equal(measured.status, 'incomplete');
  assert.deepEqual(measured.evaluation_pending.map((task) => task.status), ['unverified']);
  assert.equal(measured.budget_usage.measured_tokens, 5250);
  assert.equal(measured.budget_usage.measurement, 'worker_reported');
  const history = JSON.parse(fs.readFileSync(path.join(squadDir(root, slug), 'token-usage.json'), 'utf8'));
  assert.deepEqual(history.agents.writer.sessions[0].breakdown, { input_tokens: 3000, output_tokens: 450, cache_write: 0, cache_read: 1800 });
  assert.deepEqual(history.agents.writer.sessions[0].models, ['small-model', 'other-model']);

  const status = await run.session('status', root, { squad: slug, session: measured.session_id });
  assert.equal(status.budget_usage.measured_tokens, 5250);

  // With real numbers on record and no limit, validation names the limit to set.
  const advised = await run.validate(root, slug);
  assert.equal(advised.cost.usage.peakSessionTokens, 5250);
  assert.match(advised.warnings.join('\n'), /spent up to 5250 tokens.*11000 leaves room/);
  const limited = readManifest(root, slug);
  limited.budget = { max_tokens_per_session: 11000, max_tokens_per_task: null, action_on_exceed: 'pause' };
  writeManifest(root, slug, limited);
  assert.doesNotMatch((await run.validate(root, slug)).warnings.join('\n'), /sets no budget/);
});

test('model tiers of a content squad are read from the names the scaffold and the author gave', async (context) => {
  const root = project();
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const slug = 'esteira-conteudo';
  await run.scaffold(root, { slug, name: 'Esteira', mode: 'content' });
  for (const name of ['content-router', 'redator', 'formatador-de-posts']) {
    await run.agent(root, { name, squad: slug, type: 'agent', 'model-tier': 'powerful' });
  }
  const report = await run.validate(root, slug);
  assert.deepEqual(report.cost.modelTiers.mechanicalOnPowerful, [{ slug: 'content-router', step: 'routing' }, { slug: 'formatador-de-posts', step: 'formatting' }]);
  assert.equal(report.warnings.filter((warning) => /runs on the "powerful" tier/.test(warning)).length, 2);
  // No marker and no driver: the runtime layer stays silent, and measuring writes nothing.
  assert.deepEqual(report.warnings.filter((warning) => /driver|marker|bundle/.test(warning)), []);
  const probe = await run.runtime(root, slug, { 'no-persist': true });
  assert.equal(probe.agents.length, 4);
  assert.equal(fs.existsSync(path.join(squadDir(root, slug), 'runtime')), false);
});
