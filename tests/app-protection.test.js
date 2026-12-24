'use strict';

// The security baseline read from the code: `insecure-pattern` (one file) and
// `missing-protection` (the whole application), bound by security-baseline.md.
//
// Measured before it existed, over 28 delivered web applications: the plans
// named who may see what in 124 of 132 cases and browser protection headers in
// 15, and no gate read either from the code. Each check below holds both sides,
// what it must catch and the honest code it must stay silent on.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { findInsecurePatterns, protectionLines } = require('../src/lib/security/app-protection');
const { runRulesCheck, discoverGovernance } = require('../src/commands/rules-check');
const { detectEditViolations } = require('../src/lib/edit-time-enforcement');

const ROOT = path.resolve(__dirname, '..');
const RULE_REL = '.aioson/rules/security-baseline.md';
const silent = { log() {}, error() {} };

const scan = (code, rel = 'server/app.ts') => findInsecurePatterns({ files: [{ rel, lines: code.split('\n') }] });
const idsOf = (findings) => findings.map((finding) => finding.token.split(':')[0]);

async function project(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-protection-'));
  const rule = await fs.readFile(path.join(ROOT, 'template', RULE_REL), 'utf8');
  for (const [rel, content] of Object.entries({ [RULE_REL]: rule, ...files })) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), content, 'utf8');
  }
  return dir;
}

async function check(files, options = {}) {
  const dir = await project(files);
  return runRulesCheck({ args: [dir], options: { json: true, suppressExitCode: true, ...options }, logger: silent });
}
const missing = (report) => report.findings.filter((finding) => finding.checker === 'missing-protection').map((finding) => finding.token);

const EXPRESS = JSON.stringify({ dependencies: { express: '^5', react: '^19' } });
const SERVER = "import express from 'express';\nexport const app = express();\n";

// ─── patterns: [name, code that opens a hole, honest code] ───────────────────

const HOLES = [
  ['public-secret', 'HIGH', 'const key = import.meta.env.VITE_STRIPE_SECRET_KEY;', 'const on = import.meta.env.VITE_ENABLE_PASSWORD;\nconst pub = import.meta.env.VITE_STRIPE_PUBLIC_KEY;'],
  ['sql-from-request', 'HIGH', 'await db.$queryRawUnsafe(`SELECT * FROM notes WHERE id = ${req.params.id}`);', 'await db.$queryRaw`SELECT * FROM notes WHERE id = ${req.params.id}`;\nawait pool.query("SELECT 1 WHERE a = $1", ["%" + req.query.q]);\nawait db.query(`SELECT * FROM ${TABLE}`);'],
  ['credentialed-cors', 'HIGH', 'app.use(cors({ origin: true, credentials: true }));', "app.use(cors({ origin: ALLOWED, credentials: true }));\nconst row = { select: { id: true, origin: true } };"],
  ['secret-fallback', 'MED', "const secret = process.env.SESSION_SECRET ?? 'development-only-secret';", "const secret = process.env.SESSION_SECRET ?? '';\nconst port = process.env.PORT || '3000';\ncall(process.env.OPENAI_API_KEY, 'some-model');"],
  ['stored-credential', 'MED', 'localStorage.setItem(TOKEN_KEY, data.accessToken);', "localStorage.setItem('theme', value);\nlocalStorage.setItem('push-token', value);"],
  ['readable-session-cookie', 'MED', "res.cookie('session', token, { path: '/' });", "res.cookie('session', token, { httpOnly: true, path: '/' });\nres.cookie('session', token, sessionOptions());\nres.cookie('csrf_token', token, { path: '/' });"],
  ['body-into-record', 'MED', 'await db.user.update({ where: { id }, data: { ...req.body } });', 'await db.user.update({ where: { id }, data: { name: input.name } });\nawait clients.create(req.body);'],
  ['record-by-client-id', 'MED', 'await db.note.delete({ where: { id: Number(req.params.id) } });', 'await db.note.delete({ where: { id: req.params.id, companyId: auth.companyId } });'],
  ['cached-api', 'MED', "registerRoute(({ url }) => url.pathname.startsWith('/api'), new NetworkFirst());", "registerRoute(new NavigationRoute(handler, { denylist: [/^\\/api\\//] }));\nregisterRoute(({ url }) => url.pathname.startsWith('/api'), new NetworkOnly());"]
];

for (const [id, severity, hole, honest] of HOLES) {
  test(`${id}: the hole is ${severity} and names its control; honest code is silent`, () => {
    const found = scan(hole);
    assert.deepEqual(idsOf(found), [id]);
    assert.equal(found[0].severity, severity);
    assert.match(found[0].control, /^SEC-SBD-\d{2}$/);
    assert.equal(found[0].line, 1);
    assert.deepEqual(idsOf(scan(honest)), []);
  });
}

