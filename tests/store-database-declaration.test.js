'use strict';

/**
 * An app that uses MySQL, MariaDB or PostgreSQL only reaches the Store of the AIOSON Play when its
 * package can prepare its own database (AC-play-database-integration-18, 26, 27, 54 of the Play).
 * The Play here is a small server that answers the two trial routes; the commands of the app are
 * real processes run from the real package.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { runSystemPackage, runSystemPublish } = require('../src/commands/store-system');
const { createTranslator } = require('../src/i18n');
const { collectSystemFiles } = require('../src/lib/system-runtime-package');
const { DATABASE_MIN_PLAY_VERSION, checkDatabase, databaseUse, readDeclaration } = require('../src/lib/store/database-declaration');
const { tryDatabase } = require('../src/lib/store/database-trial');

const { t } = createTranslator('en');
const ROOT = path.join(__dirname, '..');
const MIGRATION = 'prisma/migrations/20261219_init/migration.sql';
const SCHEMA = 'datasource db {\n  provider = "mysql"\n  url      = env("DATABASE_URL")\n}\n';
const DECLARED = { engine: 'mysql', versions: ['8.4', '8.0'], migrate: ['npx', 'prisma', 'migrate', 'deploy'] };

/** The files of a correct app, with the changes of one case. */
function packageOf({ manifest = {}, pkg = {}, files = {} } = {}) {
  const base = {
    'manifest.json': JSON.stringify({ slug: 'notes', name: 'Notes', version: '1.0.0', database: DECLARED, compatibility: { min_play_version: DATABASE_MIN_PLAY_VERSION }, ...manifest }),
    'package.json': JSON.stringify({ name: 'notes', version: '1.0.0', scripts: { start: 'node dist/index.cjs' }, dependencies: { prisma: '6.19.0', '@prisma/client': '6.19.0' }, ...pkg }),
    'prisma/schema.prisma': SCHEMA,
    [MIGRATION]: 'CREATE TABLE note (id INT PRIMARY KEY);'
  };
  return Object.fromEntries(Object.entries({ ...base, ...files }).filter(([, content]) => content !== null));
}

const check = (changes) => checkDatabase({ dir: os.tmpdir(), files: packageOf(changes), t });

function refusedWith(code, changes, mentions) {
  assert.throws(() => check(changes), (error) => {
    assert.equal(error.jsonCode, `database_${code}`);
    assert.match(error.message, /Nothing was sent/);
    if (mentions) assert.match(error.message, mentions);
    return true;
  });
}

async function projectOf(ctx, files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-declared-app-'));
  ctx.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), content);
  }
  return dir;
}

test('AC-play-database-integration-26 a complete app passes with its declaration, and an app without a server database needs none', () => {
  assert.deepEqual(check(), { ...DECLARED, seed: null });
  const sqlite = { manifest: { database: undefined }, pkg: { dependencies: { 'better-sqlite3': '12.0.0' } }, files: { 'prisma/schema.prisma': null, [MIGRATION]: null } };
  assert.equal(check(sqlite), null);
  assert.equal(check({ ...sqlite, files: { ...sqlite.files, 'prisma/schema.prisma': SCHEMA.replace('mysql', 'sqlite') } }), null);
});

test('AC-play-database-integration-26 each way of using a server database asks for the declaration', () => {
  const without = (pkg, schema) => ({ manifest: { database: undefined }, pkg, files: { 'prisma/schema.prisma': schema } });
  refusedWith('declaration_missing', without({}, SCHEMA), /MySQL \/ MariaDB.*Prisma "mysql"/);
  refusedWith('declaration_missing', without({}, SCHEMA.replace('"mysql"', '"postgresql"')), /PostgreSQL/);
  for (const [driver, engine] of [['mysql2', /MySQL/], ['mariadb', /MariaDB/], ['pg', /PostgreSQL/]]) {
    refusedWith('declaration_missing', without({ dependencies: { [driver]: '1.0.0' } }, null), engine);
  }
  // A tool of who develops does not make the app use it.
  assert.equal(databaseUse({ 'package.json': JSON.stringify({ devDependencies: { pg: '8.0.0' } }) }), null);
});

