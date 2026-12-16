'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { prepareReview, checkReview, reviewStatus } = require('../src/review-intelligence/engine');
const { completedLensChecks } = require('./helpers/feature-evidence');
const Ajv = require('ajv/dist/2020');
const schema = require('../template/.aioson/schemas/review-intelligence.schema.json');

const route = { enabled: true, author_model: 'writer-v1', tool: 'claude', model: 'critic-v2' };
const prd = '.aioson/context/prd-export.md';
const briefing = '.aioson/briefings/export/briefings.md';
const concern = { lens: 'verifiability', anchor: 'AC-010', concern: 'O arquivo pode omitir as páginas seguintes.' };
const answer = (concerns) => ({ status: 'completed', stdout: JSON.stringify({ concerns }) });
async function write(root, file, text) {
  const target = path.join(root, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, text);
}
const configure = (root, settings = route) => write(root, 'aioson-models.json', JSON.stringify({ cross_review: settings }));

async function fixture(t) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cross-'));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true, maxRetries: 5 }));
  await write(rootDir, prd, '## Exportar\nAC-010 Arquivo abre.\npassword="segredo confidencial"\n<!-- hidden -->');
  await write(rootDir, briefing, '## Exportar\nConferir todos os pedidos. Sem telas novas.');
  await write(rootDir, '.aioson/context/features/export/dossier.md', 'private-dossier');
  return { rootDir, featureSlug: 'export', agent: 'sheldon' };
}

test('cross-review is opt-in, requires different declared models and never dispatches arbitrary files or other roles', async (t) => {
  const input = await fixture(t);
  let calls = 0;
  input.crossReviewer = async () => { calls++; return answer([]); };
  assert.equal((await prepareReview(input)).cross_review.reason, 'unconfigured');
  for (const [override, reason] of [
    [{ enabled: false }, 'disabled'], [{ enabled: 'true' }, 'disabled'],
    [{ model: 'vendor/WRITER-v1' }, 'same_model'], [{ author_model: undefined }, 'invalid_route'],
    [{ model: 'configured-default' }, 'invalid_route'], [{ tool: 'opencode' }, 'invalid_route'],
    [{ model: 'vendor/Configured-Default' }, 'invalid_route'],
    [{ model: '--unsafe' }, 'invalid_route'], [{ tool: '../codex' }, 'invalid_route']
  ]) {
    await configure(input.rootDir, { ...route, ...override });
    assert.equal((await prepareReview(input)).cross_review.reason, reason);
  }
  await configure(input.rootDir);
  const original = process.env.AIOSON_CROSS_REVIEW;
  try {
    process.env.AIOSON_CROSS_REVIEW = 'false';
    assert.equal((await prepareReview(input)).cross_review.reason, 'disabled');
  } finally {
    if (original === undefined) delete process.env.AIOSON_CROSS_REVIEW;
    else process.env.AIOSON_CROSS_REVIEW = original;
  }
  for (const agent of ['product', 'briefing', 'planner', 'qa']) {
    assert.equal((await prepareReview({ ...input, agent, artifactPath: prd })).cross_review, undefined);
  }
  assert.equal((await prepareReview({ ...input, artifactPath: briefing })).cross_review.reason, 'noncanonical_artifact');
  assert.equal(calls, 0);
});

