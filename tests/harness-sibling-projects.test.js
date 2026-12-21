'use strict';

// A contract may test code that lives beside the project. The proof kept for
// the next gate described this project only, so a green run stood while the
// neighbour it tested was broken. These hold what the proof is bound to.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { evaluateContractIntegrityGate } = require('../src/harness/contract-integrity-gate');
const { contentFiles, deliveryContent } = require('../src/harness/sibling-projects');
const sandbox = require('../src/sandbox');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'ignore' });

async function workspace(t, { repositories = ['app', 'bot'] } = {}) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-siblings-')));
  t.after(() => fs.rm(base, { recursive: true, force: true, maxRetries: 5 }));
  const write = async (relative, text) => {
    await fs.mkdir(path.dirname(path.join(base, relative)), { recursive: true });
    await fs.writeFile(path.join(base, relative), text);
  };
  const contract = (...commands) => write('app/.aioson/plans/demo/harness-contract.json', JSON.stringify({
    feature: 'demo', governor: {},
    criteria: commands.map((verification, index) => ({ id: `RG-${index}`, description: 'Checks', binary: true, verification }))
  }));
  await write('app/app.js', '1\n');
  await write('app/.gitignore', '.aioson/runtime/\n');
  await write('bot/src/bot.js', '1\n');
  for (const name of repositories) {
    git(path.join(base, name), 'init', '-q');
    git(path.join(base, name), 'add', '-A');
    git(path.join(base, name), 'commit', '-qm', 'base');
  }
  return { base, app: path.join(base, 'app'), write, contract };
}

// The files of the neighbours a contract with these commands is proven on.
const beside = (app, ...commands) => {
  const files = contentFiles(app, commands.map(verification => ({ verification })));
  return files && [...files.keys()].filter(name => name.startsWith('../')).sort();
};

test('a proof ends when a project the contract tests changes, and stands while none does', async t => {
  const { app, write, contract } = await workspace(t);
  await contract('npm --prefix ../bot test', 'node app.js');
  const calls = [];
  t.mock.method(sandbox, 'executeInSandbox', async command => {
    calls.push(command);
    return { ok: true, exitCode: 0, stdout: '', stderr: '', timedOut: false };
  });
  const gate = () => evaluateContractIntegrityGate(app, 'demo', { runChecks: true, changedFiles: [] });
  assert.equal((await gate()).ok, true);
  await gate();
  assert.equal(calls.length, 2, 'nothing moved');
  await write('bot/src/bot.js', 'broken\n');
  await gate();
  assert.equal(calls.length, 4, 'the neighbour under test moved');
});

test('the neighbour is found in the command, in a package script and in the script file it names', async t => {
  const { base, app, write } = await workspace(t);
  const full = path.join(base, 'bot', 'src');
  await write('app/package.json', JSON.stringify({ scripts: { 'test:all': 'npm run test:bot', 'test:bot': 'node ../bot/src/bot.js' } }));
  await write('app/scripts/joined.mjs', 'const bot = resolve(ROOT, "..", "bot", "src");\n');
  await write('app/scripts/template.mjs', 'const bot = `${ROOT}/../bot/src`;\n');
  await write('app/scripts/full.mjs', `const BOT = process.env.BOT ?? ${JSON.stringify(full)};\n`);
  await write('app/scripts/deep/imported.mjs', "import bot from '../../../bot/src/bot.js';\n");
  await write('app/scripts/own.mjs', "import a from '../app.js'; const url = 'https://example.test/bot'; // ../nowhere\n");
  for (const command of [
    'node ../bot/src/bot.js', 'pnpm --dir=../bot test', `node "${full}/bot.js"`, 'cd scripts && node ../../bot/src/bot.js',
    'npm run test:all', 'node scripts/joined.mjs', 'node scripts/template.mjs', 'node scripts/full.mjs --fast', 'node scripts/deep/imported.mjs'
  ]) assert.deepEqual(beside(app, command), ['../bot/src/bot.js'], command);
  assert.deepEqual(beside(app, 'node scripts/own.mjs', 'cd scripts && node ../app.js', 'npm test'), []);
  const stated = contentFiles(app, [{ verification: 'node scripts/own.mjs', reads: ['scripts/**', '../bot/src/**'] }]);
  assert.equal(stated.has('../bot/src/bot.js'), true, 'a neighbour no command shows is stated in `reads`');
});

