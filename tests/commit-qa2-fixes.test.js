'use strict';

// A second QA pass over the commit guard found what the first fix wave left
// open: a file staged while commit:apply's `git commit` ran (by a hook, an
// editor, another chat) was committed without the guard; the windowed scan of
// a file past 16 MB kept one finding per line, so on a minified line a
// suppressed match hid a real key after it; and the tightened value shapes
// warned on translation files with a lowercase region, camelCase variable
// references, UI sentences that name a product, environment-variable names
// with an algorithm in them and long camelCase passwords in tests — while a
// bare language code (`os.ts`, `sa.json`) still silenced every warning.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

// commit:apply takes readIndexSnapshot when it loads: wrap it first, so a test
// can stage a file right after commit:apply checked the stage.
const guardLib = require('../src/lib/git-commit-guard');
const realSnapshot = guardLib.readIndexSnapshot;
let afterSnapshot = null;
guardLib.readIndexSnapshot = (gitRoot) => {
  const snapshot = realSnapshot(gitRoot);
  if (afterSnapshot) {
    const act = afterSnapshot;
    afterSnapshot = null;
    act();
  }
  return snapshot;
};

const { runGitGuard } = require('../src/commands/git-guard');
const { runCommitPrepare } = require('../src/commands/commit-prepare');
const { runCommitApply } = require('../src/commands/commit-apply');
const { collectStagedSecretFindings, isLocalizationPath } = require('../src/lib/security/staged-secret-detector');

const QUIET = { log() {}, error() {} };
const STATE = '.aioson/context/bootstrap/current-state.md';
const STATE_TEXT = '# Current state\n\n## What the system already has\n\n- [base · 2026-01-01] first line\n';
const MESSAGE = '.aioson/runtime/commit-message.txt';
const AWS_KEY = ['AK', 'IA', 'Z7Q2X9W4V6T3R8P5'].join('');

function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-commit-qa2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 75 }));
  for (const args of [['init', '-q'], ['config', 'user.email', 'test@example.com'], ['config', 'user.name', 'Test'], ['config', 'commit.gpgsign', 'false'], ['config', 'core.autocrlf', 'false']]) {
    execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  }
  return dir;
}

