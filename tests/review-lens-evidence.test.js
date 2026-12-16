'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { prepareReview, checkReview, reviewStatus, reportHashFor } = require('../src/review-intelligence/engine');
const { reportRelativePath } = require('../src/review-intelligence/storage');
const { validateCurrentSheldonReview } = require('../src/lib/sheldon-review');
const { completedLensChecks } = require('./helpers/feature-evidence');
const { chatEnvSources } = require('../src/lib/chat-session');
const schema = require('../template/.aioson/schemas/review-intelligence.schema.json');

async function fixture(t) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'review-lenses-'));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const input = { rootDir, featureSlug: 'orders' };
  for (const file of ['.aioson/briefings/orders/briefings.md', '.aioson/context/prd-orders.md']) {
    await save(rootDir, file, '---\r\nsheldon_review: approved\r\n---\r\n## Devolução\r\nAC-01 Preservar itens ao falhar.');
  }
  return input;
}

async function save(root, file, content) {
  const target = path.join(root, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
}

function clean(prepared) {
  return {
    ...prepared.report_template, review_status: 'pass', findings: [],
    summary: 'No unresolved risks.', lens_checks: completedLensChecks(prepared, 'Devolução')
  };
}

async function promote(input, prepared, report = clean(prepared)) {
  await save(input.rootDir, prepared.draft_path, JSON.stringify(report));
  return checkReview({ ...input, agent: prepared.packet.agent, reportPath: prepared.draft_path });
}

for (const agent of ['briefing', 'refiner', 'product', 'sheldon']) {
  test(agent + ' requires exact lens coverage and real anchors, with no defect quota', async (t) => {
    const input = { ...await fixture(t), agent };
    const prepared = await prepareReview(input);
    const keys = prepared.packet.challenge_lenses;
    assert.deepEqual(Object.keys(prepared.report_template.lens_checks), keys);
    const rule = schema.$defs.report.allOf.find((item) => item.if.properties.profile.const === prepared.packet.profile);
    assert.deepEqual(rule.then.properties.lens_checks.required, keys);
    const lens = keys[0];
    const changes = [
      (r) => delete r.lens_checks,
      (r) => delete r.lens_checks[lens],
      (r) => { r.lens_checks.unrelated = r.lens_checks[lens]; },
      (r) => { r.lens_checks[lens].conclusion = '  '; },
      (r) => { r.lens_checks[lens].anchor = 'AC-missing'; },
      (r) => { r.lens_checks[lens].status = 'fail'; },
      (r) => { r.lens_checks[lens].status = 'unverified'; },
      (r) => { r.lens_checks[lens].conclusion = 'hidden\u202E'; },
      (r) => { r.passes_completed = 1; },
      (r) => { r.review_context = { comparison: 'different_session' }; },
      (r) => { for (const key of keys) r.lens_checks[key].status = 'not_applicable'; }
    ];
    for (const change of changes) {
      const report = clean(prepared);
      change(report);
      await assert.rejects(promote(input, prepared, report), (err) => err.reason === 'invalid_report' && err.details.errors.length > 0);
    }
    assert.equal((await prepareReview(input)).terminal, false);
    const partial = await promote(input, prepared, { ...prepared.report_template, passes_completed: 1 });
    assert.equal(partial.exitCode, 1);
    const report = clean(prepared);
    report.lens_checks[lens] = { status: 'not_applicable', anchor: 'AC-01', conclusion: 'No second actor in this scope.' };
    const checked = await promote(input, prepared, report);
    assert.equal(checked.exitCode, 0);
    assert.equal(checked.lens_status[lens], 'not_applicable');
    const next = await prepareReview(input);
    assert.equal(next.terminal, true);
    assert.deepEqual(next.review_context, checked.review_context);
    assert.deepEqual((await reviewStatus(input)).agents[0].lens_status, checked.lens_status);
    await save(input.rootDir, prepared.packet.artifact.path, 'changed');
    assert.equal((await prepareReview(input)).terminal, false);
    await assert.rejects(promote(input, prepared), (err) => err.reason === 'stale_packet');
  });
}

test('ID anchors match whole tokens and weak or repeated evidence is advisory', async (t) => {
  const input = { ...await fixture(t), agent: 'sheldon' };
  await save(input.rootDir, '.aioson/context/prd-orders.md', '## AC-010 | CAP-credit-01-more | PROM-1 | SRC-01');
  const prepared = await prepareReview(input);
  const report = clean(prepared);
  report.lens_checks = completedLensChecks(prepared, 'PROM-1');
  report.lens_checks.coverage.anchor = 'AC-01';
  report.lens_checks.ownership.anchor = 'CAP-credit-01';
  await assert.rejects(promote(input, prepared, report), (err) => {
    assert.deepEqual(err.details.errors.map((issue) => issue.path), ['$.lens_checks.coverage.anchor', '$.lens_checks.ownership.anchor']);
    return true;
  });
  report.lens_checks.coverage.anchor = 'AC-010';
  report.lens_checks.ownership.anchor = '##';
  report.lens_checks.ownership.conclusion = '  ' + report.lens_checks.coverage.conclusion.toUpperCase();
  const checked = await promote(input, prepared, report);
  assert.equal(checked.exitCode, 0);
  assert.deepEqual(checked.lens_warnings, [
    { reason: 'repeated_conclusion', lenses: ['coverage', 'ownership'] },
    { reason: 'weak_anchor', lenses: ['ownership'] }
  ]);
  assert.deepEqual((await prepareReview(input)).lens_warnings, checked.lens_warnings);
});

test('legacy reports remain readable but cannot seal a PRD until rechecked', async (t) => {
  const input = { ...await fixture(t), agent: 'sheldon' };
  const prepared = await prepareReview(input);
  const legacy = clean(prepared);
  delete legacy.lens_checks;
  const file = reportRelativePath(input.featureSlug, input.agent, legacy.packet_id, reportHashFor(legacy));
  await save(input.rootDir, file, JSON.stringify(legacy));
  const past = new Date(Date.now() - 10000);
  await fs.utimes(path.join(input.rootDir, file), past, past);
  const gate = () => validateCurrentSheldonReview(input.rootDir, input.featureSlug, path.join(input.rootDir, legacy.artifact.path));
  const status = await reviewStatus(input);
  assert.equal(status.agents[0].needs_lens_checks, true);
  assert.equal(status.agents[0].review_status, 'unverified');
  assert.equal((await gate()).ok, false);
  assert.equal((await prepareReview(input)).terminal, false);
  await promote(input, prepared);
  assert.equal((await gate()).ok, true);
  assert.equal(await fs.readFile(path.join(input.rootDir, file), 'utf8'), JSON.stringify(legacy));
});

function changeHost(env) {
  for (const { names } of chatEnvSources()) for (const name of names) delete process.env[name];
  Object.assign(process.env, env);
}

for (const [reviewer, env, expected] of [
  ['refiner', { CODEX_THREAD_ID: 'author-session' }, 'same_session'],
  ['sheldon', { CLAUDE_CODE_SESSION_ID: 'other-session' }, 'different_session'],
  ['sheldon', { ANTIGRAVITY_CONVERSATION_ID: 'other-session' }, 'different_session'],
  ['refiner', { OPENCODE_PID: '9988' }, 'unknown'],
  ['sheldon', {}, 'unknown'],
  ['refiner', { CODEX_THREAD_ID: 'nested', CLAUDE_CODE_SESSION_ID: 'outer' }, 'unknown']
]) {
  test(reviewer + ' compares actual check contexts for ' + (Object.keys(env).join('+') || 'terminal'), async (t) => {
    const input = await fixture(t);
    const original = { ...process.env };
    t.after(() => changeHost(original));
    changeHost({ CODEX_THREAD_ID: 'author-session' });
    const agent = reviewer === 'refiner' ? 'briefing' : 'product';
    const author = await prepareReview({ ...input, agent });
    const self = await promote(input, author);
    assert.equal(self.review_context.comparison, 'self_review');
    assert.ok(!JSON.stringify(self.report).includes('author-session'));
    if (reviewer === 'sheldon') await fs.appendFile(path.join(input.rootDir, author.packet.artifact.path), '\nEdits');
    const prepared = await prepareReview({ ...input, agent: reviewer });
    changeHost(env);
    const checked = await promote(input, prepared);
    assert.equal(checked.review_context.comparison, expected);
    assert.equal(checked.review_context.author_version, reviewer === 'sheldon' ? 'different' : 'same');
    changeHost({});
    const item = (await reviewStatus(input)).agents.find((row) => row.agent === reviewer);
    assert.deepEqual(item.review_context, checked.review_context);
  });
}
