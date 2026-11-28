'use strict';

// Two AIOSON Play tabs on one folder (measured 2026-11-28): each tab kept its
// own feature, but the "another session is on it" notice read only host-chat
// records, project-pulse.md named the other tab's feature to an agent that
// read it raw, and a new conversation was told nothing. These tests drive the
// same shape with real live sessions (live:start --no-launch).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createTranslator } = require('../src/i18n');
const { runLiveStart, runLiveClose } = require('../src/commands/live');
const { bindSessionFeature, liveSessionDir } = require('../src/lib/session-feature');
const { otherActiveFronts, describeFront } = require('../src/lib/open-fronts');
const { runPulseUpdate } = require('../src/commands/pulse-update');
const { resolveActiveFeature } = require('../src/commands/feature-current');
const { buildRecapResponse } = require('../src/commands/hooks-recap');
const { buildClaudeHooks, buildCodexHooks } = require('../src/commands/hooks-install');

const silent = { log() {}, error() {} };
const { t: tr } = createTranslator('en');
const LIVE_VARS = ['AIOSON_LIVE_SESSION_KEY', 'AIOSON_LIVE_SESSION', 'AIOSON_PLAY'];

const sessionEnv = (key) => ({ AIOSON_LIVE_SESSION_KEY: key, AIOSON_LIVE_SESSION: key });

async function makeProject(features) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-fronts-'));
  await fs.mkdir(path.join(dir, '.aioson', 'context'), { recursive: true });
  await fs.writeFile(path.join(dir, '.aioson', 'config.md'), '# project\n', 'utf8');
  const rows = features.map(([slug, status]) => `| ${slug} | ${status} | 2026-11-27 | |`).join('\n');
  await fs.writeFile(path.join(dir, '.aioson', 'context', 'features.md'), `# Features\n\n| slug | status | started | completed |\n|---|---|---|---|\n${rows}\n`, 'utf8');
  return dir;
}

async function openTab(dir, key, feature) {
  await runLiveStart({
    args: [dir],
    options: { tool: 'claude', 'tool-bin': process.execPath, 'no-launch': true, json: true, session: key, 'own-session': true, 'no-health-check': true, 'no-health': true },
    logger: silent,
    t: tr
  });
  if (feature) await bindSessionFeature(dir, feature, { env: sessionEnv(key) });
}

const closeTab = (dir, key) => runLiveClose({ args: [dir], options: { session: key, json: true, 'no-health': true }, logger: silent, t: tr });

// The suite may run inside a launched session: its variables must not make a fixture tab "own".
async function withoutLiveEnv(fn) {
  const saved = Object.fromEntries(LIVE_VARS.map((name) => [name, process.env[name]]));
  for (const name of LIVE_VARS) delete process.env[name];
  try {
    return await fn();
  } finally {
    for (const [name, value] of Object.entries(saved)) if (value !== undefined) process.env[name] = value;
  }
}

