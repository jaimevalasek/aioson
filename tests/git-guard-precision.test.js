'use strict';

// Across 120+ real committer sessions the guard flagged about 230 lines and
// not one was a real secret: validation messages ("Informe a senha."), shell
// expansions ("$(openssl rand -hex 32)"), env-var names in a ternary, prose
// caught between two Markdown code spans, the seeded test users of a browser
// walkthrough, a domain file called draft.ts — and the same committed line
// again on every later commit that touched its file. A stage that only
// deleted files failed with zero findings, and a 40 MB bundled binary crashed
// the read. Each case below is one of those shapes; the realistic ones still
// warn or block.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { runGitGuard } = require('../src/commands/git-guard');
const { collectStagedSecretFindings } = require('../src/lib/security/staged-secret-detector');
const { evaluatePathRules } = require('../src/lib/git-commit-guard');

const QUIET = { log() {}, error() {} };

function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-guard-precision-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 75 }));
  for (const args of [['init', '-q'], ['config', 'user.email', 'test@example.com'], ['config', 'user.name', 'Test'], ['config', 'commit.gpgsign', 'false'], ['config', 'core.autocrlf', 'false']]) {
    execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  }
  return dir;
}

const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function write(dir, rel, content) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
}

async function guard(dir) {
  const result = await runGitGuard({ args: [dir], options: { json: true }, logger: QUIET });
  process.exitCode = 0;
  return result;
}

const generic = (rel, text) => collectStagedSecretFindings(rel, text).findings.filter((finding) => finding.id === 'generic_secret_assignment');

test('values that are messages, expansions, names or prose never read as a credential in runtime code', () => {
  const quiet = [
    ['shared/field-rules.ts', "export const rules = { password: 'Mínimo de 6 caracteres.' };\n"],
    ['src/auth/login-page.tsx', "if (!password) errs.password = 'Informe a senha.';\n"],
    ['src/vps/connect.ts', "const password = 'A VPS recusou a entrada';\n"],
    ['src-tauri/src/pty.rs', 'let secret = "Allow command? [y/n] secret-token";\n'],
    ['deploy/install.sh', 'secret="$(openssl rand -hex 32)"\nPASSWORD="${2:?password}"\nPROVISION_TOKEN="${PLAY_PROVISION_TOKEN:-}"\n'],
    ['apps/core/src/db.ts', "const key = engine === 'mysql' ? 'MYSQL_ROOT_PASSWORD' : 'POSTGRES_PASSWORD';\n"],
    ['docs/deploy.md', 'Tokens in query strings (WebSocket `?access_token=`, webhook `?k=`): never log full URLs.\n'],
    ['notes/elevation.md', 'Checked TokenIsElevated=0/TokenElevationType=3 on the runner.\n'],
    ['src/errors.ts', "export const MISSING_TOKEN = 'missing_token';\n"]
  ];
  for (const [rel, text] of quiet) assert.deepEqual(generic(rel, text), [], `${rel}: ${text.trim()}`);

  const loud = [
    ['src/config.js', "const PASSWORD = 'correct horse battery staple';\n"],
    // aioson-secret: fixture
    ['src/config.js', "const API_TOKEN = 'abcd1234efgh5678';\n"],
    // aioson-secret: fixture
    ['deploy/install.sh', 'TOKEN="${BASE}A1b2C3d4E5f6G7h8"\n'],
    // aioson-secret: fixture
    ['.env.production', 'DB_PASSWORD=Xk9mP2vL8qR4tY7w\n']
  ];
  for (const [rel, text] of loud) assert.equal(generic(rel, text).length, 1, `${rel}: ${text.trim()}`);
});

test('a value a person typed is a fixture in tests and QA walkthroughs; random material still warns there', () => {
  const quiet = [
    ['tests/e2e/pressure.spec.ts', "await startFakePlayTree({ secret: 'SECRET-PHASE-2' });\nawait startFakePlayTree({ secret: `SECRET-PHASE-6-${provider}` });\n"],
    ['apps/core/tests/install/host-cli.test.ts', "const PASSWORD = 'NOVA-SENHA-DE-RESERVA-2026';\n"],
    ['apps/core/tests/cli/config.test.ts', "serialize({ INTERNAL_API_SECRET: 'literal\\\\node\\\\new' });\n"],
    ['tests/api/portal-link.test.ts', "for (const body of [{ token: '(11) 98765-4321' }, { token: '11987654321' }]) {}\n"],
    ['.aioson/qa/walkthroughs/booking/guided.json', '{"expression": "login({ email: \'ana@demo.test\', password: \'ana12345\' })"}\n'],
    ['scripts/testing/bench.mjs', "JSON.stringify({ email: 'owner@demo.test', password: 'simulada-2026' });\n"]
  ];
  for (const [rel, text] of quiet) assert.deepEqual(generic(rel, text), [], `${rel}: ${text.trim()}`);
  // aioson-secret: fixture
  assert.equal(generic('tests/unsafe.test.js', "const FAKE_API_TOKEN = 'A1b2C3d4E5f6G7h8';\n").length, 1);
});

