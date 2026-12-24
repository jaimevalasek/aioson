'use strict';

// Whether a security review comes before an application's first publication is
// the owner's choice, and it was made by silence: of four real deployments,
// three went out with sign-in, payment or personal data and no review at all.
// These tests hold who is asked, what settles it, and both doors that ask.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { QUESTION, REVIEW_FIRST, PUBLISH_WITHOUT, readPublicationReview, sensitiveSurfaces, questionForAgent, recordCommand } = require('../src/lib/security/publication-review');
const { askSecurityReview } = require('../src/lib/store/publication-question');
const { runVerifyArtifact } = require('../src/commands/verify-artifact');
const { runDecide } = require('../src/commands/decide');
const { verifyAgentArtifact } = require('../src/artifact-kinds');
const { parseArgv } = require('../src/parser');

const silent = { log() {}, error() {}, warn() {} };
const t = (key, params = {}) => `${key} ${JSON.stringify(params)}`;

const SENSITIVE = {
  '.aioson/context/project.context.md': '---\nproject_name: agenda\n---\n',
  'package.json': JSON.stringify({ dependencies: { express: '^5', stripe: '^23' } }),
  'server/password.ts': 'export const ok = (plain, hash) => bcrypt.compare(plain, hash);\n',
  'prisma/schema.prisma': 'model Client {\n  id String @id\n  phone String\n}\n'
};

async function project(t2, files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-publication-'));
  t2.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), content, 'utf8');
  }
  return dir;
}

const review = (scope, mode = 'app_target') => JSON.stringify({ review_contract: { target_mode: mode, scope_target: scope }, findings: [] });

const record = (dir, choice) => runDecide({
  args: [dir],
  options: { question: QUESTION, options: `${REVIEW_FIRST}|${PUBLISH_WITHOUT}`, record: true, choice, why: 'internal tool, two users', by: '@deployer', json: true },
  logger: silent
});

test('the code says what an application handles, not its documents, tests or samples', async (t2) => {
  const [full, plain, elsewhere] = await Promise.all([
    project(t2, SENSITIVE),
    project(t2, { 'package.json': '{"dependencies":{"express":"^5"}}', 'src/a.ts': 'export const total = 1;\n' }),
    project(t2, {
      'package.json': '{"dependencies":{"express":"^5"}}',
      'docs/plan.md': 'login, payment, cpf',
      'tests/login.test.ts': 'bcrypt.compare(a, b);\n',
      'data/people.json': '{"email":"a@example.com"}',
      'src/note.ts': '// bcrypt one day\nexport const email = "contact";\n'
    })
  ]);
  assert.deepEqual(sensitiveSurfaces(full), ['sign_in', 'payment', 'personal_data']);
  assert.deepEqual(sensitiveSurfaces(plain), []);
  assert.deepEqual(sensitiveSurfaces(elsewhere), []);
  assert.equal(readPublicationReview(plain).ask, false);
});

test('only a review of the whole application settles it; a review of a part is named', async (t2) => {
  const [part, whole, archived, framework, broken] = await Promise.all([
    project(t2, { ...SENSITIVE, '.aioson/context/security-findings-portal.json': review('feature') }),
    project(t2, { ...SENSITIVE, '.aioson/context/security-findings-app.json': review('project') }),
    project(t2, { ...SENSITIVE, '.aioson/context/done/app/security-findings-app.json': review('project') }),
    project(t2, { ...SENSITIVE, '.aioson/context/security-findings-app.json': review('project', 'framework_target') }),
    project(t2, { ...SENSITIVE, '.aioson/context/security-findings-app.json': '{ not json' })
  ]);
  const partial = readPublicationReview(part);
  assert.equal(partial.ask, true);
  assert.match(questionForAgent(partial), /only a part was reviewed: portal/);
  assert.equal(readPublicationReview(whole).ask, false);
  assert.equal(readPublicationReview(archived).ask, false);
  assert.equal(readPublicationReview(framework).ask, true);
  assert.equal(readPublicationReview(broken).ask, true);
});

test('the owner answers once: publishing without it settles, choosing the review waits for it', async (t2) => {
  const [without, first] = await Promise.all([project(t2, SENSITIVE), project(t2, SENSITIVE)]);
  await Promise.all([record(without, PUBLISH_WITHOUT), record(first, REVIEW_FIRST)]);
  assert.equal(readPublicationReview(without).ask, false);
  const waiting = readPublicationReview(first);
  assert.equal(waiting.ask, true);
  assert.match(questionForAgent(waiting), /was not done yet/);
});