test('each Play tab sees the other tab\'s front, never its own; a closed or silent tab is no front', async () => {
  await withoutLiveEnv(async () => {
    const dir = await makeProject([['ai-assisted-deploy', 'in_progress'], ['vps-server-setup', 'in_progress']]);
    try {
      await openTab(dir, 'play-87be', 'ai-assisted-deploy');
      await openTab(dir, 'play-4cae', 'vps-server-setup');
      const fromDeploy = await otherActiveFronts(dir, { env: sessionEnv('play-87be') });
      assert.deepEqual(fromDeploy.map((front) => [front.kind, front.feature]), [['live', 'vps-server-setup']]);
      assert.match(describeFront(fromDeploy[0]), /^another live session(?:, @[\w-]+)?, \d+ min ago$/);
      assert.equal(describeFront({ kind: 'live', agent: 'aioson', minutes_ago: 3 }), 'another live session, 3 min ago', 'the generic name says nothing');
      assert.equal(describeFront({ kind: 'live', agent: 'dev', minutes_ago: 3 }), 'another live session, @dev, 3 min ago');
      assert.deepEqual((await otherActiveFronts(dir, { env: sessionEnv('play-4cae') })).map((front) => front.feature), ['ai-assisted-deploy']);
      assert.equal((await otherActiveFronts(dir, { env: {} })).length, 2, 'a plain terminal sees both');

      // A tab whose state nobody touched for longer than the window is a session that died.
      const { resolveRuntimePaths } = require('../src/runtime-store');
      const stale = liveSessionDir(resolveRuntimePaths(dir).runtimeDir, 'play-4cae');
      const old = new Date(Date.now() - 13 * 60 * 60 * 1000);
      for (const file of ['state.json', 'feature.json']) await fs.utimes(path.join(stale, file), old, old).catch(() => {});
      assert.deepEqual(await otherActiveFronts(dir, { env: sessionEnv('play-87be') }), []);

      await closeTab(dir, 'play-87be');
      assert.deepEqual(await otherActiveFronts(dir, { env: sessionEnv('play-4cae') }), [], 'a closed tab is no front');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

test('the pulse says which other fronts are open while there are any, and nothing once they are gone', async () => {
  await withoutLiveEnv(async () => {
    const dir = await makeProject([['ai-assisted-deploy', 'in_progress'], ['vps-server-setup', 'in_progress']]);
    const pulseFile = path.join(dir, '.aioson', 'context', 'project-pulse.md');
    try {
      await openTab(dir, 'play-87be', 'ai-assisted-deploy');
      await openTab(dir, 'play-4cae', 'vps-server-setup');
      // The briefing tab writes last — the pulse once named only its feature.
      await runPulseUpdate({ args: [dir], options: { json: true, agent: 'refiner', feature: 'vps-server-setup', action: 'refined' }, logger: silent, env: sessionEnv('play-4cae') });
      let pulse = await fs.readFile(pulseFile, 'utf8');
      assert.match(pulse, /^active_feature: vps-server-setup$/m);
      assert.match(pulse, /^open_fronts: "vps-server-setup, ai-assisted-deploy"$/m);
      assert.match(pulse, /^- \*\*Open fronts:\*\* vps-server-setup \(the session that wrote this pulse\); ai-assisted-deploy \(another live session(?:, @[\w-]+)?, \d+ min ago\) — several sessions work in this folder: each one's own feature is `aioson feature:current \.`/m);

      // The deploy tab moves the pulse back: it is told the feature it left is the other tab's.
      const moved = await runPulseUpdate({ args: [dir], options: { json: true, feature: 'ai-assisted-deploy' }, logger: silent, env: sessionEnv('play-87be') });
      assert.equal(moved.other_front.feature, 'vps-server-setup');
      assert.equal(moved.other_front.kind, 'live');
      assert.equal(moved.other_chat, undefined, 'other_chat stays for chats only');
      pulse = await fs.readFile(pulseFile, 'utf8');
      assert.equal((pulse.match(/Open fronts:/g) || []).length, 1, 'rewritten, never stacked');
      assert.match(pulse, /^open_fronts: "ai-assisted-deploy, vps-server-setup"$/m);

      await closeTab(dir, 'play-4cae');
      await runPulseUpdate({ args: [dir], options: { json: true, feature: 'ai-assisted-deploy' }, logger: silent, env: sessionEnv('play-87be') });
      pulse = await fs.readFile(pulseFile, 'utf8');
      assert.doesNotMatch(pulse, /open_fronts|Open fronts/, 'alone again: the file is as it always was');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

test('a tab that named no feature is never handed the pulse\'s feature when another tab is on it', async () => {
  await withoutLiveEnv(async () => {
    const dir = await makeProject([['ai-assisted-deploy', 'paused'], ['vps-server-setup', 'in_progress']]);
    try {
      await openTab(dir, 'play-4cae', 'vps-server-setup');
      await runPulseUpdate({ args: [dir], options: { json: true, feature: 'vps-server-setup' }, logger: silent, env: sessionEnv('play-4cae') });
      await openTab(dir, 'play-new', null);
      const fresh = await resolveActiveFeature(dir, { env: sessionEnv('play-new') });
      assert.equal(fresh.slug, '');
      assert.equal(fresh.ambiguous, true);
      assert.equal(fresh.source, 'session');
      assert.equal(fresh.held_by_other_session.feature, 'vps-server-setup');
      assert.equal(fresh.held_by_other_session.session, 'play-4cae');
      // Outside any session nothing changed: the pulse answers.
      assert.equal((await resolveActiveFeature(dir, { env: {} })).slug, 'vps-server-setup');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

test('a new conversation is told which other sessions work here, in each harness\'s shape; alone it is told nothing', async () => {
  await withoutLiveEnv(async () => {
    const dir = await makeProject([['ai-assisted-deploy', 'in_progress'], ['vps-server-setup', 'in_progress']]);
    try {
      assert.deepEqual(await buildRecapResponse(dir, { source: 'startup' }, { source: 'claude' }), {}, 'nobody else here: nothing');
      await openTab(dir, 'play-87be', 'ai-assisted-deploy');
      const claude = await buildRecapResponse(dir, { source: 'startup' }, { source: 'claude' });
      assert.equal(claude.hookSpecificOutput.hookEventName, 'SessionStart');
      assert.match(claude.hookSpecificOutput.additionalContext, /other sessions are working in this folder right now — ai-assisted-deploy \(another live session/);
      assert.match(claude.hookSpecificOutput.additionalContext, /do not continue, edit, commit or close them/);
      assert.match(claude.hookSpecificOutput.additionalContext, /aioson feature:current \. --json/);
      const codex = await buildRecapResponse(dir, { source: 'fork' }, { source: 'codex' });
      assert.match(codex.hookSpecificOutput.additionalContext, /ai-assisted-deploy/);
      const opencode = await buildRecapResponse(dir, null, { source: 'opencode', when: 'startup' });
      assert.match(opencode.additionalContext, /ai-assisted-deploy/);
      assert.deepEqual(await buildRecapResponse(dir, { source: 'something-else' }, { source: 'claude' }), {});
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

test('Claude Code and Codex install the start-of-conversation notice beside the compaction checkpoint', () => {
  const claude = buildClaudeHooks('dev').SessionStart;
  assert.deepEqual(claude.map((group) => group.matcher), ['compact', 'startup|resume|clear']);
  assert.match(claude[1].hooks[0].command, /^aioson hooks:recap "\$PWD" --agent='dev' --source='claude' --json/);
  const codex = buildCodexHooks('dev').SessionStart;
  assert.deepEqual(codex.map((group) => group.matcher), ['compact', 'startup|resume|clear|fork']);
  assert.equal(codex[1].hooks[0].commandWindows, 'aioson.cmd hooks:recap . --agent=dev --source=codex --json');
  assert.equal(codex[1].hooks[0].statusMessage, undefined, 'no status line at every start');
});
