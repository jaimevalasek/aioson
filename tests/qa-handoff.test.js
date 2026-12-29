'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { promisify } = require('node:util');
const exec = promisify(require('node:child_process').execFile);
const { approveAndSealSheldonReview, qaExecutionReport } = require('./helpers/feature-evidence');
const { runWorkflowNext } = require('../src/commands/workflow-next');
const { runGateCheck } = require('../src/commands/gate-check');
const { runFeatureClose } = require('../src/commands/feature-close');
const { runReviewCycle } = require('../src/commands/review-cycle');
const { createTranslator } = require('../src/i18n');

const logger = { log() {}, error() {}, warn() {} };
const report = 'qa-report-demo.md';
const state = 'workflow.state.json';
const check = { id: 'server', ac: 'AC-demo-01', reason: 'Servidor indisponível', steps: 'Gravar o valor no servidor e abrir de novo', expected: 'O valor salvo aparece novamente' };
const external = result => `
## External checks
| Check | AC | Result | Evidence |
|---|---|---|---|
| server | AC-demo-01 | ${result} | ${result === 'PASS' ? 'Valor lido no servidor' : check.reason} |
`;
const waiting = `---
feature: demo
verdict: awaiting_validation
safe_to_test: true
blocking_findings: 0
local_evidence: Salvei e li o valor no aplicativo local
---

## CAP/AC evidence table
| CAP | AC | Result | Evidence |
|---|---|---|---|
| CAP-demo-01 | AC-demo-01 | PENDING | A gravação local funciona, falta testar no servidor |
` + external('PENDING');

async function demo(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-mock-validation-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const ctx = path.join(root, '.aioson/context');
  const write = (name, data) => fs.writeFile(path.join(ctx, name), data);
  const read = name => fs.readFile(path.join(ctx, name), 'utf8');
  const cli = async (...args) => {
    const [command, ...flags] = args;
    const { stdout } = await exec(process.execPath, [path.resolve(__dirname, '../bin/aioson.js'), command, root, ...flags, '--json']);
    return JSON.parse(stdout);
  };
  const next = (options = {}) => runWorkflowNext({ args: [root], options: { tool: 'codex', 'expect-feature': 'demo', json: true, complete: 'qa', ...options }, logger, t: createTranslator('pt-BR').t });
  await fs.mkdir(ctx, { recursive: true });
  await write('project.context.md', `---
project_name: demo
project_type: script
profile: developer
framework: Node.js
framework_installed: true
aioson_version: ${require('../package.json').version}
classification: SMALL
interaction_language: pt-BR
conversation_language: pt-BR
auto_handoff: true
---
# Demo
`);
  await write('features.md', '| demo | in_progress | 2026-12-01 | — |\n');
  await write('project-pulse.md', '---\nactive_feature: demo\n---\n');
  await write('prd-demo.md', `---
classification: SMALL
product_scope: approved
prd_ready: approved
sheldon_review: pending
---
# Demo

## Feature Capability Map
| CAP | Promised outcome | Actor / trigger | Scope decision | Rationale |
|---|---|---|---|---|
| CAP-demo-01 | User sees the saved result | User submits | required | Core promise |

## Acceptance Criteria
| AC | CAP | Observable behavior | Evidence |
|---|---|---|---|
| AC-demo-01 | CAP-demo-01 | Saved result appears | integration test |
`);
  await approveAndSealSheldonReview(root);
  await write('implementation-plan-demo.md', `---
status: approved
---
# Plan

## Capability Delivery Plan
| CAP | Phase | Files | Verification |
|---|---|---|---|
| CAP-demo-01 | 1 | demo.js, demo.test.js | node --test |

## Phase 1 - Storage
Save the value.

## Phase 2 - Readback
Display the saved value.
`);
  await fs.writeFile(path.join(root, 'demo.js'), "const fs = require('node:fs'); fs.writeFileSync('value.txt', 'saved'); console.log(fs.readFileSync('value.txt', 'utf8'));\n");
  await fs.writeFile(path.join(root, 'demo.test.js'), "const test=require('node:test'); const assert=require('node:assert/strict'); test('AC-demo-01',()=>assert.equal(require('node:child_process').execFileSync(process.execPath,['demo.js'],{encoding:'utf8'}).trim(),'saved'));\n");
  await write(state, JSON.stringify({ version: 1, mode: 'feature', classification: 'SMALL', sequence: ['product', 'sheldon', 'planner', 'dev', 'qa'], current: 'qa', completed: ['product', 'sheldon', 'planner', 'dev'], skipped: [], featureSlug: 'demo' }));
  await fs.mkdir(path.join(ctx, 'features/demo'), { recursive: true });
  await write('check.json', JSON.stringify([check]));
  await write(report, waiting);
  return { root, write, read, cli, next };
}

