'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createTranslator } = require('../src/i18n');
const { runAgentEpilogue } = require('../src/commands/agent-epilogue');
const { runReviewCycle } = require('../src/commands/review-cycle');
const { initManifest } = require('../src/agent-execution/manifest');
const execFileAsync = promisify(execFile);

async function makeTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'aioson-agent-ops-'));
}

async function writeFile(dir, relPath, content) {
  const full = path.join(dir, relPath);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content, 'utf8');
}

async function initGit(dir) {
  await execFileAsync('git', ['init', '--quiet'], { cwd: dir, windowsHide: true });
}

function makeLogger() {
  const lines = [];
  return {
    lines,
    log: (line = '') => lines.push(String(line)),
    error: (line = '') => lines.push(String(line))
  };
}

test('agent:epilogue updates pulse and registers agent completion', async () => {
  const dir = await makeTempDir();
  const { t } = createTranslator('en');
  const result = await runAgentEpilogue({
    args: [dir],
    options: {
      json: true,
      agent: 'analyst',
      feature: 'checkout',
      summary: 'Requirements mapped',
      next: '@architect',
      'no-dossier': true
    },
    logger: makeLogger(),
    t
  });

  assert.equal(result.ok, true);
  assert.equal(result.agent, '@analyst');
  assert.ok(result.steps.some((step) => step.name === 'pulse:update' && step.ok));
  assert.ok(result.steps.some((step) => step.name === 'agent:done' && step.ok));
  assert.equal(result.agent_done.auto_advance.skipped, 'no_active_workflow');

  const pulse = await fs.readFile(path.join(dir, '.aioson/context/project-pulse.md'), 'utf8');
  assert.match(pulse, /last_agent: analyst/);
  assert.match(pulse, /active_feature: checkout/);
  assert.match(pulse, /Requirements mapped/);
});

test('agent:epilogue forwards artifact locators (--file/--slug/--dir) to the agent:done done-gate', async () => {
  const dir = await makeTempDir();
  const { t } = createTranslator('en');

  // Without a locator the auto-fire surfaces the hint (skipped, never failing).
  const noLocator = await runAgentEpilogue({
    args: [dir],
    options: { json: true, agent: 'shakedown', summary: 'walkthrough done', 'no-dossier': true },
    logger: makeLogger(),
    t
  });
  const hintStep = noLocator.steps.find((s) => s.name === 'verify:artifact');
  assert.ok(hintStep, 'verify:artifact step missing from epilogue');
  assert.equal(hintStep.skipped, true);
  assert.match(String(hintStep.reason), /--file=<path>/);

  // With --file threaded, the real advisory check runs (report missing -> not ok,
  // but the epilogue itself stays ok: the gate is advisory by contract).
  const withFile = await runAgentEpilogue({
    args: [dir],
    options: {
      json: true,
      agent: 'shakedown',
      summary: 'walkthrough done',
      file: '.aioson/context/shakedown-demo.md',
      'no-dossier': true
    },
    logger: makeLogger(),
    t
  });
  const realStep = withFile.steps.find((s) => s.name === 'verify:artifact');
  assert.ok(realStep, 'verify:artifact step missing from epilogue');
  assert.equal(realStep.skipped, false);
  assert.equal(realStep.ok, false);
  assert.equal(withFile.ok, true, 'advisory artifact gate must never flip the epilogue result');
});

test('agent:epilogue surfaces the secondary (`also:`) done-gate kinds, not only the primary', async () => {
  const dir = await makeTempDir();
  const { t } = createTranslator('en');
  // squad = squad-pilot primary + a kind=visual rider over output/{slug}/pilot.
  // With no pilot on disk the rider reports its skip; before this step existed
  // the rider of any epilogue-routed agent vanished (agent:done ran json-only).
  const result = await runAgentEpilogue({
    args: [dir],
    options: { json: true, agent: 'squad', summary: 'pilot built', slug: 'acme', 'no-dossier': true },
    logger: makeLogger(),
    t
  });
  const primary = result.steps.find((s) => s.name === 'verify:artifact');
  assert.ok(primary, 'primary verify:artifact step missing');
  const rider = result.steps.find((s) => s.name === 'verify:artifact:visual');
  assert.ok(rider, `rider step missing — steps: ${result.steps.map((s) => s.name).join(', ')}`);
  assert.equal(rider.skipped, true);
  assert.match(String(rider.reason), /no HTML surface/);
  assert.equal(result.ok, true, 'riders are advisory like the primary');
});