test('inside one repository the neighbour is its own folder, and this project does not count twice', async t => {
  const { base, write } = await workspace(t, { repositories: [] });
  await write('packages/web/index.js', '1\n');
  await write('packages/api/index.js', '1\n');
  await write('tsconfig.json', '{}\n');
  git(base, 'init', '-q');
  git(base, 'add', '-A');
  git(base, 'commit', '-qm', 'base');
  const web = path.join(base, 'packages/web');
  const commands = ['node ../api/index.js', 'tsc -p ../../tsconfig.json'];
  const read = () => Object.fromEntries([...contentFiles(web, commands.map(verification => ({ verification })))].filter(([name]) => name.startsWith('../')));
  const before = read();
  assert.deepEqual(Object.keys(before).sort(), ['../../tsconfig.json', '../api/index.js']);
  await write('packages/web/index.js', '2\n');
  assert.deepEqual(read(), before);
  await write('tsconfig.json', '{ "strict": true }\n');
  assert.notDeepEqual(read(), before);
});

test('code above the project counts when a command goes there, and only what the project shares with it counts otherwise', async t => {
  const { base, write } = await workspace(t, { repositories: [] });
  await write('package.json', JSON.stringify({ scripts: { build: 'node build-all.js' } }));
  await write('build-all.js', '1\n');
  await write('packages/shared/index.js', '1\n');
  await write('packages/shared/package.json', JSON.stringify({ name: 'shared', dependencies: { core: 'workspace:*' } }));
  await write('libs/core/package.json', JSON.stringify({ name: 'core' }));
  await write('packages/web/index.js', '1\n');
  await write('packages/web/package.json', JSON.stringify({ dependencies: { shared: 'workspace:*' }, scripts: { test: 'node -v' } }));
  await write('packages/other/index.js', '1\n');
  await write('.gitignore', 'node_modules/\n');
  git(base, 'init', '-q');
  git(base, 'add', '-A');
  git(base, 'commit', '-qm', 'base');
  const web = path.join(base, 'packages/web');
  for (const command of ['cd ../.. && node build-all.js', 'npm --prefix ../.. run build', '(cd ../..; npm run build)']) {
    assert.deepEqual(beside(web, command), ['../../.gitignore', '../../build-all.js', '../../libs/core/package.json', '../../package.json', '../other/index.js', '../shared/index.js', '../shared/package.json', '../../app/.gitignore', '../../app/app.js', '../../bot/src/bot.js'].sort(), command);
  }
  assert.deepEqual(beside(web, 'npm test'), []);
  await fs.mkdir(path.join(base, 'node_modules'));
  await fs.symlink(path.join(base, 'packages/shared'), path.join(base, 'node_modules/shared'), 'junction');
  await fs.symlink(path.join(base, 'libs/core'), path.join(base, 'node_modules/core'), 'junction');
  await write('node_modules/.bin/tsc', '1\n');
  assert.deepEqual(beside(web, 'node ../../node_modules/.bin/tsc'), beside(web, 'npm test'), 'a tool installed for the whole monorepo is no neighbour');
  assert.deepEqual(beside(web, 'npm test'), ['../../libs/core/package.json', '../shared/index.js', '../shared/package.json'], 'the packages of the workspace, and theirs');
});

test('the neighbour is found behind a flag, a script npm adds, another package and a manifest', async t => {
  const { app, write } = await workspace(t);
  await write('app/package.json', JSON.stringify({ scripts: { pretest: 'node ../bot/src/bot.js', test: 'node -v', bot: 'node ../bot/src/bot.js', all: 'run-s "bot"' } }));
  await write('app/api/package.json', JSON.stringify({ scripts: { smoke: 'node ../../bot/src/bot.js' } }));
  for (const command of ['npm test', 'npm run --silent bot', 'npm run all', 'npm --prefix api run smoke', 'cd api && npm run smoke', 'sh -c "cd api && node ../../bot/src/bot.js"', 'pushd api && popd && node ../bot/src/bot.js']) {
    assert.deepEqual(beside(app, command), ['../bot/src/bot.js'], command);
  }
  assert.deepEqual(beside(app, 'cd api && cd .. && node app.js'), [], 'back in the project');
  await write('app/package.json', JSON.stringify({ dependencies: { bot: 'file:../bot' } }));
  assert.deepEqual(beside(app, 'node app.js'), ['../bot/src/bot.js']);
});

test('a folder beside the project that git does not describe leaves nothing to compare; an installed tool does not', async t => {
  const { base, app, write } = await workspace(t, { repositories: ['app'] });
  await write('app/scripts/tool.mjs', `const browser = ${JSON.stringify(path.join(base, 'bot'))};\n`);
  assert.equal(beside(app, 'node ../bot/src/bot.js'), null);
  assert.deepEqual(beside(app, 'node scripts/tool.mjs'), []);
});

test('a correction made only in the neighbour is new content for the QA rounds', async t => {
  const { app, write, contract } = await workspace(t);
  await contract('npm --prefix ../bot test');
  const before = deliveryContent(app, 'demo');
  assert.equal(deliveryContent(app, 'demo'), before);
  await write('bot/src/bot.js', 'fixed\n');
  assert.notEqual(deliveryContent(app, 'demo'), before);
  assert.match(deliveryContent(app, 'without-a-contract'), /^sha256:[0-9a-f]+$/);
});
