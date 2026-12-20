'use strict';

/**
 * What in a squad's folder is the squad, and what is this project's.
 *
 * `.aioson/squads/<slug>/` holds both: the package someone else installs, and
 * what running it here left behind. Every way out of the project —
 * squad:export, squad:publish, the app package of system:publish — asks here,
 * so a new file of the second kind is named once. `learnings/` is not on the
 * list: what the squad learned is the squad, and its index is part of the
 * package contract.
 */

const fs = require('node:fs');
const path = require('node:path');
const { recordsInPackage } = require('./squad-usage-record');

// Top-level entries of the folder written by a run, by a command that runs it
// or by the agents the dashboard watches.
const PROJECT_STATE = new Set([
  // Session plans with their delivered outputs and evidence, the legacy bus,
  // events other squads delivered.
  'sessions', 'bus', 'inbox',
  // Where the last session stopped; a missing STATE.md reads as a fresh squad.
  'STATE.md', 'recovery-context.md', 'last-handoff.json',
  // What the runs here taught each agent, phase briefs of this project's plan,
  // the prepared team and the agents' git worktrees.
  'agent-memory', 'briefs', 'team-config', 'worktrees',
  // Measurements and live processes.
  'token-usage.json', 'context-monitor.json', 'daemon-alive.json', 'processes', 'logs',
  // Files people attached, and the accounts of this project's connectors:
  // `squad:mcp configure` keeps the token it is given there.
  'attachments', 'integrations'
]);

// `tasks/` is the package's; the review of one task's diff beside it is not.
const HUNK_REVIEW = 'hunk-review.json';
const HUNK_REVIEW_RE = /^tasks\/[^/]+\/hunk-review\.json$/;

const SQUAD_ENTRY_RE = /(?:^|\/)\.aioson\/squads\/[^/]+\/(.+)$/;

/** True for `<anything>/.aioson/squads/<slug>/<entry>` when the entry itself is this project's. */
function isSquadProjectState(relPath) {
  const entry = SQUAD_ENTRY_RE.exec(relPath)?.[1];
  return Boolean(entry) && (PROJECT_STATE.has(entry) || HUNK_REVIEW_RE.test(entry));
}

function taskNames(squadDir) {
  try { return fs.readdirSync(path.join(squadDir, 'tasks')); } catch { return []; }
}

/** The entries of one squad that stay in this project, relative to its folder; only those that exist. */
function projectStateOf(targetDir, slug) {
  const squadDir = path.join(path.resolve(targetDir || '.'), '.aioson', 'squads', slug);
  const reviews = taskNames(squadDir).map((task) => `tasks/${task}/${HUNK_REVIEW}`);
  // The usage record last: the manifest may place it anywhere in the folder.
  return [...new Set([...PROJECT_STATE, ...reviews, ...recordsInPackage(targetDir, slug)])]
    .filter((entry) => fs.existsSync(path.join(squadDir, entry)));
}

module.exports = { isSquadProjectState, projectStateOf };
