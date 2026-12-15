'use strict';

// Review fixes on the paths that route through the workflow binding: with two
// features in progress and none selected, agent:prompt and workflow:heal
// refuse before anything is written (as workflow:next does), workflow:execute
// --feature carries its explicit selection to the snapshot and every
// transition, a phase kickoff resumes a feature QA sent back to DEV, and a
// malformed side file costs QA its guidance, never its activation.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runWorkflowNext } = require('../src/commands/workflow-next');
const { runDevResumeData } = require('../src/commands/dev-resume');
const { createTranslator } = require('../src/i18n');
const { approveAndSealSheldonReview } = require('./helpers/feature-evidence');

const CLI = path.join(__dirname, '..', 'bin', 'aioson.js');
const HOST_VARS = /^(CLAUDE|CODEX|OPENCODE|ANTIGRAVITY|AIOSON_LIVE|AIOSON_PLAY|AIOSON_PARENT|AIOSON_FEATURE)/i;
const TEMP_HOME = fsSync.mkdtempSync(path.join(os.tmpdir(), 'aioson-routing-home-'));
test.after(() => fsSync.rmSync(TEMP_HOME, { recursive: true, force: true }));

function hostEnv(vars = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !HOST_VARS.test(name)));
  return { ...env, HOME: TEMP_HOME, USERPROFILE: TEMP_HOME, XDG_CONFIG_HOME: path.join(TEMP_HOME, '.config'),
    AIOSON_PROJECT_REGISTRY: 'false', AIOSON_OPERATOR_MEMORY: 'false', AIOSON_OUTCOME_SHARE: 'off', ...vars };
}

function cli(argv, env = hostEnv()) {
  const result = spawnSync(process.execPath, [CLI, ...argv], { env, encoding: 'utf8', timeout: 120000 });
  let json = null;
  try { json = JSON.parse(result.stdout); } catch { /* text output */ }
  return { status: result.status, json, stdout: result.stdout, stderr: result.stderr };
}

async function project(t, features) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-routing-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const ctx = path.join(dir, '.aioson', 'context');
  await fs.mkdir(ctx, { recursive: true });
  await fs.writeFile(path.join(dir, '.aioson', 'config.md'), '# project\n', 'utf8');
  await fs.writeFile(path.join(ctx, 'project.context.md'), '---\nproject_name: "routing"\nproject_type: "web_app"\nprofile: "developer"\nframework: "Node.js"\nframework_installed: true\nclassification: "SMALL"\naioson_version: "1.93.1"\ninteraction_language: "en"\nconversation_language: "en"\n---\n\n# Project\n', 'utf8');
  const rows = features.map(([slug, status]) => `| ${slug} | ${status} | 2026-12-01 | — |`).join('\n');
  await fs.writeFile(path.join(ctx, 'features.md'), `# Features\n\n| slug | status | started | completed |\n|---|---|---|---|\n${rows}\n`, 'utf8');
  return { dir, ctx, state: () => JSON.parse(fsSync.readFileSync(path.join(ctx, 'workflow.state.json'), 'utf8')) };
}

// Bound to `orders` by an explicit selection; nothing selects a feature after it.
async function boundToOrders(t) {
  const p = await project(t, [['orders', 'in_progress'], ['billing', 'in_progress']]);
  assert.equal(cli(['workflow:next', p.dir, '--expect-feature=orders', '--json']).json.featureSlug, 'orders');
  await fs.rm(path.join(p.ctx, 'last-handoff.json'), { force: true });
  assert.equal(cli(['workflow:next', p.dir, '--json']).json.error.code, 'workflow_feature_required');
  return p;
}

function assertUntouched(p) {
  assert.equal(p.state().featureSlug, 'orders');
  assert.equal(fsSync.existsSync(path.join(p.ctx, 'features', 'orders', 'workflow.state.json')), false, 'orders was archived');
}

test('agent:prompt with two features in progress and none selected refuses before moving the binding', async t => {
  const p = await boundToOrders(t);
  const prompt = cli(['agent:prompt', 'dev', p.dir, '--tool=codex']);
  assert.notEqual(prompt.status, 0);
  assert.match(prompt.stderr + prompt.stdout, /Choose a feature with --expect-feature=<slug>\. Available features: orders, billing/);
  assertUntouched(p);
  const selected = cli(['agent:prompt', 'dev', p.dir, '--tool=codex', '--expect-feature=orders']);
  assert.equal(selected.status, 0, selected.stderr);
  assertUntouched(p);
});

test('workflow:heal with two features in progress and none selected refuses before moving the binding', async t => {
  const p = await boundToOrders(t);
  const heal = cli(['workflow:heal', p.dir, '--stage=dev', '--json']);
  assert.notEqual(heal.status, 0);
  assert.equal(heal.json.error.code, 'workflow_feature_required');
  assertUntouched(p);
});