test('mock project: phase 1 without server → phase 2 → final QA → customer validation → QA → automatic close', async t => {
  const { root, cli, read, write } = await demo(t);
  const initial = JSON.parse(await read(state));
  initial.current = 'dev';
  initial.completed.pop();
  await write(state, JSON.stringify(initial));
  const phase = await cli('phase:next', '--feature=demo', '--finished=1', '--note=none', '--defer=.aioson/context/check.json');
  assert.equal(phase.next_phase, 2);
  assert.equal(phase.external_checks[0].id, 'server');
  await exec(process.execPath, ['--test', 'demo.test.js'], { cwd: root });
  const dev = await cli('workflow:next', '--expect-feature=demo', '--complete=dev', '--auto');
  assert.equal(dev.agent, 'qa');
  assert.match(dev.prompt, /1 external check/);
  const last = await cli('phase:next', '--feature=demo', '--finished=2', '--note=none', '--auto');
  assert.equal(last.next_stage, 'qa');
  assert.equal(last.external_checks.length, 1);
  await cli('feature:closure', '--enable', '--auto', '--by=owner');
  const complete = () => cli('workflow:next', '--expect-feature=demo', '--complete=qa', '--auto');
  const delivery = await complete();
  assert.equal(delivery.closure.state, 'awaiting_validation');
  assert.equal(delivery.closure.approved, false);
  assert.match(await read('features/demo/validation.md'), /O valor salvo aparece novamente/);
  assert.match(await read('features.md'), /awaiting_validation/);
  assert.equal(JSON.parse(await read('features/demo/' + state)).current, 'qa');
  await assert.rejects(read(state), { code: 'ENOENT' });
  assert.equal((await cli('feature:closure', '--list')).awaiting_validation[0].feature, 'demo');
  // The chat that worked on it keeps the slug; a plain terminal gets none.
  assert.equal((await cli('feature:current')).awaiting_validation.feature, 'demo');
  await cli('feature:triage', '--resume=demo');
  const resumed = await cli('workflow:next', '--expect-feature=demo');
  assert.equal(resumed.agent, 'qa');
  assert.match(resumed.prompt, /1 external check/);
  const pass = qaExecutionReport({ command: 'node --test demo.test.js', entry: 'node demo.js' });
  await write(report, pass);
  const rejected = await runGateCheck({ args: [root], options: { gate: 'D', feature: 'demo', json: true }, logger });
  assert.match(rejected.missing.join(' '), /server/);
  await write(report, pass + external('PASS'));
  const closed = await complete();
  assert.equal(closed.closure.ok, true, JSON.stringify(closed.closure));
  assert.match(await read('features.md'), /\| demo \| done /);
  assert.equal((await cli('feature:closure', '--list')).awaiting_validation.length, 0);
});

test('owner control, blocked QA, conflicting evidence and unsafe tests never consume retries or grant acceptance', async t => {
  const { root, next, write, read } = await demo(t);
  const forced = await runFeatureClose({ args: [root], options: { feature: 'demo', verdict: 'PASS', force: true, json: true }, logger });
  assert.equal(forced.reason, 'external_checks_pending');
  await write(report, waiting.replace('true', 'false'));
  await assert.rejects(next(), /safe_to_test/);
  await write('features/demo/external-checks.json', JSON.stringify([check]));
  await write(report, waiting.replace('PENDING', 'FAIL'));
  await assert.rejects(next(), /Unresolved QA finding/);
  for (const verdict of ['BLOCKED', 'fail\nfailure_kind: product', 'fail\nfailure_kind: critical']) {
    await write(report, '---\nverdict: ' + verdict + '\n---\n');
    await assert.rejects(next(), { code: 'WORKFLOW_QA_BLOCKED' });
  }
  await assert.rejects(read('../runtime/qa-dev-cycle.json'), { code: 'ENOENT' });
  assert.equal(JSON.parse(await read(state)).current, 'qa');
});

