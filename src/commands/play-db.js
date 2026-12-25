'use strict';

/**
 * aioson play:db status [--json]
 * aioson play:db create|switch|remove --engine=mysql|mariadb|postgresql [--json]
 * aioson play:db reset --target=dev|test|shadow [--json]
 * aioson play:db backup | backups | restore --id=<copy> [--json]
 * aioson play:db temp --name=<short name> [--remove] [--json]
 *
 * How the AI of a session opened by the AIOSON Play manages the development database of its own
 * project. The Play does the work, keeps a copy before any data goes and tells the owner; it
 * finds the databases in its own record, so a request names an engine, a target or a copy, never
 * a database, an address or SQL. No answer carries an address or a password. What the Play
 * answers in `message` is printed as it came.
 */

const { askPlay, databaseBridge } = require('../lib/play-bridge');
const { createTranslator } = require('../i18n');

const ENGINES = ['mysql', 'mariadb', 'postgresql'];
// What people and other tools call the same engines.
const ENGINE_ALIASES = { postgres: 'postgresql', pg: 'postgresql', maria: 'mariadb' };
const TARGETS = ['dev', 'test', 'shadow'];

const text = (value) => (typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '');

function engineOf(options) {
  const name = text(options.engine).toLowerCase();
  const engine = ENGINE_ALIASES[name] || name;
  return ENGINES.includes(engine) ? { engine } : { refuse: 'invalid_engine' };
}

function targetOf(options) {
  const target = text(options.target).toLowerCase();
  return TARGETS.includes(target) ? { target } : { refuse: 'invalid_target' };
}

const idOf = (options) => (text(options.id) ? { id: text(options.id) } : { refuse: 'missing_copy' });

/** The rule of the name is of the Play; here it only cannot be missing. */
function temporaryOf(options) {
  const name = text(options.name);
  return name ? { name, ...(options.remove ? { remove: true } : {}) } : { refuse: 'missing_name' };
}

const nothing = () => ({});

/** What each action asks the Play for; `body` gives `{ refuse }` when something is missing. */
const ACTIONS = {
  status: { method: 'GET' },
  backups: { method: 'GET' },
  create: { method: 'POST', body: engineOf },
  switch: { method: 'POST', body: engineOf },
  remove: { method: 'POST', body: engineOf },
  reset: { method: 'POST', body: targetOf },
  backup: { method: 'POST', body: nothing },
  restore: { method: 'POST', body: idOf },
  temp: { method: 'POST', body: temporaryOf }
};

/** `play:db create` and `play:db . create` are the same request. */
function actionOf(args) {
  const words = args.filter((arg) => arg !== '.');
  if (words.length === 0) return 'status';
  return words.find((word) => Object.hasOwn(ACTIONS, word)) || null;
}

async function runPlayDb({ args = [], options = {}, logger = console, t = createTranslator('en').t, env = process.env } = {}) {
  const refuse = (error) => ({ ok: false, error, message: t(`play_db.${error}`) });
  const ask = async () => {
    const action = actionOf(args);
    if (!action) return refuse('unknown_action');
    const { method, body } = ACTIONS[action];
    const asked = body ? body(options) : undefined;
    if (asked && asked.refuse) return refuse(asked.refuse);
    const bridge = databaseBridge(env);
    if (bridge.reason) return refuse(bridge.reason);
    const answer = await askPlay(bridge, action, { method, body: asked });
    return answer.message ? answer : { ...answer, ...refuse(answer.error || 'play_answer_unreadable') };
  };
  const result = await ask();
  if (!options.json) (result.ok ? logger.log : logger.error).call(logger, result.message);
  return result;
}

module.exports = { runPlayDb };