test('one blind challenge per packet and route, with no authority to promote or modify the PRD', async (t) => {
  const input = await fixture(t);
  const root = input.rootDir;
  await configure(root);
  const before = await fs.readFile(path.join(root, prd), 'utf8');
  let calls = 0;
  input.crossReviewer = async (settings, prompt) => {
    calls++;
    assert.equal(settings.tool, 'claude');
    assert.match(prompt, /Conferir todos os pedidos/);
    assert.doesNotMatch(prompt, /segredo|private-dossier|hidden|lens_checks/);
    await new Promise((resolve) => setTimeout(resolve, 40));
    return answer([concern]);
  };
  const pair = await Promise.all([prepareReview(input), prepareReview(input)]);
  assert.equal(calls, 1);
  const prepared = pair[0];
  assert.deepEqual(pair.map((item) => item.cross_review.reused).sort(), [false, true]);
  assert.deepEqual(prepared.cross_review.concerns, [concern]);
  assert.equal(prepared.packet.max_passes, 2);
  assert.equal((await reviewStatus(input)).agents[0].review_status, 'prepared');
  const report = {
    ...prepared.report_template, review_status: 'pass', findings: [],
    lens_checks: completedLensChecks(prepared, 'AC-010', concern.concern)
  };
  report.lens_checks.verifiability.conclusion = 'AC-010 exige abertura do arquivo. A conferência exige observar a quantidade de linhas.';
  const check = () => checkReview({ ...input, reportPath: prepared.draft_path });
  await write(root, prepared.draft_path, JSON.stringify({ ...report, review_context: { cross_review: {} } }));
  await assert.rejects(check(), { reason: 'invalid_report' });
  await write(root, prepared.draft_path, JSON.stringify(report));
  const checked = await check();
  const summary = { tool: 'claude', model: route.model, author_model: route.author_model, concerns: 1, truncated: false, uncited_lenses: [] };
  assert.deepEqual(checked.review_context.cross_review, summary);
  const validate = new Ajv({ strict: false, validateFormats: false }).compile(schema);
  assert.ok(validate(checked.report), JSON.stringify(validate.errors));
  assert.deepEqual((await reviewStatus(input)).agents[0].review_context.cross_review, summary);
  assert.equal((await prepareReview(input)).terminal, true);
  assert.equal(calls, 1);
  assert.equal(await fs.readFile(path.join(root, prd), 'utf8'), before);
  await fs.appendFile(path.join(root, briefing), '\nMudar o período.');
  assert.equal((await prepareReview(input)).cross_review.reused, false);
  await configure(root, { ...route, model: 'critic-v3' });
  assert.equal((await prepareReview(input)).cross_review.reused, false);
  assert.equal(calls, 3);
});

test('a missing citation stays visible on the existing report even after clearing the cache', async (t) => {
  const input = await fixture(t);
  await configure(input.rootDir);
  const prepared = await prepareReview({ ...input, crossReviewer: async () => answer([concern]) });
  const report = {
    ...prepared.report_template, review_status: 'pass', findings: [],
    lens_checks: completedLensChecks(prepared, 'Exportar')
  };
  await write(input.rootDir, prepared.draft_path, JSON.stringify(report));
  const checked = await checkReview({ ...input, reportPath: prepared.draft_path });
  assert.equal(checked.exitCode, 0);
  assert.deepEqual(checked.lens_warnings[0], { reason: 'cross_review_anchor_not_cited', lenses: ['verifiability'] });
  await fs.rm(path.join(input.rootDir, '.aioson/cache'), { recursive: true });
  const terminal = await prepareReview({ ...input, crossReviewer: () => assert.fail('terminal PASS ran again') });
  assert.equal(terminal.terminal, true);
  assert.deepEqual(terminal.lens_warnings, checked.lens_warnings);
  assert.deepEqual((await reviewStatus(input)).agents[0].lens_warnings, checked.lens_warnings);
});

test('Refiner sees only the briefing and a bounded excerpt, and detects edits during consultation', async (t) => {
  const input = { ...await fixture(t), agent: 'refiner' };
  await configure(input.rootDir);
  await fs.appendFile(path.join(input.rootDir, briefing), 'a'.repeat(30000));
  input.crossReviewer = async (_, prompt) => {
    assert.match(prompt, /central premise/);
    assert.doesNotMatch(prompt, /AC-010/);
    assert.ok(Buffer.byteLength(prompt) < 65536);
    return answer([]);
  };
  const result = await prepareReview(input);
  assert.equal(result.cross_review.truncated, true);
  assert.deepEqual(result.cross_review.concerns, []);
  await write(input.rootDir, briefing, 'Antes');
  input.crossReviewer = async () => { await write(input.rootDir, briefing, 'Depois'); return answer([]); };
  await assert.rejects(prepareReview(input), { reason: 'stale_packet' });
});

