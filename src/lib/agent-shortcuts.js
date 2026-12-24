'use strict';

/**
 * The short name of an agent in Claude Code: `/dev` next to `/aioson:agent:dev`.
 *
 * Each agent ships a skill in a folder of its own, `.claude/skills/aioson-<id>/`,
 * whose `name:` is the short name. Claude Code resolves the conflicts by itself
 * (measured on 2.1.354): `/dev` runs the shortcut while nothing else is called
 * `dev`; a command or skill the project (or the person) already has keeps the
 * name, and the agent still answers to `/aioson-dev` and `/aioson:agent:dev`.
 * So the installer needs no conflict check, and never writes at a path a
 * project's own `/dev` could live at.
 *
 * `disable-model-invocation: true` keeps the shortcut for the person: the model
 * reads no second description per agent (955 tokens a conversation otherwise)
 * and keeps handing over through the long command.
 *
 * The files are generated from the long commands (scripts/agent-shortcuts.js).
 */

const fs = require('node:fs');
const path = require('node:path');
const { configPaths } = require('./hook-settings-files');

// `/help` is Claude Code's own; its agent keeps only the long name.
const WITHOUT_SHORTCUT = new Set(['help']);

function hasShortcut(agentId) {
  return !WITHOUT_SHORTCUT.has(agentId);
}

/** The shortcut's file, relative to the project (or template) root. */
function shortcutPath(agentId) {
  return `.claude/skills/aioson-${agentId}/SKILL.md`;
}

/** The shortcut's text, from the text of the agent's long command. */
function renderShortcut(agentId, commandText) {
  const text = String(commandText).replace(/\r\n/g, '\n');
  if (!text.startsWith('---\ndescription: ')) throw new Error(`Unexpected command frontmatter for ${agentId}`);
  return text
    .replace('---\n', `---\nname: ${agentId}\ndisable-model-invocation: true\n`)
    .replace(new RegExp(`^Usage: /aioson:agent:${agentId}(.*)$`, 'm'), (_line, args) => `Usage: /${agentId}${args} (/aioson-${agentId} when this project has its own /${agentId})`);
}

/** Whether `/name` in Claude Code is the project's (or the person's) own command, not the shortcut. */
function isOwnClaudeCommand(targetDir, name) {
  const roots = [path.join(targetDir, '.claude'), path.dirname(configPaths().claude)];
  return roots.some((root) => fs.existsSync(path.join(root, 'commands', `${name}.md`))
    || fs.existsSync(path.join(root, 'skills', name, 'SKILL.md')));
}

module.exports = { hasShortcut, shortcutPath, renderShortcut, isOwnClaudeCommand };
