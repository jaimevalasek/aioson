'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { prepareReview, checkReview, reviewStatus, reportHashFor } = require('../src/review-intelligence/engine');
const { reportRelativePath } = require('../src/review-intelligence/storage');
const { validateCurrentSheldonReview } = require('../src/lib/sheldon-review');
const { loadOrCreateState } = require('../src/commands/workflow-next');
const { completedLensChecks } = require('./helpers/feature-evidence');
const { chatEnvSources } = require('../src/lib/chat-session');
const schema = require('../template/.aioson/schemas/review-intelligence.schema.json');
const Ajv = require('ajv/dist/2020');
const matchesSchema = new Ajv({ strict: false, validateFormats: false }).compile(schema);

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
    summary: 'No unresolved risks.', lens_checks: completedLensChecks(prepared, 'Devolução', 'Preservar itens ao falhar.')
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

test('ID anchors match whole tokens, placeholder evidence is refused and repetition is advisory', async (t) => {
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
  // A symbol, a letter or "n/a" is present in almost any document: it proves nothing.
  for (const [field, value] of [['anchor', '##'], ['anchor', 'r'], ['conclusion', 'OK.'], ['challenge', 'n/a']]) {
    const weak = structuredClone(report);
    weak.lens_checks.coverage.anchor = 'AC-010';
    weak.lens_checks.ownership.anchor = 'SRC-01';
    const lens = field === 'challenge' ? 'verifiability' : 'ownership';
    weak.lens_checks[lens][field] = value;
    await assert.rejects(promote(input, prepared, weak), (err) =>
      err.details.errors.some((issue) => issue.path === `$.lens_checks.${lens}.${field}` && issue.reason === 'evidence_too_short'));
  }
  report.lens_checks.coverage.anchor = 'ac-010';
  report.lens_checks.verifiability.anchor = 'AC-010';
  report.lens_checks.ownership.anchor = 'SRC-01';
  report.lens_checks.ownership.conclusion = '  ' + report.lens_checks.coverage.conclusion.toUpperCase();
  const checked = await promote(input, prepared, report);
  assert.equal(checked.exitCode, 0);
  assert.deepEqual(checked.lens_warnings, [
    { reason: 'repeated_conclusion', lenses: ['coverage', 'ownership'] }
  ]);
  assert.deepEqual((await prepareReview(input)).lens_warnings, checked.lens_warnings);
});

test('a faithful quote survives wrapping, typography and case, while frontmatter is never evidence', async (t) => {
  const input = { ...await fixture(t), agent: 'briefing' };
  const briefing = [
    '---', 'status: approved', 'owner: operations team', '---',
    '## Problem', 'A equipe redigita o pedido porque o envio', 'limpa os itens.',
    '## Risks', '**Risco:** a redigitação persiste com os “itens” preservados — mesmo após a correção.'
  ].join('\r\n');
  await save(input.rootDir, '.aioson/briefings/orders/briefings.md', briefing.normalize('NFD'));
  const prepared = await prepareReview(input);
  const report = clean(prepared);
  report.lens_checks = completedLensChecks(prepared, 'A equipe redigita o pedido porque o envio limpa os itens.',
    'Risco: a redigitação persiste com os "itens" preservados - mesmo após a correção.');
  report.lens_checks.problem.anchor = 'a EQUIPE redigita o pedido';
  const checked = await promote(input, prepared, report);
  assert.equal(checked.exitCode, 0);

  for (const [field, value, reason] of [
    ['anchor', 'owner: operations team', 'anchor_in_frontmatter'],
    ['challenge', 'owner: operations team', 'challenge_in_frontmatter'],
    ['anchor', 'A equipe reescreve o pedido', 'anchor_not_found_in_artifact']
  ]) {
    const bad = structuredClone(report);
    bad.lens_checks.assumptions[field] = value;
    await assert.rejects(promote(input, prepared, bad), (err) =>
      err.details.errors.some((issue) => issue.path === `$.lens_checks.assumptions.${field}` && issue.reason === reason));
  }
});

