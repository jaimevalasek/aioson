'use strict';

// A review of the false-positive wave found holes it opened: a new secret on
// the line below an unchanged key rode on the "already in the last commit"
// exemption; a text file past 16 MB was never scanned; value shapes meant for
// messages and expansions also silenced real passwords; any 2-3 letter file
// name counted as a translation file; and a draft-named source file with a
// second scratch keyword stopped warning. Each case closes one hole while the
// corpus of git-guard-precision.test.js stays quiet.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { runGitGuard } = require('../src/commands/git-guard');
const { collectStagedSecretFindings, isLocalizationPath } = require('../src/lib/security/staged-secret-detector');
const { evaluatePathRules } = require('../src/lib/git-commit-guard');

const QUIET = { log() {}, error() {} };

function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-guard-review-'));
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

function commitThenStage(t, rel, before, after) {
  const dir = repo(t);
  write(dir, rel, before);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  write(dir, rel, after);
  git(dir, 'add', '--', rel);
  return dir;
}

const generic = (rel, text) => collectStagedSecretFindings(rel, text).findings.filter((finding) => finding.id === 'generic_secret_assignment');

test('a new value below an unchanged key line is a new secret, not a line the last commit holds', async (t) => {
  const cases = [
    ['src/session.ts', 'export const SESSION_SECRET =\n  process.env.SESSION_SECRET;\n', "export const SESSION_SECRET =\n  'Kq8vNm3xLp2Rt7a9';\n", 1], // aioson-secret: fixture
    ['config/creds.json', '{\n  "client_secret":\n    "placeholder"\n}\n', '{\n  "client_secret":\n    "Kq8vNm3xLp2Rt7a9"\n}\n', 2], // aioson-secret: fixture
    ['config/application.yml', 'service:\n  api_token:\n    changeme\n', 'service:\n  api_token:\n    Kq8vNm3xLp2Rt7a99\n', 2], // aioson-secret: fixture
    // A rotation: the old value was committed, the new one is not.
    ['src/auth/jwt.ts', "export const JWT_SIGNING_SECRET =\n  '3f9c1a7e5b2d8f4a6c0e9b1d7f3a5c8e';\n", "export const JWT_SIGNING_SECRET =\n  '8b2e6f0a4c9d1e7b3f5a2c8d6e0b4f9a';\n", 1] // aioson-secret: fixture
  ];
  for (const [rel, before, after, line] of cases) {
    const result = await guard(commitThenStage(t, rel, before, after));
    assert.equal(result.ok, false, `${rel}: ${JSON.stringify(result.suppressed)}`);
    assert.deepEqual(result.warnings.map((item) => [item.path, item.line]), [[rel, line]], rel);
    assert.equal(result.warnings[0].endLine, line + 1, rel);
  }
});

test('a key and its value below it, both already committed, stay a notice when another line changes', async (t) => {
  const committed = "export const SESSION_SECRET =\n  'Kq8vNm3xLp2Rt7a9';\nexport const a = 1;\n"; // aioson-secret: fixture
  const result = await guard(commitThenStage(t, 'src/session.ts', committed, committed.replace('a = 1', 'a = 2')));
  assert.equal(result.ok, true, JSON.stringify(result.warnings));
  assert.ok(result.suppressed.some((item) => item.line === 1 && /already in the last commit/.test(item.suppressionReason)));
});

// Lines of exactly 100 bytes, so the first 1 MB window of the stream ends on a
// known line: the private key header is its last line and the payload opens
// the next window.
const FILLER = (n) => `-- seed row ${String(n).padStart(6, '0')} `.padEnd(99, 'x');
const LARGE_LINES = 175000;

function largeSql(edits) {
  const lines = Array.from({ length: LARGE_LINES }, (_, index) => FILLER(index + 1));
  for (const [lineNumber, text] of edits) lines[lineNumber - 1] = text;
  return `${lines.join('\n')}\n`;
}

function pseudoBase64(length, seed) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let state = seed;
  let out = '';
  for (let i = 0; i < length; i += 1) {
    state = (state * 1103515245 + 12345) % 2147483648;
    out += alphabet[state % 64];
  }
  return out;
}

const tokenLine = (value) => `INSERT INTO settings VALUES ('a'); -- api_token = "${value}"`;

test('a staged text file past 16 MB is streamed: keys block, committed warnings stay notices, new ones warn', async (t) => {
  const dir = repo(t);
  const committed = [[50000, tokenLine('Zq8w7E6r5T4y3U2i')]];
  write(dir, 'db/seed.sql', largeSql(committed));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');

  const pemHeader = ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' ');
  const pem = [
    [10485, pemHeader],
    [10486, pseudoBase64(200, 7)],
    [10487, pseudoBase64(200, 11)],
    [10488, pseudoBase64(120, 13)],
    [10489, ['-----END', 'RSA PRIVATE KEY-----'].join(' ')]
  ];
  const awsKey = ['AK', 'IA', 'Z7Q2X9W4V6T3R8P5'].join('');
  write(dir, 'db/seed.sql', largeSql([...committed, ...pem, [120000, `INSERT INTO settings VALUES ('aws', '${awsKey}');`], [150000, 'changed']]));
  git(dir, 'add', '--', 'db/seed.sql');
  const keys = await guard(dir);
  assert.equal(keys.ok, false);
  assert.deepEqual(keys.errors.map((item) => [item.id, item.line]).sort(), [['aws_access_key', 120000], ['private_key_block', 10485]]);
  assert.deepEqual(keys.warnings, []);
  assert.ok(keys.suppressed.some((item) => item.line === 50000 && /already in the last commit/.test(item.suppressionReason)));
  assert.equal(keys.files[0].binary, false);

  write(dir, 'db/seed.sql', largeSql([...committed, [160000, tokenLine('Mx3vB7nQ1kL9pR5t')]]));
  git(dir, 'add', '--', 'db/seed.sql');
  const added = await guard(dir);
  assert.equal(added.ok, false);
  assert.deepEqual(added.warnings.map((item) => item.line), [160000], 'only the line this commit adds warns');
});

