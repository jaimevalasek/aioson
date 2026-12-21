'use strict';

// A correction of one line repeated the whole contract. A check that states
// what it reads keeps its green while none of that changes; these hold when it
// may, and above all when it may not: a green kept by mistake hides a defect.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { runHarnessCheck } = require('../src/commands/harness-check');
const { evaluateContractIntegrityGate, contractChecksSummary } = require('../src/harness/contract-integrity-gate');
const { validateContract } = require('../src/harness/contract-schema');
const { readsAdvice } = require('../src/harness/check-report');
const sandbox = require('../src/sandbox');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'ignore' });
const NAMES = { 'npm run build': 'build', 'npm run unit': 'unit', 'node scripts/smoke.mjs': 'smoke', 'npm run lint': 'lint' };

const CONTRACT = [
  { id: 'build', verification: 'npm run build', uses: [], reads: ['src'] },
  { id: 'unit', verification: 'npm run unit', uses: [], reads: ['src/api/**', 'tests/**'] },
  { id: 'smoke', verification: 'node scripts/smoke.mjs', after: ['build'], reads: ['scripts/lib/**'] },
  { id: 'lint', verification: 'npm run lint', uses: [], reads: ['docs/**', '*.md'] }
];

async function project(t, criteria = CONTRACT) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-check-reads-')));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const write = async (relative, text) => {
    await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await fs.writeFile(path.join(root, relative), text);
  };
  const contract = list => write('.aioson/plans/demo/harness-contract.json', JSON.stringify({ feature: 'demo', governor: {}, criteria: list.map(item => ({ binary: true, description: 'x', ...item })) }));
  for (const file of ['src/api/a.js', 'src/web/w.js', 'tests/a.test.js', 'scripts/smoke.mjs', 'scripts/lib/driver.mjs', 'docs/guide.md', 'README.md', 'data/seed.json', '.aioson/qa/walkthroughs/demo/steps.mjs']) await write(file, '1\n');
  await write('package.json', '{}\n');
  await write('.gitignore', '.aioson/runtime/\n');
  await contract(criteria);
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'base');
  const calls = [];
  const failing = new Set();
  const during = { run: null };
  t.mock.method(sandbox, 'executeInSandbox', async command => {
    calls.push(NAMES[command] || command);
    if (during.run) await during.run();
    const ok = !failing.has(NAMES[command]);
    return { ok, exitCode: ok ? 0 : 1, stdout: '', stderr: '', timedOut: false };
  });
  const lines = [];
  const logger = { log: line => lines.push(line), error: line => lines.push(line) };
  const command = (options = {}) => runHarnessCheck({ args: [root], options: { slug: 'demo', jobs: '1', ...options }, logger, t: () => undefined });
  const gate = (options = {}) => evaluateContractIntegrityGate(root, 'demo', { runChecks: true, changedFiles: [], onProgress: line => lines.push(line), ...options });
  // The checks that ran since the last look, and what was said about them.
  const ran = async action => {
    calls.length = 0;
    lines.length = 0;
    const result = await action();
    return { result, checks: [...calls].sort(), said: lines.join('\n') };
  };
  const changed = () => ran(() => command({ changed: true }));
  return { root, write, contract, command, gate, ran, changed, failing, during };
}

test('a change repeats the checks that read it and what comes after them; the others keep their green', async t => {
  const { write, command, changed } = await project(t);
  await command();
  assert.deepEqual((await changed()).checks, [], 'nothing changed');

  await write('src/web/w.js', '2\n');
  const web = await changed();
  assert.deepEqual(web.checks, ['build', 'smoke'], 'the smoke reads what the build it comes after reads');
  assert.match(web.said, /2 of 4 run again; 2 kept/);
  assert.match(web.said, /- build, smoke: changed: src\/web\/w\.js/);
  assert.match(web.said, /unit — npm run unit \(kept: nothing it reads changed\)/);

  await write('tests/a.test.js', '2\n');
  assert.deepEqual((await changed()).checks, ['unit']);

  await write('scripts/smoke.mjs', '2\n');
  const script = await changed();
  assert.deepEqual(script.checks, ['build', 'smoke'], 'the script a command names is read without being stated');
  assert.match(script.said, /- build: comes before smoke/);
  assert.deepEqual((await changed()).checks, []);
});

