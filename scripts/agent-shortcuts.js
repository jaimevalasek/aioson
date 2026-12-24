'use strict';

// Writes the short name of every agent (`/dev`) from its long command:
//   template/.claude/commands/aioson/agent/<id>.md → template/.claude/skills/aioson-<id>/SKILL.md
//
// Run it after adding an agent or editing a command wrapper:
//   node scripts/agent-shortcuts.js
// tests/agent-shortcuts.test.js fails while a shortcut is stale.

const fs = require('node:fs');
const path = require('node:path');
const { AGENT_DEFINITIONS } = require('../src/constants');
const { hasShortcut, shortcutPath, renderShortcut } = require('../src/lib/agent-shortcuts');

const TEMPLATE = path.join(__dirname, '..', 'template');

let written = 0;
for (const { id } of AGENT_DEFINITIONS.filter((agent) => hasShortcut(agent.id))) {
  const command = fs.readFileSync(path.join(TEMPLATE, '.claude', 'commands', 'aioson', 'agent', `${id}.md`), 'utf8');
  const file = path.join(TEMPLATE, shortcutPath(id));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, renderShortcut(id, command), 'utf8');
  written += 1;
}
console.log(`agent-shortcuts: ${written} written`);
