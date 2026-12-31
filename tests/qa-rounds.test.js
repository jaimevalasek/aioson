'use strict';

// The correction budget forgets the feature when the owner releases one more
// round, and each round after that opened as a first audit. The record of the
// rounds outlives the release; these hold what it tells QA, DEV and the owner.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { finalizeCurrentStage, buildDefaultWorkflowConfig } = require('../src/commands/workflow-next');
const { runReviewCycle } = require('../src/commands/review-cycle');
const { runPreflight } = require('../src/commands/preflight');
const { qaGuidance } = require('../src/lib/delivery-lifecycle');
const { readRounds, packetFindings } = require('../src/lib/qa-rounds');
const { packetRows } = require('../src/lib/correction-packet');

const logger = { log() {}, error() {}, warn() {} };
const state = { version: 1, mode: 'feature', classification: 'SMALL', featureSlug: 'demo', sequence: ['product', 'sheldon', 'planner', 'dev', 'qa'], completed: ['product', 'sheldon', 'planner', 'dev'], skipped: [], current: 'qa', next: 'qa', detour: null };
const git = (root, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'ignore' });

const report = ({ verdict = 'fail', failed = ['AC-demo-01'], findings = [], heading = '## Correction packet', columns = '| # | AC | Origin | Severity | Reproduction |' } = {}) => `---
feature: demo
verdict: ${verdict}
---

## CAP/AC evidence table
| CAP | AC | Result | Evidence |
|---|---|---|---|
${['AC-demo-01', 'AC-demo-02'].map(ac => `| CAP-demo-01 | ${ac} | ${verdict === 'fail' && failed.includes(ac) ? 'FAIL' : 'PASS'} | Observed on the served app |`).join('\n')}

${heading}

${columns}
|${'---|'.repeat(columns.split('|').length - 2)}
${findings.map((row, index) => `| ${index + 1} | ${row.join(' | ')} |`).join('\n')}

### An earlier round

| # | AC | Origin | Severity | Reproduction |
|---|---|---|---|---|
| 9 | AC-demo-02 | open | High | an old row nobody should read again |
`;

async function project(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-qa-rounds-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const write = async (relative, text) => {
    await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await fs.writeFile(path.join(root, relative), text);
  };
  await write('.gitignore', '.aioson/\n');
  await write('app.js', '0\n');
  await write('.aioson/context/project.context.md', '---\nproject_name: demo\nclassification: SMALL\n---\n');
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'base');
  let edits = 0;
  const correct = () => write('app.js', `${edits += 1}\n`);
  const judge = async options => {
    await write('.aioson/context/qa-report-demo.md', report(options));
    return finalizeCurrentStage(root, buildDefaultWorkflowConfig(), state, 'qa', {});
  };
  const release = () => runReviewCycle({ args: [root], options: { sub: 'reset', feature: 'demo', json: true }, logger });
  return { root, write, correct, judge, release };
}

test('the release keeps the record: the next QA is told which round it is and what to replay', async t => {
  const { root, judge, release } = await project(t);
  assert.doesNotMatch(await qaGuidance(root, 'demo'), /Re-review/);
  assert.equal((await judge({ findings: [['AC-demo-01', '', 'High', 'node a.js']] })).correctionCycle.action, 'invoke_dev');
  await release();
  const guidance = await qaGuidance(root, 'demo');
  assert.match(guidance, /Re-review: this is QA round 2; round 1 ended in fail on AC-DEMO-01\./);
  assert.match(guidance, /Replay previous findings first, then affected regressions and the production path\. Do not restart the audit\./);
  const preflight = await runPreflight({ args: [root], options: { agent: 'qa', feature: 'demo', json: true }, logger });
  assert.match(preflight.qa_review[0], /QA round 2/);
  assert.equal((await runPreflight({ args: [root], options: { agent: 'dev', feature: 'demo', json: true }, logger })).qa_review, undefined);
});

