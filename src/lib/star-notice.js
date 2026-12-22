'use strict';

/**
 * The line that invites the person to star the repository, printed last by
 * `init`, `install`, `setup` and `update`.
 *
 * It is an invitation, so it follows the rules of the others
 * (outcomes/feedback.js): silent in a build job or a test run, and for whoever
 * turned invitations off (`AIOSON_FEEDBACK=off`, `outcome:feedback --never`).
 * It is for a person, so it needs a terminal nobody but a person reads: an
 * app or an AI session running the command gets nothing, and nothing is
 * counted. It makes no request and never asks, waits or opens anything.
 *
 * Once per person at the first install or update; after that only an update
 * repeats it, MIN_GAP_MS apart, up to MAX_SHOWN times in all. The count is
 * the person's, not the project's: `~/.aioson/star-notice.json`.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { invitationRefusal, readPrefs } = require('./outcomes/feedback');
const { writeFileAtomic } = require('./outcomes/ledger');
const { resolveChatIdentity } = require('./chat-session');

const REPOSITORY_URL = 'https://github.com/jaimevalasek/aioson';
const MIN_GAP_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_SHOWN = 3;

function statePath(home) {
  return path.join(home, '.aioson', 'star-notice.json');
}

function readState(home) {
  try {
    const data = JSON.parse(fs.readFileSync(statePath(home), 'utf8'));
    return {
      shown: Number.isInteger(data.shown) && data.shown > 0 ? data.shown : 0,
      last_shown_at: typeof data.last_shown_at === 'string' ? data.last_shown_at : null
    };
  } catch {
    return { shown: 0, last_shown_at: null };
  }
}

/** Whether a person is reading this run's output. */
function readByPerson({ options, env, stdout }) {
  return Boolean(stdout.isTTY) && !options.json && !options['dry-run'] && !resolveChatIdentity(env);
}

function isDue({ event, state, now }) {
  if (state.shown === 0) return true;
  if (event !== 'update' || state.shown >= MAX_SHOWN) return false;
  const last = Date.parse(state.last_shown_at || '');
  return !Number.isFinite(last) || now - last >= MIN_GAP_MS;
}

/**
 * Prints the invitation when it is due; returns whether it did. `event` is
 * `install` or `update`. Never throws, and a count that cannot be saved
 * prints nothing: it would come back on every run.
 */
function showStarNotice({ event, options = {}, logger, t, env = process.env, home = os.homedir(), now = Date.now(), stdout = process.stdout }) {
  try {
    if (!readByPerson({ options, env, stdout })) return false;
    if (invitationRefusal(env) || readPrefs(home).feedback.state === 'off') return false;
    const state = readState(home);
    if (!isDue({ event, state, now })) return false;
    writeFileAtomic(statePath(home), `${JSON.stringify({ shown: state.shown + 1, last_shown_at: new Date(now).toISOString() }, null, 2)}\n`);
  } catch {
    return false;
  }
  logger.log('');
  logger.log(t('star_notice.invite', { url: REPOSITORY_URL }));
  return true;
}

module.exports = { showStarNotice, REPOSITORY_URL, MIN_GAP_MS, MAX_SHOWN };