test('what no list describes, dependencies and configuration repeat every check', async t => {
  const { write, command, changed } = await project(t);
  await command();
  const everything = ['build', 'lint', 'smoke', 'unit'];
  await write('data/seed.json', '2\n');
  const seed = await changed();
  assert.deepEqual(seed.checks, everything);
  assert.match(seed.said, /no check states it reads data\/seed\.json/);
  for (const [file, text] of [['data/new.json', '1\n'], ['package.json', '{ "type": "module" }\n'], ['src/web/vite.config.ts', '1\n'], ['.env', 'A=1\n']]) {
    await write(file, text);
    assert.deepEqual((await changed()).checks, everything, file);
  }
  await write('src/api/Api.csproj', '<Project/>\n');
  await write('src/web/pom.xml', '<project/>\n');
  await write('src/web/.eslintrc.json', '{}\n');
  await write('src/web/jest.setup.js', '1\n');
  assert.deepEqual((await changed()).checks, everything, 'dependencies and configuration of any stack, listed under one check or not');
  await write('.aioson/qa/walkthroughs/demo/steps.mjs', '2\n');
  assert.deepEqual((await changed()).checks, everything, 'a changed walkthrough nobody states');
  await write('.aioson/qa/walkthroughs/demo/another.mjs', '1\n');
  assert.deepEqual((await changed()).checks, [], 'a new one took no part in the runs');
});

test('the corrections pay for what they touch, and the last gate proves the rest once on the final code', async t => {
  const { write, command, gate, ran } = await project(t);
  await command();
  await write('tests/a.test.js', '2\n');
  const correction = await ran(() => gate({ acceptUnaffected: true }));
  assert.deepEqual(correction.checks, ['unit']);
  const summary = contractChecksSummary(correction.result);
  assert.deepEqual([summary.passed, summary.kept_green, summary.unaffected], [4, 3, 3]);
  const last = await ran(() => gate());
  assert.deepEqual(last.checks, ['build', 'lint', 'smoke'], 'the unit check already ran on this content');
  assert.match(last.said, /build, smoke, lint: proven before the last changes/);
  assert.equal(contractChecksSummary(last.result).unaffected, 0);
  assert.deepEqual((await ran(() => gate())).checks, []);
  assert.deepEqual((await ran(() => command())).checks, ['build', 'lint', 'smoke', 'unit'], 'the command alone always runs');
});