test('a re-review whose findings are all old and minor starts no round until the owner says so', async t => {
  const { root, judge, correct, release } = await project(t);
  await judge({ findings: [['AC-demo-01', 'new', 'Medium', 'node a.js']] });
  await release();
  await correct();
  const old = { findings: [['AC-demo-02', 'new', 'Medium', 'node b.js'], ['AC-demo-02', 'já existia', 'Baixa', 'node c.js']], failed: ['AC-demo-02'] };
  await assert.rejects(judge(old), error => error.code === 'WORKFLOW_QA_OLD_FINDINGS_ONLY'
    && /QA round 2 \(fail\)\. Findings: 0 still open, 0 caused by the last correction, 2 already there before it\./.test(error.message)
    && /aioson observe/.test(error.message) && /review-cycle:reset \. --feature=demo/.test(error.message));
  await assert.rejects(judge(old), { code: 'WORKFLOW_QA_OLD_FINDINGS_ONLY' }, 'asking again is not an answer');
  await release();
  assert.equal((await judge(old)).correctionCycle.action, 'invoke_dev');
  assert.equal((await readRounds(root, 'demo')).rounds.length, 2, 'the same code judged again is the same round');
});

test('an open finding, a regression, a serious new one or an unstated origin still goes to DEV', async t => {
  for (const row of [['AC-demo-02', 'open', 'Low'], ['AC-demo-02', 'regression', 'Medium'], ['AC-demo-02', 'new', 'Alta'], ['AC-demo-02', '', 'Medium']]) {
    const { judge, correct, release } = await project(t);
    await judge({ findings: [['AC-demo-01', '', 'High', 'node a.js']] });
    await release();
    await correct();
    assert.equal((await judge({ failed: ['AC-demo-02'], findings: [[...row, 'node b.js']] })).correctionCycle.action, 'invoke_dev', row.join(' '));
  }
});

test('a criterion that keeps failing asks DEV for the whole class, and the limit tells the owner what the rounds were', async t => {
  const { judge, correct, release } = await project(t);
  const again = origin => ({ findings: [['AC-demo-01', origin, 'High', 'node a.js']] });
  assert.equal((await judge(again(''))).correctionCycle.recurring, null);
  await release();
  await correct();
  assert.match((await judge(again('regression'))).correctionCycle.recurring, /AC-DEMO-01 failed 2 rounds in a row\. One more example will not close it/);
  await correct();
  await assert.rejects(judge(again('regression')), error => error.code === 'WORKFLOW_QA_CYCLE_LIMIT'
    && /For the decision: QA round 3 \(fail\)\. Findings: 0 still open, 1 caused by the last correction, 0 already there/.test(error.message)
    && /AC-DEMO-01 failed 3 rounds in a row/.test(error.message));
});

test('the owner\'s yes about a round that stopped survives a change made meanwhile, and is spent once', async t => {
  const { judge, correct, release } = await project(t);
  const old = { failed: ['AC-demo-02'], findings: [['AC-demo-02', 'new', 'Low', 'node b.js']] };
  await judge({ findings: [['AC-demo-01', '', 'High', 'node a.js']] });
  await release();
  await correct();
  await assert.rejects(judge(old), { code: 'WORKFLOW_QA_OLD_FINDINGS_ONLY' }, 'a release given before the round says nothing about it');
  await release();
  await correct();
  assert.equal((await judge(old)).correctionCycle.action, 'invoke_dev');
  await release();
  await correct();
  await assert.rejects(judge(old), { code: 'WORKFLOW_QA_OLD_FINDINGS_ONLY' });
});

test('a severity nobody knows, or none, never makes a finding minor', () => {
  const minor = severity => packetFindings(report({ findings: [['AC-demo-01', 'new', severity, 'node a.js']] }))[0].minor;
  for (const word of ['Medium', '**Low**', 'Média', 'baixa', 'Baja', '`minor`']) assert.equal(minor(word), true, word);
  for (const word of ['Blocker', 'P0', 'Bloqueante', '1 - Critical', 'Medium/High', '', 'Crítica']) assert.equal(minor(word), false, word);
  const origin = text => packetFindings(report({ findings: [['AC-demo-01', text, 'Low', 'node a.js']] }))[0].origin;
  assert.deepEqual(['new regression', 'new (caused by the last correction)', 'novo', 'already there'].map(origin), ['regression', 'regression', 'new', null]);
  const spanish = report({ columns: '| # | AC | Origen | Gravedad | Reproducción |', findings: [['AC-demo-01', 'nuevo', 'Alta', 'node a.js']] });
  assert.deepEqual(packetFindings(spanish), [{ acs: ['AC-DEMO-01'], origin: 'new', minor: false, severity: 'high', missing: null }]);
});