test('an application in a subfolder reads the reviews and the answer of its project', async (t2) => {
  const nested = Object.fromEntries(Object.entries(SENSITIVE).map(([rel, text]) => [rel.startsWith('.aioson') ? rel : `apps/web/${rel}`, text]));
  const [reviewed, answered] = await Promise.all([
    project(t2, { ...nested, '.aioson/context/security-findings-app.json': review('project') }),
    project(t2, nested)
  ]);
  assert.equal(readPublicationReview(path.join(reviewed, 'apps/web')).ask, false);
  const app = path.join(answered, 'apps/web');
  assert.equal(readPublicationReview(app).ask, true);
  await record(app, PUBLISH_WITHOUT);
  assert.equal(readPublicationReview(app).ask, false);
});

test('the command the question prints records an answer the question reads', async (t2) => {
  const dir = await project(t2, SENSITIVE);
  const argv = [...recordCommand('@deployer').matchAll(/"[^"]*"|--[\w-]+(?:="[^"]*"|=\S+)?|\S+/g)].map(([part]) => part.replace(/"/g, ''));
  const { command, options } = parseArgv(['node', ...argv]);
  assert.equal(command, 'decide');
  await runDecide({ args: [dir], options: { ...options, json: true }, logger: silent });
  assert.equal(readPublicationReview(dir).ask, false);
});

test('@deployer: the check asks, and its session end repeats it until it is settled', async (t2) => {
  const dir = await project(t2, SENSITIVE);
  const asked = await runVerifyArtifact({ args: [dir], options: { kind: 'publication-review', json: true, suppressExitCode: true }, logger: silent });
  assert.equal(asked.ok, false);
  assert.match(asked.issues[0], /sign-in, payment, personal data.*Ask the owner now/);
  const closing = () => verifyAgentArtifact({ targetDir: dir, agent: 'deployer', options: {} });
  assert.equal((await closing()).ok, false);
  await record(dir, PUBLISH_WITHOUT);
  assert.equal((await closing()).ok, true);
});

test('the @deployer kernel asks before the first stage and never answers for the owner', async () => {
  const kernel = await fs.readFile(path.join(__dirname, '..', 'template', '.aioson', 'agents', 'deployer.md'), 'utf8');
  assert.match(kernel, /verify:artifact \. --kind=publication-review/);
  assert.match(kernel, /never answer for them/);
});

test('system:publish stops the first publication, and only tells where nobody can answer or it is already out', async (t2) => {
  const dir = await project(t2, SENSITIVE);
  const listed = [];
  const request = globalThis.fetch;
  t2.after(() => { globalThis.fetch = request; });
  globalThis.fetch = async () => ({ ok: true, text: async () => JSON.stringify({ systems: listed }) });
  const site = { baseUrl: 'http://store.test', token: 'test' };
  const lines = [];
  const ask = (options = {}, env = {}) => askSecurityReview({ dir, site, slug: 'agenda', options, logger: { log: (line) => lines.push(line) }, t, env });

  await assert.rejects(ask(), /system\.publish_security_question.*surface_payment/);
  await ask({ 'dry-run': true });
  await ask({}, { CI: 'true' });
  listed.push({ slug: 'agenda' });
  await ask();
  globalThis.fetch = async () => { throw new Error('offline'); };
  await assert.rejects(ask(), /publish_security_question/, 'a store that cannot be asked may be the first time');
  assert.equal(lines.length, 3);
  assert.ok(lines.every((line) => line.includes('[WARN] system.publish_security_question')));

  const { '.aioson/context/project.context.md': _, ...outside } = SENSITIVE;
  const loose = await project(t2, outside);
  await askSecurityReview({ dir: loose, site, slug: 'other', options: {}, logger: { log: (line) => lines.push(line) }, t, env: {} });
  assert.equal(lines.length, 4, 'nowhere to keep an answer: it is told, never stopped');

  listed.length = 0;
  await record(dir, PUBLISH_WITHOUT);
  await ask();
  assert.equal(lines.length, 4, 'settled: nothing more is said');
});
