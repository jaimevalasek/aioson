'use strict';

/**
 * `aioson play:db` is how the AI of a session of the AIOSON Play asks for the project's database
 * (AC-play-database-integration-01, 03, 04, 11 of the Play) and manages it by itself
 * (project-database-autonomy). These tests hold the contract with the Play: its routes, the access that only goes to this computer, the Play's own words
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
const { createTranslator } = require('../src/i18n');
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

test('AC-project-database-autonomy-19 every action has one route and says only an engine, a target, a copy or a short name', async () => {
  const requests = [
    [['switch', '--engine=postgres'], 'POST', 'switch', { engine: 'postgresql' }],
    [['remove', '--engine=mysql'], 'POST', 'remove', { engine: 'mysql' }],
    [['reset', '--target=dev'], 'POST', 'reset', { target: 'dev' }],
    [['backup'], 'POST', 'backup', {}],
    [['backups'], 'GET', 'backups', null],
    [['restore', '--id=mysql-20261224-120000'], 'POST', 'restore', { id: 'mysql-20261224-120000' }],
    [['temp', '--name=one'], 'POST', 'temp', { name: 'one' }],
    [['temp', '--name=1', '--remove'], 'POST', 'temp', { name: '1', remove: true }]
  ];
  await withPlay(json({ ok: true, message: 'done' }), async (env, asked) => {
    // As a person types it, so the options go through the parser of the CLI.
    const runs = await Promise.all(requests.map(([args]) => cli(['play:db', ...args, '--json'], env)));
    for (const run of runs) assert.equal(run.code, 0, run.stderr);
    for (const [, method, route, body] of requests) {
      const sent = asked.find((request) => request.url.endsWith(`/${route}`) && request.body === (body ? JSON.stringify(body) : ''));
      assert.ok(sent, `${method} ${route} ${JSON.stringify(body)}`);
      assert.equal(sent.method, method);
      assert.equal(sent.authorization, `Bearer ${ACCESS}`);
    }
    assert.equal(asked.length, requests.length);
  });
});

test('AC-project-database-autonomy-41 a Play that does not have the command yet says who has to be updated, and nothing else is tried', async () => {
  // What the Play 0.1.108 answers to a route it does not know.
  const old = (request) => request.url.endsWith('/status')
    ? { text: JSON.stringify({ ok: true, message: '# Bancos' }) }
    : { status: 404, text: '{"error":"not_found"}' };
  await withPlay(old, async (env, asked) => {
    const { logger } = quiet();
    for (const [action, options] of [['switch', { engine: 'mysql' }], ['reset', { target: 'dev' }], ['backups', {}], ['temp', { name: 'one' }]]) {
      const result = await runPlayDb({ args: [action], options, env, logger });
      assert.equal(result.error, 'play_outdated', action);
      assert.match(result.message, /update the Play/);
    }
    assert.equal(asked.length, 4);
    assert.equal((await runPlayDb({ args: ['status'], env, logger })).ok, true);
  });
  // A copy that does not exist is an answer, not an old Play.
  const answer = { ok: false, error: 'copy_not_found', message: 'Este projeto não tem uma cópia com esse código.' };
  await withPlay(json(answer, 404), async (env) => {
    const { logger } = quiet();
    assert.deepEqual(await runPlayDb({ args: ['restore'], options: { id: 'x' }, env, logger }), answer);
  });
});

test('AC-project-database-autonomy-43 every message exists in the four languages and none leaves to the owner what the AI does', () => {
  const messages = ['en', 'pt-BR', 'es', 'fr'].map((language) => {
    const { t } = createTranslator(language);
    const keys = ['unknown_action', 'invalid_engine', 'invalid_target', 'missing_copy', 'missing_name', 'outside_play', 'play_without_bridge', 'play_outdated', 'play_unreachable', 'play_timeout', 'play_answer_unreadable'];
    return keys.map((key) => {
      const message = t(`play_db.${key}`);
      assert.ok(message && !message.startsWith('play_db.'), `${language} ${key}`);
      return message;
    });
  });
  for (const own of messages.slice(1)) own.forEach((message, index) => assert.notEqual(message, messages[0][index]));
  const texts = [
    read('template/.aioson/docs/play/llm-data-and-bindings.md'), read('template/.aioson/docs/play/README.md'),
    read('docs/en/5-reference/cli-reference.md'), read('docs/pt/5-referencia/comandos-cli.md')
  ];
  for (const text of texts) {
    assert.doesNotMatch(text, /there is no command to remove|não há comando para remover|Never turn on, install or remove by yourself/);
  }
  for (const text of [texts[0], texts[2], texts[3]]) {
    for (const command of ['switch', 'reset', 'backup', 'restore', 'temp', 'remove']) assert.ok(text.includes(command), command);
  }
});

test('nothing reaches the Play without a known engine or with an action it does not have', async () => {
  await withPlay(json({ ok: true, message: 'x' }), async (env, asked) => {
    const { logger } = quiet();
    for (const engine of [undefined, true, 'sqlite', '']) {
      assert.equal((await runPlayDb({ args: ['create'], options: { engine }, env, logger })).error, 'invalid_engine');
    }
    for (const action of ['switch', 'remove']) {
      assert.equal((await runPlayDb({ args: [action], options: { engine: 'sqlite' }, env, logger })).error, 'invalid_engine');
    }
    for (const target of [undefined, true, 'agenda_dev', 'dev; DROP DATABASE loja']) {
      assert.equal((await runPlayDb({ args: ['reset'], options: { target }, env, logger })).error, 'invalid_target', String(target));
    }
    assert.equal((await runPlayDb({ args: ['restore'], options: {}, env, logger })).error, 'missing_copy');
    assert.equal((await runPlayDb({ args: ['temp'], options: { name: true }, env, logger })).error, 'missing_name');
    for (const action of ['drop', 'start', 'constructor']) {
      assert.equal((await runPlayDb({ args: [action], options: { engine: 'mysql' }, env, logger })).error, 'unknown_action', action);
    }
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
  assert.match(inside.play.databases, /create or switch --engine=mysql\|mariadb\|postgresql/);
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
  assert.match(read('template/.aioson/agents/dev.md'), /With `AIOSON_PLAY` set, use the Play's databases, never search the machine: `aioson play:db /);
});

test('AC-project-database-autonomy-43 every entry file of a project sends to the commands and the limits, and @dev names them', () => {
  const commands = ['create', 'switch', 'reset', 'temp', 'backup', 'restore', 'remove'];
  // The entry files are full: they send to the doc, which has the commands and the rules.
  for (const file of ['CLAUDE.md', 'AGENTS.md', 'OPENCODE.md']) {
    assert.match(read(`template/${file}`), /`AIOSON_PLAY` set: databases by `play:db` \(`switch`, `reset`…: `\.aioson\/docs\/play\/README\.md`\)/, file);
  }
  const dev = read('template/.aioson/agents/dev.md').split('\n').find((text) => text.includes('aioson play:db')) ?? '';
  const rules = read('template/.aioson/docs/play/README.md').split("## Inside the Play, use the Play's databases")[1].split('\n## ')[0];
  for (const command of commands) assert.ok(dev.includes(command) && rules.includes(command), command);
  // What the AI does by itself, what is kept, and the steps that are the owner's.
  assert.match(rules, /with no question first: the Play keeps a copy before any data goes, and SQL does not/);
  assert.match(rules, /the databases of the one before are kept/);
  assert.match(rules, /an engine that is off is turned on by the request; only the owner installs one/);
});