test('a packet written with one heading per finding, a numbered heading or a round below it is read too', () => {
  const text = `# QA\n\n## 5. Pacote de correção\n\n### Preparar a bancada\n\n- Copiar: \`x\`\n\n### QA-F4 — Médio — AC-demo-11 e AC-demo-13\n\n- **Origem:** já existia\n- **Reprodução:** \`node a.mjs\`\n- **Caminhos:** \`src/a.ts:12-20\` (\`open\`,\n  \`flush\`), \`src/b.ts\`.\n\n### QA-F5 — Alta — AC-demo-02 (corrigido)\n\n- **Caminhos:** \`src/c.ts\`\n\n### QA-F6 — não corrigido — AC-demo-03\n\n- Severidade: Alta\n- Caminhos suspeitos: src/d.ts\n\n## Outra seção\n\n### X — Alta\n- Caminhos: y.ts\n`;
  const rows = packetRows(text);
  assert.deepEqual(rows.map(({ acs, origin, minor, paths }) => ({ acs, origin, minor, paths })), [
    { acs: ['AC-DEMO-11', 'AC-DEMO-13'], origin: 'new', minor: true, paths: ['src/a.ts', 'src/b.ts'] },
    { acs: ['AC-DEMO-03'], origin: null, minor: false, paths: ['src/d.ts'] }
  ]);
  assert.match(rows[0].text, /^QA-F4 — Médio[\s\S]*node a\.mjs/);
  const nested = report({ heading: '## Correction packet\n\n### Round 2', findings: [['AC-demo-01', 'open', 'High', 'node a.js']] });
  assert.deepEqual(packetFindings(nested).map(item => item.origin), ['open']);
  assert.deepEqual(packetRows('## Correction packet\n\n| Item | Resultado |\n|---|---|\n| N-01 | Resolvido |\n'), [], 'a table of what was resolved is no packet');
});

test('a first verdict of blocked leaves the next review a first one, and a damaged record stops nothing', async t => {
  const { root, judge } = await project(t);
  await assert.rejects(judge({ verdict: 'blocked' }), { code: 'WORKFLOW_QA_BLOCKED' });
  assert.match(await qaGuidance(root, 'demo'), /First review: finish the sweep/);
  await fs.writeFile(path.join(root, '.aioson/runtime/review-cycles/demo/qa-rounds.json'), '{"rounds":[{"round":1,"verdict":"fail"}, null]}');
  assert.match(await qaGuidance(root, 'demo'), /Re-review: this is QA round 2/);
});

test('a verdict corrected over the same code revises its round, and a pass ends the streak', async t => {
  const { root, judge, correct, release } = await project(t);
  await judge({ findings: [['AC-demo-01', '', 'High', 'node a.js']] });
  await assert.rejects(judge({ verdict: 'blocked' }), { code: 'WORKFLOW_QA_BLOCKED' });
  let { rounds } = await readRounds(root, 'demo');
  assert.deepEqual(rounds.map(item => [item.round, item.verdict]), [[1, 'blocked']]);
  await release();
  await correct();
  await judge({ findings: [['AC-demo-01', '', 'High', 'node a.js']] });
  ({ rounds } = await readRounds(root, 'demo'));
  assert.deepEqual(rounds.map(item => [item.round, item.verdict]), [[1, 'blocked'], [2, 'fail']]);
  assert.doesNotMatch(await qaGuidance(root, 'demo'), /rounds in a row/);
});

test('the packet is read from its own section, in either language, and an absent one yields nothing', () => {
  assert.deepEqual(packetFindings(report({ findings: [['AC-demo-01', 'regression', 'High', 'node a.js']] })), [{ acs: ['AC-DEMO-01'], origin: 'regression', minor: false, severity: 'high', missing: null }]);
  const translated = report({ heading: '### Pacote de correção da rodada 3', columns: '| # | AC | Origem | Gravidade | Reprodução |', findings: [['AC-demo-02', 'continua aberto', 'Média', 'node a.js']] });
  assert.deepEqual(packetFindings(translated), [{ acs: ['AC-DEMO-02'], origin: 'open', minor: true, severity: 'medium', missing: null }]);
  assert.deepEqual(packetFindings('# Report\n\nNo packet here.\n'), []);
});