test('rechecking an already promoted report confirms it without a second copy', async (t) => {
  const input = { ...await fixture(t), agent: 'sheldon' };
  const prepared = await prepareReview(input);
  const checked = await promote(input, prepared);
  const again = await checkReview({ ...input, reportPath: checked.report_path });
  assert.equal(again.exitCode, 0);
  assert.equal(again.created, false);
  assert.equal(again.report_path, checked.report_path);
  assert.deepEqual(again.review_context, checked.review_context);
  // A draft cannot smuggle in its own review_context.
  await save(input.rootDir, prepared.draft_path, JSON.stringify({ ...clean(prepared), review_context: checked.review_context }));
  await assert.rejects(checkReview({ ...input, reportPath: prepared.draft_path }), { reason: 'invalid_report' });
});

for (const [agent, lens, anchor, challenge, conclusion] of [
  ['briefing', 'assumptions', 'A equipe redigita porque o envio limpa os itens.',
    'A redigitação persiste mesmo com os itens preservados.', 'Observar uma segunda tentativa antes de atribuir a causa.'],
  ['refiner', 'assumptions', 'SRC-02',
    'Os itens permanecem, mas o operador ainda precisa redigitar o endereço.', 'SRC-02, linha 4, só confirma a perda do endereço. A causa permanece incerta.'],
  ['product', 'scope', 'Restaurar o pedido completo',
    'Reaproveitar apenas os itens', 'A alternativa mais barata ainda perde o endereço exigido na retomada.'],
  ['sheldon', 'verifiability', 'AC-01',
    'Todos os itens voltam, mas o endereço se perde.', 'AC-01 agora exige também o endereço original, descartando o caso.']
]) {
  test(agent + ' binds a single challenge to the right lens within the same two passes', async (t) => {
    const input = { ...await fixture(t), agent };
    const quote = agent === 'briefing' || agent === 'product';
    const file = ['briefing', 'refiner'].includes(agent) ? '.aioson/briefings/orders/briefings.md' : '.aioson/context/prd-orders.md';
    const original = ['## Devolução', anchor, quote ? challenge : '', '## Decisão do usuário', 'Sem alterar o prazo.'].join('\n');
    await save(input.rootDir, file, original);
    const prepared = await prepareReview(input);
    assert.equal(prepared.packet.max_passes, 2);
    assert.equal(prepared.packet.challenge_lenses.length, 6);
    assert.equal(prepared.challenge.lens, lens);
    assert.equal(prepared.challenge.quote, quote);
    const report = clean(prepared);
    report.lens_checks[lens] = { status: 'pass', anchor, challenge, conclusion };
    assert.ok(matchesSchema(report), JSON.stringify(matchesSchema.errors));
    for (const change of [
      (checks) => delete checks[lens].challenge,
      (checks) => { checks[lens].challenge = '   '; },
      (checks) => { checks[lens].challenge = 'x\u202e'; },
      (checks) => { checks[lens].challenge = 'x'.repeat(1201); },
      (checks) => { checks[lens].status = 'not_applicable'; },
      (checks) => { checks.ownership.challenge = challenge; }
    ]) {
      const bad = structuredClone(report);
      change(bad.lens_checks);
      assert.equal(matchesSchema(bad), false);
      await assert.rejects(promote(input, prepared, bad), { reason: 'invalid_report' });
    }
    if (quote) {
      const invented = structuredClone(report);
      invented.lens_checks[lens].challenge = 'A fictional quote.';
      await assert.rejects(promote(input, prepared, invented), (err) =>
        err.details.errors.some((issue) => issue.reason === 'challenge_not_found_in_artifact'));
    }
    const checked = await promote(input, prepared, report);
    assert.equal(checked.exitCode, 0);
    assert.deepEqual(checked.lens_warnings, []);
    assert.equal((await prepareReview(input)).terminal, true);
    assert.equal(await fs.readFile(path.join(input.rootDir, file), 'utf8'), original);
  });
}

test('a recycled challenge is advisory and remains visible on reuse', async (t) => {
  const input = { ...await fixture(t), agent: 'refiner' };
  const prepared = await prepareReview(input);
  const report = clean(prepared);
  report.lens_checks.assumptions.challenge = '  DEVOLUÇÃO ';
  assert.equal((await promote(input, prepared, report)).exitCode, 0);
  assert.deepEqual((await prepareReview(input)).lens_warnings, [{ reason: 'repeated_challenge', lenses: ['assumptions'] }]);
});