test('agent:prompt keeps Sheldon PRD-only even when a legacy config routes it to Dev', async () => {
  const dir = await makeTempDir();
  const { runAgentPrompt } = require('../src/commands/agents');
  await writeFile(dir, '.aioson/context/project.context.md', '---\nclassification: SMALL\n---\n# Project\n');
  await writeFile(
    dir,
    '.aioson/context/workflow.config.json',
    JSON.stringify({ version: 1, feature: { SMALL: ['product', 'sheldon', 'dev', 'qa'] } })
  );

  const res = await runAgentPrompt({
    args: ['sheldon', dir],
    options: { headless: true, feature: 'demo' },
    logger: makeLogger(),
    t: () => undefined
  });

  assert.ok(!res.prompt.includes('Active lane: LEAN'));
  assert.ok(!res.prompt.includes('RF-LEAN'));
  assert.ok(!res.prompt.includes('spec-demo.md'));
  assert.match(res.prompt, /prd-\{slug\}\.md|prd-demo\.md/i);
});

test('agent:prompt sheldon does NOT inject the lean directive in the full chain (no config)', async () => {
  const dir = await makeTempDir();
  const { runAgentPrompt } = require('../src/commands/agents');
  await writeFile(dir, '.aioson/context/project.context.md', '---\nclassification: SMALL\n---\n# Project\n');

  const res = await runAgentPrompt({
    args: ['sheldon', dir],
    options: { headless: true, feature: 'demo' },
    logger: makeLogger(),
    t: () => undefined
  });

  assert.ok(!res.prompt.includes('Active lane: LEAN'), 'full chain must not inject the lean directive');
});

test('agent:epilogue emits an advisory contract:integrity step for a runtime dev completion without a contract', async () => {
  const dir = await makeTempDir();
  const { t } = createTranslator('en');
  const slug = 'runtime-untracked';
  // Runtime signal the framework can locate (prototype manifest), no contract.
  await writeFile(dir, `.aioson/briefings/${slug}/prototype-manifest.md`, '# Core interactions\n');

  const result = await runAgentEpilogue({
    args: [dir],
    options: {
      json: true,
      agent: 'dev',
      feature: slug,
      summary: 'Implemented the slice',
      'no-dossier': true
    },
    logger: makeLogger(),
    t
  });

  const advisory = result.steps.find((step) => step.name === 'contract:integrity');
  assert.ok(advisory, 'expected a contract:integrity advisory step');
  assert.equal(advisory.ok, false);
  assert.match(String(advisory.reason), /missing_runtime_contract/);
  // Advisory must never be promoted to a blocking error.
  assert.ok(!result.errors.some((e) => e.step === 'contract:integrity'));
});

test('agent:epilogue does not emit a contract:integrity step for a non dev/qa agent', async () => {
  const dir = await makeTempDir();
  const { t } = createTranslator('en');
  const slug = 'runtime-analyst';
  await writeFile(dir, `.aioson/briefings/${slug}/prototype-manifest.md`, '# Core interactions\n');

  const result = await runAgentEpilogue({
    args: [dir],
    options: { json: true, agent: 'analyst', feature: slug, summary: 'Mapped', 'no-dossier': true },
    logger: makeLogger(),
    t
  });

  assert.ok(!result.steps.some((step) => step.name === 'contract:integrity'));
});

test('agent:epilogue emits an advisory audit:code step for a dev completion with a HIGH anti-pattern in the diff', async () => {
  const { execFileSync } = require('node:child_process');
  const dir = await makeTempDir();
  const { t } = createTranslator('en');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'a@b.c'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'a'], { cwd: dir });
  // Untracked changed file carrying a HIGH anti-pattern (eval) — picked up by --changed.
  await writeFile(dir, 'src/bad.ts', 'export const r = eval("1+1");\n');

  const result = await runAgentEpilogue({
    args: [dir],
    options: { json: true, agent: 'dev', feature: 'feat-x', summary: 'did the slice', 'no-dossier': true },
    logger: makeLogger(),
    t
  });

  const audit = result.steps.find((step) => step.name === 'audit:code');
  assert.ok(audit, 'expected an audit:code advisory step');
  assert.equal(audit.ok, false);
  assert.match(String(audit.reason), /HIGH/);
  // Advisory only — never a blocking error, never flips ok.
  assert.ok(!result.errors.some((e) => e.step === 'audit:code'));
});

