'use strict';

// A defect is corrected and forgotten, and the gap that let it through waits
// for the next feature. These hold the loop that closes it: QA names what was
// missing, the name stays with the feature, and the second feature with the
// same name makes the closing ask the owner for a rule, once.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runFeatureClose } = require('../src/commands/feature-close');
const { runFeatureClosure } = require('../src/commands/feature-closure');
const { runRuleNew } = require('../src/commands/rule-new');
const { listObservations, resolveObservation } = require('../src/lib/observations');
const { closureLines } = require('../src/lib/closure-authority');
const { recordRound, recordedRounds, packetFindings } = require('../src/lib/qa-rounds');
const { missingLine } = require('../src/lib/missing-information');
const { measureOutcome } = require('../src/lib/outcomes/measures');

const logger = { log() {}, error() {}, warn() {} };
const packet = rows => `## Correction packet

| # | AC | Origin | Severity | Reproduction | Expected | Observed | Suspected paths | Missing |
|---|---|---|---|---|---|---|---|---|
${rows.map(([ac, origin, severity, missing], index) => `| ${index + 1} | ${ac} | ${origin} | ${severity} | \`node a.js\` | one | two | src/a.js | ${missing} |`).join('\n')}
`;
const missingIn = cell => packetFindings(packet([['AC-x-01', 'new', 'High', cell]]))[0].missing;

async function project(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-missing-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const write = async (relative, text) => {
    await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await fs.writeFile(path.join(root, relative), text);
  };
  await write('.aioson/context/project.context.md', '---\nproject_name: demo\nclassification: SMALL\n---\n');
  const slugs = ['orders', 'checkout', 'one', 'two', 'three', 'four', 'five', 'six', 'clean', 'broken'];
  await write('.aioson/context/features.md', ['# Features', '', '| slug | status | started | completed |', '|---|---|---|---|', ...slugs.map(slug => `| ${slug} | in_progress | 2026-01-01 | |`), ''].join('\n'));
  const judge = async (slug, verdict, rows = []) => {
    await write(`.aioson/context/qa-report-${slug}.md`, `---\nfeature: ${slug}\nverdict: ${verdict}\n---\n\n${rows.length ? packet(rows) : 'Everything holds.\n'}`);
    await recordRound(root, slug, verdict);
  };
  const close = async (slug, verdict = 'PASS') => {
    await write(`.aioson/context/spec-${slug}.md`, '---\nversion: 1\n---\n# Spec\n');
    return runFeatureClose({ args: [root], options: { json: true, feature: slug, verdict }, logger });
  };
  const deliver = async (slug, rows) => {
    await judge(slug, 'fail', rows);
    await judge(slug, 'pass');
    return close(slug);
  };
  const asked = async () => (await listObservations(root, { status: 'all' })).items.filter(item => /missing again/.test(item.summary));
  return { root, write, judge, close, deliver, asked };
}

test('the gap is one key whatever the language or the punctuation, and an unstated one is not guessed', () => {
  assert.equal(missingIn('rule:double-submit'), 'rule:double-submit');
  assert.equal(missingIn('`Regra: Envio duplicado`'), 'rule:envio-duplicado');
  assert.equal(missingIn('**plano:** segunda conta de teste'), 'plan:segunda-conta-de-teste');
  assert.equal(missingIn('PRD: what an expired code does'), 'prd:what-an-expired-code-does');
  assert.deepEqual(['none', 'Nenhum', 'none (a typo)', 'nada'].map(missingIn), ['none', 'none', 'none', 'none']);
  assert.deepEqual(['', '-', 'rule', 'rule:', 'the plan did not say', 'code:off-by-one'].map(missingIn), [null, null, null, null, null, null]);
  assert.equal(missingIn('rule: x"; rm -rf / #'), 'rule:x-rm-rf', 'the name goes into a command: letters, digits and hyphens only');
  const heading = '## Pacote de correção\n\n### QA-F1 — Alta — AC-x-01\n\n- **Caminhos:** `src/a.ts`\n- **Faltou:** plano: conta de teste\n';
  assert.deepEqual(packetFindings(heading), [{ acs: ['AC-X-01'], origin: null, minor: false, severity: 'high', missing: 'plan:conta-de-teste' }]);
});

test('the second feature with the same gap makes the closing ask the owner, for the agent that writes that place', async t => {
  const { root, deliver, asked } = await project(t);
  const first = await deliver('orders', [['AC-orders-01', 'new', 'High', 'plan:second-account'], ['AC-orders-02', 'new', 'Low', 'none']]);
  assert.equal(first.ok, true);
  assert.deepEqual(first.repeated_gaps, [], 'one feature proves nothing');
  assert.deepEqual(await asked(), []);
  assert.ok(await fs.stat(path.join(root, '.aioson/context/done/orders/dossier/qa-rounds.json')), 'the findings stay with the archived feature');
  await assert.rejects(fs.stat(path.join(root, '.aioson/runtime/review-cycles/orders/qa-rounds.json')), 'the next delivery starts from a first review');

  const second = await deliver('checkout', [['AC-checkout-07', 'new', 'Medium', 'Plano: second account'], ['AC-checkout-08', 'new', 'High', 'rule:other-gap']]);
  const [gap, ...others] = second.repeated_gaps;
  assert.deepEqual(others, [], 'a gap of one feature only is not asked about');
  assert.deepEqual([gap.missing, gap.features], ['plan:second-account', ['checkout', 'orders']]);
  assert.match(gap.question, /Ask the owner now, in plain words/);
  assert.match(gap.question, /aioson rule:new \. --name=second-account --agents=planner --triggers="second account"/);
  assert.ok(second.updates.includes(gap.question));
  const [item] = await asked();
  assert.deepEqual([item.id, item.kind, item.status], [gap.observation, 'process', 'open'], 'an owner who is not there finds it on record');
  assert.equal(item.detail, 'checkout: AC-CHECKOUT-07; orders: AC-ORDERS-01');
});

test('a no is never asked again, and neither is a gap that became a rule', async t => {
  const { root, deliver, asked } = await project(t);
  const gap = (slug, missing) => deliver(slug, [[`AC-${slug}-01`, 'new', 'High', missing]]);
  await gap('one', 'rule:round-cents');
  const [refused] = (await gap('two', 'rule:round-cents')).repeated_gaps;
  await resolveObservation(root, { id: refused.observation, as: 'dismissed', why: 'the owner prefers to decide case by case' });
  assert.deepEqual((await gap('three', 'rule:round-cents')).repeated_gaps, []);

  await gap('four', 'rule:double-submit');
  const [accepted] = (await gap('five', 'rule:double-submit')).repeated_gaps;
  assert.match(accepted.question, /--agents=dev,qa /);
  const rule = await runRuleNew({ args: [root], options: { name: 'double-submit', agents: 'dev,qa', triggers: 'double submit', description: 'A form sends once', 'no-evals': true, json: true }, logger });
  await resolveObservation(root, { id: accepted.observation, as: 'promoted', ref: rule.path });
  assert.deepEqual((await gap('six', 'rule:double-submit')).repeated_gaps, []);
  assert.equal((await asked()).length, 2);
});

test('Autopilot relays the question it cannot answer', () => {
  const closure = { attempted: true, ok: true, repeated_gaps: [{ question: 'learned: plan:x was missing in 2 features' }] };
  assert.deepEqual(closureLines(closure, 'demo'), ['Feature demo closed; followups: 0.', 'learned: plan:x was missing in 2 features']);
  assert.deepEqual(closureLines({ attempted: true, ok: true }, 'demo'), ['Feature demo closed; followups: 0.']);
});

test('QA starts with the names already in use, and a name edited by hand reaches no command', async t => {
  const { root, write, judge, deliver } = await project(t);
  assert.match(missingLine(root), /says in Missing what information would have prevented the defect/);
  assert.doesNotMatch(missingLine(root), /Names already used/);
  await deliver('orders', [['AC-orders-01', 'new', 'High', 'rule:double-submit']]);
  await judge('checkout', 'fail', [['AC-checkout-01', 'new', 'High', 'prd:expired-code'], ['AC-checkout-02', 'new', 'High', 'none']]);
  const { review } = await runFeatureClosure({ args: [root], options: { feature: 'checkout', checks: true, json: true }, logger });
  assert.ok(review.some(line => /reuse one when it is the same gap: (prd:expired-code, rule:double-submit|rule:double-submit, prd:expired-code)\./.test(line)), review.join('\n'));
  const damaged = JSON.stringify({ rounds: [{ round: 1, verdict: 'fail', findings: [{ missing: 'rule:x" && del *' }, { missing: 7 }, {}] }, null] });
  await write('.aioson/context/features/odd/qa-rounds.json', damaged);
  assert.doesNotMatch(missingLine(root), /del/);
});

test('a delivery QA never refused leaves no file, a second closing adds to the record, and a refused one keeps its rounds', async t => {
  const { root, judge, close, deliver } = await project(t);
  await judge('clean', 'pass');
  await close('clean');
  assert.deepEqual(recordedRounds(root, 'clean'), []);

  await deliver('orders', [['AC-orders-01', 'new', 'High', 'rule:a']]);
  const again = await deliver('orders', [['AC-orders-02', 'new', 'Low', 'rule:b']]);
  assert.equal(again.ok, true, JSON.stringify(again.errors));
  assert.deepEqual(recordedRounds(root, 'orders').flatMap(round => round.findings.map(item => item.missing)), ['rule:a', 'rule:b']);

  await judge('broken', 'fail', [['AC-broken-01', 'new', 'High', 'rule:a']]);
  assert.deepEqual((await close('broken', 'FAIL')).repeated_gaps, [], 'nothing closed yet');
  assert.ok(await fs.stat(path.join(root, '.aioson/runtime/review-cycles/broken/qa-rounds.json')));
});

test('the result of the delivery counts what QA refused in every round, once, before and after the archive', async t => {
  const { root, judge, close, deliver } = await project(t);
  await judge('orders', 'fail', [['AC-orders-01', 'new', 'High', 'none'], ['AC-orders-02', 'new', 'Média', 'none']]);
  await judge('orders', 'fail', [['AC-orders-01', 'open', 'High', 'none'], ['AC-orders-03', 'regression', 'Baixa', 'none']]);
  await judge('orders', 'pass');
  const counts = async () => {
    const outcome = await measureOutcome({ targetDir: root, ctxDir: path.join(root, '.aioson/context'), slug: 'orders', verdict: 'PASS' });
    return [outcome.findings_critical, outcome.findings_high, outcome.findings_medium, outcome.findings_low];
  };
  assert.deepEqual(await counts(), [0, 1, 1, 1]);
  await close('orders');
  assert.deepEqual(await counts(), [0, 1, 1, 1]);
  const record = await fs.readFile(path.join(root, '.aioson/outcomes/orders.json'), 'utf8');
  assert.doesNotMatch(record, /missing|AC-/i, 'the record that may be shared carries numbers, never a name');
  await deliver('orders', [['AC-orders-09', 'new', 'High', 'none']]);
  assert.deepEqual(await counts(), [0, 2, 1, 1], 'the first round of a second delivery is another round');
});
