'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { AUTOPILOT_HANDOFF_STAGES } = require('../src/commands/workflow-next');
const { getAgentDefinition } = require('../src/agents');

// As 4 agents do ciclo pós-dev + validator devem estar SEMPRE encadeados no autopilot.
test('AUTOPILOT_HANDOFF_STAGES inclui o ciclo de review pós-dev', () => {
  for (const stage of ['dev', 'qa', 'tester', 'pentester', 'validator']) {
    assert.equal(AUTOPILOT_HANDOFF_STAGES.has(stage), true, `${stage} deve estar encadeado no autopilot`);
  }
  // e mantém o segmento pré-dev existente
  for (const stage of ['product', 'sheldon', 'planner', 'orchestrator']) {
    assert.equal(AUTOPILOT_HANDOFF_STAGES.has(stage), true, `${stage} (pré-dev) preservado`);
  }
  // agentes aposentados foram absorvidos pelo ciclo principal e não são estágios próprios
  for (const retired of ['analyst', 'scope-check', 'architect', 'discovery-design-doc', 'pm', 'ux-ui', 'deyvin', 'pair']) {
    assert.equal(AUTOPILOT_HANDOFF_STAGES.has(retired), false, `${retired} aposentado não é estágio do autopilot`);
  }
});

// Canonical prompts keep the human close gate; specialist mechanics remain in
// their own opt-in prompts and in the shared handoff document.
test('Dev and QA preserve the human close gate without mandatory specialist sections', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  for (const id of ['dev', 'qa', 'tester', 'pentester', 'validator']) {
    const agent = getAgentDefinition(id);
    assert.ok(agent, `agente ${id} existe`);
    const file = path.resolve(__dirname, '..', '.aioson', 'agents', `${id}.md`);
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /feature:close/, `${id}.md deve referenciar o gate humano feature:close`);
  }
});

// O gate humano: nenhum prompt do ciclo deve auto-rodar feature:close.
test('Dev and QA delegate closure to the explicit workflow policy', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  for (const id of ['dev', 'qa']) {
    const text = fs.readFileSync(path.resolve(__dirname, '..', '.aioson', 'agents', `${id}.md`), 'utf8');
    assert.match(text, /Do not run `feature:close` from (?:DEV|QA)/);
    assert.match(text, /explicit.*(?:closure policy|auto_close)/);
    assert.match(text, /commit\/publish/);
  }
});

test('autopilot usa o manifesto de execução como autoridade de ciclos, com defaults limitados', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { defaults } = require('../src/agent-execution/manifest');
  assert.deepEqual(defaults('demo').cycle_limits, { dev_qa: 1, tester: 1, pentester: 1 });
  for (const file of [
    '.aioson/agents/qa.md',
    'template/.aioson/agents/qa.md',
    '.aioson/docs/autopilot-handoff.md',
    'template/.aioson/docs/autopilot-handoff.md'
  ]) {
    const text = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
    assert.match(text, /agent-execution-\{slug\}\.json/, `${file} deve apontar para o manifesto da feature`);
    assert.match(text, /cycle_limits/, `${file} deve usar os limites editáveis do manifesto`);
  }
});

// Full-feature autopilot: o segmento spec→dev também é encadeado.
test('AUTOPILOT_HANDOFF_STAGES inclui a cadeia canônica e os desvios opcionais', () => {
  for (const stage of ['product', 'planner', 'dev', 'qa', 'sheldon', 'orchestrator']) {
    assert.equal(AUTOPILOT_HANDOFF_STAGES.has(stage), true, `${stage} deve estar encadeado no autopilot`);
  }
});

test('encaixe e delta seguem a recomendação objetiva sem criar confirmação básica no autopilot', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.resolve(__dirname, '..');
  const product = fs.readFileSync(path.join(root, '.aioson/agents/product.md'), 'utf8');
  const sheldon = fs.readFileSync(path.join(root, '.aioson/agents/sheldon.md'), 'utf8');
  const planner = fs.readFileSync(path.join(root, '.aioson/agents/planner.md'), 'utf8');
  const handoff = fs.readFileSync(path.join(root, '.aioson/docs/autopilot-handoff.md'), 'utf8');

  assert.match(product, /without pausing for routine confirmation/i);
  assert.match(sheldon, /do not pause Autopilot/i);
  assert.match(planner, /without asking for routine confirmation/i);
  assert.match(handoff, /not new human gates/i);
  assert.match(handoff, /Pause only when the alternatives materially change/i);
});