const APPROVED = () => qaExecutionReport({ command: 'node --test demo.test.js', entry: 'node demo.js' });
// The context is an authority of the Sheldon review: seal it again after the edit.
const manualMode = async ({ root, read, write }) => {
  await write('project.context.md', (await read('project.context.md')).replace('auto_handoff: true', 'auto_handoff: false'));
  await approveAndSealSheldonReview(root);
};

test('a delivery that waits for the owner leaves "in progress" in every mode and approves nothing', async t => {
  const policy = (auto_close) => JSON.stringify({ schema_version: 1, enabled: true, auto_close, allow_secondary_ac_deferral: false, authorized_by: 'owner' });
  await Promise.all([[{}, null], [{ step: true }, null], [{ step: true }, true], [{ auto: true }, false]].map(async ([flags, autoClose]) => {
    const mode = JSON.stringify([flags, autoClose]);
    const project = await demo(t);
    await project.write('features/demo/external-checks.json', JSON.stringify([check]));
    if (autoClose !== null) await project.write('../closure-policy.json', policy(autoClose));
    const { closure } = await project.next(flags);
    assert.deepEqual([closure.state, closure.approved], ['awaiting_validation', false], mode);
    assert.match(await project.read('features.md'), /\| demo \| awaiting_validation /, mode);
    assert.equal(JSON.parse(await project.read('features/demo/' + state)).current, 'qa', mode);
  }));
});

test('Autopilot closes what QA approved with no policy file, and still not over a failing gate', async t => {
  const project = await demo(t);
  await project.write(report, APPROVED());
  const { closure } = await project.next();
  assert.equal(closure.ok, true, JSON.stringify(closure));
  assert.match(await project.read('features.md'), /\| demo \| done /);
  await assert.rejects(project.read('../closure-policy.json'), { code: 'ENOENT' });

  const { closeAfterQa } = require('../src/lib/delivery-lifecycle');
  const { closureLines } = require('../src/lib/closure-authority');
  const blocked = await demo(t);
  await blocked.write(report, APPROVED());
  await blocked.write('../../demo.test.js', "require('node:test')('unrelated', () => {});");
  const refused = await closeAfterQa(blocked.root, { completedStage: 'qa', featureSlug: 'demo', nextAgent: null }, logger);
  assert.deepEqual([refused.attempted, refused.ok, refused.reason], [true, false, 'gate_d_blocked']);
  assert.match(closureLines(refused, 'demo').join('\n'), /Closure pending: gate_d_blocked[\s\S]*AC-demo-01/i);
  assert.match(await blocked.read('features.md'), /in_progress/);
});

test('outside Autopilot the owner is asked once, the answer is kept, and the choice runs as printed', async t => {
  const { closureAuthority } = require('../src/lib/closure-authority');
  const project = await demo(t);
  await manualMode(project);
  await project.write(report, APPROVED());
  const { closure } = await project.next();
  assert.equal(closure.attempted, false);
  assert.equal(closure.question.remembers_answer, true);
  assert.match(await project.read('features.md'), /in_progress/);
  // The printed commands are the ones an agent runs: run them, not a copy.
  for (const command of closure.question.options[0].run) {
    const [, name, , ...flags] = command.replace('"<owner>"', 'owner').split(' ');
    assert.equal((await project.cli(name, ...flags)).ok, true, command);
  }
  assert.match(await project.read('features.md'), /\| demo \| done /);
  const kept = await closureAuthority(project.root, { slug: 'next-one' });
  assert.deepEqual([kept.auto_close, kept.source, kept.ask], [true, 'owner', null]);
  assert.equal(kept.policy.enabled, false, 'closing after PASS never authorizes followups');
  await project.cli('feature:closure', '--auto-close=off', '--by=owner');
  assert.equal((await closureAuthority(project.root, { slug: 'next-one', auto: true })).ask, 'this_feature', 'the owner who wants to close each one is not asked for a standing choice again');
});