test('AC-play-database-integration-34 a PostgreSQL app says which process gets the address', () => {
  const postgres = { files: { 'prisma/schema.prisma': SCHEMA.replace('"mysql"', '"postgresql"') } };
  const declared = { ...DECLARED, engine: 'postgresql', versions: ['18'] };
  const server = { command: ['node', 'dist/index.cjs'], port_env: 'PORT' };
  const screen = { command: ['npm', 'run', 'web'], port_env: 'WEB_PORT' };
  const withManifest = (manifest, pkg) => ({ ...postgres, manifest: { database: declared, ...manifest }, ...(pkg ? { pkg } : {}) });
  for (const manifest of [
    {},
    { has_api: true },
    { has_api: true, processes: { app: server } },
    { has_api: true, processes: { app: { port_env: 'PORT' } }, database_process: 'app', webview_target: 'app' },
    { has_api: true, processes: { api: server, web: server }, database_process: 'api', webview_target: 'web' }
  ]) {
    refusedWith('server_missing', withManifest(manifest), /"database_process"/);
  }
  for (const manifest of [
    { has_api: true, processes: { app: server }, database_process: 'app', webview_target: 'app' },
    { has_api: true, processes: { api: server, web: screen }, database_process: 'api', webview_target: 'web' }
  ]) {
    assert.equal(check(withManifest(manifest)).engine, 'postgresql');
  }
  const next = { dependencies: { prisma: '6.19.0', next: '15.0.0' } };
  assert.equal(check(withManifest({ has_api: true }, next)).engine, 'postgresql');
  // MySQL and MariaDB go to the app as a whole, so there is nothing to say.
  assert.equal(check().engine, 'mysql');
});

test('AC-play-database-integration-26 no migrations in the package', () => {
  refusedWith('migrations_missing', { files: { [MIGRATION]: null } });
  // `db push` keeps no history: an installed app could never be updated by it.
  refusedWith('migrations_missing', { manifest: { database: { ...DECLARED, migrate: ['npx', 'prisma', 'db', 'push'] } }, files: { [MIGRATION]: null } });
});

test('AC-play-database-integration-26 the tool of the command is not a production dependency', () => {
  refusedWith('tool_missing', { pkg: { dependencies: { '@prisma/client': '6.19.0' }, devDependencies: { prisma: '6.19.0' } } }, /prisma/);
  // The npm script is opened up to the tool it calls.
  const script = { scripts: { start: 'node dist/index.cjs', 'db:seed': 'cross-env A=1 tsx dist/seed.js' } };
  refusedWith('tool_missing', { manifest: { database: { ...DECLARED, seed: ['npm', 'run', 'db:seed'] } }, pkg: script, files: { 'dist/seed.js': '' } }, /tsx/);
});

test('AC-play-database-integration-26 the program of a dependency with another name is found where it is installed', async (ctx) => {
  const dir = await projectOf(ctx, { 'node_modules/sequelize-cli/package.json': JSON.stringify({ bin: { sequelize: 'lib/sequelize' } }) });
  const files = packageOf({
    manifest: { database: { ...DECLARED, migrate: ['npx', 'sequelize', 'db:migrate'] } },
    pkg: { dependencies: { mysql2: '3.0.0', 'sequelize-cli': '6.0.0' } },
    files: { 'prisma/schema.prisma': null, [MIGRATION]: null, 'migrations/01-notes.js': '' }
  });
  assert.equal(checkDatabase({ dir, files, t }).engine, 'mysql');
});

test('AC-play-database-integration-26 an install script that migrates is refused, directly or through another script', () => {
  const scripts = (postinstall, more = {}) => ({ pkg: { scripts: { start: 'node dist/index.cjs', postinstall, ...more }, dependencies: { prisma: '6.19.0' } } });
  refusedWith('postinstall_migrates', scripts('prisma generate && prisma migrate deploy'), /postinstall/);
  refusedWith('postinstall_migrates', scripts('npm run tables', { tables: 'prisma db push' }));
  assert.equal(check(scripts('prisma generate')).engine, 'mysql');
});

test('AC-play-database-integration-26 a Play that does not read the declaration cannot be the minimum', () => {
  refusedWith('play_version', { manifest: { compatibility: { min_play_version: '0.1.107' } } }, new RegExp(DATABASE_MIN_PLAY_VERSION));
  refusedWith('play_version', { manifest: { compatibility: undefined } });
  assert.equal(check({ manifest: { compatibility: { min_play_version: '0.2.0' } } }).engine, 'mysql');
});

test('AC-play-database-integration-26 a declared command needs its file in the package', () => {
  refusedWith('command_file_missing', { manifest: { database: { ...DECLARED, seed: ['node', 'prisma/seed.js'] } } }, /prisma\/seed\.js/);
  const script = { manifest: { database: { ...DECLARED, migrate: ['node', './dist/migrate.cjs'] } }, pkg: { dependencies: { mysql2: '3.0.0' } } };
  assert.equal(check({ ...script, files: { 'prisma/schema.prisma': null, [MIGRATION]: null, 'dist/migrate.cjs': '' } }).engine, 'mysql');
});