// O texto injetado no prompt não pode mais afirmar o modelo antigo (parada pré-@dev).
test('exceção de autopilot injetada descreve a cadeia full-feature, não o modelo antigo', () => {
  const { buildAgentPrompt, getAgentDefinition: getDef, resolveInstructionPath } = require('../src/agents');
  const agent = getDef('sheldon');
  const prompt = buildAgentPrompt(agent, 'claude', {
    instructionPath: resolveInstructionPath(agent, 'en'),
    interactionLanguage: 'en',
    autoHandoff: true
  });
  assert.doesNotMatch(prompt, /stops before the first `@dev`/, 'texto antigo (parada pré-dev) removido');
  assert.match(prompt, /canonical chain is `@product → @sheldon → @planner → @dev → @qa`/, 'texto novo descreve a cadeia canônica');
  assert.match(prompt, /only when enabled and triggered/, 'especialistas continuam proporcionais');
  assert.match(prompt, /NEVER auto-run `feature:close`/, 'gate humano preservado');
  assert.match(prompt, /clean vertical phase checkpoint is recovery state, never a human approval gate/, 'fases DEV limpas continuam sem confirmação');
});

test('resolveAutopilotSignal respeita o override create-once do agent-execution v2', async () => {
  const fsp = require('node:fs/promises');
  const os = require('node:os');
  const path = require('node:path');
  const { defaults } = require('../src/agent-execution/manifest');
  const { resolveAutopilotSignal } = require('../src/autopilot-signal');
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'aioson-ap-manifest-'));
  const contextPath = path.join(dir, '.aioson/context/project.context.md');
  const manifestPath = path.join(dir, '.aioson/context/agent-execution-cart.json');
  await fsp.mkdir(path.dirname(contextPath), { recursive: true });
  await fsp.writeFile(contextPath, '---\nauto_handoff: false\n---\n# ctx\n');
  const manifest = defaults('cart');
  manifest.orchestration.mode = 'autopilot';
  await fsp.writeFile(manifestPath, JSON.stringify(manifest));
  assert.deepEqual(
    await resolveAutopilotSignal(dir, { slug: 'cart' }),
    { enabled: true, source: 'agent_execution_manifest' }
  );
  manifest.orchestration.mode = 'step_by_step';
  await fsp.writeFile(manifestPath, JSON.stringify(manifest));
  assert.deepEqual(
    await resolveAutopilotSignal(dir, { slug: 'cart' }),
    { enabled: false, source: 'agent_execution_manifest' }
  );
});

// resolveAutopilotSignal: flag OU scheme semeado (escopado por slug).
test('resolveAutopilotSignal cobre flag, scheme semeado e escopo por slug', async () => {
  const fsp = require('node:fs/promises');
  const os = require('node:os');
  const path = require('node:path');
  const { resolveAutopilotSignal } = require('../src/autopilot-signal');
  const mk = async () => fsp.mkdtemp(path.join(os.tmpdir(), 'aioson-ap-signal-'));
  const w = async (dir, rel, content) => {
    const f = path.join(dir, rel);
    await fsp.mkdir(path.dirname(f), { recursive: true });
    await fsp.writeFile(f, content, 'utf8');
  };
  const scheme = (feature) => JSON.stringify({ feature, agentic_policy: { enabled: true } });

  // 1. flag true no frontmatter → on (fonte: frontmatter)
  const d1 = await mk();
  await w(d1, '.aioson/context/project.context.md', '---\nauto_handoff: true\n---\n# ctx\n');
  assert.deepEqual(await resolveAutopilotSignal(d1, {}), { enabled: true, source: 'frontmatter' });

  // 2. flag ausente + scheme semeado para a MESMA feature → on (fonte: scheme)
  const d2 = await mk();
  await w(d2, '.aioson/context/project.context.md', '---\nproject_name: "x"\n---\n# ctx\n');
  await w(d2, '.aioson/context/workflow-execute.json', scheme('cart'));
  assert.equal((await resolveAutopilotSignal(d2, { slug: 'cart' })).enabled, true);
  assert.equal((await resolveAutopilotSignal(d2, { slug: 'cart' })).source, 'seeded_scheme');

  // 3. scheme de OUTRA feature não conta quando o slug é conhecido
  assert.equal((await resolveAutopilotSignal(d2, { slug: 'billing' })).enabled, false);

  // 4. flag false explícito vence um scheme órfão (step-by-step é escolha do usuário)
  const d4 = await mk();
  await w(d4, '.aioson/context/project.context.md', '---\nauto_handoff: false\n---\n# ctx\n');
  await w(d4, '.aioson/context/workflow-execute.json', scheme('cart'));
  assert.equal((await resolveAutopilotSignal(d4, { slug: 'cart' })).enabled, false);

  // 5. nada configurado → off
  const d5 = await mk();
  assert.equal((await resolveAutopilotSignal(d5, {})).enabled, false);
});