test('a QA session cannot end on an approval in silence, and the runner hands the question to the owner', async t => {
  const direct = await demo(t);
  await manualMode(direct);
  const text = async (...args) => (await exec(process.execPath, [path.resolve(__dirname, '../bin/aioson.js'), args[0], direct.root, ...args.slice(1)])).stdout;
  const done = () => text('agent:done', '--agent=qa', '--summary=reviewed');
  await direct.write(report, waiting.replace('awaiting_validation', 'fail'));
  assert.doesNotMatch(await done(), /stage is not completed/, 'a rejection has its own route');
  await direct.write(report, APPROVED());
  assert.match(await done(), /verdict for demo is pass and the stage is not completed.*Run now: aioson workflow:next \. --complete=qa --expect-feature=demo/);
  const completion = await text('workflow:next', '--complete=qa', '--expect-feature=demo', '--tool=codex');
  assert.match(completion, /Ask the owner in the chat now/);
  assert.match(completion, /feature:closure \. --auto-close=on/);
  assert.match(completion, /feature:close \. --feature=demo --verdict=PASS/);
  assert.doesNotMatch(await done(), /stage is not completed/);

  const { runWorkflowExecute } = require('../src/commands/workflow-execute');
  // The runner works on Autopilot; the owner who closes each feature still decides this one.
  const runner = await demo(t);
  await runner.cli('feature:closure', '--auto-close=off', '--by=owner');
  await runner.write(report, APPROVED());
  const result = await runWorkflowExecute({ args: [runner.root], options: { feature: 'demo', tool: 'codex', json: true }, logger, t: createTranslator('en').t });
  assert.match((result.owner_notices || []).join('\n'), /QA approved demo and it is still open/, JSON.stringify(result.transitions));
  assert.match(await runner.read('features.md'), /in_progress/);
});

test('a measured benchmark round neither closes nor moves the feature', async t => {
  const project = await demo(t);
  await fs.mkdir(path.join(project.root, '.aioson/benchmark'), { recursive: true });
  await project.write('../benchmark/measured-run.json', JSON.stringify({ mode: 'measured-run' }));
  assert.equal((await project.next()).closure.attempted, false);
  assert.match(await project.read('features.md'), /in_progress/);
  await project.write(report, APPROVED());
  const { pendingQaCompletion } = require('../src/lib/delivery-lifecycle');
  assert.equal(await pendingQaCompletion(project.root, 'demo'), null);
  const { closure } = await project.next();
  assert.deepEqual([closure.attempted, closure.question], [false, undefined]);
  await project.read('prd-demo.md');
});

test('unchanged failed AC and unchanged plan files stop a longer QA budget until there is progress', async t => {
  const { root, write } = await demo(t);
  const advance = () => runReviewCycle({ args: [root], options: { feature: 'demo', sub: 'advance', source: 'qa', to: 'dev', 'max-cycles': 3, plan: '.aioson/context/' + report, json: true }, logger });
  const failed = waiting.replace('awaiting_validation', 'fail').replace('PENDING', 'FAIL');
  await write(report, failed);
  assert.equal((await advance()).action, 'invoke_dev');
  await write(report, failed + '\nDifferent wording.\n');
  assert.equal((await advance()).action, 'stop_no_progress');
  await fs.appendFile(path.join(root, 'demo.js'), "console.log('updated');\n");
  assert.equal((await advance()).cycle, 2);
});

