'use strict';

/**
 * What an app of the AIOSON Play says about its database, in `manifest.json`:
 *
 *   "database": {
 *     "engine": "mysql",                                  // or mariadb, or postgresql
 *     "versions": ["8.4", "8.0"],                         // the Play uses one of them
 *     "migrate": ["npx", "prisma", "migrate", "deploy"],  // prepares the tables
 *     "seed": ["npm", "run", "seed"]                      // optional, once per database
 *   }
 *
 * On the computer of who installs, the Play creates the database and runs these commands from the
 * package, with production dependencies only and without a shell. This module refuses a publish
 * whose package could never do that; `database-trial.js` then runs them for real.
 */

const fs = require('node:fs');
const path = require('node:path');
const { compareSemver } = require('../../template-version-status');

/** The first Play that reads `database`. An older one would install the app without its database. */
const DATABASE_MIN_PLAY_VERSION = '0.1.108';

const MYSQL_FAMILY = { providers: ['mysql'], drivers: ['mysql2', 'mariadb'] };
const ENGINES = {
  mysql: { name: 'MySQL', ...MYSQL_FAMILY },
  mariadb: { name: 'MariaDB', ...MYSQL_FAMILY },
  postgresql: { name: 'PostgreSQL', providers: ['postgresql', 'postgres'], drivers: ['pg'] }
};
const SERVER_DRIVERS = ['mysql2', 'mariadb', 'pg'];

const VERSION = /^\d{1,3}(\.\d{1,3})?$/;
const PROGRAM = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_VERSIONS = 10;
const MAX_WORDS = 32;
const MAX_WORD = 512;

/** A publish stopped because of the database. `items` are short names a host may show as they are. */
class DatabaseRefusal extends Error {
  constructor(code, message, items = []) {
    super(message);
    this.name = 'DatabaseRefusal';
    this.jsonCode = `database_${code}`;
    this.jsonDetails = { items };
  }
}

function refuse(t, code, values = {}, items = []) {
  return new DatabaseRefusal(code, t(`system_database.${code}`, values), items);
}

// ── The declaration ─────────────────────────────────────────────────────────

function isCommand(words) {
  return Array.isArray(words) && words.length > 0 && words.length <= MAX_WORDS
    && words.every((word) => typeof word === 'string' && word.trim() !== '' && word.length <= MAX_WORD && !/[\0\r\n]/.test(word))
    && PROGRAM.test(words[0]);
}

function isVersionList(versions) {
  return Array.isArray(versions) && versions.length > 0 && versions.length <= MAX_VERSIONS
    && versions.every((version) => typeof version === 'string' && VERSION.test(version));
}

/** The declaration, `null` when there is none, or `{ invalid: <field> }`. The Play reads it by the same rules. */
function readDeclaration(manifest) {
  const raw = manifest && manifest.database;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) return { invalid: 'database' };
  if (!Object.hasOwn(ENGINES, raw.engine)) return { invalid: 'engine' };
  if (!isVersionList(raw.versions)) return { invalid: 'versions' };
  if (!isCommand(raw.migrate)) return { invalid: 'migrate' };
  const seed = raw.seed ?? null;
  if (seed !== null && !isCommand(seed)) return { invalid: 'seed' };
  return { engine: raw.engine, versions: [...new Set(raw.versions)], migrate: raw.migrate, seed };
}

// ── What the app uses ───────────────────────────────────────────────────────

function parseJson(content) {
  try { return JSON.parse(String(content)); } catch { return null; }
}

