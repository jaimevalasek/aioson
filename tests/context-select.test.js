'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { selectContext, pathMatchesPattern } = require('../src/context-selector');
const { runContextSelect } = require('../src/commands/context-select');

async function makeTmpDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'aioson-context-select-'));
}

async function writeFile(dir, relPath, content) {
  const full = path.join(dir, relPath);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content, 'utf8');
  return full;
}

function logger() {
  const lines = [];
  return {
    lines,
    log(value) { lines.push(String(value)); }
  };
}

test('pathMatchesPattern supports prefix, single-star and double-star matches', () => {
  assert.equal(pathMatchesPattern('src/commands/context-select.js', 'src/**'), true);
  assert.equal(pathMatchesPattern('src/commands/context-select.js', 'src/*'), false);
  assert.equal(pathMatchesPattern('src/cli.js', 'src/*.js'), true);
  assert.equal(pathMatchesPattern('tests/context-select.test.js', 'src/**'), false);
});

test('context:select discovers nested rules and uses priority only after relevance is proven', async () => {
  const dir = await makeTmpDir();
  try {
    await writeFile(dir, '.aioson/context/project.context.md', '---\nframework: Node.js\n---\n# Project');
    await writeFile(dir, '.aioson/context/project-pulse.md', '---\nactive_feature: (none)\n---\n# Pulse');
    const rule = (name, priority, trigger) => [
      '---',
      `name: ${name}`,
      `description: ${name}`,
      'agents: [dev]',
      'modes: [executing]',
      `priority: ${priority}`,
      `triggers: [${trigger}]`,
      'load_tier: trigger',
      '---',
      `# ${name}`
    ].join('\n');

    await writeFile(dir, '.aioson/rules/forms/low.md', rule('low', 1, 'cpf validation'));
    await writeFile(dir, '.aioson/rules/forms/high.md', rule('high', 20, 'cpf validation'));
    await writeFile(dir, '.aioson/rules/forms/irrelevant.md', rule('irrelevant', 100, 'deploy kubernetes'));

    const result = await selectContext(dir, {
      agent: 'dev',
      mode: 'executing',
      task: 'implement cpf validation',
      semantic: false
    });
    const paths = result.selected.map((item) => item.path);

    assert.ok(paths.includes('.aioson/rules/forms/high.md'));
    assert.ok(paths.includes('.aioson/rules/forms/low.md'));
    assert.equal(paths.includes('.aioson/rules/forms/irrelevant.md'), false, 'priority cannot bypass eligibility');
    assert.ok(
      paths.indexOf('.aioson/rules/forms/high.md') < paths.indexOf('.aioson/rules/forms/low.md'),
      'higher priority orders equally relevant rules first'
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('context:select keeps governance out of planning when no trigger fires', async () => {
  const dir = await makeTmpDir();
  try {
    await writeFile(dir, '.aioson/context/project.context.md', '---\nframework: Node.js\n---\n# Project');
    await writeFile(dir, '.aioson/context/project-pulse.md', '---\nactive_feature: (none)\n---\n# Pulse');
    await writeFile(dir, '.aioson/design-docs/folder-structure.md', [
      '---',
      'description: "Folder structure"',
      'agents: [dev, planner]',
      'modes: [planning, executing]',
      'task_types: [implementation-architecture, file-creation]',
      'load_tier: trigger',
      'triggers: [creating files, designing implementation structure]',
      'paths: [src/**]',
      '---',
      '# Folder Structure'
    ].join('\n'));

    const result = await selectContext(dir, {
      agent: 'dev',
      mode: 'planning',
      task: 'summarize current status'
    });

    const selected = result.selected.map((item) => item.path);
    assert.ok(selected.includes('.aioson/context/project.context.md'));
    assert.ok(selected.includes('.aioson/context/project-pulse.md'));
    assert.equal(selected.includes('.aioson/design-docs/folder-structure.md'), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('context:select keeps implementation-only foundation out of product planning', async () => {
  const dir = await makeTmpDir();
  try {
    await writeFile(dir, '.aioson/context/project.context.md', '---\nframework: Node.js\n---\n# Project');
    await writeFile(dir, '.aioson/context/project-pulse.md', '---\nactive_feature: (none)\n---\n# Pulse');
    await writeFile(dir, '.aioson/context/dev-state.md', '---\nactive_feature: demo\n---\n# Dev State');
    await writeFile(dir, '.aioson/context/memory-index.md', '# Memory Index');

    const product = await selectContext(dir, {
      agent: 'product',
      mode: 'planning',
      task: 'prepare product intake'
    });
    const productSelected = product.selected.map((item) => item.path);
    assert.ok(productSelected.includes('.aioson/context/project.context.md'));
    assert.ok(productSelected.includes('.aioson/context/project-pulse.md'));
    assert.equal(productSelected.includes('.aioson/context/dev-state.md'), false);
    assert.equal(productSelected.includes('.aioson/context/memory-index.md'), false);

    const dev = await selectContext(dir, {
      agent: 'dev',
      mode: 'planning',
      task: 'resume implementation'
    });
    const devSelected = dev.selected.map((item) => item.path);
    assert.ok(devSelected.includes('.aioson/context/dev-state.md'));
    // memory-index.md is a reading-order guide, not law for every dev brief:
    // the phase starts from its capsule (context-selector AGENT_ALWAYS).
    assert.equal(devSelected.includes('.aioson/context/memory-index.md'), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('context:select gives dev (which absorbed deyvin) its continuity files on activation and continuation', async () => {
  const dir = await makeTmpDir();
  try {
    await writeFile(dir, '.aioson/context/project.context.md', '---\nframework: Node.js\n---\n# Project');
    await writeFile(dir, '.aioson/context/project-pulse.md', '---\nactive_feature: checkout\n---\n# Pulse');
    await writeFile(dir, '.aioson/context/dev-state.md', '---\nactive_feature: checkout\n---\n# Dev State');
    await writeFile(dir, '.aioson/context/memory-index.md', '# Memory Index');
    await writeFile(dir, '.aioson/context/spec-checkout.md', '---\nfeature: checkout\n---\n# Spec');
    await writeFile(dir, '.aioson/context/features/checkout/dossier.md', '---\nfeature: checkout\n---\n# Dossier');

    // dev owns continuity: a bare activation reads where work stopped and
    // keeps the active feature's spec and dossier out until a task arrives.
    for (const agent of ['dev', 'deyvin']) {
      const activation = await selectContext(dir, {
        agent,
        mode: 'planning',
        task: 'agent activation without concrete task'
      });
      const activationSelected = activation.selected.map((item) => item.path);
      assert.equal(activation.activation_only, true, agent);
      assert.ok(activationSelected.includes('.aioson/context/project.context.md'), agent);
      assert.ok(activationSelected.includes('.aioson/context/project-pulse.md'), agent);
      assert.ok(activationSelected.includes('.aioson/context/dev-state.md'), agent);
      assert.equal(activationSelected.includes('.aioson/context/spec-checkout.md'), false, agent);
      assert.equal(activationSelected.includes('.aioson/context/features/checkout/dossier.md'), false, agent);
    }

    const continuation = await selectContext(dir, {
      agent: 'dev',
      mode: 'planning',
      task: 'continue checkout implementation'
    });
    const continuationSelected = continuation.selected.map((item) => item.path);
    assert.equal(continuation.activation_only, false);
    assert.ok(continuationSelected.includes('.aioson/context/dev-state.md'));
    assert.ok(continuationSelected.includes('.aioson/context/spec-checkout.md'));
    assert.ok(continuationSelected.includes('.aioson/context/features/checkout/dossier.md'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('context:select restricts briefing activation-only planning to foundation context', async () => {
  const dir = await makeTmpDir();
  try {
    await writeFile(dir, '.aioson/context/project.context.md', '---\nframework: Node.js\n---\n# Project');
    await writeFile(dir, '.aioson/context/project-pulse.md', '---\nactive_feature: checkout\n---\n# Pulse');
    await writeFile(dir, '.aioson/context/dev-state.md', '---\nactive_feature: checkout\n---\n# Dev State');
    await writeFile(dir, '.aioson/context/prd-checkout.md', '---\nfeature: checkout\n---\n# PRD');
    await writeFile(dir, '.aioson/context/features/checkout/dossier.md', '---\nfeature: checkout\n---\n# Dossier');

    const activation = await selectContext(dir, {
      agent: 'briefing',
      mode: 'planning',
      task: 'agent activation without concrete task'
    });
    const activationSelected = activation.selected.map((item) => item.path);
    assert.equal(activation.activation_only, true);
    assert.ok(activationSelected.includes('.aioson/context/project.context.md'));
    assert.ok(activationSelected.includes('.aioson/context/project-pulse.md'));
    assert.equal(activationSelected.includes('.aioson/context/dev-state.md'), false);
    assert.equal(activationSelected.includes('.aioson/context/prd-checkout.md'), false);
    assert.equal(activationSelected.includes('.aioson/context/features/checkout/dossier.md'), false);

    const drafting = await selectContext(dir, {
      agent: 'briefing',
      mode: 'planning',
      task: 'draft briefing for checkout feature'
    });
    assert.equal(drafting.activation_only, false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('context:select restricts product activation-only planning to foundation context', async () => {
  const dir = await makeTmpDir();
  try {
    await writeFile(dir, '.aioson/context/project.context.md', '---\nframework: Node.js\n---\n# Project');
    await writeFile(dir, '.aioson/context/project-pulse.md', '---\nactive_feature: checkout\n---\n# Pulse');
    await writeFile(dir, '.aioson/context/dev-state.md', '---\nactive_feature: checkout\n---\n# Dev State');
    await writeFile(dir, '.aioson/context/prd-checkout.md', '---\nfeature: checkout\n---\n# PRD');
    await writeFile(dir, '.aioson/context/features/checkout/dossier.md', '---\nfeature: checkout\n---\n# Dossier');

    const activation = await selectContext(dir, {
      agent: 'product',
      mode: 'planning',
      task: 'agent activation without concrete task'
    });
    const activationSelected = activation.selected.map((item) => item.path);
    assert.equal(activation.activation_only, true);
    assert.ok(activationSelected.includes('.aioson/context/project.context.md'));
    assert.ok(activationSelected.includes('.aioson/context/project-pulse.md'));
    assert.equal(activationSelected.includes('.aioson/context/dev-state.md'), false);
    assert.equal(activationSelected.includes('.aioson/context/prd-checkout.md'), false);
    assert.equal(activationSelected.includes('.aioson/context/features/checkout/dossier.md'), false);

    const concrete = await selectContext(dir, {
      agent: 'product',
      mode: 'planning',
      task: 'prepare product intake for checkout'
    });
    assert.equal(concrete.activation_only, false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('context:select restricts sheldon and planner activation-only planning to foundation context', async () => {
  const dir = await makeTmpDir();
  try {
    await writeFile(dir, '.aioson/context/project.context.md', '---\nframework: Node.js\n---\n# Project');
    await writeFile(dir, '.aioson/context/project-pulse.md', '---\nactive_feature: checkout\n---\n# Pulse');
    await writeFile(dir, '.aioson/context/dev-state.md', '---\nactive_feature: checkout\n---\n# Dev State');
    await writeFile(dir, '.aioson/context/prd-checkout.md', '---\nfeature: checkout\n---\n# PRD');
    await writeFile(dir, '.aioson/context/features/checkout/dossier.md', '---\nfeature: checkout\n---\n# Dossier');

    // analyst/ux-ui were retired into product, architect/pm/discovery-design-doc
    // into planner, scope-check into qa: the absorbers carry the restriction.
    for (const agent of ['sheldon', 'planner', 'qa', 'orchestrator']) {
      const activation = await selectContext(dir, {
        agent,
        mode: 'planning',
        task: 'agent activation without concrete task'
      });
      const selected = activation.selected.map((item) => item.path);
      assert.equal(activation.activation_only, true, `${agent} activation must be activation-only`);
      assert.ok(selected.includes('.aioson/context/project.context.md'), agent);
      assert.ok(selected.includes('.aioson/context/project-pulse.md'), agent);
      assert.equal(selected.includes('.aioson/context/dev-state.md'), false, agent);
      assert.equal(selected.includes('.aioson/context/prd-checkout.md'), false, agent);
      assert.equal(selected.includes('.aioson/context/features/checkout/dossier.md'), false, agent);

      const concrete = await selectContext(dir, {
        agent,
        mode: 'planning',
        task: 'enrich the checkout PRD'
      });
      assert.equal(concrete.activation_only, false, `${agent} concrete task must not be activation-only`);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('context:select loads governance for executing file creation paths', async () => {
  const dir = await makeTmpDir();
  try {
    await writeFile(dir, '.aioson/context/project.context.md', '---\nframework: Node.js\n---\n# Project');
    await writeFile(dir, '.aioson/design-docs/folder-structure.md', [
      '---',
      'description: "Folder structure"',
      'agents: [dev, planner]',
      'modes: [planning, executing]',
      'task_types: [implementation-architecture, file-creation]',
      'load_tier: trigger',
      'triggers: [creating files, designing implementation structure]',
      'paths: [src/**]',
      '---',
      '# Folder Structure'
    ].join('\n'));
    await writeFile(dir, '.aioson/design-docs/naming.md', [
      '---',
      'description: "Naming conventions"',
      'agents: [dev, planner]',
      'modes: [planning, executing]',
      'task_types: [file-creation, naming]',
      'load_tier: trigger',
      'triggers: [creating files, naming files]',
      'paths: [src/**]',
      '---',
      '# Naming'
    ].join('\n'));

    const result = await selectContext(dir, {
      agent: 'dev',
      mode: 'executing',
      task: 'create a new CLI command file',
      paths: 'src/commands/context-select.js'
    });

    const selected = result.selected.map((item) => item.path);
    assert.ok(selected.includes('.aioson/design-docs/folder-structure.md'));
    assert.ok(selected.includes('.aioson/design-docs/naming.md'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('context:select loads governance for planner implementation planning', async () => {
  const dir = await makeTmpDir();
  try {
    await writeFile(dir, '.aioson/context/project.context.md', '---\nframework: Node.js\n---\n# Project');
    await writeFile(dir, '.aioson/design-docs/componentization.md', [
      '---',
      'description: "Componentization"',
      'agents: [dev, planner]',
      'modes: [planning, executing]',
      'task_types: [implementation-architecture, module-boundary]',
      'load_tier: trigger',
      'triggers: [split module, designing implementation structure]',
      'paths: [src/**]',
      '---',
      '# Componentization'
    ].join('\n'));

    const result = await selectContext(dir, {
      agent: 'planner',
      mode: 'planning',
      task: 'design implementation architecture and module boundaries',
      paths: 'src/lib/context.js'
    });

    assert.ok(result.selected.some((item) => item.path === '.aioson/design-docs/componentization.md'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('context:select loads ui-spec only for UI implementation context', async () => {
  const dir = await makeTmpDir();
  try {
    await writeFile(dir, '.aioson/context/project.context.md', '---\nframework: Node.js\n---\n# Project');
    await writeFile(dir, '.aioson/context/ui-spec.md', '# UI Spec\n\nScreens and frontend states.');

    const backend = await selectContext(dir, {
      agent: 'dev',
      mode: 'executing',
      task: 'implement the API service and repository',
      paths: 'src/services/orders.js'
    });
    assert.equal(
      backend.selected.some((item) => item.path === '.aioson/context/ui-spec.md'),
      false
    );

    const frontend = await selectContext(dir, {
      agent: 'dev',
      mode: 'executing',
      task: 'implement UI components from the UI spec',
      paths: 'src/components/OrderPanel.jsx'
    });
    assert.ok(frontend.selected.some((item) => item.path === '.aioson/context/ui-spec.md'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('context:select recognizes feature-scoped ui-spec artifacts', async () => {
  const dir = await makeTmpDir();
  try {
    await writeFile(dir, '.aioson/context/project.context.md', '---\nframework: Node.js\n---\n# Project');
    await writeFile(dir, '.aioson/context/ui-spec-checkout.md', '# UI Spec\n\nCheckout UI.');

    const result = await selectContext(dir, {
      agent: 'dev',
      mode: 'executing',
      feature: 'checkout',
      task: 'implement checkout frontend'
    });

    assert.ok(result.selected.some((item) => item.path === '.aioson/context/ui-spec-checkout.md'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('context:select command returns JSON-compatible selected paths', async () => {
  const dir = await makeTmpDir();
  try {
    await writeFile(dir, '.aioson/context/project.context.md', '---\nframework: Node.js\n---\n# Project');
    const result = await runContextSelect({
      args: [dir],
      options: { agent: 'dev', mode: 'planning', json: true },
      logger: logger()
    });

    assert.equal(result.ok, true);
    assert.equal(result.agent, 'dev');
    assert.ok(result.selected.some((item) => item.path === '.aioson/context/project.context.md'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('context:select separates product planning docs from PRD writing docs', async () => {
  const dir = await makeTmpDir();
  try {
    await writeFile(dir, '.aioson/context/project.context.md', '---\nframework: Node.js\n---\n# Project');
    await writeFile(dir, '.aioson/docs/product/conversation-playbook.md', [
      '---',
      'description: "Product conversation playbook"',
      'agents: [product]',
      'modes: [planning]',
      'task_types: [product-intake, feature-definition]',
      'load_tier: trigger',
      'triggers: [structured intake, product questions]',
      '---',
      '# Conversation'
    ].join('\n'));
    await writeFile(dir, '.aioson/docs/product/prd-contract.md', [
      '---',
      'description: "Product PRD contract"',
      'agents: [product]',
      'modes: [executing]',
      'task_types: [prd-writing, output-contract]',
      'load_tier: trigger',
      'triggers: [writing PRD, PRD contract]',
      '---',
      '# PRD Contract'
    ].join('\n'));

    const planning = await selectContext(dir, {
      agent: 'product',
      mode: 'planning',
      task: 'prepare structured intake for feature definition'
    });
    const planningSelected = planning.selected.map((item) => item.path);
    assert.ok(planningSelected.includes('.aioson/docs/product/conversation-playbook.md'));
    assert.equal(planningSelected.includes('.aioson/docs/product/prd-contract.md'), false);

    const executing = await selectContext(dir, {
      agent: 'product',
      mode: 'executing',
      task: 'writing PRD and applying PRD contract',
      paths: '.aioson/context/prd-checkout.md'
    });
    const executingSelected = executing.selected.map((item) => item.path);
    assert.ok(executingSelected.includes('.aioson/docs/product/prd-contract.md'));
    assert.equal(executingSelected.includes('.aioson/docs/product/conversation-playbook.md'), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('context:select loads briefing craft only when justified by briefing triggers', async () => {
  const dir = await makeTmpDir();
  try {
    await writeFile(dir, '.aioson/context/project.context.md', '---\nframework: Node.js\n---\n# Project');
    await writeFile(dir, '.aioson/docs/briefing/briefing-craft.md', [
      '---',
      'description: "Briefing craft guide"',
      'agents: [briefing]',
      'modes: [planning, executing]',
      'task_types: [briefing-craft, jtbd-framing, gap-classification]',
      'load_tier: justified',
      'triggers: [weak briefing, generic conversation, JTBD, more than 3 open questions]',
      'tags: [briefing, jtbd, gaps]',
      '---',
      '# Briefing Craft'
    ].join('\n'));

    const ordinary = await selectContext(dir, {
      agent: 'briefing',
      mode: 'planning',
      task: 'create a new briefing from a clear plan'
    });
    assert.equal(
      ordinary.selected.some((item) => item.path === '.aioson/docs/briefing/briefing-craft.md'),
      false
    );

    const justified = await selectContext(dir, {
      agent: 'briefing',
      mode: 'planning',
      task: 'fix a weak briefing with generic conversation, JTBD framing, and more than 3 open questions'
    });
    assert.ok(justified.selected.some((item) => item.path === '.aioson/docs/briefing/briefing-craft.md'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('context:select semantic search loads eligible rules by body content without bypassing agent scope', async () => {
  const dir = await makeTmpDir();
  try {
    await writeFile(dir, '.aioson/context/project.context.md', [
      '---',
      'framework: Laravel',
      'project_type: web-app',
      '---',
      '# Project'
    ].join('\n'));
    await writeFile(dir, '.aioson/context/project-pulse.md', '---\nactive_feature: (none)\n---\n# Pulse');
    await writeFile(dir, '.aioson/rules/implementation-style.md', [
      '---',
      'name: implementation-style',
      'description: "General implementation style"',
      'agents: [dev]',
      'modes: [executing]',
      'load_tier: trigger',
      '---',
      '# Implementation Style',
      '',
      'Source code identifiers must be English and Laravel controllers should stay thin.'
    ].join('\n'));
    await writeFile(dir, '.aioson/rules/squad-only.md', [
      '---',
      'name: squad-only',
      'description: "Squad language rule"',
      'agents: [squad]',
      'modes: [executing]',
      'load_tier: trigger',
      '---',
      '# Squad Only',
      '',
      'Source code identifiers must be English.'
    ].join('\n'));

    const result = await selectContext(dir, {
      agent: 'dev',
      mode: 'executing',
      task: 'implementar controller Laravel com código em inglês',
      paths: 'app/Http/Controllers/OrderController.php'
    });
    const selected = result.selected.map((item) => item.path);

    assert.ok(result.semantic.enabled);
    assert.ok(result.semantic.terms.includes('english'));
    assert.ok(selected.includes('.aioson/rules/implementation-style.md'));
    assert.equal(selected.includes('.aioson/rules/squad-only.md'), false);
    assert.ok(
      result.selected.find((item) => item.path === '.aioson/rules/implementation-style.md').reason.includes('semantic:')
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('archived instructions require an explicit routing signal, not semantic similarity', async () => {
  const dir = await makeTmpDir();
  try {
    const legacyPath = '.aioson/docs/legacy-gateway.md';
    await writeFile(dir, legacyPath, [
      '---', 'load_tier: archive', 'task_types: [legacy-gateway-reference]', '---',
      '# Historical gateway', 'Customer billing invoices refunds validation routing.'
    ].join('\n'));
    const normal = await selectContext(dir, {
      agent: 'dev', mode: 'executing', task: 'Customer billing invoices refunds validation routing'
    });
    assert.equal(normal.selected.some((item) => item.path === legacyPath), false);
    const archaeology = await selectContext(dir, {
      agent: 'dev', mode: 'executing', task: 'legacy-gateway-reference'
    });
    assert.ok(archaeology.selected.some((item) => item.path === legacyPath));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('context:select loads implementation structure rules for Laravel data-access tasks', async () => {
  const dir = await makeTmpDir();
  try {
    await writeFile(dir, '.aioson/context/project.context.md', [
      '---',
      'framework: Laravel',
      'project_type: web-app',
      '---',
      '# Project'
    ].join('\n'));
    await writeFile(dir, '.aioson/context/project-pulse.md', '---\nactive_feature: checkout\n---\n# Pulse');
    await writeFile(dir, '.aioson/rules/source-code-language-convention.md', await fs.readFile(path.join(__dirname, '..', 'template/.aioson/rules/source-code-language-convention.md'), 'utf8'));
    await writeFile(dir, '.aioson/rules/implementation-structure-and-data-access.md', await fs.readFile(path.join(__dirname, '..', 'template/.aioson/rules/implementation-structure-and-data-access.md'), 'utf8'));

    const result = await selectContext(dir, {
      agent: 'dev',
      mode: 'executing',
      task: 'componentizar feature Laravel e evitar query builder exposto no controller',
      paths: 'app/Http/Controllers/CheckoutController.php,app/Services/CheckoutService.php'
    });
    const selected = result.selected.map((item) => item.path);

    assert.ok(selected.includes('.aioson/rules/source-code-language-convention.md'));
    assert.ok(selected.includes('.aioson/rules/implementation-structure-and-data-access.md'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ─── two fronts on one folder (parallel-sessions) ───
// Measured on a consumer with two chats: the chat naming its own feature got
// the project-level dev-state.md — the other chat's feature and next step,
// the last one written — as binding context, and its own state as recall.

test('AC-parallel-sessions-26 @dev naming its feature binds that front\'s own dev state, never the other chat\'s', async () => {
  const dir = await makeTmpDir();
  try {
    await writeFile(dir, '.aioson/context/project.context.md', '---\nframework: Node.js\n---\n# Project');
    await writeFile(dir, '.aioson/context/project-pulse.md', '---\nactive_feature: installers\n---\n# Pulse');
    // The other chat wrote last: the project-level copy names its Simple Plan.
    await writeFile(dir, '.aioson/context/dev-state.md', '---\nactive_feature: picker-cards\nnext_step: "Window check"\nstatus: in_progress\n---\n# Dev State');
    await writeFile(dir, '.aioson/context/features/installers/dev-state.md', '---\nactive_feature: installers\nactive_phase: 1\nnext_step: "Linux tests"\nstatus: in_progress\n---\n# Dev State');
    await writeFile(dir, '.aioson/context/features/picker-cards/dev-state.md', '---\nactive_feature: picker-cards\nnext_step: "Window check"\nstatus: in_progress\n---\n# Dev State');
    await writeFile(dir, '.aioson/context/features/installers/dossier.md', '---\nfeature: installers\n---\n# Dossier');

    const explain = '.aioson/context/dev-state.md,.aioson/context/features/picker-cards/dev-state.md';
    const pick = async (options) => {
      const result = await selectContext(dir, { agent: 'dev', mode: 'planning', semantic: false, explain, ...options });
      return { paths: result.selected.map((item) => item.path), result };
    };

    for (const task of ['fix the linux tests', 'agent activation without concrete task']) {
      const { paths, result } = await pick({ feature: 'installers', task });
      assert.ok(paths.includes('.aioson/context/features/installers/dev-state.md'), `own front state binds (${task})`);
      const own = result.selected.find((item) => item.path === '.aioson/context/features/installers/dev-state.md');
      assert.equal(own.load_tier, 'always', task);
      assert.equal(paths.includes('.aioson/context/dev-state.md'), false, `the other chat's copy is out (${task})`);
      assert.equal(paths.includes('.aioson/context/features/picker-cards/dev-state.md'), false, `the other front's own state is out (${task})`);
      const causes = Object.fromEntries(result.explain.map((entry) => [entry.path, entry.cause]));
      assert.equal(causes['.aioson/context/dev-state.md'], 'superseded_by_front_state', task);
      // A bare activation keeps everything but its continuity files out first.
      assert.equal(causes['.aioson/context/features/picker-cards/dev-state.md'], task.startsWith('agent activation') ? 'activation_only' : 'other_front_state', task);
    }

    // The other chat naming its own front gets its own, not this one's.
    const other = await pick({ feature: 'picker-cards', task: 'restyle the cards' });
    assert.ok(other.paths.includes('.aioson/context/features/picker-cards/dev-state.md'));
    assert.equal(other.paths.includes('.aioson/context/features/installers/dev-state.md'), false);

    // A chat naming no feature reads the project-level file (with two fronts
    // open dev:state:write makes it their index), and no front's own state.
    const bare = await pick({ task: 'agent activation without concrete task' });
    assert.ok(bare.paths.includes('.aioson/context/dev-state.md'));
    assert.equal(bare.paths.some((p) => p.startsWith('.aioson/context/features/') && p.endsWith('/dev-state.md')), false);

    // A front's resume state is @dev's own: a reviewer reads stage and artifacts.
    const qa = await selectContext(dir, { agent: 'qa', mode: 'planning', semantic: false, feature: 'installers', task: 'review the linux tests' });
    assert.equal(qa.selected.some((item) => item.path.endsWith('/dev-state.md')), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('AC-parallel-sessions-26 a feature with no state of its own does not inherit another front\'s project-level copy', async () => {
  const dir = await makeTmpDir();
  try {
    await writeFile(dir, '.aioson/context/project.context.md', '---\nframework: Node.js\n---\n# Project');
    await writeFile(dir, '.aioson/context/dev-state.md', '---\nactive_feature: picker-cards\nstatus: in_progress\n---\n# Dev State');
    const named = await selectContext(dir, { agent: 'dev', mode: 'planning', semantic: false, feature: 'installers', task: 'start the installers work', explain: '.aioson/context/dev-state.md' });
    assert.equal(named.selected.some((item) => item.path === '.aioson/context/dev-state.md'), false);
    assert.deepEqual(named.explain[0], { path: '.aioson/context/dev-state.md', status: 'excluded', cause: 'other_front_state', feature_slug: 'picker-cards' });

    // Its own legacy copy (a state written before fronts had their own file) still binds.
    const own = await selectContext(dir, { agent: 'dev', mode: 'planning', semantic: false, feature: 'picker-cards', task: 'continue the cards' });
    assert.ok(own.selected.some((item) => item.path === '.aioson/context/dev-state.md'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// A measuring call must be able to leave the measured project as it found it:
// `--no-persist` (and `--dry-run`, its alias as in squad:eval) skips the
// execution_events row context:select and context:brief append to an existing
// runtime store. Without either flag the row is still written.
test('context:select and context:brief --no-persist / --dry-run append no telemetry row', async () => {
  const { openRuntimeDb } = require('../src/runtime-store');
  const { runContextBrief } = require('../src/commands/context-brief');
  const { cleanupTmpDir } = require('./helpers/sqlite-cleanup');
  const dir = await makeTmpDir();
  try {
    await writeFile(dir, '.aioson/context/project.context.md', '---\nframework: Node.js\n---\n# Project');
    (await openRuntimeDb(dir)).db.close();
    const count = async (source) => {
      const { db } = await openRuntimeDb(dir, { mustExist: true });
      try { return db.prepare('SELECT COUNT(*) AS n FROM execution_events WHERE source = ?').get(source).n; } finally { db.close(); }
    };
    const base = { agent: 'dev', mode: 'planning', task: 'measure', json: true };

    await runContextSelect({ args: [dir], options: { ...base, 'dry-run': true }, logger: logger() });
    await runContextSelect({ args: [dir], options: { ...base, 'no-persist': true }, logger: logger() });
    assert.equal(await count('context_select'), 0, 'a measuring selection writes nothing');
    await runContextSelect({ args: [dir], options: base, logger: logger() });
    assert.equal(await count('context_select'), 1, 'a plain selection still records its row');

    await runContextBrief({ args: [dir], options: { ...base, 'no-persist': true }, logger: logger() });
    await runContextBrief({ args: [dir], options: { ...base, 'dry-run': true }, logger: logger() });
    assert.equal(await count('context_brief'), 0, 'a measuring brief writes nothing');
    await runContextBrief({ args: [dir], options: base, logger: logger() });
    assert.equal(await count('context_brief'), 1, 'a plain brief still records its row');
  } finally {
    await cleanupTmpDir(dir);
  }
});
