'use strict';

// What the reader of `## External checks` ignores is a gate hole, not a false
// block: an open result nobody reads lets the feature close. These hold the
// PENDING and FAIL shapes that must block next to the shapes that must not,
// the integration unit's own unrunnable check, and the no-progress stop on a
// project reached through a link or ignored by the repository around it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { approvalBlocker, mergeChecks, externalChecks } = require('../src/lib/external-checks');
const { failureFingerprint } = require('../src/lib/qa-progress');

const pass = '---\nfeature: demo\nverdict: pass\n---\n\n## CAP/AC evidence table\n| CAP | AC | Result | Evidence |\n|---|---|---|---|\n| CAP-demo-01 | AC-demo-01 | PASS | Valor salvo e lido no app local |\n';
const HEADER = '| Check | AC | Result | Evidence |\n|---|---|---|---|\n';
const OPEN_ROW = '| remote-save | AC-demo-01 | PENDING | Servidor de homologacao fora do ar |\n';

async function project(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-qa2-handoff-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const ctx = path.join(root, '.aioson', 'context');
  await fs.mkdir(path.join(ctx, 'features', 'demo'), { recursive: true });
  const write = (name, data) => fs.writeFile(path.join(ctx, name), typeof data === 'string' ? data : JSON.stringify(data));
  await write('prd-demo.md', '# Demo\n\n## Acceptance Criteria\n| AC | CAP | Observable behavior | Evidence |\n|---|---|---|---|\n| AC-demo-01 | CAP-demo-01 | Saved result appears | integration test |\n');
  return { root, write };
}

test('with nothing recorded, an open result under the heading blocks whatever the row, the header or the heading suffix', async t => {
  const { root } = await project(t);
  const open = {
    'unescaped pipe in the evidence': '\n## External checks\n' + HEADER + '| remote-save | AC-demo-01 | PENDING | curl a | grep b nao respondeu |\n',
    'six cells under four headers': '\n## External checks\n' + HEADER + '| remote-save | AC-demo-01 | FAIL | Sem resposta do servidor | passos | esperado |\n',
    'first header renamed': '\n## External checks\n| External check | Criterion | Result | Evidence |\n|---|---|---|---|\n' + OPEN_ROW,
    'translated header': '\n## Verificações externas\n| Item | Critério | Resultado | Evidência |\n|---|---|---|---|\n' + OPEN_ROW,
    'numbered header column': '\n## External checks\n| # | Criterion | Result | Evidence |\n|---|---|---|---|\n' + OPEN_ROW,
    'heading with a suffix': '\n## External checks (homologation)\n' + HEADER + OPEN_ROW,
    'translated heading with a suffix': '\n## Verificações externas pendentes\n' + HEADER + OPEN_ROW,
    'numbered heading': '\n## 7. External checks\n' + HEADER + OPEN_ROW,
    'placeholder id with a lowercase result': '\n## External checks\n' + HEADER + '| n/a | AC-demo-01 | pending | Servidor de homologacao fora do ar |\n',
    'the real section after a fenced example': '\n```md\n## External checks\n' + HEADER + '| example | AC-demo-01 | PASS | Texto de exemplo do modelo |\n```\n\n## External checks\n' + HEADER + OPEN_ROW
  };
  for (const [shape, tail] of Object.entries(open)) {
    const blocker = await approvalBlocker(root, 'demo', pass + tail);
    assert.match(String(blocker), /Invalid table: External checks|Unverified external check|Invalid or duplicate external check/, shape);
  }
});

test('with nothing recorded, the sections that state no open result still never block', async t => {
  const { root } = await project(t);
  const quiet = {
    prose: '\n## External checks\n\nNone. Nothing is pending on an external environment.\n',
    'service list under a longer heading': '\n## External checks and integrations\n| Service | Status | Note | Evidence |\n|---|---|---|---|\n| Stripe | OK | sandbox | Charge created in sandbox |\n',
    'passing rows under a longer heading': '\n## External checks (homologation)\n' + HEADER + '| remote-save | AC-demo-01 | PASS | ok |\n',
    'malformed passing row': '\n## External checks\n' + HEADER + '| remote-save | AC-demo-01 | PASS |\n',
    'the word in prose only': '\n## External checks\n\nNo check is pending; the earlier FAIL was fixed before this review.\n'
  };
  for (const [shape, tail] of Object.entries(quiet)) {
    assert.equal(await approvalBlocker(root, 'demo', pass + tail), null, shape);
  }
});

