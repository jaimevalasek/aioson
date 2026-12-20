'use strict';

/**
 * `aioson play:db` is how the AI of a session of the AIOSON Play asks for the project's database
 * (AC-play-database-integration-01, 03, 04, 11 of the Play). These tests hold the contract with
 * the Play: the two routes, the access that only goes to this computer, the Play's own words
 * printed as they came, a failed request failing the process, and a clear way out when there is
 * no Play to ask.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { runPlayDb } = require('../src/commands/play-db');
const { databaseBridge, askPlay } = require('../src/lib/play-bridge');
const { buildSessionDigest, DIGEST_BUDGET_BYTES } = require('../src/lib/session-digest');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'aioson.js');
const ACCESS = 'a'.repeat(64);
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

/** A Play that answers `reply(request)` and keeps what it was asked. */
async function withPlay(reply, work) {
  const asked = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      asked.push({ method: request.method, url: request.url, authorization: request.headers.authorization, body });
      const { status = 200, text } = reply(request);
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(text);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const env = {
    AIOSON_PLAY: '1',
    AIOSON_PLAY_DB_URL: `http://127.0.0.1:${server.address().port}/api/project-database`,
    AIOSON_PLAY_DB_ACCESS: ACCESS
  };
  try { await work(env, asked); } finally { server.close(); }
}

const json = (value, status) => () => ({ status, text: JSON.stringify(value) });

function quiet() {
  const lines = { log: [], error: [] };
  return { lines, logger: { log: (line) => lines.log.push(line), error: (line) => lines.error.push(line) } };
}

function cli(args, extra) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith('AIOSON_PLAY')) delete env[name];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...env, ...extra } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('status reads from the Play and prints its words as they came', async () => {
  const answer = { ok: true, engines: [], message: '# Bancos de dados do AIOSON Play\n- MySQL 8.4: ligado' };
  await withPlay(json(answer), async (env, asked) => {
    const { lines, logger } = quiet();
    assert.deepEqual(await runPlayDb({ args: ['status'], env, logger }), answer);
    assert.deepEqual(lines, { log: [answer.message], error: [] });
    assert.deepEqual(asked, [{ method: 'GET', url: '/api/project-database/status', authorization: `Bearer ${ACCESS}`, body: '' }]);
    // Without an action, and with the project folder most commands take first.
    for (const args of [[], ['.']]) assert.equal((await runPlayDb({ args, env, logger })).ok, true);
    assert.deepEqual(asked.map((request) => request.method), ['GET', 'GET', 'GET']);
  });
});

test('AC-play-database-integration-05 create asks for one engine, by any of its usual names', async () => {
  await withPlay(json({ ok: true, created: true, message: 'Banco criado.' }), async (env, asked) => {
    const { logger } = quiet();
    for (const engine of ['mysql', 'MariaDB', 'postgres', 'postgresql']) {
      const result = await runPlayDb({ args: ['.', 'create'], options: { engine }, env, logger });
      assert.equal(result.created, true);
    }
    assert.deepEqual(asked.map((request) => request.body), ['mysql', 'mariadb', 'postgresql', 'postgresql'].map((engine) => JSON.stringify({ engine })));
    assert.ok(asked.every((request) => request.method === 'POST' && request.url === '/api/project-database/create'));
  });
});

test('nothing reaches the Play without a known engine or with an action it does not have', async () => {
  await withPlay(json({ ok: true, message: 'x' }), async (env, asked) => {
    const { logger } = quiet();
    for (const engine of [undefined, true, 'sqlite', '']) {
      assert.equal((await runPlayDb({ args: ['create'], options: { engine }, env, logger })).error, 'invalid_engine');
    }
    assert.equal((await runPlayDb({ args: ['remove'], options: { engine: 'mysql' }, env, logger })).error, 'unknown_action');
    assert.deepEqual(asked, []);
  });
});

test('AC-play-database-integration-09 a refusal of the Play keeps its cause, goes to stderr and fails the process', async () => {
  const refusal = { ok: false, error: 'engine_off', message: 'O MySQL do Play está desligado. Nada foi criado.' };
  await withPlay(json(refusal, 409), async (env) => {
    const plain = await cli(['play:db', 'create', '--engine=mysql'], env);
    assert.equal(plain.code, 1);
    assert.equal(plain.stderr.trim(), refusal.message);
    assert.ok(!`${plain.stdout}${plain.stderr}`.includes(ACCESS), 'the access is never printed');
    const asJson = await cli(['play:db', 'create', '--engine=mysql', '--json'], env);
    assert.equal(asJson.code, 1);
    assert.deepEqual(JSON.parse(asJson.stdout), refusal);
  });
});

