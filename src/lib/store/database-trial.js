'use strict';

/**
 * The declared commands of an app, run for real before a publish: from the files of the package,
 * with production dependencies only, on an empty database the AIOSON Play creates for this and
 * erases right after. What fails here would fail on the computer of who installs the app.
 *
 * The address of that database reaches only the commands; it never appears in the output.
 */

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { askPlay, databaseBridge } = require('../play-bridge');
const { execute } = require('../quality/process');
const { ENGINES, refuse } = require('./database-declaration');

const FOLDER_PREFIX = 'aioson-database-trial-';
const INSTALL_LIMIT_MS = 360000;
const COMMAND_LIMIT_MS = 300000;
const SHOWN_LINES = 40;

// The same environment the Play gives to these commands on the computer of who installs.
const ENV_KEYS = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'LANG', 'LC_ALL', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS']);

// Without one of these the package is checked by its files alone, and the publish says so.
const NOT_POSSIBLE = new Map([
  ['outside_play', 'outside_play'],
  ['play_without_bridge', 'old_play'],
  // A Play from before the trial answers "not found" in words of its own.
  ['play_outdated', 'old_play'],
  ['play_answer_unreadable', 'old_play'],
  ['engine_not_installed', 'engine_not_installed'],
  ['engine_unavailable', 'engine_unavailable']
]);

const cleanEnv = (env) => Object.fromEntries(Object.entries(env).filter(([key]) => ENV_KEYS.has(key.toUpperCase())));

function masker(address) {
  const secrets = [address];
  try {
    const { password } = new URL(address);
    secrets.push(password, decodeURIComponent(password));
  } catch { /* not an address: only the text itself is hidden */ }
  const hidden = secrets.filter(Boolean);
  return (text) => hidden.reduce((shown, secret) => shown.split(secret).join('••••'), text);
}

async function writePackage(folder, files) {
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(folder, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  }
}

// npm and npx by their own entry files, and a program of a dependency through npx, which never
// downloads one here: no shell takes part.
function invocation(words) {
  const { resolvePackageManagerInvocation } = require('../../commands/package-e2e');
  const [program, ...args] = words;
  if (program === 'node') return words;
  const { command, args: resolved } = program === 'npm' || program === 'npx'
    ? resolvePackageManagerInvocation(program, args)
    : resolvePackageManagerInvocation('npx', ['--no-install', ...words]);
  return [command, ...resolved];
}

function lastLines(result) {
  const lines = `${result.stdout}\n${result.stderr}`.split(/\r?\n/).filter((line) => line.trim());
  return lines.slice(-SHOWN_LINES).join('\n');
}

async function runStep(words, { cwd, env, timeout, mask }) {
  const result = await execute(invocation(words), { cwd, env, timeout });
  if (result.status === 'pass') return null;
  return { timedOut: result.reason === 'timeout', output: mask(lastLines(result)) };
}

// The steps in the order of an installation. Resolves with the first that failed, or `null`.
async function runSteps(folder, declaration, address, { env, logger, t }) {
  const locked = await fs.stat(path.join(folder, 'package-lock.json')).then(() => true, () => false);
  const base = cleanEnv(env);
  const own = { ...base, DATABASE_URL: address };
  const mask = masker(address);
  const steps = [
    { step: 'install', words: ['npm', locked ? 'ci' : 'install', '--omit=dev'], env: base, timeout: INSTALL_LIMIT_MS },
    { step: 'migrate', words: declaration.migrate, env: own, timeout: COMMAND_LIMIT_MS },
    ...(declaration.seed ? [{ step: 'seed', words: declaration.seed, env: own, timeout: COMMAND_LIMIT_MS }] : [])
  ];
  for (const { step, words, env: stepEnv, timeout } of steps) {
    logger.log(`  ${t(`system_database.step_${step}`)}: ${words.join(' ')}`);
    const failure = await runStep(words, { cwd: folder, env: stepEnv, timeout, mask });
    if (failure) return { step, command: words.join(' '), ...failure };
  }
  return null;
}

function failureOf(failure, t) {
  const step = t(`system_database.step_${failure.step}`);
  const cause = t(`system_database.${failure.timedOut ? 'cause_timeout' : 'cause_failed'}`);
  return refuse(t, `trial_${failure.step}_failed`, { step, command: failure.command, cause, output: failure.output }, [failure.command]);
}

async function openTrial(bridge, declaration, t) {
  const opened = bridge.reason
    ? { ok: false, error: bridge.reason }
    : await askPlay(bridge, 'trial', { method: 'POST', body: { engine: declaration.engine, versions: declaration.versions } });
  if (opened.ok && opened.trial && opened.address) return opened;
  const reason = opened.ok ? 'old_play' : NOT_POSSIBLE.get(opened.error);
  if (reason) return { skipped: reason };
  if (opened.error === 'busy') throw refuse(t, 'trial_busy');
  throw refuse(t, 'trial_unavailable', { cause: opened.message || t(`play_db.${opened.error}`) });
}

/**
 * Runs the declared commands on an empty database of the Play. Resolves with
 * `{ status: 'done', engine, version, tables }`, or with `{ status: 'skipped', reason, message }`
 * where there is no database to try on. Throws the refusal with the step and its output.
 */
async function tryDatabase({ files, declaration, env = process.env, logger, t }) {
  const bridge = databaseBridge(env);
  const trial = await openTrial(bridge, declaration, t);
  const engine = ENGINES[declaration.engine].name;
  if (trial.skipped) {
    return { status: 'skipped', reason: trial.skipped, message: t(`system_database.skipped_${trial.skipped}`, { engine, versions: declaration.versions.join(', ') }) };
  }
  logger.log(t('system_database.trial_start', { engine, version: trial.version }));
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), FOLDER_PREFIX));
  let failure;
  let closed;
  try {
    await writePackage(folder, files);
    failure = await runSteps(folder, declaration, trial.address, { env, logger, t });
  } finally {
    // The Play counts the tables and erases the database, whatever happened here.
    closed = await askPlay(bridge, 'trial/finish', { method: 'POST', body: { trial: trial.trial } });
    await fs.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
  // Data put in before the tables exist fails too, and the missing tables are the cause.
  if (closed.ok && closed.tables === 0 && failure?.step !== 'install' && failure?.step !== 'migrate') {
    throw refuse(t, 'trial_empty', { command: declaration.migrate.join(' ') }, [declaration.migrate.join(' ')]);
  }
  if (failure) throw failureOf(failure, t);
  if (!closed.ok) throw refuse(t, 'trial_unavailable', { cause: closed.message || t(`play_db.${closed.error}`) });
  logger.log(t('system_database.trial_done', { engine, version: trial.version, tables: closed.tables }));
  return { status: 'done', engine: declaration.engine, version: trial.version, tables: closed.tables };
}

module.exports = { tryDatabase };