test('runner stops on external handoff and leaves no stale execution scheme', async t => {
  const { cli, read } = await demo(t);
  await cli('feature:closure', '--feature=demo', '--defer=.aioson/context/check.json');
  await cli('feature:closure', '--enable', '--auto', '--by=owner');
  const status = await cli('workflow:status');
  assert.equal(status.suggestion.action, 'complete_stage', JSON.stringify(status.suggestion));
  const result = await cli('workflow:execute', '--feature=demo', '--tool=codex', '--agentic');
  assert.equal(result.stop_reason, 'awaiting_validation');
  assert.equal(result.closure.approved, false);
  await assert.rejects(read('workflow-execute.json'), { code: 'ENOENT' });
  await assert.rejects(read(state), { code: 'ENOENT' });
});

test('orchestrated external checks survive handoff and cannot be dropped from the next QA report', async t => {
  const { root, write, next, read } = await demo(t);
  const { externalChecks } = require('../src/lib/external-checks');
  const { readPhaseGates } = require('../src/preflight-engine');
  await write('execution-state-demo.json', JSON.stringify({ status: 'completed', findings: [
    { unit: 'phase-1', check: 'verification_deferred', message: check.reason },
    { unit: 'phase-1', check: 'verification_deferred', message: check.reason }
  ] }));
  const queue = await externalChecks(root, 'demo');
  assert.equal(queue.length, 1);
  const id = queue[0].id;
  const manual = { 'handoff-validation': true };
  await assert.rejects(next(manual), /Missing test steps|Missing QA evidence/);
  const rows = waiting.split('## External checks')[0] + [
    '## External checks', '| Check | AC | Result | Evidence | Steps | Expected |',
    '|---|---|---|---|---|---|',
    ['',' ' + id, check.ac, 'PENDING', check.reason, check.steps, check.expected, ''].join('|')
  ].join('\n');
  await write(report, rows);
  assert.equal((await next(manual)).closure.pending[0].id, id);
  await write('execution-state-demo.json', '{}');
  await write(report, qaExecutionReport());
  assert.equal((await readPhaseGates(root, 'demo')).execution, 'pending');
  assert.match(await read('features/demo/validation.md'), /Gravar o valor/);
});

test('an unavailable environment cannot hide a missing automated test or a security blocker', async t => {
  const { write, read, next } = await demo(t);
  await write('features/demo/external-checks.json', JSON.stringify([check]));
  const manual = { 'handoff-validation': true };
  await write('../../demo.test.js', "require('node:test')('unrelated', () => {});");
  await assert.rejects(next(manual), /Missing local AC tests/);
  await write('security-findings-demo.json', JSON.stringify({
    findings: [{ status: 'open', severity: 'critical', recommended_gate_status: 'block' }],
    review_contract: { scope_mode: 'focused', evidence_policy: 'verified', findings_artifact_path: '.aioson/context/security-findings-demo.json' }
  }));
  await assert.rejects(next(manual), /security:/);
  assert.match(await read('features.md'), /in_progress/);
  await assert.rejects(read('features/demo/validation.md'), { code: 'ENOENT' });
});

test('a manual AC stays unverified through handoff and a hidden unit check must be reviewed', async t => {
  const { root, write, read, next } = await demo(t);
  const { externalChecks } = require('../src/lib/external-checks');
  const { auditAcceptanceCriteriaTests } = require('../src/lib/ac-test-audit');
  await write('execution-state-demo.json', JSON.stringify({ status: 'completed', units: {
    save: { qa: { status: 'passed', findings: [{ kind: 'verification_not_run', text: 'Open the actual remote server' }] } }
  } }));
  const checks = await externalChecks(root, 'demo');
  assert.equal(checks.length, 1);
  await write('features/demo/external-checks.json', JSON.stringify([check]));
  const manual = { 'handoff-validation': true };
  await assert.rejects(next(manual), /Missing QA evidence/);
  await write('execution-state-demo.json', '{}');
  await write('prd-demo.md', (await read('prd-demo.md')).replace('integration test', 'manual observation'));
  await approveAndSealSheldonReview(root);
  await write('../../demo.test.js', "require('node:test')('local save', () => require('./demo'));");
  assert.equal((await next(manual)).closure.approved, false);
  const audit = await auditAcceptanceCriteriaTests(root, 'demo', { acceptQaEvidence: true });
  assert.equal(audit.ok, false);
  assert.equal(audit.missing.length, 1);
});