test('unavailable, unsafe and unanchored responses remain advisory, never cached as clean', async (t) => {
  const input = await fixture(t);
  await configure(input.rootDir);
  for (const output of [
    { status: 'timeout' }, { status: 'failed', stderr: 'private' },
    { status: 'completed', stdout: 'not JSON' }, answer([{ ...concern, anchor: 'AC-01' }]),
    answer([{ ...concern, anchor: 'REDACTED_SECRET' }]), answer([{ ...concern, concern: 'escape\x1b' }]),
    answer([{ ...concern, lens: 'made-up' }]), answer([{ ...concern, concern: 'password=private' }]),
    answer([{ ...concern, concern: 'hidden\u202e' }]), answer(Array(4).fill(concern)),
    answer([{ ...concern, approved: true }])
  ]) {
    const result = await prepareReview({ ...input, crossReviewer: async () => output });
    assert.equal(result.cross_review.status, 'skipped');
    assert.equal(result.terminal, false);
    assert.equal(result.exitCode, 0);
    assert.doesNotMatch(JSON.stringify(result.cross_review), /private/);
  }
  assert.equal((await prepareReview({ ...input, crossReviewer: async () => answer([]) })).cross_review.reused, false);
});

for (const tool of ['codex', 'claude']) {
  test('real CLI dispatch to a local ' + tool + ' stub uses a fresh directory, restricted argv and stdin', async (t) => {
    const input = await fixture(t);
    const root = input.rootDir;
    await configure(root, { ...route, tool });
    const bin = path.join(root, 'bin');
    const stub = path.join(bin, tool + (process.platform === 'win32' ? '.js' : ''));
    const trace = path.join(root, 'trace.json');
    await write(root, path.relative(root, stub), '#!' + process.execPath + '\n' + [
      "const fs = require('fs')",
      "const prompt = fs.readFileSync(0, 'utf8')",
      'fs.writeFileSync(' + JSON.stringify(trace) + ', JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), prompt, secret: process.env.PRIVATE_TEST_KEY }))',
      'console.log(' + JSON.stringify(answer([concern]).stdout) + ')'
    ].join('\n'));
    await fs.chmod(stub, 0o755);
    if (process.platform === 'win32') await write(root, 'bin/' + tool + '.cmd', '@node "%~dp0\\' + tool + '.js" %*');
    const env = { ...process.env, PATH: bin, PRIVATE_TEST_KEY: 'private' };
    const stdout = execFileSync(process.execPath, [path.resolve(__dirname, '../bin/aioson.js'), 'review:prepare', root,
      '--feature=export', '--agent=sheldon', '--json'], { env, encoding: 'utf8', windowsHide: true });
    assert.deepEqual(JSON.parse(stdout).cross_review.concerns, [concern]);
    const record = JSON.parse(await fs.readFile(trace, 'utf8'));
    assert.equal(record.secret, undefined);
    assert.ok(record.args.includes(route.model));
    assert.ok(record.args.includes(tool === 'claude' ? 'plan' : 'read-only'));
    assert.ok(record.args.includes(tool === 'claude' ? '--strict-mcp-config' : '--ephemeral'));
    assert.match(record.prompt, /AC-010/);
    assert.doesNotMatch(record.prompt, /segredo/);
    assert.notEqual(record.cwd, root);
    await assert.rejects(fs.stat(record.cwd), { code: 'ENOENT' });
  });
}