test('the same holes in PHP and Python are read', () => {
  assert.deepEqual(idsOf(scan('$rows = DB::select("select * from notes where id = $request->id");', 'app/Http/NoteController.php')), ['sql-from-request']);
  assert.deepEqual(idsOf(scan('$user->update($request->all());', 'app/Http/UserController.php')), ['body-into-record']);
  assert.deepEqual(idsOf(scan("'allowed_origins' => ['*'],\n'supports_credentials' => true,", 'config/cors.php')), ['credentialed-cors']);
  assert.deepEqual(idsOf(scan("SECRET = os.getenv('JWT_SECRET', 'change-this')", 'app/settings.py')), ['secret-fallback']);
});

test('a fallback the start refuses is guarded, and the report never repeats the value', () => {
  const guarded = "const s = z.object({ SESSION_SECRET: z.string().default('dev-only-value') });\nif (env.SESSION_SECRET === 'dev-only-value') throw new Error('set it');";
  assert.deepEqual(scan(guarded), []);
  const required = "const s = z.object({ ADMIN_PASSWORD: z.string().default('dev-only-value') });\nif (!values.ADMIN_PASSWORD) throw new Error('ADMIN_PASSWORD is required');";
  assert.deepEqual(scan(required), []);
  const [finding] = scan("const pass = process.env.ADMIN_PASSWORD || 'Sup3rSecretValue';");
  assert.equal(JSON.stringify(finding).includes('Sup3rSecretValue'), false);
  assert.match(finding.snippet, /ADMIN_PASSWORD/);
});

test('a huge malformed file never holds the session', () => {
  const units = ["db.query('a' ", 'db.query(`select ', "res.cookie('session', { ", 'cors({ origin: true, ', 'urlPattern: api { ', 'registerRoute( api ', '/* a\n', "env('A_SECRET', ", 'execute(f"a ', 'localStorage.setItem( '];
  const startedAt = process.cpuUsage().user;
  for (const unit of units) scan(unit.repeat(Math.ceil(200_000 / unit.length)));
  const seconds = (process.cpuUsage().user - startedAt) / 1e6;
  // Unbounded, one of these inputs alone took over 30 s.
  assert.ok(seconds < 20, `${seconds.toFixed(1)} s of processor time for ${units.length} files`);
});

test('comments, tests and code nobody serves are not the application', () => {
  const hole = 'app.use(cors({ origin: true, credentials: true }));';
  assert.deepEqual(scan(`// ${hole}\n/* ${hole} */`), []);
  for (const rel of ['tests/api/cors.test.ts', 'scripts/seed.ts', 'dev-server.ts', '.local/app/server.js', 'src/a.spec.ts']) {
    assert.deepEqual(scan(hole, rel), [], rel);
  }
});

test('Hono passes the context before the cookie name', () => {
  assert.deepEqual(idsOf(scan("setCookie(c, 'session', token, { path: '/' });")), ['readable-session-cookie']);
  assert.deepEqual(scan("setCookie(c, 'session', token, { httpOnly: true });"), []);
});

// ─── the application ─────────────────────────────────────────────────────────

test('missing-protection: a served app without browser headers is told once, at its server entry', async () => {
  const report = await check({ 'package.json': EXPRESS, 'server/app.ts': SERVER, 'src/main.tsx': 'export const x = 1;\n' });
  assert.deepEqual(missing(report), ['browser-headers']);
  const [finding] = report.findings;
  assert.equal(finding.file, 'server/app.ts');
  assert.equal(finding.line, 2);
  assert.equal(finding.severity, 'MED');
  assert.equal(report.ok, true, 'a proxy may send them: it is said, never blocked');
});

test('missing-protection: headers in the code, in the proxy file, or a stack that sends them are enough', async () => {
  const app = { 'package.json': EXPRESS, 'server/app.ts': SERVER };
  const [inCode, inProxy, commented, noServer, inTest] = await Promise.all([
    check({ ...app, 'server/headers.ts': "export const policy = \"frame-ancestors 'none'\";\n" }),
    check({ ...app, 'deploy/nginx.conf': 'add_header X-Frame-Options DENY;\n' }),
    check({ ...app, 'server/note.ts': '// add helmet one day\nexport const a = 1;\n' }),
    check({ 'package.json': JSON.stringify({ dependencies: { react: '^19' } }), 'src/main.tsx': 'export const x = 1;\n' }),
    check({ ...app, 'tests/headers.test.ts': "expect(headers).toContain('x-frame-options');\n" })
  ]);
  assert.deepEqual(missing(inCode), []);
  assert.deepEqual(missing(inProxy), []);
  assert.deepEqual(missing(commented), ['browser-headers']);
  assert.deepEqual(missing(noServer), []);
  assert.deepEqual(missing(inTest), ['browser-headers']);
});

