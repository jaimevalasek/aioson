'use strict';

// The checks the owner set aside, read. One register for the project, outside
// the feature folders: a check to try again has to outlive the feature it came
// from. Who may write it, and when, is in external-decisions.js.
const { readProjectFile } = require('./plan-document');

const WAIVERS_PATH = '.aioson/context/external-waivers.json';

async function readWaivers(root) {
  let text;
  try { text = await readProjectFile(root, WAIVERS_PATH); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  let stored;
  try { stored = JSON.parse(text); }
  catch (error) { throw new Error('Unreadable ' + WAIVERS_PATH + ': ' + error.message, { cause: error }); }
  if (stored?.schema_version !== 1 || !Array.isArray(stored.items)) throw new Error('Unreadable ' + WAIVERS_PATH + ': unknown shape');
  return stored.items;
}

/** The waivers that still release a check of this delivery: one tried again that failed is owed again. */
async function waiversOf(root, slug) {
  return new Map((await readWaivers(root)).filter(item => item.feature === slug && item.settled?.result !== 'fail').map(item => [item.id, item]));
}

/** The checks the owner asked to try again and nobody has settled yet. */
async function openRechecks(root) {
  return (await readWaivers(root)).filter(item => item.mode === 'recheck' && !item.settled);
}

module.exports = { WAIVERS_PATH, readWaivers, waiversOf, openRechecks };