test('agent:epilogue fires rules:check on a dev completion and reports the broken rule', async () => {
  // Wiring test, deliberately end-to-end: the whole point of this check is that
  // it runs by itself. A version of it that only lives in a prompt would pass a
  // prose review and fire nowhere.
  const { execFileSync } = require('node:child_process');
  const dir = await makeTempDir();
  const { t } = createTranslator('en');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'a@b.c'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'a'], { cwd: dir });
  await writeFile(dir, '.aioson/rules/source-code-language-convention.md',
    '---\nname: source-code-language-convention\ndescription: english identifiers\nenforcement: source-code-language\n---\n');
  await writeFile(dir, 'servidor/rotas/blocos.ts', 'export function criarBloco() { return 1; }\n');

  const result = await runAgentEpilogue({
    args: [dir],
    options: { json: true, agent: 'dev', feature: 'feat-x', summary: 'did the slice', 'no-dossier': true },
    logger: makeLogger(),
    t
  });

  const rules = result.steps.find((step) => step.name === 'rules:check');
  assert.ok(rules, 'expected a rules:check step at dev completion');
  assert.equal(rules.ok, false);
  assert.match(String(rules.reason), /source-code-language-convention/);
});

test('agent:epilogue names the protection an application is missing instead of counting it', async () => {
  const { execFileSync } = require('node:child_process');
  const dir = await makeTempDir();
  const { t } = createTranslator('en');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const rule = await fs.readFile(path.join(__dirname, '..', 'template', '.aioson', 'rules', 'security-baseline.md'), 'utf8');
  await writeFile(dir, '.aioson/rules/security-baseline.md', rule);
  await writeFile(dir, 'package.json', '{"dependencies":{"express":"^5","react":"^19"}}\n');
  await writeFile(dir, 'server/app.ts', 'export const app = express();\n');

  const result = await runAgentEpilogue({
    args: [dir],
    options: { json: true, agent: 'dev', feature: 'feat-x', summary: 'did the slice', 'no-dossier': true },
    logger: makeLogger(),
    t
  });

  const rules = result.steps.find((step) => step.name === 'rules:check');
  assert.equal(rules.ok, true, 'a proxy may send the headers: nothing blocks');
  assert.match(String(rules.reason), /Security: SEC-SBD-09: .*Content-Security-Policy.*\(server\/app\.ts:1\)/);
});

test('agent:epilogue: a clean diff never yields a failing audit:code advisory', async () => {
  const { execFileSync } = require('node:child_process');
  const dir = await makeTempDir();
  const { t } = createTranslator('en');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'a@b.c'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'a'], { cwd: dir });
  await writeFile(dir, 'src/clean.ts', 'export const add = (a: number, b: number): number => a + b;\n');

  const result = await runAgentEpilogue({
    args: [dir],
    options: { json: true, agent: 'dev', feature: 'feat-y', summary: 'clean slice', 'no-dossier': true },
    logger: makeLogger(),
    t
  });
  const audit = result.steps.find((step) => step.name === 'audit:code');
  assert.ok(!audit || audit.ok === true, 'a clean diff must not produce a failing audit:code advisory');
});

test('agent:epilogue does not emit an audit:code step for a non dev/qa agent', async () => {
  const { execFileSync } = require('node:child_process');
  const dir = await makeTempDir();
  const { t } = createTranslator('en');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'a@b.c'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'a'], { cwd: dir });
  await writeFile(dir, 'src/bad.ts', 'export const r = eval("1+1");\n');

  const result = await runAgentEpilogue({
    args: [dir],
    options: { json: true, agent: 'pm', feature: 'feat-z', summary: 'planned', 'no-dossier': true },
    logger: makeLogger(),
    t
  });
  assert.ok(!result.steps.some((step) => step.name === 'audit:code'));
});

test('agent:epilogue human output surfaces workflow auto-advance outcome', async () => {
  const dir = await makeTempDir();
  const { t } = createTranslator('en');
  const logger = makeLogger();
  const result = await runAgentEpilogue({
    args: [dir],
    options: {
      agent: 'analyst',
      feature: 'checkout',
      summary: 'Requirements mapped',
      'no-dossier': true
    },
    logger,
    t
  });

  assert.equal(result.ok, true);
  assert.ok(logger.lines.some((line) => /workflow skip: no_active_workflow/.test(line)));
});

