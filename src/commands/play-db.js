'use strict';

/**
 * aioson play:db status [--json]
 * aioson play:db create --engine=mysql|mariadb|postgresql [--json]
 *
 * How the AI of a session opened by the AIOSON Play sees the databases the Play keeps and asks
 * for the one of its project. The Play creates it, writes the `.env` and tells the owner; the
 * answer never carries an address or a password. There is no way to remove: only the owner
 * removes, in the Play. What the Play answers in `message` is printed as it came.
 */

const { askPlay, databaseBridge } = require('../lib/play-bridge');
const { createTranslator } = require('../i18n');

const ENGINES = ['mysql', 'mariadb', 'postgresql'];
// What people and other tools call the same engines.
const ENGINE_ALIASES = { postgres: 'postgresql', pg: 'postgresql', maria: 'mariadb' };
const ACTIONS = ['status', 'create'];

function engineOf(value) {
  const name = String(value || '').trim().toLowerCase();
  const engine = ENGINE_ALIASES[name] || name;
  return ENGINES.includes(engine) ? engine : null;
}

async function runPlayDb({ args = [], options = {}, logger = console, t = createTranslator('en').t, env = process.env } = {}) {
  const refuse = (error) => ({ ok: false, error, message: t(`play_db.${error}`) });
  const ask = async () => {
    // `play:db create` and `play:db . create` are the same request.
    const action = args.find((arg) => ACTIONS.includes(arg)) || (args.every((arg) => arg === '.') ? 'status' : null);
    if (!action) return refuse('unknown_action');
    const engine = engineOf(options.engine);
    if (action === 'create' && !engine) return refuse('invalid_engine');
    const bridge = databaseBridge(env);
    if (bridge.reason) return refuse(bridge.reason);
    const answer = action === 'create'
      ? await askPlay(bridge, 'create', { method: 'POST', body: { engine } })
      : await askPlay(bridge, 'status');
    return answer.message ? answer : { ...answer, ...refuse(answer.error || 'play_answer_unreadable') };
  };
  const result = await ask();
  if (!options.json) (result.ok ? logger.log : logger.error).call(logger, result.message);
  return result;
}

module.exports = { runPlayDb };