test('a recorded check is accounted for under the canonical heading only, unless the longer one states an open result', async t => {
  const { root, write } = await project(t);
  await write('features/demo/external-checks.json', [{ id: 'server', ac: 'AC-demo-01', reason: 'Servidor indisponivel agora', steps: 'Gravar o valor no servidor e abrir de novo', expected: 'O valor salvo aparece novamente' }]);
  const row = result => '| server | AC-demo-01 | ' + result + ' | Valor lido no servidor remoto |\n';
  assert.equal(await approvalBlocker(root, 'demo', pass + '\n## External checks\n' + HEADER + row('PASS')), null);
  assert.match(await approvalBlocker(root, 'demo', pass + '\n## External checks (homologation)\n' + HEADER + row('PASS')), /Missing QA evidence/);
  assert.match(await approvalBlocker(root, 'demo', pass + '\n## External checks (homologation)\n' + HEADER + row('PENDING')), /Unverified external check: server/);
});

test('what the integration unit itself could not run stays with the owner; what a lane handed to integration does not', async t => {
  const { root, write } = await project(t);
  const text = 'Staging walkthrough could not run here (no network egress)';
  const blocked = { status: 'passed', verdict: 'BLOCKED', deferred_verification: [{ kind: 'verification_not_run', text }], findings: [{ kind: 'verification_not_run', severity: 'high', text }] };
  const finding = unit => ({ check: 'verification_deferred', severity: 'medium', unit, stage: 'dev', to: 'integration', paths: [], message: text });
  const units = { save: { id: 'save', owner: 'lane', dev: blocked, qa: { status: 'passed', findings: [] } }, wrap: { id: 'wrap', owner: 'integration', dev: { status: 'passed', findings: [] } } };

  await write('execution-state-demo.json', { status: 'completed', findings: [finding('save')], units });
  assert.deepEqual(await externalChecks(root, 'demo'), [], 'the lane handed its check to integration');

  units.wrap.dev = blocked;
  await write('execution-state-demo.json', { status: 'completed', findings: [finding('save'), finding('wrap')], units });
  const queue = await externalChecks(root, 'demo');
  assert.deepEqual(queue.map(item => item.unit), ['wrap'], 'only the last stage has nobody to hand it to');
  assert.match(await approvalBlocker(root, 'demo', pass), new RegExp('Missing QA evidence in External checks: ' + queue[0].id));

  await write('execution-state-demo.json', { status: 'completed', findings: [], units });
  assert.deepEqual((await externalChecks(root, 'demo')).map(item => item.unit), ['wrap'], 'read from the stage when the ledger entry is gone');
});

test('a corrected check names itself as replaced; a new or repeated one does not', async t => {
  const { root, write } = await project(t);
  const check = { id: 'server', ac: 'AC-demo-01', reason: 'Servidor indisponivel agora', steps: 'Gravar o valor no servidor e abrir de novo', expected: 'O valor salvo aparece novamente' };
  await write('check.json', [check]);
  const first = await mergeChecks(root, 'demo', '.aioson/context/check.json', 1);
  assert.deepEqual(first.replaced, []);
  await write('features/demo/external-checks.json', first.checks);
  assert.deepEqual((await mergeChecks(root, 'demo', '.aioson/context/check.json', 2)).replaced, []);
  await write('check.json', [{ ...check, expected: 'Qualquer resultado serve aqui' }]);
  const weaker = await mergeChecks(root, 'demo', '.aioson/context/check.json', 2);
  assert.deepEqual(weaker.replaced, ['server']);
  assert.equal(weaker.checks[0].history[0].expected, check.expected);
});