test('review-cycle:advance uses agentic policy cap and stops at limit', async () => {
  const dir = await makeTempDir();
  await writeFile(
    dir,
    '.aioson/context/workflow-execute.json',
    JSON.stringify({
      agentic_policy: {
        enabled: true,
        review_cycle: {
          max_dev_qa_cycles: 2,
          max_tester_correction_cycles: 3,
          max_pentester_correction_cycles: 3
        }
      }
    }, null, 2)
  );

  const first = await runReviewCycle({
    args: [dir],
    options: { sub: 'advance', json: true, feature: 'checkout', plan: '.aioson/plans/checkout/corrections.md' },
    logger: makeLogger()
  });
  assert.equal(first.ok, true);
  assert.equal(first.action, 'invoke_dev');
  assert.equal(first.cycle, 1);
  assert.equal(first.max_cycles, 2);

  const second = await runReviewCycle({
    args: [dir],
    options: { sub: 'advance', json: true, feature: 'checkout', plan: '.aioson/plans/checkout/corrections.md' },
    logger: makeLogger()
  });
  assert.equal(second.cycle, 2);
  assert.equal(second.remaining_cycles, 0);

  const third = await runReviewCycle({
    args: [dir],
    options: { sub: 'advance', json: true, feature: 'checkout', plan: '.aioson/plans/checkout/corrections.md' },
    logger: makeLogger()
  });
  assert.equal(third.ok, true);
  assert.equal(third.action, 'stop_cycle_limit');
  assert.equal(third.reason, 'cycle_limit_reached');

  const exhausted = JSON.parse(
    await fs.readFile(path.join(dir, '.aioson/runtime/qa-dev-cycle.json'), 'utf8')
  );
  assert.equal(exhausted.status, 'limit_reached');
  assert.equal(exhausted.cycle, 2);

  const repeated = await runReviewCycle({
    args: [dir],
    options: { sub: 'advance', json: true, feature: 'checkout', plan: '.aioson/plans/checkout/corrections.md' },
    logger: makeLogger()
  });
  assert.equal(repeated.action, 'stop_cycle_limit');
  assert.equal(repeated.state.status, 'limit_reached');
});

test('review-cycle uses agent-execution selection and cycle limits before legacy policy', async () => {
  const dir = await makeTempDir();
  const created = await initManifest(dir, 'checkout', 'codex');
  created.manifest.cycle_limits.dev_qa = 1;
  await fs.writeFile(created.path, JSON.stringify(created.manifest, null, 2));
  await writeFile(
    dir,
    '.aioson/context/workflow-execute.json',
    JSON.stringify({
      agentic_policy: {
        enabled: true,
        review_cycle: { max_dev_qa_cycles: 5 }
      }
    })
  );
  await writeFile(dir, '.aioson/plans/checkout/corrections.md', '---\nstatus: open\n---\n# Corrections\n');

  const first = await runReviewCycle({
    args: [dir],
    options: {
      sub: 'advance',
      json: true,
      feature: 'checkout',
      plan: '.aioson/plans/checkout/corrections.md',
      source: 'qa',
      to: 'qa'
    },
    logger: makeLogger()
  });
  assert.equal(first.action, 'correct_locally');
  assert.equal(first.max_cycles, 1);

  const resolved = await runReviewCycle({
    args: [dir],
    options: {
      sub: 'resolve',
      json: true,
      feature: 'checkout',
      plan: '.aioson/plans/checkout/corrections.md',
      source: 'qa',
      to: 'qa'
    },
    logger: makeLogger()
  });
  assert.equal(resolved.action, 'invoke_qa');
  assert.equal(resolved.plan_update.reason, 'awaiting_independent_qa');
  const plan = await fs.readFile(path.join(dir, '.aioson/plans/checkout/corrections.md'), 'utf8');
  assert.match(plan, /status: open/);

  const stopped = await runReviewCycle({
    args: [dir],
    options: {
      sub: 'advance',
      json: true,
      feature: 'checkout',
      plan: '.aioson/plans/checkout/corrections.md',
      source: 'qa',
      to: 'qa'
    },
    logger: makeLogger()
  });
  assert.equal(stopped.action, 'stop_cycle_limit');
});