test('a value meant as a literal is not an expansion, a message or a variable name in runtime code', () => {
  const loud = [
    ['src/database.ts', "const DB_PASSWORD = '$Kq8vNm3xLp2Rt7a9';\n"], // aioson-secret: fixture
    ['deploy/compose.sh', "DB_PASSWORD='$kq8vNm3xLp2Rt7a9'\n"], // aioson-secret: fixture
    ['src/database.ts', "const DB_PASSWORD = '$(Kq8vNm3xLp2Rt7a9';\n"], // aioson-secret: fixture
    ['src/database.ts', "const DB_PASSWORD = '%Kq8vNm3xLp2Rt74%';\n"], // aioson-secret: fixture
    ['src/database.ts', "const API_SECRET = 'Kq8vNm3xLp2Rt7a9Zw5 ';\n"], // aioson-secret: fixture
    ['src/database.ts', "const ADMIN_PASSWORD = 'Welcome to Acme 2024';\n"], // aioson-secret: fixture
    ['src/database.ts', "const ADMIN_PASSWORD = 'Senha do Banco 2024';\n"], // aioson-secret: fixture
    ['src/database.ts', "const ADMIN_PASSWORD = 'Welcome to Acme 2024!';\n"], // aioson-secret: fixture
    ['src/database.ts', "const ADMIN_PASSWORD = 'Hunter2 rocks!';\n"], // aioson-secret: fixture
    ['src/database.ts', "const SIGNING_SECRET = 'KEYPASS_X8Q2ZK4M1P';\n"], // aioson-secret: fixture
    ['tests/billing.test.ts', "const STRIPE_SECRET = 'kQwZxVbNmLpRtYuIoPaSdFgH';\n"] // aioson-secret: fixture
  ];
  for (const [rel, text] of loud) assert.equal(generic(rel, text).length, 1, `${rel}: ${text.trim()}`);

  const quiet = [
    ['deploy/run.sh', 'DB_PASSWORD="$DB_PASSWORD"\nAPI_TOKEN="$api_token"\nSECRET="$1"\n'],
    ['deploy/run.cmd', 'set API_TOKEN="%API_TOKEN%"\n'],
    ['deploy/run.sh', "TOKEN=\"$(cat /run/secrets/token | tr -d '\\n')\"\n"],
    ['src/form.ts', "const rules = { password: 'Digite sua senha' };\n"],
    ['src/db.ts', "const key = flag ? 'OAUTH2_TOKEN' : 'AWS_S3_SECRET_KEY';\n"],
    ['docs/auth.md', 'Send `?token=`s and more `/api/auth` here.\n'],
    // Shapes from real projects the tightened rules must keep quiet.
    ['.aioson/context/rules-check.json', '{ "token": "clampa widthPct para [25, 75]" }\n'],
    ['tests/sandbox.test.js', "const text = 'connect using password=MySecretPass123';\n"], // aioson-secret: fixture
    ['scripts/smoke-db.mjs', 'const password = `Dbmd-${Math.random().toString(36).slice(2, 10)}a1!`;\n']
  ];
  for (const [rel, text] of quiet) assert.deepEqual(generic(rel, text), [], `${rel}: ${text.trim()}`);
});

test('random letters in a test file are not a value a person typed', () => {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let state = 42;
  let quiet = 0;
  for (let i = 0; i < 2000; i += 1) {
    let value = '';
    for (let j = 0; j < 20; j += 1) {
      state = (state * 1103515245 + 12345) % 2147483648;
      value += alphabet[(state >> 8) % alphabet.length];
    }
    if (generic('tests/api.test.ts', `const API_SECRET = '${value}';\n`).length === 0) quiet += 1;
  }
  assert.ok(quiet <= 2, `${quiet} of 2000 random values read as typed by a person`);
});

test('only a real language code makes a file name a translation file', () => {
  for (const rel of ['src/api.ts', 'src/db.ts', 'config/app.yml', 'config/secrets.dev.json', 'src/env.js']) {
    assert.equal(isLocalizationPath(rel), false, rel);
  }
  for (const rel of ['messages/pt-BR.json', 'messages/en.json', 'config/messages.en_US.yml', 'src/i18n/fr.yml', 'zh-Hans.json', 'app/strings.de.properties', 'src/locales/whatever.ts']) {
    assert.equal(isLocalizationPath(rel), true, rel);
  }
  // A bare code alone is also an ordinary name; next to other locale files it is one of them.
  assert.equal(isLocalizationPath('en.json'), false);
  assert.equal(isLocalizationPath('en.json', ['en.json', 'pt.json', 'package.json']), true);
  const value = "const API_TOKEN = 'Kq8vNm3xLp2Rt7a9';\n"; // aioson-secret: fixture
  assert.equal(generic('src/api.ts', value).length, 1);
});

test('a draft-named source file with another scratch keyword still warns', () => {
  for (const rel of ['src/draft-scratch.js', 'src/draft_tmp.ts', 'src/draft.wip.py']) {
    assert.ok(evaluatePathRules(rel).warned.some((item) => item.id === 'scratch_name'), rel);
  }
  for (const rel of ['src/features/email/draft-editor.tsx', 'src-tauri/src/draft_store.rs']) {
    assert.deepEqual(evaluatePathRules(rel).warned, [], rel);
  }
});