test('a fenced or prefaced JSON reply is accepted; failures name a fixed cause without echoing output', async (t) => {
  const input = await fixture(t);
  await configure(input.rootDir);
  const reply = JSON.stringify({ concerns: [concern] });
  for (const stdout of ['```json\n' + reply + '\n```\n', 'Here is the review:\n' + reply + '\nDone.']) {
    await fs.rm(path.join(input.rootDir, '.aioson/cache'), { recursive: true, force: true });
    const result = await prepareReview({ ...input, crossReviewer: async () => ({ status: 'completed', stdout }) });
    assert.deepEqual(result.cross_review.concerns, [concern]);
  }
  await fs.rm(path.join(input.rootDir, '.aioson/cache'), { recursive: true, force: true });
  for (const [output, reason, cause] of [
    [{ status: 'failed', stderr: 'Not logged in · Please run /login (private detail)' }, 'unavailable', 'not_authenticated'],
    [{ status: 'failed', stderr: 'Error: Unknown feature flag: goals (private detail)' }, 'unavailable', 'unsupported_option'],
    [{ status: 'spawn_error', error: 'ENOENT: Executable not found: codex' }, 'unavailable', 'not_installed'],
    [{ status: 'completed', stdout: 'no object here' }, 'invalid_response', 'not_json'],
    [{ status: 'completed', stdout: '{"concerns":[{"lens":"made-up","anchor":"AC-010","concern":"x"}]}' }, 'invalid_response', 'invalid_concerns']
  ]) {
    const result = await prepareReview({ ...input, crossReviewer: async () => output });
    assert.deepEqual(result.cross_review, { status: 'skipped', reason, cause });
  }
});

test('a corrupt cache entry is discarded and asked again instead of disabling the review', async (t) => {
  const input = await fixture(t);
  await configure(input.rootDir);
  let calls = 0;
  input.crossReviewer = async () => { calls++; return answer([concern]); };
  await prepareReview(input);
  const cacheDir = path.join(input.rootDir, '.aioson/cache/review-intelligence');
  const [entry] = (await fs.readdir(cacheDir)).filter((name) => name.endsWith('.json'));
  await fs.writeFile(path.join(cacheDir, entry), '{ broken');
  const again = await prepareReview(input);
  assert.equal(again.cross_review.status, 'reviewed');
  assert.equal(again.cross_review.reused, false);
  assert.equal(calls, 2);
  assert.equal((await prepareReview(input)).cross_review.reused, true);
});

test('excerpt budgets are bytes, so a long document in a 3-byte script is still reviewed', async (t) => {
  const input = await fixture(t);
  await configure(input.rootDir);
  await fs.appendFile(path.join(input.rootDir, prd), '\n' + '導出'.repeat(30000));
  let size = 0;
  const result = await prepareReview({ ...input, crossReviewer: async (_, prompt) => { size = Buffer.byteLength(prompt); return answer([]); } });
  assert.equal(result.cross_review.status, 'reviewed');
  assert.equal(result.cross_review.truncated, true);
  assert.ok(size > 0 && size < 65536);
});

test('the reviewer keeps what a CLI needs to sign in and loses project secrets', () => {
  const { reviewerEnv, CODEX_LOCKDOWN } = require('../src/review-intelligence/cross-review');
  const env = reviewerEnv({
    PATH: '/bin', ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o', CODEX_API_KEY: 'c', AWS_PROFILE: 'p',
    CLAUDE_CODE_USE_BEDROCK: '1', HTTPS_PROXY: 'http://proxy', DATABASE_URL: 'postgres://secret',
    STRIPE_SECRET_KEY: 's', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'parent', CODEX_THREAD_ID: 'parent'
  });
  assert.deepEqual(Object.keys(env).sort(), [
    'ANTHROPIC_API_KEY', 'AWS_PROFILE', 'CLAUDE_CODE_USE_BEDROCK', 'CODEX_API_KEY', 'HTTPS_PROXY', 'OPENAI_API_KEY', 'PATH'
  ]);
  for (const feature of ['shell_tool', 'view_image', 'multi_agent', 'goals']) {
    assert.ok(CODEX_LOCKDOWN.includes(feature), feature);
  }
  assert.ok(CODEX_LOCKDOWN.includes('web_search=disabled'));
});

test('a document whose name differs only in case is reviewed where the file system ignores case', { skip: process.platform !== 'win32' }, async (t) => {
  const input = await fixture(t);
  await configure(input.rootDir);
  const text = await fs.readFile(path.join(input.rootDir, prd), 'utf8');
  await fs.rm(path.join(input.rootDir, prd));
  await write(input.rootDir, '.aioson/context/PRD-export.md', text);
  const result = await prepareReview({ ...input, crossReviewer: async () => answer([concern]) });
  assert.equal(result.cross_review.status, 'reviewed');
});