test('review-cycle respects a disabled target in agent-execution manifest', async () => {
  const dir = await makeTempDir();
  const created = await initManifest(dir, 'checkout', 'codex');
  created.manifest.agents.pentester.enabled = false;
  await fs.writeFile(created.path, JSON.stringify(created.manifest, null, 2));

  const result = await runReviewCycle({
    args: [dir],
    options: {
      sub: 'advance',
      json: true,
      feature: 'checkout',
      plan: '.aioson/context/security-findings-checkout.json',
      source: 'qa',
      to: 'pentester'
    },
    logger: makeLogger()
  });

  assert.equal(result.ok, true);
  assert.equal(result.action, 'stop_agent_disabled');
  assert.equal(result.reason, 'agent_disabled_in_execution_manifest');
});

test('review-cycle gives enabled Tester one bounded self-correction and then returns to QA', async () => {
  const dir = await makeTempDir();
  await initGit(dir);
  const created = await initManifest(dir, 'checkout', 'codex');
  created.manifest.agents.tester.enabled = true;
  created.manifest.cycle_limits.tester = 1;
  await fs.writeFile(created.path, JSON.stringify(created.manifest, null, 2));
  await writeFile(
    dir,
    '.aioson/context/test-report-checkout.md',
    '---\nstatus: open\n---\n# Tester report\n\nallowed_fix_paths: src/cart.js, tests/cart.test.js\n'
  );

  const started = await runReviewCycle({
    args: [dir],
    options: {
      sub: 'advance',
      json: true,
      feature: 'checkout',
      plan: '.aioson/context/test-report-checkout.md',
      source: 'tester',
      to: 'tester'
    },
    logger: makeLogger()
  });
  assert.equal(started.action, 'correct_locally');
  assert.equal(started.max_cycles, 1);
  assert.deepEqual(started.allowed_fix_paths, ['src/cart.js', 'tests/cart.test.js']);
  assert.match(started.task, /bounded tester self-correction.*return to @qa/i);
  await writeFile(dir, 'src/cart.js', 'module.exports = { fixed: true };\n');
  await writeFile(dir, 'tests/cart.test.js', "const test=require('node:test'); test('cart fix',()=>{});\n");

  const resolved = await runReviewCycle({
    args: [dir],
    options: {
      sub: 'resolve',
      json: true,
      feature: 'checkout',
      plan: '.aioson/context/test-report-checkout.md',
      source: 'tester',
      to: 'tester'
    },
    logger: makeLogger()
  });
  assert.equal(resolved.action, 'invoke_qa');
  assert.equal(resolved.next_agent, 'qa');
  assert.equal(resolved.plan_update.reason, 'awaiting_independent_qa');
  assert.equal(resolved.scope_verification.ok, true);
  assert.deepEqual(
    resolved.scope_verification.changed_paths.sort(),
    ['src/cart.js', 'tests/cart.test.js']
  );

  const stopped = await runReviewCycle({
    args: [dir],
    options: {
      sub: 'advance',
      json: true,
      feature: 'checkout',
      plan: '.aioson/context/test-report-checkout.md',
      source: 'tester',
      to: 'tester'
    },
    logger: makeLogger()
  });
  assert.equal(stopped.action, 'stop_cycle_limit');
});

test('review-cycle lets a directly active specialist self-correct without enabling future automatic runs', async () => {
  const dir = await makeTempDir();
  await initGit(dir);
  const created = await initManifest(dir, 'checkout', 'codex');
  created.manifest.agents.tester.enabled = false;
  created.manifest.cycle_limits.tester = 1;
  await fs.writeFile(created.path, JSON.stringify(created.manifest, null, 2));
  await writeFile(
    dir,
    '.aioson/context/test-report-checkout.md',
    '# Direct Tester report\n\nallowed_fix_paths: tests/cart.test.js\n'
  );

  const disabled = await runReviewCycle({
    args: [dir],
    options: {
      sub: 'advance',
      json: true,
      feature: 'checkout',
      plan: '.aioson/context/test-report-checkout.md',
      source: 'tester',
      to: 'tester'
    },
    logger: makeLogger()
  });
  assert.equal(disabled.action, 'stop_agent_disabled');

  const result = await runReviewCycle({
    args: [dir],
    options: {
      sub: 'advance',
      json: true,
      feature: 'checkout',
      plan: '.aioson/context/test-report-checkout.md',
      source: 'tester',
      to: 'tester',
      manual: true
    },
    logger: makeLogger()
  });
  assert.equal(result.action, 'correct_locally');
  assert.equal(result.max_cycles, 1);
  assert.equal(result.manual_authorized, true);
  const unchangedManifest = JSON.parse(await fs.readFile(created.path, 'utf8'));
  assert.equal(unchangedManifest.agents.tester.enabled, false);
});