const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const headOf = (dir) => spawnSync('git', ['rev-parse', '--verify', '-q', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout.trim() || null;
const staged = (dir) => git(dir, 'diff', '--cached', '--name-only').split('\n').filter(Boolean).sort();
const committed = (dir) => git(dir, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean).sort();

function write(dir, rel, content) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
}

// A project with a tracked current-state.md and a staged change of src/app.js;
// `commit: false` leaves the repository without a first commit.
function project(t, { commit = true } = {}) {
  const dir = repo(t);
  write(dir, 'src/app.js', 'module.exports = 1;\n');
  write(dir, STATE, STATE_TEXT);
  write(dir, '.gitignore', '.aioson/runtime/\n.aioson/context/commit-prep.json\n');
  git(dir, 'add', '-A');
  if (!commit) return dir;
  git(dir, 'commit', '-qm', 'init');
  write(dir, 'src/app.js', 'module.exports = 2;\n');
  git(dir, 'add', '-A');
  return dir;
}

function hook(dir, body) {
  write(dir, '.git/hooks/pre-commit', `#!/bin/sh\n${body}\n`);
  fs.chmodSync(path.join(dir, '.git/hooks/pre-commit'), 0o755);
}

async function prepare(dir) {
  const result = await runCommitPrepare({ args: [dir], options: { json: true, 'agent-safe': true, 'staged-only': true, mode: 'headless', 'hold-flagged': true }, logger: QUIET });
  process.exitCode = 0;
  return result;
}

async function apply(dir, options = {}) {
  write(dir, MESSAGE, 'feat(app): bump the exported value\n');
  const result = await runCommitApply({ args: [dir], options: { json: true, 'message-file': MESSAGE, slug: 'bump', ...options }, logger: QUIET });
  process.exitCode = 0;
  return result;
}

async function guard(dir) {
  const result = await runGitGuard({ args: [dir], options: { json: true }, logger: QUIET });
  process.exitCode = 0;
  return result;
}

const generic = (rel, text, siblings) => collectStagedSecretFindings(rel, text, { siblings }).findings.filter((finding) => finding.id === 'generic_secret_assignment');

// ── commit:apply judges what the commit really holds ──────────────────────

test('a file a hook stages during commit:apply is judged: a key undoes the commit and keeps the stage', async (t) => {
  for (const first of [false, true]) {
    const dir = project(t, { commit: !first });
    hook(dir, `printf '%s\\n' "module.exports = { aws: '${AWS_KEY}' };" > src/keys.js\ngit add -- src/keys.js`);
    assert.equal((await prepare(dir)).ready, true);
    const before = headOf(dir);
    const result = await apply(dir);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error, 'stage_changed');
    assert.ok(result.paths.includes('src/keys.js'), JSON.stringify(result.paths));
    assert.ok(result.findings.some((finding) => finding.id === 'aws_access_key'));
    assert.equal(headOf(dir), before, first ? 'still no first commit' : 'HEAD unchanged');
    assert.ok(staged(dir).includes('src/keys.js'), 'the late file stays staged for the next prepare');
    assert.doesNotMatch(git(dir, 'show', `:${STATE}`), /\[bump ·/, 'the state line left the index');
    assert.doesNotMatch(fs.readFileSync(path.join(dir, STATE), 'utf8'), /\[bump ·/, 'the state line left the working tree');
  }
});

test('a hook that reformats a prepared file commits, and the result counts what the commit holds', async (t) => {
  const dir = project(t);
  hook(dir, "printf 'module.exports = 2; // formatted\\n' > src/app.js\ngit add -- src/app.js");
  await prepare(dir);
  const result = await apply(dir);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.files, ['src/app.js']);
  assert.equal(result.stagedCount, 1);
  assert.deepEqual(result.afterPrep, { reformatted: ['src/app.js'], added: [] });
  assert.equal(git(dir, 'show', 'HEAD:src/app.js'), 'module.exports = 2; // formatted\n');
  assert.deepEqual(committed(dir), [STATE, 'src/app.js'].sort());
});

test('a clean file a hook adds is accepted and reported, never left out of the count', async (t) => {
  const dir = project(t);
  hook(dir, "printf 'v2\\n' > VERSION.txt\ngit add -- VERSION.txt");
  await prepare(dir);
  const result = await apply(dir);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.files, ['VERSION.txt', 'src/app.js']);
  assert.equal(result.stagedCount, 2);
  assert.deepEqual(result.afterPrep, { reformatted: [], added: ['VERSION.txt'] });
  assert.ok(result.advice.some((line) => /VERSION\.txt/.test(line)), JSON.stringify(result.advice));
});

test('a file staged right after commit:apply checked the stage, with no hook, is judged too', async (t) => {
  const dir = project(t);
  await prepare(dir);
  const before = headOf(dir);
  afterSnapshot = () => {
    write(dir, 'src/keys.js', `module.exports = { aws: '${AWS_KEY}' };\n`);
    git(dir, 'add', '--', 'src/keys.js');
  };
  const result = await apply(dir);
  assert.equal(result.error, 'stage_changed', JSON.stringify(result));
  assert.equal(headOf(dir), before);
  assert.deepEqual(staged(dir), ['src/app.js', 'src/keys.js']);
});

test('without a hook the commit is the judged stage: no second guard run, the count is unchanged', async (t) => {
  const dir = project(t);
  await prepare(dir);
  const result = await apply(dir);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.afterPrep, null);
  assert.deepEqual(result.files, ['src/app.js']);
  assert.equal(result.stagedCount, 1);
});

// ── a single line past the scan window ─────────────────────────────────────