test('a check that fails with nothing it reads changed loses its list until the list changes', async t => {
  const { write, contract, command, changed, failing, ran } = await project(t);
  await command();
  await write('docs/guide.md', '2\n');
  failing.add('unit');
  const whole = await ran(() => command());
  assert.match(whole.said, /unit — npm run unit \(exited 1 though nothing it reads changed since it last passed: its `reads` misses something/);
  failing.clear();
  await command();
  await write('docs/guide.md', '3\n');
  const distrusted = await changed();
  assert.deepEqual(distrusted.checks, ['lint', 'unit']);
  assert.match(distrusted.said, /unit: failed before with nothing it reads changed.*; changed: docs\/guide\.md/);
  await contract(CONTRACT.map(item => (item.id === 'unit' ? { ...item, reads: [...item.reads, 'docs/guide.md'] } : item)));
  await write('src/web/w.js', '2\n');
  assert.deepEqual((await changed()).checks, ['build', 'smoke'], 'the corrected list counts again');
});

test('a list leaves out what another check takes in, and a file under .aioson counts where a list names it', async t => {
  const { write, command, changed } = await project(t, [
    { id: 'build', verification: 'npm run build', uses: [], reads: ['src/**', '!**/*.test.js', '!src/web', 'src/web/public/**'] },
    { id: 'smoke', verification: 'node scripts/smoke.mjs', after: ['build'], reads: ['!src/api/admin/**'] },
    { id: 'unit', verification: 'npm run unit', uses: [], reads: ['src/api', 'tests'] },
    { id: 'lint', verification: 'npm run lint', uses: [], reads: ['docs/**', '.aioson/docs/integrations/**'] }
  ]);
  for (const file of ['src/api/a.test.js', 'src/api/admin/panel.js', 'src/web/public/logo.svg']) await write(file, '1\n');
  await write('.aioson/docs/integrations/bot.md', '1\n');
  await command();
  await write('src/api/a.test.js', '2\n');
  assert.deepEqual((await changed()).checks, ['unit'], 'neither the build nor the smoke after it');
  await write('.aioson/docs/integrations/bot.md', '2\n');
  assert.deepEqual((await changed()).checks, ['lint']);
  await write('.aioson/docs/other.md', '1\n');
  assert.deepEqual((await changed()).checks, []);
  await write('src/web/public/logo.svg', '2\n');
  assert.deepEqual((await changed()).checks, ['build', 'smoke'], 'a later entry takes it back in');
  await write('src/api/admin/panel.js', '2\n');
  assert.deepEqual((await changed()).checks, ['build', 'unit'], 'an area the walk never opens');
  await write('src/web/w.js', '2\n');
  const nobody = await changed();
  assert.equal(nobody.checks.length, 4, 'left out here and in no other list');
  assert.match(nobody.said, /no check states it reads src\/web\/w\.js/);
});

test('an entry that matches no file, and a check that states nothing, are repeated by any change and say why', async t => {
  const { write, contract, command, changed } = await project(t, CONTRACT.map(item => (item.id === 'unit' ? { ...item, reads: ['source/api/**'] } : item)));
  await command();
  await write('docs/guide.md', '2\n');
  const typo = await changed();
  assert.deepEqual(typo.checks, ['lint', 'unit']);
  assert.match(typo.said, /unit: its `reads` entry "source\/api\/\*\*" matches no file/);
  await contract(CONTRACT.map(({ reads, ...item }) => (item.id === 'build' ? item : { ...item, reads })));
  await write('docs/guide.md', '3\n');
  const silent = await changed();
  assert.deepEqual(silent.checks, ['build', 'lint', 'smoke']);
  assert.match(silent.said, /build: does not state what it reads/);
  assert.match(silent.said, /smoke: comes after build, which does not state what it reads/);
});

test('a file that moves while the checks run voids the ones that read it', async t => {
  const { write, command, changed, during } = await project(t);
  during.run = () => write('docs/guide.md', 'half written\n');
  await command();
  during.run = null;
  await write('docs/guide.md', '1\n');
  assert.deepEqual((await changed()).checks, ['lint'], 'it is back as it was, but the check met something else');
});

test('a contract with one check in the old order repeats whole, and names it', async t => {
  const { write, command, changed } = await project(t, [...CONTRACT, { id: 'old', verification: 'npm run old' }]);
  await command();
  await write('docs/guide.md', '2\n');
  const order = await changed();
  assert.equal(order.checks.length, 5);
  assert.match(order.said, /the contract runs in order while old state no `after` or `uses`/);
});

test('--dry-run --changed plans only what a change touches', async t => {
  const { write, command, ran } = await project(t);
  await command();
  await write('tests/a.test.js', '2\n');
  const preview = await ran(() => command({ changed: true, 'dry-run': true }));
  assert.deepEqual(preview.checks, []);
  assert.deepEqual(preview.result.plan.checks.map(check => check.id), ['unit']);
  assert.deepEqual(preview.result.plan.kept, ['build', 'smoke', 'lint']);
  assert.match(preview.said, /1 of 4 run again; 3 kept/);
});

test('the contract refuses a list that is empty, unreadable or on a check that states no need', () => {
  const fields = criterion => validateContract({ feature: 'demo', governor: {}, criteria: [{ id: 'a', binary: true, verification: 'node a.js', uses: [], ...criterion }] }).errors.map(error => error.field);
  assert.deepEqual(fields({ reads: ['src/**', '../bot/src/**', 'package.json'] }), []);
  assert.deepEqual(fields({ reads: [] }), ['criteria[0].reads']);
  assert.deepEqual(fields({ reads: ['src/**', '!**/*.test.js'] }), []);
  assert.deepEqual(fields({ reads: ['!**/*.test.js'] }), ['criteria[0].reads'], 'nothing to leave it out of');
  assert.deepEqual(fields({ reads: 'src' }), ['criteria[0].reads']);
  assert.deepEqual(fields({ reads: ['app/[slug]/**'] }), ['criteria[0].reads[0]']);
  assert.deepEqual(fields({ reads: ['src'], uses: undefined }), ['criteria[0].reads']);
  assert.deepEqual(fields({ reads: ['src'], verification: undefined }), ['criteria[0].reads']);
});

test('a long contract that states its needs is told to state what it reads', () => {
  const ran = minutes => CONTRACT.map(({ id }) => ({ id, durationMs: minutes * 60000 }));
  const silent = CONTRACT.map(({ id, after, uses }) => ({ id, ...(after ? { after } : { uses }) }));
  assert.match(readsAdvice('demo', silent, ran(3)), /4 of 4 checks do not state what they read.*12\.0 min.*--slug=demo --changed/);
  assert.equal(readsAdvice('demo', silent, ran(0.1)), null);
  assert.equal(readsAdvice('demo', CONTRACT, ran(3)), null);
});