test('an attempted counterexample without a criterion is visible without claiming a defect', async (t) => {
  const input = { ...await fixture(t), agent: 'sheldon' };
  const prepared = await prepareReview(input);
  const checked = await promote(input, prepared);
  assert.equal(checked.exitCode, 0);
  assert.deepEqual(checked.lens_warnings, [{ reason: 'counterexample_without_ac', lenses: ['verifiability'] }]);
});

for (const missing of ['lens_checks', 'challenge']) {
  test('a legacy PASS missing ' + missing + ' keeps cleared stages but is not reused for a new review', async (t) => {
    const input = { ...await fixture(t), agent: 'sheldon' };
    const prepared = await prepareReview(input);
    const legacy = clean(prepared);
    if (missing === 'lens_checks') delete legacy.lens_checks;
    else delete legacy.lens_checks.verifiability.challenge;
    const file = reportRelativePath(input.featureSlug, input.agent, legacy.packet_id, reportHashFor(legacy));
    await save(input.rootDir, file, JSON.stringify(legacy));
    const gate = () => validateCurrentSheldonReview(input.rootDir, input.featureSlug, path.join(input.rootDir, legacy.artifact.path));
    const status = await reviewStatus(input);
    assert.equal(status.agents[0]['needs_' + missing], true);
    assert.equal(status.agents[0].review_status, 'pass');
    assert.equal(status.overall_status, 'clear');
    assert.equal((await gate()).ok, true);
    assert.equal((await prepareReview(input)).terminal, false);
    const fresh = await promote(input, prepared);
    // Same storage time and a legacy name that sorts last: the fresh report still wins.
    const stamp = new Date(Date.now() - 10000);
    await fs.utimes(path.join(input.rootDir, file), stamp, stamp);
    await fs.utimes(path.join(input.rootDir, fresh.report_path), stamp, stamp);
    const next = await prepareReview(input);
    assert.equal(next.terminal, true);
    assert.equal(next.terminal_report_path, fresh.report_path);
    assert.equal((await reviewStatus(input)).agents[0].report_path, fresh.report_path);
    assert.equal((await gate()).ok, true);
    assert.equal(await fs.readFile(path.join(input.rootDir, file), 'utf8'), JSON.stringify(legacy));
  });
}

test('updating never rewinds a feature whose Sheldon PASS predates lens evidence', async (t) => {
  const input = { ...await fixture(t), agent: 'sheldon' };
  for (const agent of ['product', 'sheldon', 'planner', 'dev', 'qa']) {
    await fs.mkdir(path.join(input.rootDir, '.aioson/agents/manifests'), { recursive: true });
    await fs.copyFile(path.join(__dirname, '../template/.aioson/agents/manifests', agent + '.manifest.json'),
      path.join(input.rootDir, '.aioson/agents/manifests', agent + '.manifest.json'));
  }
  await save(input.rootDir, '.aioson/context/project.context.md', [
    '---', 'project_name: orders', 'project_type: web_app', 'profile: developer', 'framework: Node.js',
    'framework_installed: true', 'classification: SMALL', 'interaction_language: en', 'conversation_language: en',
    'aioson_version: 1.40.0', '---', '# Context', ''
  ].join('\n'));
  await save(input.rootDir, '.aioson/context/features.md',
    '| slug | status | started | completed |\n|---|---|---|---|\n| orders | in_progress | 2026-07-22 | |\n');
  const prepared = await prepareReview(input);
  const legacy = clean(prepared);
  delete legacy.lens_checks;
  await save(input.rootDir, reportRelativePath(input.featureSlug, 'sheldon', legacy.packet_id, reportHashFor(legacy)), JSON.stringify(legacy));
  assert.equal((await validateCurrentSheldonReview(input.rootDir, 'orders', path.join(input.rootDir, legacy.artifact.path))).ok, true);
  const state = {
    version: 1, mode: 'feature', classification: 'SMALL', sequence: ['product', 'sheldon', 'planner', 'dev', 'qa'],
    current: 'dev', next: 'dev', completed: ['product', 'sheldon', 'planner'], skipped: [],
    featureSlug: 'orders', detour: null, updatedAt: new Date().toISOString()
  };
  await save(input.rootDir, '.aioson/context/workflow.state.json', JSON.stringify(state));
  const loaded = await loadOrCreateState(input.rootDir);
  assert.deepEqual(loaded.state.completed, ['product', 'sheldon', 'planner']);
  assert.equal(loaded.state.next, 'dev');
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