test('the declaration is read by field, and the engine has to be the one the app uses', () => {
  const invalid = (change) => readDeclaration({ database: { ...DECLARED, ...change } }).invalid;
  assert.equal(readDeclaration({}), null);
  assert.equal(readDeclaration({ database: 'mysql' }).invalid, 'database');
  for (const engine of [undefined, 'sqlite', 'MySQL', 'toString']) assert.equal(invalid({ engine }), 'engine');
  for (const versions of [undefined, [], ['latest'], [8.4], '8.4']) assert.equal(invalid({ versions }), 'versions');
  for (const migrate of [undefined, [], 'npx prisma migrate deploy', [''], ['../run'], ['npx', 1], ['a\nb']]) assert.equal(invalid({ migrate }), 'migrate');
  assert.equal(invalid({ seed: [] }), 'seed');
  refusedWith('declaration_invalid', { manifest: { database: { ...DECLARED, versions: [] } } }, /versions/);
  refusedWith('engine_mismatch', { manifest: { database: { ...DECLARED, engine: 'postgresql' } } }, /PostgreSQL/);
  assert.equal(check({ manifest: { database: { ...DECLARED, engine: 'mariadb', versions: ['11.4'] } } }).engine, 'mariadb');
});

test('AC-play-database-integration-26 a Laravel project is sent to Deploy before anything is read or sent', async (ctx) => {
  const dir = await projectOf(ctx, { artisan: '#!/usr/bin/env php', 'composer.json': '{}' });
  const refused = { jsonCode: 'database_laravel_not_supported', message: /only runs Node apps[\s\S]*Deploy/ };
  await assert.rejects(runSystemPublish({ args: [dir], options: {}, logger: { log() {} }, t }), refused);
  await assert.rejects(runSystemPackage({ args: [dir], options: { build: true }, logger: { log() {} }, t }), refused);
});

test('AC-play-database-integration-18 env files never enter the package, with or without a .gitignore', async (ctx) => {
  const env = ['.env', '.env.test', '.env.testing', '.env.local', 'server/.env', '.aioson/squads/a/.env', 'dist/.env'];
  const files = { ...packageOf(), ...Object.fromEntries(env.map((file) => [file, 'DATABASE_URL=mysql://u:p@127.0.0.1/x'])) };
  const dir = await projectOf(ctx, files);
  for (const gitignore of [null, '!.env\n!.env.test\n', '.env\n']) {
    if (gitignore !== null) await fs.writeFile(path.join(dir, '.gitignore'), gitignore);
    for (const buildMode of [false, true]) {
      const collected = await collectSystemFiles(dir, { buildMode });
      assert.deepEqual(Object.keys(collected.files).filter((file) => /\.env/.test(file)), [], `buildMode ${buildMode}`);
    }
  }
});

test('the built package carries what a migration reads', async (ctx) => {
  const dir = await projectOf(ctx, { ...packageOf(), 'prisma/migrations/migration_lock.toml': 'provider = "mysql"', 'prisma.config.ts': 'export default { schema: "prisma/schema.prisma" };', 'other.toml': 'x = 1' });
  const { files } = await collectSystemFiles(dir, { buildMode: true });
  for (const file of ['prisma/schema.prisma', MIGRATION, 'prisma/migrations/migration_lock.toml', 'prisma.config.ts']) assert.ok(files[file], file);
  assert.equal(files['other.toml'], undefined);
});

// ── The trial ───────────────────────────────────────────────────────────────

const PASSWORD = 'p%40ss-word-of-the-trial';
const ADDRESS = `mysql://trial_app:${PASSWORD}@127.0.0.1:3040/trial_dev`;

/** A Play with the two trial routes. `asked` keeps what reached it. */
async function withPlay(answers, work) {
  const asked = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const route = request.url.split('/api/project-database/')[1];
      asked.push({ route, body: JSON.parse(body || '{}'), authorization: request.headers.authorization });
      const answer = answers[route] ?? { error: 'not found' };
      response.writeHead(answer.ok ? 200 : 409, { 'content-type': 'application/json' });
      response.end(JSON.stringify(answer));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const env = { ...process.env, AIOSON_PLAY: '1', AIOSON_PLAY_DB_URL: `http://127.0.0.1:${server.address().port}/api/project-database`, AIOSON_PLAY_DB_ACCESS: 'b'.repeat(64), OPENAI_API_KEY: 'sk-private' };
  try { await work(env, asked); } finally { server.close(); }
}

const OPENED = { ok: true, trial: 'abc123', engine: 'mysql', version: '8.4', address: ADDRESS };