// --step (desarme por-feature) vence o auto_handoff: true do projeto.
test('resolveAutopilotSignal: scheme desarmado para o slug atual vence o flag do projeto', async () => {
  const fsp = require('node:fs/promises');
  const os = require('node:os');
  const path = require('node:path');
  const { resolveAutopilotSignal } = require('../src/autopilot-signal');
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'aioson-ap-disarm-'));
  const w = async (rel, content) => {
    const f = path.join(dir, rel);
    await fsp.mkdir(path.dirname(f), { recursive: true });
    await fsp.writeFile(f, content, 'utf8');
  };
  await w('.aioson/context/project.context.md', '---\nauto_handoff: true\n---\n# ctx\n');
  await w('.aioson/context/workflow-execute.json', JSON.stringify({ feature: 'cart', agentic_policy: { enabled: false, mode: 'step_by_step' } }));

  // Slug bate -> desarme vence o flag (escolha por-feature > default do projeto).
  const disarmed = await resolveAutopilotSignal(dir, { slug: 'cart' });
  assert.equal(disarmed.enabled, false);
  assert.equal(disarmed.source, 'scheme_disarmed');

  // Slug diferente -> o desarme de OUTRA feature nao afeta; o flag do projeto vale.
  const other = await resolveAutopilotSignal(dir, { slug: 'billing' });
  assert.equal(other.enabled, true);
  assert.equal(other.source, 'frontmatter');
});

test('resolveAutopilotSignal: flags da ativação vencem o padrão sem persistir configuração', async () => {
  const fsp = require('node:fs/promises');
  const os = require('node:os');
  const path = require('node:path');
  const { resolveAutopilotSignal } = require('../src/autopilot-signal');
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'aioson-ap-direct-'));
  const contextPath = path.join(dir, '.aioson/context/project.context.md');
  await fsp.mkdir(path.dirname(contextPath), { recursive: true });

  await fsp.writeFile(contextPath, '---\nauto_handoff: false\n---\n# ctx\n');
  assert.deepEqual(
    await resolveAutopilotSignal(dir, { slug: 'cart', auto: true }),
    { enabled: true, source: 'activation_auto' }
  );

  await fsp.writeFile(contextPath, '---\nauto_handoff: true\n---\n# ctx\n');
  assert.deepEqual(
    await resolveAutopilotSignal(dir, { slug: 'cart', step: true }),
    { enabled: false, source: 'activation_step' }
  );
  assert.deepEqual(
    await resolveAutopilotSignal(dir, { slug: 'cart', auto: true, step: true }),
    { enabled: false, source: 'activation_step' }
  );
});

test('managed client instructions preserve per-activation Autopilot flags and the human close gate', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.resolve(__dirname, '..');
  // The repo's own root files are pointers; the managed instructions are their kernels.
  for (const rel of ['.aioson/gateway/agents.kernel.md', '.aioson/gateway/claude.kernel.md', 'template/AGENTS.md', 'template/CLAUDE.md']) {
    const content = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.match(content, /current activation explicitly includes `--auto`/);
    assert.match(content, /explicit `--step` disables Autopilot for that activation/);
    assert.match(content, /auto-closes after final QA unless `\.aioson\/closure-policy\.json` leaves it to the owner/);
    assert.match(content, /`--step` suppresses close/);
    assert.match(content, /Closure never authorizes publish/);
  }
});