// One line of minified JSON past 16 MB: a match the detector suppresses comes
// first, a real one about 3 MB later on the same line.
function minifiedLine(early, later) {
  const pad = '{"n":1234567,"label":"lorem ipsum dolor"},';
  const parts = [early];
  let size = early.length;
  while (size < 3 * 1024 * 1024) { parts.push(pad); size += pad.length; }
  parts.push(later);
  while (size < 17 * 1024 * 1024) { parts.push(pad); size += pad.length; }
  return `[${parts.join('')}{}]`;
}

test('on one line past 16 MB, a suppressed match no longer hides a real one after it', async (t) => {
  const password = ['Kq8v', 'Nm3x', 'Lp2R', 't7a9', 'Zw5Y'].join('');
  const warn = repo(t);
  write(warn, 'data/dump.json', minifiedLine('{"kind":"ast","token":"DashboardView"},', `{"db_password":"${password}"},`));
  git(warn, 'add', '-A');
  const warned = await guard(warn);
  assert.deepEqual(warned.warnings.map((item) => [item.id, item.line]), [['generic_secret_assignment', 1]]);
  assert.ok(warned.suppressed.some((item) => /word-shaped symbol/.test(item.suppressionReason)));

  const block = repo(t);
  const synthetic = `${['AK', 'IA'].join('')}0123456789ABCDEF`;
  write(block, 'tests/fixtures/big.json', minifiedLine(`{"aws":"${synthetic}"},`, `{"aws":"${AWS_KEY}"},`));
  git(block, 'add', '-A');
  const blocked = await guard(block);
  assert.equal(blocked.ok, false);
  assert.deepEqual(blocked.errors.map((item) => [item.id, item.line]), [['aws_access_key', 1]]);
  assert.equal(blocked.errors[0].offset, undefined, 'the scan position stays internal');
});

// ── value shapes: quiet next to must-still-warn ───────────────────────────

test('a translation file is told apart from an ordinary file with a short name', () => {
  const locales = ['messages/en-us.json', 'src/messages/de-at.json', 'zh-cn.json', 'config/pt_br.yml', 'es-MX.json', 'messages/deu.json',
    'locales/pt.json', 'src/i18n/en.ts', 'app/dictionaries/fr.json', 'config/messages.en.yml'];
  for (const rel of locales) assert.equal(isLocalizationPath(rel), true, rel);
  const ordinary = ['secrets/sa.json', 'src/os.ts', 'src/io.ts', 'config/my.yml', 'src/no-op.js', 'src/spa.ts', 'src/to-do.json', 'src/en.ts', 'deu.json'];
  for (const rel of ordinary) assert.equal(isLocalizationPath(rel), false, rel);
  // A bare code next to other locale files of the same kind is one of them.
  assert.equal(isLocalizationPath('content/en.json', ['en.json', 'pt.json', 'index.ts']), true);
  assert.equal(isLocalizationPath('content/en.json', ['en.json', 'my.json']), false, 'a minor code is no evidence');
  assert.equal(isLocalizationPath('src/os.ts', () => ['os.ts', 'io.ts', 'fs.ts']), false);
});

test('the guard reads the folder from the index: a lone short name warns, a locale set stays quiet', async (t) => {
  const value = ['Kq8v', 'Nm3x', 'Lp2R', 't7a9'].join('');
  const lone = repo(t);
  write(lone, 'secrets/sa.json', `{ "password": "${value}" }\n`);
  write(lone, 'locales/pt.json', '{ "password": "Senha" }\n');
  git(lone, 'add', '-A');
  assert.deepEqual((await guard(lone)).warnings.map((item) => item.path), ['secrets/sa.json']);

  const set = repo(t);
  write(set, 'content/en.json', '{ "forgotPassword": "Forgot it" }\n');
  write(set, 'content/pt.json', '{ "forgotPassword": "Esqueceu" }\n');
  git(set, 'add', '-A');
  const quiet = await guard(set);
  assert.deepEqual(quiet.warnings, []);
  assert.ok(quiet.suppressed.some((item) => /localization resource/.test(item.suppressionReason)));
});