test('review-cycle uses the selected Pentester packet without importing deferred finding paths', async () => {
  const dir = await makeTempDir();
  await initGit(dir);
  const plan = '.aioson/context/security-findings-checkout.json';
  const packet = {
    allowed_fix_paths: ['src/auth.js', 'tests/auth.test.js'],
    findings: [
      { id: 'SEC-1', status: 'open', recommended_owner: 'pentester' },
      { id: 'SEC-2', status: 'open', recommended_owner: 'dev',
        allowed_fix_paths: ['src/a.js', 'src/b.js', 'src/c.js', 'src/d.js'] }
    ]
  };
  await writeFile(dir, plan, JSON.stringify(packet));
  const options = { sub: 'advance', json: true, feature: 'checkout', plan,
    source: 'pentester', to: 'pentester', manual: true };
  const started = await runReviewCycle({ args: [dir], options, logger: makeLogger() });
  assert.equal(started.action, 'correct_locally');
  assert.deepEqual(started.allowed_fix_paths, packet.allowed_fix_paths);
  await writeFile(dir, 'src/auth.js', 'module.exports = { rejectUnsafe: true };\n');
  packet.findings[0].status = 'needs_validation';
  packet.findings[0].remediation = { status: 'applied_pending_qa' };
  await writeFile(dir, plan, JSON.stringify(packet));
  const resolved = await runReviewCycle({ args: [dir], options: { ...options, sub: 'resolve' }, logger: makeLogger() });
  assert.equal(resolved.action, 'invoke_qa');
  assert.equal(resolved.scope_verification.ok, true);
});

test('an empty explicit Pentester packet cannot inherit historical allowed paths', async () => {
  const { inspectCorrectionPacket } = require('../src/lib/specialist-correction');
  const dir = await makeTempDir();
  const plan = '.aioson/context/security-findings-checkout.json';
  await writeFile(dir, plan, JSON.stringify({ allowed_fix_paths: [], findings: [
    { status: 'fixed', allowed_fix_paths: ['src/auth.js'] }
  ] }));
  const result = await inspectCorrectionPacket(dir, plan, 'pentester');
  assert.equal(result.reason, 'allowed_fix_paths_missing');
});

test('review-cycle rejects specialist correction packets without deterministic allowed paths', async () => {
  const dir = await makeTempDir();
  await initGit(dir);
  const created = await initManifest(dir, 'checkout', 'codex');
  created.manifest.agents.tester.enabled = true;
  await fs.writeFile(created.path, JSON.stringify(created.manifest, null, 2));
  await writeFile(dir, '.aioson/context/test-report-checkout.md', '# Missing scope\n');

  const result = await runReviewCycle({
    args: [dir],
    options: {
      sub: 'advance',
      json: true,
      feature: 'checkout',
      plan: '.aioson/context/test-report-checkout.md',
      source: 'tester',
      to: 'tester'
    },
    logger: makeLogger()
  });

  assert.equal(result.action, 'stop_invalid_correction_scope');
  assert.equal(result.reason, 'allowed_fix_paths_missing');
  assert.equal(result.next_agent, 'dev');
});

test('review-cycle rejects specialist paths that could alter execution authority', async () => {
  const dir = await makeTempDir();
  await initGit(dir);
  const created = await initManifest(dir, 'checkout', 'codex');
  created.manifest.agents.tester.enabled = true;
  await fs.writeFile(created.path, JSON.stringify(created.manifest, null, 2));
  await writeFile(
    dir,
    '.aioson/context/test-report-checkout.md',
    'allowed_fix_paths: .aioson/context/agent-execution-checkout.json, tests/cart.test.js\n'
  );

  const result = await runReviewCycle({
    args: [dir],
    options: {
      sub: 'advance',
      json: true,
      feature: 'checkout',
      plan: '.aioson/context/test-report-checkout.md',
      source: 'tester',
      to: 'tester'
    },
    logger: makeLogger()
  });

  assert.equal(result.action, 'stop_invalid_correction_scope');
  assert.equal(result.reason, 'allowed_fix_paths_forbidden');
  assert.deepEqual(
    result.scope.forbidden_paths,
    ['.aioson/context/agent-execution-checkout.json']
  );
});