test('workflow:execute --feature selects among several features in progress: the snapshot and the transition both name it', async t => {
  const p = await project(t, [['orders', 'in_progress'], ['billing', 'in_progress']]);
  const run = cli(['workflow:execute', p.dir, '--feature=orders', '--tool=claude', '--json']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(run.json.ok, true);
  assert.equal(run.json.stop_reason, 'stage_execution_required');
  assert.equal(run.json.suggestion.action, 'continue_stage');
  assert.equal(p.state().featureSlug, 'orders');
  assert.equal(p.state().current, 'product');
  const named = cli(['workflow:status', p.dir, '--expect-feature=orders', '--json']).json;
  assert.equal(named.state.featureSlug, 'orders');
  assert.notEqual(named.suggestion.action, 'choose_feature');
  // A plain overview still selects nothing, and never a feature nobody named.
  assert.equal(cli(['workflow:status', p.dir, '--json']).json.suggestion.action, 'choose_feature');
  assert.equal(cli(['workflow:status', p.dir, '--expect-feature=nope', '--json']).json.suggestion.action, 'choose_feature');
});

test('a phase kickoff resumes a feature QA sent back to DEV, through the registry aliases; a closed one still refuses', async t => {
  const plan = '---\nfeature: orders\nstatus: approved\n---\n\n# Implementation plan orders\n\n## Phase 1 — First\n\nDo it.\n\n- AC-1\n\n## Phase 2 — Second\n\nMore.\n\n- AC-2\n';
  for (const [status, expected] of [['qa_failed', true], ['qa_blocked', true], ['in-progress', true], ['In_Progress', true], ['done', false], ['paused', false]]) {
    const p = await project(t, [['orders', status]]);
    await fs.writeFile(path.join(p.ctx, 'implementation-plan-orders.md'), plan, 'utf8');
    await fs.writeFile(path.join(p.ctx, 'prd-orders.md'), '---\nfeature: orders\n---\n\n# PRD orders\n', 'utf8');
    const result = await runDevResumeData({ args: [p.dir], options: { feature: 'orders', phase: '2', capsule: true, resume: true, json: true } });
    assert.equal(result.ok, expected, `${status}: ${JSON.stringify(result).slice(0, 200)}`);
    if (!expected) assert.equal(result.reason, 'feature_inactive');
  }
});

test('a malformed closure policy or execution state costs QA its guidance, never its activation', async t => {
  const lifecycle = require('../src/lib/delivery-lifecycle');
  for (const broken of ['closure-policy', 'execution-state', 'guidance-throws']) {
    // Whatever the guidance cannot read, the activation still names @qa and says so.
    if (broken === 'guidance-throws') {
      t.mock.method(lifecycle, 'qaGuidance', async () => { throw new Error('Unreadable .aioson/context/execution-state-demo.json: Unexpected end of JSON input'); });
    }
    const p = await project(t, [['demo', 'in_progress']]);
    await fs.writeFile(path.join(p.ctx, 'project-pulse.md'), '---\nactive_feature: demo\n---\n', 'utf8');
    await fs.writeFile(path.join(p.ctx, 'prd-demo.md'), '---\nclassification: SMALL\nproduct_scope: approved\nprd_ready: approved\nsheldon_review: pending\n---\n# Demo\n\n## Acceptance Criteria\n| AC | CAP | Observable behavior | Evidence |\n|---|---|---|---|\n| AC-demo-01 | CAP-demo-01 | Saved result appears | integration test |\n', 'utf8');
    await approveAndSealSheldonReview(p.dir, 'demo');
    await fs.writeFile(path.join(p.ctx, 'implementation-plan-demo.md'), '---\nstatus: approved\n---\n# Plan\n\n## Phase 1 - Storage\nSave the value.\n', 'utf8');
    await fs.writeFile(path.join(p.ctx, 'workflow.state.json'), JSON.stringify({ version: 1, mode: 'feature', classification: 'SMALL', sequence: ['product', 'sheldon', 'planner', 'dev', 'qa'], current: 'qa', completed: ['product', 'sheldon', 'planner', 'dev'], skipped: [], featureSlug: 'demo' }), 'utf8');
    await fs.writeFile(path.join(p.ctx, 'qa-report-demo.md'), '', 'utf8');
    if (broken === 'closure-policy') {
      await fs.writeFile(path.join(p.dir, '.aioson', 'closure-policy.json'), JSON.stringify({ schema_version: 1, enabled: true, auto_close: true, allow_secondary_ac_deferral: false }), 'utf8');
    } else if (broken === 'execution-state') {
      await fs.writeFile(path.join(p.ctx, 'execution-state-demo.json'), '{"status":"running","findings":[', 'utf8');
    }
    const result = await runWorkflowNext({ args: [p.dir], options: { tool: 'codex', 'expect-feature': 'demo', json: true }, logger: { log() {}, error() {}, warn() {} }, t: createTranslator('en').t });
    assert.equal(result.agent, 'qa', broken);
    if (broken === 'guidance-throws') {
      assert.match(result.prompt, /\[QA guidance unavailable\] Unreadable \.aioson\/context\/execution-state-demo\.json/);
      assert.match(result.prompt, /delivery-followups\.md/);
    }
  }
});