test('missing-protection: sign-in without a limit and a webhook without a sender proof', async () => {
  const base = { 'package.json': JSON.stringify({ dependencies: { fastify: '^5' } }), 'server/app.ts': SERVER };
  const signIn = "app.post('/auth/login', async (req) => bcrypt.compare(req.body.password, user.hash));\n";
  const hook = "app.post('/webhooks/payment', async (req) => markPaid(req.body.id));\n";
  const [open, limited, signed] = await Promise.all([
    check({ ...base, 'server/auth.ts': signIn, 'server/pay.ts': hook }),
    check({ ...base, 'server/auth.ts': `${signIn}export const rateLimit = 5;\n` }),
    check({ ...base, 'server/pay.ts': `${hook}stripe.webhooks.constructEvent(raw, header, key);\n` })
  ]);
  assert.deepEqual(missing(open).sort(), ['sign-in-limit', 'webhook-sender']);
  assert.deepEqual(missing(limited), []);
  assert.deepEqual(missing(signed), []);
});

test('missing-protection: a change that touches no shipped code is not asked about the application', async () => {
  const files = { 'package.json': EXPRESS, 'server/app.ts': SERVER, 'tests/a.test.ts': 'export const t = 1;\n' };
  assert.deepEqual(missing(await check(files, { paths: 'tests/a.test.ts' })), []);
  assert.deepEqual(missing(await check(files, { paths: 'server/app.ts' })), ['browser-headers']);
});

// ─── the wiring: a rule that binds, a gate that refuses, a line that is read ─

test('the shipped rule binds both checkers and every control a finding names exists in it', async () => {
  const dir = await project({});
  const rule = (await discoverGovernance(dir)).find((doc) => doc.name === 'security-baseline');
  assert.deepEqual(rule.enforcements, ['insecure-pattern', 'missing-protection']);
  assert.equal(rule.authority, 'binding');
  const text = await fs.readFile(path.join(dir, RULE_REL), 'utf8');
  const source = await fs.readFile(path.join(ROOT, 'src/lib/security/app-protection.js'), 'utf8');
  for (const control of new Set(source.match(/SEC-SBD-\d{2}/g))) assert.ok(text.includes(`### ${control} `), `${control} has no section in the rule`);
});

test('a proven hole refuses the stage; accepted debt and a deleted rule do not', async () => {
  const dir = await project({ 'server/app.ts': 'app.use(cors({ origin: true, credentials: true }));\n' });
  const run = (options = {}) => runRulesCheck({ args: [dir], options: { json: true, suppressExitCode: true, ...options }, logger: silent });
  assert.equal((await run()).ok, false);
  await run({ baseline: true });
  assert.equal((await run()).ok, true);
  await fs.rm(path.join(dir, RULE_REL));
  assert.equal((await run()).rules_enforced.length, 0);
});

test('the human report says FAIL only for what refuses the stage', async () => {
  const say = async (code) => {
    const lines = [];
    const dir = await project({ 'package.json': EXPRESS, 'server/app.ts': code });
    await runRulesCheck({ args: [dir], options: { suppressExitCode: true }, logger: { log: (line) => lines.push(line), error() {} } });
    return lines.join('\n');
  };
  const signal = await say(SERVER);
  assert.match(signal, /WARN \[rules\] security-baseline/);
  assert.doesNotMatch(signal, /FAIL/);
  assert.match(await say(`${SERVER}app.use(cors({ origin: true, credentials: true }));\n`), /FAIL \[rules\] security-baseline/);
});

test('the hole is said at the moment it is written, a signal only at the end', async () => {
  const dir = await project({});
  const edit = (content) => detectEditViolations(dir, { agent: 'dev', rel: 'server/app.ts', kind: 'code', toolName: 'Write', toolInput: { content } });
  const [block] = await edit('app.use(cors({ origin: true, credentials: true }));\n');
  assert.equal(block.checker, 'insecure-pattern');
  assert.match(block.findings[0].message, /SEC-SBD-09/);
  assert.deepEqual(await edit("res.cookie('session', token);\n"), []);
});

test('protectionLines names what the baseline asks, with its place, and counts the rest', () => {
  const finding = (n) => ({ control: 'SEC-SBD-05', message: `SEC-SBD-05: point ${n}`, file: 'a.ts', line: n });
  assert.deepEqual(protectionLines({ findings: [{ message: 'naming', file: 'b.ts', line: 1 }, finding(3)] }), ['SEC-SBD-05: point 3 (a.ts:3)']);
  const many = protectionLines({ findings: [1, 2, 3, 4, 5, 6].map(finding) });
  assert.equal(many.length, 5);
  assert.match(many[4], /^\+2 more/);
  assert.deepEqual(protectionLines(null), []);
});