test('outside the Play, or in one that cannot do it, the answer says what to do next', async () => {
  const { logger } = quiet();
  const ask = (env) => runPlayDb({ args: ['create'], options: { engine: 'mysql' }, env, logger });
  assert.equal((await ask({})).error, 'outside_play');
  assert.equal((await ask({ AIOSON_PLAY: '0' })).error, 'outside_play');
  const old = await ask({ AIOSON_PLAY: '1', AIOSON_PLAY_VERSION: '0.1.107' });
  assert.equal(old.error, 'play_without_bridge');
  assert.match(old.message, /"Banco".*tab/);
  // Nothing is listening there: the Play closed, or the tool blocks the network.
  const gone = await ask({ AIOSON_PLAY: '1', AIOSON_PLAY_DB_URL: 'http://127.0.0.1:9/api/project-database', AIOSON_PLAY_DB_ACCESS: ACCESS });
  assert.equal(gone.error, 'play_unreachable');
  assert.match(gone.message, /Do not look for another database/);
});

test('the access never goes to another computer', () => {
  const bridge = (url) => databaseBridge({ AIOSON_PLAY: '1', AIOSON_PLAY_DB_URL: url, AIOSON_PLAY_DB_ACCESS: ACCESS });
  for (const url of ['http://example.com/api/project-database', 'https://127.0.0.1.example.com/x', 'file:///c:/x', 'not a url', undefined]) {
    assert.deepEqual(bridge(url), { reason: 'play_without_bridge' }, String(url));
  }
  assert.deepEqual(bridge('http://127.0.0.1:5180/api/project-database/'), { url: 'http://127.0.0.1:5180/api/project-database', access: ACCESS });
});

test('an answer this version cannot read is told apart from a Play that takes too long', async () => {
  for (const text of ['<html>', '[]', '{"message":"no verdict"}']) {
    await withPlay(() => ({ text }), async (env) => {
      const { logger } = quiet();
      const result = await runPlayDb({ args: ['status'], env, logger });
      assert.equal(result.error, 'play_answer_unreadable', text);
      assert.equal(result.ok, false);
    });
  }
  const silent = http.createServer(() => {});
  await new Promise((resolve) => silent.listen(0, '127.0.0.1', resolve));
  try {
    const bridge = { url: `http://127.0.0.1:${silent.address().port}`, access: ACCESS };
    assert.deepEqual(await askPlay(bridge, 'status', { limitMs: 100 }), { ok: false, error: 'play_timeout' });
  } finally {
    silent.closeAllConnections();
    silent.close();
  }
});

test('AC-play-database-integration-01 the session digest names the databases of the Play, inside its budget, and only there', async () => {
  const digest = (env) => buildSessionDigest(ROOT, { task: 'app with MySQL', env: { AIOSON_OPERATOR_MEMORY: 'false', AIOSON_PROJECT_REGISTRY: 'false', ...env } });
  const inside = await digest({ AIOSON_PLAY: '1', AIOSON_PLAY_DATABASES: 'C:/play/databases/p1.md' });
  assert.match(inside.play.databases, /aioson play:db create --engine=mysql\|mariadb\|postgresql/);
  assert.match(inside.play.databases, /never search this computer.*XAMPP/);
  assert.ok(Buffer.byteLength(JSON.stringify(inside)) <= DIGEST_BUDGET_BYTES);
  for (const env of [{}, { AIOSON_PLAY: '1' }, { AIOSON_PLAY: '0', AIOSON_PLAY_DATABASES: 'x' }]) {
    assert.equal((await digest(env)).play, undefined);
  }
});

test('AC-play-database-integration-04 the Play docs and @dev send every app of the Play to its own databases', () => {
  const data = read('template/.aioson/docs/play/llm-data-and-bindings.md');
  assert.doesNotMatch(data, /Play does not provide/i);
  assert.match(data, /aioson play:db create --engine=mysql/);
  assert.match(data, /Never send a person, or yourself, to XAMPP, Laragon/);
  assert.match(read('template/.aioson/docs/play/README.md'), /Inside the Play, use the Play's databases/);
  assert.match(read('template/.aioson/agents/dev.md'), /Inside the AIOSON Play .*`aioson play:db`.*never search the machine/);
});