// An app whose commands are scripts of its own: they run for real, without any download.
function scriptedApp(migrate, seed) {
  return {
    files: {
      'package.json': JSON.stringify({ name: 'notes', version: '1.0.0' }),
      'package-lock.json': JSON.stringify({ name: 'notes', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'notes', version: '1.0.0' } } }),
      'migrate.cjs': migrate,
      'seed.cjs': seed ?? ''
    },
    declaration: { engine: 'mysql', versions: ['8.4'], migrate: ['node', 'migrate.cjs'], seed: seed === undefined ? null : ['node', 'seed.cjs'] }
  };
}

const trialFolders = async () => (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith('aioson-database-trial-'));

function recorder() {
  const lines = [];
  return { lines, logger: { log: (line) => lines.push(line) } };
}

test('AC-play-database-integration-54 the commands run from the package on the empty database, and the Play is told to erase it', async (ctx) => {
  const seen = path.join(await projectOf(ctx, {}), 'seen.json').replace(/\\/g, '/');
  const app = scriptedApp(
    `require('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ env: process.env, cwd: process.cwd(), files: require('fs').readdirSync('.') }))`,
    `require('fs').appendFileSync(${JSON.stringify(seen)}, ' ')`
  );
  await withPlay({ trial: OPENED, 'trial/finish': { ok: true, tables: 3 } }, async (env, asked) => {
    const before = await trialFolders();
    const { lines, logger } = recorder();
    const result = await tryDatabase({ ...app, env, logger, t });
    assert.deepEqual(result, { status: 'done', engine: 'mysql', version: '8.4', tables: 3 });
    assert.deepEqual(asked.map(({ route, body }) => [route, body]), [['trial', { engine: 'mysql', versions: ['8.4'] }], ['trial/finish', { trial: 'abc123' }]]);
    const command = JSON.parse(await fs.readFile(seen, 'utf8'));
    assert.equal(command.env.DATABASE_URL, ADDRESS);
    // RULE-play-database-integration-16: no key, no session and no access of the Play.
    for (const name of ['OPENAI_API_KEY', 'AIOSON_PLAY_DB_ACCESS', 'AIOSON_PLAY_DB_URL', 'AIOSON_PLAY']) assert.equal(command.env[name], undefined, name);
    assert.ok(command.files.includes('migrate.cjs'));
    assert.deepEqual(await trialFolders(), before, 'the folder of the trial is gone');
    assert.ok(!lines.join('\n').includes(PASSWORD));
  });
});

test('AC-play-database-integration-54 a migration that fails stops the publish with the step and its output, without the address', async () => {
  const app = scriptedApp('console.error("Error: P3018 near table visits", process.env.DATABASE_URL); process.exit(1)', 'throw new Error("never runs")');
  await withPlay({ trial: OPENED, 'trial/finish': { ok: true, tables: 1 } }, async (env, asked) => {
    await assert.rejects(tryDatabase({ ...app, env, logger: recorder().logger, t }), (error) => {
      assert.equal(error.jsonCode, 'database_trial_migrate_failed');
      assert.deepEqual(error.jsonDetails.items, ['node migrate.cjs']);
      assert.match(error.message, /P3018 near table visits/);
      assert.match(error.message, /Nothing was sent/);
      assert.doesNotMatch(error.message, /never runs/);
      assert.ok(!error.message.includes(PASSWORD) && !error.message.includes(decodeURIComponent(PASSWORD)));
      return true;
    });
    assert.deepEqual(asked.map(({ route }) => route), ['trial', 'trial/finish'], 'the database is erased after a failure too');
  });
});

test('AC-play-database-integration-54 a command that ends well without creating a table counts as a failure', async () => {
  await withPlay({ trial: OPENED, 'trial/finish': { ok: true, tables: 0 } }, async (env) => {
    await assert.rejects(tryDatabase({ ...scriptedApp(''), env, logger: recorder().logger, t }), { jsonCode: 'database_trial_empty' });
    // The initial data fails because the tables are missing: that is the cause to tell.
    await assert.rejects(tryDatabase({ ...scriptedApp('', 'process.exit(1)'), env, logger: recorder().logger, t }), { jsonCode: 'database_trial_empty' });
  });
  await withPlay({ trial: OPENED, 'trial/finish': { ok: true, tables: 2 } }, async (env) => {
    await assert.rejects(tryDatabase({ ...scriptedApp('', 'process.exit(1)'), env, logger: recorder().logger, t }), { jsonCode: 'database_trial_seed_failed' });
  });
});

