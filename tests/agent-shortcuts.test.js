'use strict';

// The short name of every agent in Claude Code (`/dev` for `/aioson:agent:dev`):
// one generated skill per agent, that gives way to a project's own `/dev` and
// costs the model nothing. How Claude Code resolves the names was measured on
// 2.1.354; what this suite holds is the shape that behavior depends on.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { AGENT_DEFINITIONS } = require('../src/constants');
const { parseFrontmatter } = require('../src/preflight-engine');
const { installTemplate } = require('../src/installer');
const { hasShortcut, shortcutPath, renderShortcut } = require('../src/lib/agent-shortcuts');
const { agentFromPrompt, buildEventFromPayload } = require('../src/commands/hooks-emit');

const TEMPLATE = path.join(__dirname, '..', 'template');
const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const SHORT = AGENT_DEFINITIONS.map((agent) => agent.id).filter(hasShortcut);

// Claude Code's own commands and their aliases (code.claude.com/docs/en/commands,
// 2.1.354): a skill with one of these names would replace it in the terminal.
const CLAUDE_CODE_COMMANDS = `
  access add-dir advisor agents allowed-tools android app artifact-capabilities artifact-diagramming artifacts
  auto-mode-setup autocompact autofix-pr background batch bg big-bets branch btw buddy bug cd changelog checkpoint
  checkup chrome claude-api claude-approvals claude-in-chrome clear code-review color compact config context continue
  copy cost dataviz debug deep-research design design-sync desktop diff doctor effort eval-builder exit export fast
  feedback fewer-permission-prompts focus fork goal heapdump help hooks ide import init insights install-github-app
  install-slack-app ios keybindings list-agents login logout loop mcp memory mobile model motion new notifications
  output-style passes permissions plan plugin plugin-authoring powerup pr-comments privacy-settings proactive project
  quit radio rate-limit-options rc recap release-notes reload-plugins reload-skills remote-control remote-env rename
  reset restart resume review rewind routines run run-skill-generator sandbox schedule scroll-speed security-review
  settings setup-bedrock setup-vertex share ship ship-local simplify skill-doctor skills slides stats status statusline
  steward stickers stop subtask tags tasks team-onboarding teleport terminal-setup theme tui ultraplan ultrareview undo
  update update-config upgrade usage usage-credits verify vim voice web-setup whiteboard workflow-authoring workflows
`.trim().split(/\s+/);

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-shortcuts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function write(dir, rel, content) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// The person's own Claude Code folder, away from this machine's.
function claudeHome(t) {
  const before = process.env.CLAUDE_CONFIG_DIR;
  const home = tmp(t);
  process.env.CLAUDE_CONFIG_DIR = home;
  t.after(() => {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
  });
  return home;
}

test('every agent but @help ships a short command, generated from its long one', () => {
  const missing = AGENT_DEFINITIONS.map((agent) => agent.id).filter((id) => !SHORT.includes(id));
  assert.deepEqual(missing, ['help'], '`/help` stays Claude Code\'s own');
  for (const id of SHORT) {
    const long = read(TEMPLATE, `.claude/commands/aioson/agent/${id}.md`);
    assert.equal(read(TEMPLATE, shortcutPath(id)), renderShortcut(id, long), `${id}: stale shortcut — run node scripts/agent-shortcuts.js`);
  }
  const folders = fs.readdirSync(path.join(TEMPLATE, '.claude', 'skills')).sort();
  assert.deepEqual(folders, SHORT.map((id) => `aioson-${id}`).sort(), 'no folder without an agent, none at a name a project could use');
});

test('a shortcut answers to the bare name, activates the same agent and stays out of the model\'s list', () => {
  for (const id of SHORT) {
    const text = read(TEMPLATE, shortcutPath(id));
    const meta = parseFrontmatter(text);
    assert.equal(meta.name, id);
    assert.equal(String(meta['disable-model-invocation']), 'true', `${id}: visible to the model it would cost context in every conversation`);
    assert.ok(text.includes(`Read \`.aioson/agents/${id}.md\``), `${id}: reads its instruction file`);
    assert.ok(text.trimEnd().endsWith('$ARGUMENTS'), `${id}: passes the request on`);
    assert.doesNotMatch(text, /Usage: \/aioson:agent:/, `${id}: its help teaches the short name`);
  }
});

test('no short name takes the place of a command of Claude Code', () => {
  assert.deepEqual(SHORT.filter((id) => CLAUDE_CODE_COMMANDS.includes(id)), []);
});

test('install and update bring the shortcuts and leave the project\'s own /dev alone', async (t) => {
  const dir = tmp(t);
  const own = { '.claude/commands/dev.md': 'Our own /dev command.\n', '.claude/skills/qa/SKILL.md': '---\nname: qa\n---\nOur own /qa skill.\n' };
  for (const [rel, body] of Object.entries(own)) write(dir, rel, body);
  await installTemplate(dir, { mode: 'install' });
  assert.equal(read(dir, shortcutPath('dev')), read(TEMPLATE, shortcutPath('dev')));

  fs.rmSync(path.join(dir, '.claude/skills/aioson-product'), { recursive: true });
  await installTemplate(dir, { mode: 'update' });
  assert.ok(fs.existsSync(path.join(dir, shortcutPath('product'))), 'a project installed before them gets them on update');
  for (const [rel, body] of Object.entries(own)) assert.equal(fs.readFileSync(path.join(dir, rel), 'utf8'), body, `${rel} is the project's`);
});

test('a project that does not use Claude Code gets none', async (t) => {
  const dir = tmp(t);
  await installTemplate(dir, { mode: 'install', installProfile: { tools: ['codex'], uses: ['development'], design: 'none', locale: 'en' } });
  assert.equal(fs.existsSync(path.join(dir, '.claude', 'skills')), false);
});

test('the short name records the agent, unless the project or the person has a command by that name', (t) => {
  const home = claudeHome(t);
  const dir = tmp(t);
  const typed = (prompt, source = 'claude') => buildEventFromPayload({ hook_event_name: 'UserPromptSubmit', prompt, session_id: 'S1' }, source, dir)?.message ?? null;

  assert.equal(typed('/dev fix the login'), '@dev');
  assert.equal(typed('/aioson-dev fix the login'), '@dev');
  assert.equal(typed('/help'), null);

  write(dir, '.claude/commands/dev.md', 'Our own /dev.\n');
  write(dir, '.claude/skills/qa/SKILL.md', 'Our own /qa.\n');
  write(home, 'commands/planner.md', 'My /planner.\n');
  write(home, 'skills/tester/SKILL.md', 'My /tester.\n');
  for (const name of ['dev', 'qa', 'planner', 'tester']) {
    assert.equal(typed(`/${name} go`), null, `/${name} is not the agent here`);
    assert.equal(typed(`/aioson:agent:${name} go`), `@${name}`, 'the long name always is');
    assert.equal(typed(`/aioson-${name} go`), `@${name}`);
  }
  assert.equal(typed('@dev go'), '@dev', 'a mention is not a slash command');
  assert.equal(typed('/dev go', 'opencode'), '@dev', 'Claude Code\'s folders say nothing about another tool');
});

test('a short command handed over already expanded is recorded too', () => {
  assert.equal(agentFromPrompt('<command-message>dev</command-message>\n<command-name>/dev</command-name>'), '@dev');
  assert.equal(agentFromPrompt('<command-message>aioson-dev</command-message>\n<command-name>/aioson-dev</command-name>'), '@dev');
  assert.equal(agentFromPrompt('<command-name>/help</command-name>'), null);
});