function prismaProviders(files) {
  return Object.entries(files)
    .filter(([file]) => file.endsWith('.prisma'))
    .flatMap(([, content]) => [...String(content).matchAll(/\bdatasource\s+\w+\s*\{[^}]*?\bprovider\s*=\s*"([^"]+)"/g)])
    .map((match) => match[1]);
}

/** The engines the code can talk to and where that shows, or `null` without a server database. */
function databaseUse(files) {
  const dependencies = parseJson(files['package.json'])?.dependencies ?? {};
  const providers = prismaProviders(files);
  const drivers = SERVER_DRIVERS.filter((driver) => Object.hasOwn(dependencies, driver));
  const engines = Object.keys(ENGINES).filter((engine) =>
    ENGINES[engine].providers.some((provider) => providers.includes(provider))
    || ENGINES[engine].drivers.some((driver) => drivers.includes(driver)));
  if (!engines.length) return null;
  const provider = providers.find((name) => engines.some((engine) => ENGINES[engine].providers.includes(name)));
  return { engines, evidence: provider ? `Prisma "${provider}"` : drivers.join(', ') };
}

// ── What a declared command really runs ─────────────────────────────────────

const RUNNERS = new Set(['node', 'npm', 'npx']);
const SHELL_WORDS = new Set(['echo', 'exit', 'cd', 'set', 'true']);

function scriptParts(line) {
  return line.split(/&&|\|\||[;|]/)
    .map((part) => part.trim().split(/\s+/).filter((word) => word && !/^\w+=/.test(word) && word !== 'cross-env'))
    .filter((words) => words.length);
}

/** Opens npm scripts and `npx`, so that the checks see the tools and not their runner. */
function plainCommands(words, scripts, seen = new Set()) {
  const [program, ...args] = words;
  if (program === 'npx') return unwrapped(args, words);
  if (program !== 'npm') return [words];
  if (args[0] === 'exec') return unwrapped(args.slice(1), words);
  const name = ['run', 'run-script'].includes(args[0]) ? args[1] : null;
  if (!name || seen.has(name) || typeof scripts?.[name] !== 'string') return [words];
  seen.add(name);
  return scriptParts(scripts[name]).flatMap((part) => plainCommands(part, scripts, seen));
}

function unwrapped(args, words) {
  const inner = args.slice(args.findIndex((word) => !word.startsWith('-')));
  if (!inner.length || inner[0].startsWith('-')) return [words];
  return [[inner[0].replace(/(.)@.*$/, '$1'), ...inner.slice(1)]];
}

const scriptFileOf = (words) => words.slice(1).find((word) => /\.[cm]?[jt]s$/.test(word))?.replace(/^\.\//, '').replace(/\\/g, '/');
const runsFile = (words) => ['node', 'tsx'].includes(words[0]) && Boolean(scriptFileOf(words));

// The programs a dependency installs, when the project has it on disk.
function binsOf(dir, name) {
  const pkg = parseJson(safeRead(path.join(dir, 'node_modules', name, 'package.json')));
  if (!pkg) return [name.split('/').pop()];
  return typeof pkg.bin === 'string' ? [name.split('/').pop()] : Object.keys(pkg.bin ?? {});
}

function safeRead(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function isProductionTool(dir, dependencies, tool) {
  return Object.keys(dependencies).some((name) => name === tool || binsOf(dir, name).includes(tool));
}

// ── The refusals ────────────────────────────────────────────────────────────

const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare'];
const CHANGES_TABLES = /\bmigrat|\bdb[ :]push\b|\bdrizzle-kit\s+push\b/i;

/** The install script that changes tables, itself or through the npm scripts it calls. */
function migratingInstallScript(scripts) {
  return INSTALL_SCRIPTS.find((name) => {
    if (typeof scripts?.[name] !== 'string') return false;
    const inner = scriptParts(scripts[name]).flatMap((part) => plainCommands(part, scripts));
    return [scripts[name], ...inner.map((words) => words.join(' '))].some((line) => CHANGES_TABLES.test(line));
  }) ?? null;
}

const PRISMA_MIGRATION = /(?:^|\/)migrations\/[^/]+\/migration\.sql$/;
const MIGRATION_FILE = /(?:^|\/)(?:migrations?|drizzle)\/.+\.(?:sql|[cm]?[jt]s)$/i;

/** A script of the package is the migration itself; any other tool needs the files it applies. */
function shipsMigrations(files, commands) {
  const names = Object.keys(files);
  if (commands.some(([tool]) => tool === 'prisma')) return names.some((file) => PRISMA_MIGRATION.test(file));
  return commands.some(runsFile) || names.some((file) => MIGRATION_FILE.test(file));
}

function refuseCommands({ dir, files, pkg, declaration, t }) {
  const opened = [declaration.migrate, declaration.seed].filter(Boolean).map((words) => plainCommands(words, pkg.scripts));
  const commands = opened.flat();
  const missingFiles = [...new Set(commands.filter(runsFile).map(scriptFileOf).filter((file) => files[file] === undefined))];
  if (missingFiles.length) throw refuse(t, 'command_file_missing', { files: missingFiles.join(', ') }, missingFiles);
  if (!shipsMigrations(files, opened[0])) throw refuse(t, 'migrations_missing');
  const tools = [...new Set(commands.map(([tool]) => tool).filter((tool) => !RUNNERS.has(tool) && !SHELL_WORDS.has(tool)))];
  const missingTools = tools.filter((tool) => !isProductionTool(dir, pkg.dependencies ?? {}, tool));
  if (missingTools.length) throw refuse(t, 'tool_missing', { tools: missingTools.join(', ') }, missingTools);
}

const isProcess = (process) => Array.isArray(process?.command) && process.command.length > 0
  && process.command.every((word) => typeof word === 'string' && word !== '');
const portOf = (process) => process.port_env ?? 'PORT';

/**
 * PostgreSQL only: the Play hands the address to one process, the server of the app, and refuses
 * to open an app that does not say which one it is. The rules are the ones the Play reads
 * (`src-tauri/src/services/managed_database_process.rs`, `layout`).
 */
function saysItsServer(manifest, pkg) {
  if (manifest.has_api !== true) return false;
  const { processes, database_process: server, webview_target: screen } = manifest;
  if (!processes || typeof processes !== 'object') {
    return ['next', 'nuxt'].some((name) => pkg.dependencies?.[name] || pkg.devDependencies?.[name]);
  }
  if (!isProcess(processes[server]) || !isProcess(processes[screen])) return false;
  if (server === screen) return Object.keys(processes).length === 1;
  return Object.keys(processes).length === 2 && portOf(processes[server]) !== portOf(processes[screen]);
}

/**
 * The checked declaration of the package, or `null` for an app without a server database. Throws
 * the first reason why the package could not prepare its database on another computer. `files` is
 * the package itself; `dir`, the project, where the programs of each dependency are read.
 */
function checkDatabase({ dir, files, t }) {
  const manifest = parseJson(files['manifest.json']) ?? {};
  const pkg = parseJson(files['package.json']) ?? {};
  const declaration = readDeclaration(manifest);
  const use = databaseUse(files);
  if (!declaration) {
    if (!use) return null;
    const names = use.engines.map((engine) => ENGINES[engine].name).join(' / ');
    throw refuse(t, 'declaration_missing', { engine: names, evidence: use.evidence });
  }
  if (declaration.invalid) throw refuse(t, 'declaration_invalid', { field: declaration.invalid }, [declaration.invalid]);
  if (use && !use.engines.includes(declaration.engine)) {
    throw refuse(t, 'engine_mismatch', { engine: ENGINES[declaration.engine].name, evidence: use.evidence });
  }
  if (declaration.engine === 'postgresql' && !saysItsServer(manifest, pkg)) throw refuse(t, 'server_missing', {}, ['database_process']);
  refuseCommands({ dir, files, pkg, declaration, t });
  const migrating = migratingInstallScript(pkg.scripts);
  if (migrating) throw refuse(t, 'postinstall_migrates', { script: migrating }, [migrating]);
  const minimum = manifest.compatibility?.min_play_version;
  if ((compareSemver(minimum, DATABASE_MIN_PLAY_VERSION) ?? -1) < 0) {
    throw refuse(t, 'play_version', { current: minimum ?? '?', minimum: DATABASE_MIN_PLAY_VERSION }, [DATABASE_MIN_PLAY_VERSION]);
  }
  return declaration;
}

/** The Store runs Node apps only: a Laravel project goes online through Deploy. */
function refuseLaravel(dir, t) {
  if (fs.existsSync(path.join(dir, 'artisan')) && fs.existsSync(path.join(dir, 'composer.json'))) {
    throw new DatabaseRefusal('laravel_not_supported', t('system_database.laravel_not_supported'));
  }
}

module.exports = { ENGINES, DATABASE_MIN_PLAY_VERSION, DatabaseRefusal, readDeclaration, databaseUse, checkDatabase, refuseLaravel, refuse };