test('a provider key spelled in words is synthetic in tests; a random one still blocks', () => {
  const spelled = ['sk', 'own', 'kimi', 'camera', '1234abcd'].join('-');
  const quietResult = collectStagedSecretFindings('tests/integration/camera.test.ts', `const OWN_KEY = '${spelled}';\n`);
  assert.deepEqual(quietResult.findings, []);
  assert.ok(quietResult.suppressed.some((item) => item.id === 'openai_secret'));
  const realistic = ['sk', 'proj', 'Q7w8E9r0T1y2U3i4O5p6A7s8D9f0G1h2'].join('-');
  assert.ok(collectStagedSecretFindings('tests/integration/camera.test.ts', `const KEY = '${realistic}';\n`).findings.some((item) => item.id === 'openai_secret'));
});

test('a warning on a line the last commit already holds does not block the next commit to that file', async (t) => {
  const dir = repo(t);
  // aioson-secret: fixture
  write(dir, 'src/config.js', "const API_TOKEN = 'abcd1234efgh5678';\nmodule.exports = 1;\n");
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  // aioson-secret: fixture
  write(dir, 'src/config.js', "const API_TOKEN = 'abcd1234efgh5678';\nmodule.exports = 2;\n");
  git(dir, 'add', '--', 'src/config.js');
  const untouched = await guard(dir);
  assert.equal(untouched.ok, true, JSON.stringify(untouched.warnings));
  assert.ok(untouched.suppressed.some((item) => /already in the last commit/.test(item.suppressionReason)));

  // aioson-secret: fixture
  write(dir, 'src/config.js', "const API_TOKEN = 'abcd1234efgh5678';\nconst SECOND_TOKEN = 'Zq8w7E6r5T4y3U2i';\nmodule.exports = 2;\n");
  git(dir, 'add', '--', 'src/config.js');
  const added = await guard(dir);
  assert.equal(added.ok, false);
  assert.deepEqual(added.warnings.map((item) => item.line), [2], 'only the line this commit adds is judged');
});

test('a stage that only deletes files is a commit, not an empty stage', async (t) => {
  const dir = repo(t);
  write(dir, 'old.js', 'module.exports = 0;\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  git(dir, 'rm', '-q', 'old.js');
  const result = await guard(dir);
  assert.equal(result.ok, true);
  assert.deepEqual(result.deletedFiles, ['old.js']);
  assert.equal(result.summary.stagedCount, 1);
  assert.equal(result.summary.deletedCount, 1);
});

// The 40 MB bundled binary of the corpus once failed the inspection. A file
// past the read buffer is streamed instead: a binary stops at its first window,
// a clean text passes, and a key in a large text still blocks (see
// commit-guard-review-fixes.test.js).
test('a staged file past the read buffer is streamed, not reported as a failed inspection', async (t) => {
  const dir = repo(t);
  write(dir, 'vendor-bin/sidecar.txt', Buffer.alloc(17 * 1024 * 1024, 'a'));
  const binary = Buffer.alloc(17 * 1024 * 1024, 'b');
  binary[16] = 0;
  write(dir, 'vendor-bin/sidecar.exe.bin', binary);
  git(dir, 'add', '--', 'vendor-bin/sidecar.txt', 'vendor-bin/sidecar.exe.bin');
  const result = await guard(dir);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.files.map((file) => [file.path, file.size, file.binary]), [
    ['vendor-bin/sidecar.exe.bin', binary.length, true],
    ['vendor-bin/sidecar.txt', 17 * 1024 * 1024, false]
  ]);
});

test('"draft" names a feature in source code and a scratch note elsewhere', () => {
  for (const rel of ['supabase/functions/_shared/agents/draft.ts', 'src/features/email/draft-editor.tsx', 'src-tauri/src/draft_store.rs']) {
    assert.deepEqual(evaluatePathRules(rel).warned, [], rel);
  }
  for (const rel of ['notes/draft.md', 'scratch.js', 'tmp-notes.txt']) {
    assert.ok(evaluatePathRules(rel).warned.some((item) => item.id === 'scratch_name'), rel);
  }
});