test('a camelCase variable reference is an expansion; mixed-case material after `$` is not', () => {
  const quiet = [
    ['build.gradle', 'credentials {\n  password = "$ossrhPassword"\n}\n'],
    ['deploy/run.ps1', '$env:DB_PASSWORD = "$adminPassword"\n'],
    ['lib/api.dart', "final body = {'token': '$accessToken'};\n"],
    ['deploy/run.ps1', '$env:API_TOKEN = "$ApiTokenValue"\n']
  ];
  for (const [rel, text] of quiet) assert.deepEqual(generic(rel, text), [], text.trim());
  const loud = [
    ['src/database.ts', `const DB_PASSWORD = '$${['Kq8v', 'Nm3x', 'Lp2R', 't7a9'].join('')}';\n`],
    ['src/database.ts', `const DB_PASSWORD = '$${['kq8v', 'Nm3x', 'Lp2R', 't7a9'].join('')}';\n`],
    ['src/database.ts', `const DB_PASSWORD = '$${['Kqv', 'Nmx', 'Lp', 'Rta'].join('')}';\n`]
  ];
  for (const [rel, text] of loud) assert.equal(generic(rel, text).length, 1, text.trim());
});

test('a UI sentence may name a product or a count; a short phrase with a number, or a year at the end, is a password', () => {
  const quiet = [
    "export const INVALID_TOKEN = 'Invalid OAuth2 access token.';\n",
    "const rules = { password: 'Use 2FA instead of a password.' };\n",
    "const messages = { wrongPassword: 'Senha incorreta. Tentativas restantes: 10' };\n",
    "const messages = { expiredToken: 'O token expira em 24h, gere outro.' };\n",
    "const help = { apiToken: 'Copy the token from the S3 console.' };\n"
  ];
  for (const text of quiet) assert.deepEqual(generic('src/messages.ts', text), [], text.trim());
  const loud = [
    "const ADMIN_PASSWORD = 'Hunter2 rocks!';\n", // aioson-secret: fixture
    "const ADMIN_PASSWORD = 'Acme rocks 42!';\n", // aioson-secret: fixture
    "const ADMIN_PASSWORD = 'Welcome to Acme 2024!';\n", // aioson-secret: fixture
    "const ADMIN_PASSWORD = 'Senha do Banco da Empresa 2024';\n" // aioson-secret: fixture
  ];
  for (const text of loud) assert.equal(generic('src/messages.ts', text).length, 1, text.trim());
});

test('an environment-variable name may carry an algorithm; a segment that interleaves letters and digits is material', () => {
  for (const name of ['JWT_RS256_PRIVATE_KEY', 'HMAC_SHA256_SECRET', 'ED25519_PRIVATE_KEY', 'AES256_KEY_PASSWORD']) {
    assert.deepEqual(generic('src/config.ts', `const tokenEnv = '${name}';\n`), [], name);
  }
  const material = ['KEYPASS', 'X8Q2ZK4M1P'].join('_');
  assert.equal(generic('src/config.ts', `const SIGNING_SECRET = '${material}';\n`).length, 1);
  assert.equal(generic('src/config.ts', `const SIGNING_SECRET = '${['TOKEN', 'A1B2C3D4E5'].join('_')}';\n`).length, 1);
});

test('a long camelCase password in a test is typed; random mixed-case material in a test still warns', () => {
  for (const value of ['ThisIsMyVeryLongTestPassword', 'testAPIKey123', 'MySQLRootPass1', 'SenhaSuperSecretaDoUsuarioTeste1']) {
    assert.deepEqual(generic('tests/auth.test.ts', `const password = '${value}';\n`), [], value);
    assert.equal(generic('src/auth.ts', `const password = '${value}';\n`).length, 1, `${value} outside tests`);
  }
  for (const value of [['kQwZ', 'xVbN', 'mLpR', 'tYuI', 'oPaS', 'dFgH'].join(''), ['Kq8v', 'Nm3x', 'Lp2R', 't7a9'].join(''), ['Kqv', 'Nmx', 'Lp', 'Rta', 'Zw', 'Yb'].join('')]) {
    assert.equal(generic('tests/auth.test.ts', `const password = '${value}';\n`).length, 1, value);
  }
});