test('AC-play-database-integration-54 outside the Play, or without the engine, the publish goes on and says the trial was not done', async () => {
  const app = scriptedApp('process.exit(1)');
  const { logger } = recorder();
  const outside = await tryDatabase({ ...app, env: {}, logger, t });
  assert.equal(outside.status, 'skipped');
  assert.equal(outside.reason, 'outside_play');
  assert.match(outside.message, /not tried/);
  for (const [answer, reason] of [
    [{ ok: false, error: 'engine_not_installed', message: 'x' }, 'engine_not_installed'],
    [{ ok: false, error: 'engine_unavailable', message: 'x' }, 'engine_unavailable'],
    [{ error: 'not found' }, 'old_play']
  ]) {
    await withPlay({ trial: answer }, async (env, asked) => {
      const result = await tryDatabase({ ...app, env, logger, t });
      assert.equal(result.reason, reason);
      assert.match(result.message, /not tried/);
      assert.deepEqual(asked.map(({ route }) => route), ['trial']);
    });
  }
});

test('AC-play-database-integration-54 an engine that is installed and off stops the publish with the words of the Play', async () => {
  await withPlay({ trial: { ok: false, error: 'engine_off', message: 'O MySQL do Play está desligado.' } }, async (env) => {
    await assert.rejects(tryDatabase({ ...scriptedApp(''), env, logger: recorder().logger, t }), (error) => {
      assert.equal(error.jsonCode, 'database_trial_unavailable');
      assert.match(error.message, /O MySQL do Play está desligado/);
      return true;
    });
  });
});

test('AC-play-database-integration-54 servers taken by the weekly copy are a wait, told apart from a failure', async () => {
  await withPlay({ trial: { ok: false, error: 'busy', message: 'ocupado' } }, async (env) => {
    await assert.rejects(tryDatabase({ ...scriptedApp(''), env, logger: recorder().logger, t }), { jsonCode: 'database_trial_busy', message: /Wait a minute or two/ });
  });
});

test('AC-play-database-integration-26 the publish really stops, and a dry run tells the same reason', async (ctx) => {
  const system = JSON.stringify({ slug: 'notes', name: 'Notes', version: '1.0.0' });
  const dir = await projectOf(ctx, { ...packageOf({ files: { [MIGRATION]: null } }), 'system.json': system });
  const { lines, logger } = recorder();
  const result = await runSystemPublish({ args: [dir], options: { 'dry-run': true }, logger, t });
  assert.equal(result.ok, false);
  assert.ok(lines.some((line) => /no migrations/.test(line)));
  const fine = await projectOf(ctx, { ...packageOf(), 'system.json': system });
  assert.equal((await runSystemPublish({ args: [fine], options: { 'dry-run': true }, logger, t })).ok, true);
});

test('a package for a server of the person is not asked for the declaration of the Store', async (ctx) => {
  const system = JSON.stringify({ slug: 'notes', name: 'Notes', version: '1.0.0', build_command: 'node build.cjs' });
  const compatibility = { min_play_version: '0.1.98', min_runtime_version: '1.0.0', max_runtime_version: '1.x', sidecar_contract: 'ndjson-v1', schema_version: 1, requires_migration: false };
  const dir = await projectOf(ctx, {
    ...packageOf({ manifest: { database: undefined, compatibility } }),
    'system.json': system,
    'build.cjs': "require('fs').mkdirSync('dist',{recursive:true});require('fs').writeFileSync('dist/index.cjs','console.log(1)')"
  });
  const build = (options) => runSystemPackage({ args: [dir], options: { build: true, 'dry-run': true, ...options }, logger: { log() {} }, t });
  await assert.rejects(build({}), { jsonCode: 'database_declaration_missing' });
  assert.equal((await build({ for: 'server' })).ok, true);
});

test('AC-play-database-integration-27 @dev learns the declaration, its commands and where migrations go', async () => {
  const doc = await fs.readFile(path.join(ROOT, 'template/.aioson/docs/play/manifest-and-runtime.md'), 'utf8');
  const example = JSON.parse(/```json\n(\{\s*"database"[\s\S]*?)\n```/.exec(doc)[1]);
  const declaration = readDeclaration(example);
  assert.equal(declaration.invalid, undefined);
  assert.equal(declaration.engine, 'mysql');
  assert.ok(doc.includes(`"min_play_version": "${DATABASE_MIN_PLAY_VERSION}"`));
  assert.match(doc, /`postinstall`/);
  assert.match(doc, /"dependencies"/);
  const dev = await fs.readFile(path.join(ROOT, 'template/.aioson/agents/dev.md'), 'utf8');
  assert.match(dev, /manifest-and-runtime\.md/);
});