const REPORT = '.aioson/context/qa-report-demo.md';
const failed = '---\nverdict: fail\n---\n\n## CAP/AC evidence table\n| CAP | AC | Result | Evidence |\n|---|---|---|---|\n| CAP-demo-01 | AC-demo-01 | FAIL | O valor salvo nao aparece |\n';
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=qa', '-c', 'user.email=qa@example.invalid', '-c', 'core.autocrlf=false', ...args], { cwd, stdio: 'pipe' });

function gitAvailable() {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

async function failedProject(root) {
  const ctx = path.join(root, '.aioson', 'context');
  await fs.mkdir(ctx, { recursive: true });
  await fs.writeFile(path.join(ctx, 'implementation-plan-demo.md'), '# Plan\n\n## Implementation Delta\n| CAP | Action | Existing evidence | Exact paths | Required change |\n|---|---|---|---|---|\n| CAP-demo-01 | modify | demo.js writes | demo.js | Keep |\n');
  await fs.writeFile(path.join(ctx, 'qa-report-demo.md'), failed);
  await fs.writeFile(path.join(root, 'demo.js'), 'module.exports = 1;\n');
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.writeFile(path.join(root, 'src', 'helper.js'), 'module.exports = 1;\n');
}

async function tempRoot(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-qa2-progress-')));
  t.after(() => fs.rm(base, { recursive: true, force: true, maxRetries: 5 }));
  return base;
}

const fingerprint = root => failureFingerprint(root, 'demo', REPORT, 'qa', 'dev', 3);

test('through a junction or symlink the stop measures as on the real path', { skip: !gitAvailable() && 'git not installed' }, async t => {
  const base = await tempRoot(t);
  const real = path.join(base, 'real');
  await failedProject(real);
  git(real, 'init', '-q');
  git(real, 'add', '-A');
  git(real, 'commit', '-q', '-m', 'base');
  const link = path.join(base, 'link');
  try { await fs.symlink(real, link, 'junction'); } catch (error) { return t.skip('links are not available here: ' + error.code); }

  const first = await fingerprint(link);
  assert.ok(first);
  await fs.mkdir(path.join(real, '.aioson', 'runtime'), { recursive: true });
  await fs.writeFile(path.join(real, '.aioson', 'runtime', 'cycle.json'), '{"cycle":1}');
  assert.equal(await fingerprint(link), first, 'tool state is not a correction, through the link too');
  await fs.writeFile(path.join(real, 'src', 'helper.js'), 'module.exports = 2;\n');
  assert.notEqual(await fingerprint(link), first, 'a fix in an unplanned file is progress, through the link too');
});

test('an empty commit or one that only records tool state is not progress; a committed fix is', { skip: !gitAvailable() && 'git not installed' }, async t => {
  const root = await tempRoot(t);
  await failedProject(root);
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  const first = await fingerprint(root);
  git(root, 'commit', '-q', '--allow-empty', '-m', 'empty');
  assert.equal(await fingerprint(root), first, 'empty commit');
  await fs.writeFile(path.join(root, '.aioson', 'context', 'dossier.md'), 'QA trail\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'state only');
  assert.equal(await fingerprint(root), first, 'a commit of .aioson only');
  await fs.writeFile(path.join(root, 'src', 'helper.js'), 'module.exports = 2;\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'fix');
  assert.notEqual(await fingerprint(root), first, 'a committed fix');
});

test('in a project the surrounding repository ignores, an unplanned fix still counts', { skip: !gitAvailable() && 'git not installed' }, async t => {
  const outer = await tempRoot(t);
  git(outer, 'init', '-q');
  await fs.writeFile(path.join(outer, '.gitignore'), '*\n');
  const root = path.join(outer, 'work', 'app');
  await failedProject(root);
  const first = await fingerprint(root);
  assert.ok(first);
  assert.equal(await fingerprint(root), first);
  await fs.writeFile(path.join(root, 'src', 'helper.js'), 'module.exports = 2;\n');
  assert.notEqual(await fingerprint(root), first);
});