test('review-cycle blocks an out-of-scope specialist diff and routes it to DEV', async () => {
  const dir = await makeTempDir();
  await initGit(dir);
  const created = await initManifest(dir, 'checkout', 'codex');
  created.manifest.agents.pentester.enabled = true;
  created.manifest.cycle_limits.pentester = 1;
  await fs.writeFile(created.path, JSON.stringify(created.manifest, null, 2));
  await writeFile(
    dir,
    '.aioson/context/security-findings-checkout.json',
    JSON.stringify({
      findings: [{
        id: 'SEC-1',
        status: 'open',
        allowed_fix_paths: ['src/auth.js', 'tests/auth.test.js']
      }]
    }, null, 2)
  );

  const started = await runReviewCycle({
    args: [dir],
    options: {
      sub: 'advance',
      json: true,
      feature: 'checkout',
      plan: '.aioson/context/security-findings-checkout.json',
      source: 'pentester',
      to: 'pentester'
    },
    logger: makeLogger()
  });
  assert.equal(started.action, 'correct_locally');

  await writeFile(dir, 'src/auth.js', 'module.exports = { hardened: true };\n');
  await writeFile(dir, 'src/unrelated.js', 'module.exports = true;\n');
  const resolved = await runReviewCycle({
    args: [dir],
    options: {
      sub: 'resolve',
      json: true,
      feature: 'checkout',
      plan: '.aioson/context/security-findings-checkout.json',
      source: 'pentester',
      to: 'pentester'
    },
    logger: makeLogger()
  });

  assert.equal(resolved.action, 'stop_scope_violation');
  assert.equal(resolved.reason, 'correction_scope_violation');
  assert.equal(resolved.next_agent, 'dev');
  assert.deepEqual(resolved.scope_verification.violations, ['src/unrelated.js']);
});

test('review-cycle:resolve marks correction plan resolved and routes back to qa', async () => {
  const dir = await makeTempDir();
  await writeFile(
    dir,
    '.aioson/plans/checkout/corrections.md',
    '---\nstatus: open\n---\n\n# Corrections\n'
  );

  await runReviewCycle({
    args: [dir],
    options: { sub: 'advance', json: true, feature: 'checkout', plan: '.aioson/plans/checkout/corrections.md' },
    logger: makeLogger()
  });

  const resolved = await runReviewCycle({
    args: [dir],
    options: { sub: 'resolve', json: true, feature: 'checkout', plan: '.aioson/plans/checkout/corrections.md' },
    logger: makeLogger()
  });

  assert.equal(resolved.ok, true);
  assert.equal(resolved.action, 'invoke_qa');
  assert.equal(resolved.next_agent, 'qa');
  assert.equal(resolved.plan_update.ok, true);

  const plan = await fs.readFile(path.join(dir, '.aioson/plans/checkout/corrections.md'), 'utf8');
  assert.match(plan, /status: resolved/);
});

test('review-cycle:resolve does not write markdown frontmatter into non-markdown artifacts', async () => {
  const dir = await makeTempDir();
  const artifact = JSON.stringify({ findings: [{ id: 'SF-1', status: 'open' }] }, null, 2);
  await writeFile(dir, '.aioson/context/security-findings-checkout.json', artifact);

  await runReviewCycle({
    args: [dir],
    options: {
      sub: 'advance',
      json: true,
      source: 'pentester',
      feature: 'checkout',
      plan: '.aioson/context/security-findings-checkout.json'
    },
    logger: makeLogger()
  });

  const resolved = await runReviewCycle({
    args: [dir],
    options: {
      sub: 'resolve',
      json: true,
      source: 'pentester',
      feature: 'checkout',
      plan: '.aioson/context/security-findings-checkout.json'
    },
    logger: makeLogger()
  });

  assert.equal(resolved.ok, true);
  assert.equal(resolved.action, 'invoke_qa');
  assert.equal(resolved.plan_update.skipped, true);
  assert.equal(resolved.plan_update.reason, 'non_markdown_plan');

  const unchanged = await fs.readFile(path.join(dir, '.aioson/context/security-findings-checkout.json'), 'utf8');
  assert.equal(unchanged, artifact);
});
