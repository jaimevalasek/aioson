'use strict';

// Two AIOSON Play tabs on one folder (measured 2026-11-28): each tab kept its
// own feature, but the "another session is on it" notice read only host-chat
// records, project-pulse.md named the other tab's feature to an agent that
// read it raw, and a new conversation was told nothing. These tests drive the
// same shape with real live sessions (live:start --no-launch).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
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
      assert.match(claude.hookSpecificOutput.additionalContext, /An explicit feature request or phase kickoff selects the work for this conversation/);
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

// ── The aioson binary, run the way a host runs it: only the variables given, a temporary home.
const CLI = path.join(__dirname, '..', 'bin', 'aioson.js');
const HOST_VARS = /^(CLAUDE|CODEX|OPENCODE|ANTIGRAVITY|AIOSON_LIVE|AIOSON_PLAY|AIOSON_PARENT|AIOSON_FEATURE)/i;
const TEMP_HOME = fsSync.mkdtempSync(path.join(os.tmpdir(), 'aioson-fronts-home-'));
test.after(() => fsSync.rmSync(TEMP_HOME, { recursive: true, force: true }));

function hostEnv(vars = {}) {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) if (!HOST_VARS.test(name)) env[name] = value;
  return {
    ...env,
    HOME: TEMP_HOME,
    USERPROFILE: TEMP_HOME,
    XDG_CONFIG_HOME: path.join(TEMP_HOME, '.config'),
    AIOSON_PROJECT_REGISTRY: 'false',
    AIOSON_OPERATOR_MEMORY: 'false',
    AIOSON_OUTCOME_SHARE: 'off',
    ...vars
  };
}

function cli(dir, argv, env, input = '') {
  const result = spawnSync(process.execPath, [CLI, argv[0], dir, ...argv.slice(1)], { env, input, encoding: 'utf8', timeout: 60000 });
  let json;
  try { json = JSON.parse(result.stdout); } catch { json = null; }
  return { status: result.status, json, stdout: result.stdout, stderr: result.stderr };
}

// What a SessionStart hook receives on stdin.
const sessionStart = (sessionId, source) => JSON.stringify({ session_id: sessionId, source, hook_event_name: 'SessionStart' });
const recap = (dir, env, payload, source = 'claude') => cli(dir, ['hooks:recap', '--agent=dev', `--source=${source}`, '--json'], env, payload);
const noticeOf = (response) => (response && response.hookSpecificOutput ? response.hookSpecificOutput.additionalContext : '') || '';

async function withContext(dir) {
  await fs.writeFile(path.join(dir, '.aioson', 'context', 'project.context.md'), '---\nproject_name: "fronts"\nproject_type: "web_app"\nprofile: "developer"\nframework: "Node.js"\nframework_installed: true\nclassification: "SMALL"\naioson_version: "1.85.0"\ninteraction_language: "en"\nconversation_language: "en"\n---\n\n# Project\n', 'utf8');
  return dir;
}

test('R2-F1 after /clear the same Claude Code process keeps its own feature; another process, or a later one on a reused pid, never inherits it', async () => {
  const dir = await makeProject([['checkout-flow', 'in_progress']]);
  try {
    // Measured on Claude Code 2.1.322: /clear changes CLAUDE_CODE_SESSION_ID inside one process; CLAUDE_PID stays.
    const before = hostEnv({ CLAUDE_CODE_SESSION_ID: '81c5f4f2-a', CLAUDE_PID: '58548' });
    const after = hostEnv({ CLAUDE_CODE_SESSION_ID: '56769246-b', CLAUDE_PID: '58548' });
    assert.deepEqual(recap(dir, before, sessionStart('81c5f4f2-a', 'startup')).json, {});
    assert.equal(cli(dir, ['pulse:update', '--feature=checkout-flow', '--json'], before).json.ok, true);

    const cleared = recap(dir, after, sessionStart('56769246-b', 'clear'));
    assert.deepEqual(cleared.json, {}, `its own feature is no other session's: ${noticeOf(cleared.json)}`);
    const current = cli(dir, ['feature:current', '--json'], after).json;
    assert.equal(current.slug, 'checkout-flow', JSON.stringify(current));
    assert.equal(current.source, 'chat');

    // Another Claude Code process is another chat: told about the feature, and its /clear inherits nothing.
    const other = hostEnv({ CLAUDE_CODE_SESSION_ID: 'c-1', CLAUDE_PID: '777' });
    assert.match(noticeOf(recap(dir, other, sessionStart('c-1', 'startup')).json), /checkout-flow \(a claude chat/);
    const otherCleared = hostEnv({ CLAUDE_CODE_SESSION_ID: 'c-2', CLAUDE_PID: '777' });
    assert.match(noticeOf(recap(dir, otherCleared, sessionStart('c-2', 'clear')).json), /checkout-flow \(a claude chat/);
    const otherCurrent = cli(dir, ['feature:current', '--json'], otherCleared).json;
    assert.equal(otherCurrent.slug, '');
    assert.equal(otherCurrent.held_by_other_chat.feature, 'checkout-flow');

    // A later process that got the same pid starts anew: its /clear inherits nothing either.
    const reused = hostEnv({ CLAUDE_CODE_SESSION_ID: 'd-1', CLAUDE_PID: '58548' });
    recap(dir, reused, sessionStart('d-1', 'startup'));
    const reusedCleared = hostEnv({ CLAUDE_CODE_SESSION_ID: 'd-2', CLAUDE_PID: '58548' });
    assert.match(noticeOf(recap(dir, reusedCleared, sessionStart('d-2', 'clear')).json), /checkout-flow \(a claude chat/);
    assert.equal(cli(dir, ['feature:current', '--json'], reusedCleared).json.slug, '');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('F01 a SessionStart whose environment lacks the chat id takes it from the payload, and a nested chat keeps its own scope', async () => {
  const dir = await makeProject([['alpha', 'in_progress'], ['beta', 'in_progress']]);
  try {
    cli(dir, ['pulse:update', '--feature=alpha', '--json'], hostEnv({ CLAUDE_CODE_SESSION_ID: 'outer' }));
    cli(dir, ['pulse:update', '--feature=beta', '--json'], hostEnv({ CLAUDE_CODE_SESSION_ID: 'outer', CODEX_THREAD_ID: 'inner' }));
    // The outer Claude chat resumed, its hook given only the payload: its own feature is no other session's.
    const outer = recap(dir, hostEnv({}), sessionStart('outer', 'resume'));
    assert.doesNotMatch(noticeOf(outer.json), /alpha \(/);
    assert.match(noticeOf(outer.json), /This session is on alpha\./);
    assert.match(noticeOf(outer.json), /beta \(a claude\+codex chat/);
    // The Codex chat started from it: the outer id comes from the environment, its own from the payload.
    const inner = recap(dir, hostEnv({ CLAUDE_CODE_SESSION_ID: 'outer' }), sessionStart('inner', 'startup'), 'codex');
    assert.doesNotMatch(noticeOf(inner.json), /beta \(/);
    assert.match(noticeOf(inner.json), /alpha \(a claude chat/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('R2-F2 F02 a tab that named no feature is never bound to the feature another tab holds — with or without a pulse — until it names one', async () => {
  await withoutLiveEnv(async () => {
    const dir = await withContext(await makeProject([['vps-server-setup', 'in_progress']]));
    const stateFile = path.join(dir, '.aioson', 'context', 'workflow.state.json');
    try {
      await openTab(dir, 'play-tab-1', 'vps-server-setup');
      await openTab(dir, 'play-tab-2', null);
      const tab2 = hostEnv(sessionEnv('play-tab-2'));

      // No pulse: the single feature in progress is tab 1's.
      const current = cli(dir, ['feature:current', '--json'], tab2).json;
      assert.equal(current.slug, '', JSON.stringify(current));
      assert.equal(current.ambiguous, true);
      assert.equal(current.held_by_other_session.feature, 'vps-server-setup');

      for (const pulse of [false, true]) {
        if (pulse) cli(dir, ['pulse:update', '--feature=vps-server-setup', '--json'], hostEnv(sessionEnv('play-tab-1')));
        const status = cli(dir, ['workflow:status', '--json'], tab2).json;
        assert.equal(status.featureSlug, null, `pulse=${pulse}: ${JSON.stringify(status.binding)}`);
        assert.equal(status.binding.source, 'held');
        assert.equal(status.binding.held.feature, 'vps-server-setup');
        const next = cli(dir, ['workflow:next', '--json'], tab2);
        assert.equal(next.status, 1, next.stdout.slice(0, 400));
        assert.equal(next.json.error.code, 'workflow_feature_held');
        assert.match(next.json.error.message, /--expect-feature=<slug>/);
        assert.equal(fsSync.existsSync(stateFile), false, 'the other tab\'s workflow is left as it was');
      }

      // The owner said which: the tab names it, and the workflow follows.
      const confirmed = cli(dir, ['workflow:next', '--expect-feature=vps-server-setup', '--json'], tab2);
      assert.equal(confirmed.status, 0, confirmed.stdout.slice(0, 400));
      assert.equal(confirmed.json.featureSlug || confirmed.json.state.featureSlug, 'vps-server-setup');
      // A terminal of its own reads the project as it always did.
      assert.equal(cli(dir, ['workflow:status', '--json'], hostEnv({})).json.featureSlug, 'vps-server-setup');
    } finally {
      await closeTab(dir, 'play-tab-1').catch(() => {});
      await closeTab(dir, 'play-tab-2').catch(() => {});
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

test('a fresh Codex thread and a Play tab resume the named phase while its previous chat is still recorded', async (t) => {
  const dir = await withContext(await makeProject([['orders', 'in_progress'], ['billing', 'in_progress']]));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const ctx = path.join(dir, '.aioson', 'context');
  await fs.writeFile(path.join(ctx, 'implementation-plan-orders.md'), '# Plan\n\n## Phase 1 — Create\n\nFirst step.\n\n## Phase 2 — Edit\n\nSecond step.\n');
  const previous = hostEnv({ CODEX_THREAD_ID: 'phase-one' });
  const product = hostEnv({ CODEX_THREAD_ID: 'product' });
  // Even a pulse naming a free feature cannot assign that work to the new
  // chat while someone is implementing the other one.
  cli(dir, ['pulse:update', '--feature=billing', '--json'], hostEnv({}));
  cli(dir, ['context:brief', '--feature=orders', '--agent=dev', '--json'], previous);
  const fresh = hostEnv({ CODEX_THREAD_ID: 'phase-two' });
  assert.equal(cli(dir, ['feature:current', '--json'], fresh).json.ambiguous, true);
  assert.equal(cli(dir, ['workflow:next', '--json'], fresh).json.error.code, 'workflow_feature_held');
  cli(dir, ['context:brief', '--agent=product', '--feature=billing', '--json'], product);
  cli(dir, ['pulse:update', '--feature=orders', '--json'], previous);
  const originalPulse = await fs.readFile(path.join(ctx, 'project-pulse.md'), 'utf8');
  const kickoff = cli(dir, ['session:kickoff', '--agent=dev', '--feature=orders', '--phase=2', '--tool=codex', '--json'], previous);
  assert.equal(kickoff.status, 0);
  const args = kickoff.json.kickoff.match(/`aioson ([^`]+)`/)[1].split(' ').filter((arg) => arg !== '.');
  // Product can inspect the other feature's phase without switching work.
  const inspect = args.filter((arg) => arg !== '--resume');
  assert.equal(cli(dir, [...inspect, '--json'], product).json.ok, true);
  assert.equal(cli(dir, ['feature:current', '--json'], product).json.slug, 'billing');
  await openTab(dir, 'phase-two', null);
  for (const env of [fresh, hostEnv(sessionEnv('phase-two'))]) {
    const current = () => cli(dir, ['feature:current', '--json'], env).json;
    assert.equal(current().ambiguous, true);
    assert.equal(cli(dir, [...inspect, '--json'], env).json.ok, true);
    assert.equal(current().ambiguous, true, 'inspecting a capsule left the session unbound');
    assert.equal(cli(dir, [...args.map((arg) => arg === '--phase=2' ? '--phase=99' : arg), '--json'], env).json.ok, false);
    assert.equal(current().ambiguous, true, 'an invalid phase left the session unbound');
    const resumed = cli(dir, [...args, '--json'], env);
    assert.equal(resumed.status, 0, resumed.stdout);
    assert.deepEqual(resumed.json.binding, { bound: true, feature: 'orders' });
    assert.match(resumed.json.capsule, /Second step/);
    assert.equal(current().slug, 'orders');
    assert.equal(current().ambiguous, false);
  }
  assert.equal(cli(dir, ['feature:current', '--json'], product).json.slug, 'billing');
  assert.equal(await fs.readFile(path.join(ctx, 'project-pulse.md'), 'utf8'), originalPulse);
});

test('workflow:status in a tab whose feature is held names the held feature and suggests naming one, never "not initialized"', async () => {
  await withoutLiveEnv(async () => {
    const dir = await withContext(await makeProject([['vps-server-setup', 'in_progress'], ['billing-export', 'paused']]));
    try {
      await openTab(dir, 'play-tab-1', 'vps-server-setup');
      await openTab(dir, 'play-tab-2', null);
      const tab2 = hostEnv(sessionEnv('play-tab-2'));

      const ctx = path.join(dir, '.aioson', 'context');
      await fs.writeFile(path.join(ctx, 'project-pulse.md'), '---\nactive_feature: (none)\nnext_recommendation: "@product start the next feature"\n---\n');
      const devState = feature => `---\nactive_feature: ${feature}\nactive_phase: 7\nstatus: in_progress\nnext_step: Verify the live pilot\n---\n`;
      await fs.writeFile(path.join(ctx, 'dev-state.md'), devState('another-feature'));
      assert.equal(cli(dir, ['workflow:status', '--json'], tab2).json.suggestion.checkpoint, null);
      const own = path.join(ctx, 'features', 'vps-server-setup');
      await fs.mkdir(own, { recursive: true });
      await fs.writeFile(path.join(own, 'dev-state.md'), devState('vps-server-setup'));
      const status = cli(dir, ['workflow:status', '--json'], tab2).json;
      assert.equal(status.binding.source, 'held', JSON.stringify(status.binding));
      assert.equal(status.suggestion.action, 'choose_feature', JSON.stringify(status.suggestion));
      assert.equal(status.suggestion.agent, null);
      assert.deepEqual(status.suggestion.checkpoint, { feature: 'vps-server-setup', phase: '7', next_step: 'Verify the live pilot' });
      assert.equal(cli(dir, ['feature:current', '--json'], tab2).json.ambiguous, true);
      assert.equal(cli(dir, ['workflow:status', '--repair', '--json'], tab2).json.suggestion.action, 'choose_feature');
      assert.match(status.suggestion.reason, /vps-server-setup/);
      assert.match(status.suggestion.reason, /Use the feature from the request or phase kickoff/);
      assert.match(status.suggestion.command, /^aioson workflow:next \. --expect-feature=<slug> --tool=/);

      const human = cli(dir, ['workflow:status'], tab2);
      assert.equal(human.status, 0, human.stderr);
      assert.match(human.stdout, /^Mode: not bound — held feature: vps-server-setup \(the front of another live session/m);
      assert.doesNotMatch(human.stdout, /^Mode: project/m);
      assert.doesNotMatch(human.stdout, /Workflow state is not initialized yet/);
      assert.match(human.stdout, /aioson workflow:next \. --expect-feature=<slug>/);
      assert.match(human.stdout, /Last DEV checkpoint for vps-server-setup \(phase 7\): Verify the live pilot/);

      const suggest = cli(dir, ['workflow:status', '--suggest'], tab2);
      assert.match(suggest.stdout, /^Suggested next action: choose_feature$/m);
    } finally {
      await closeTab(dir, 'play-tab-1').catch(() => {});
      await closeTab(dir, 'play-tab-2').catch(() => {});
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

test('a fresh status overview lists available features without choosing the last row or repairing it', async t => {
  const dir = await withContext(await makeProject([['orders', 'in_progress'], ['billing', 'in_progress']]));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = hostEnv({ CODEX_THREAD_ID: 'new-overview' });
  for (const flags of [[], ['--repair']]) {
    const status = cli(dir, ['workflow:status', '--json', ...flags], env).json;
    assert.equal(status.suggestion.action, 'choose_feature');
    assert.equal(status.suggestion.agent, null);
    assert.equal(status.state, null);
    assert.deepEqual(status.binding.candidates, ['orders', 'billing']);
  }
  assert.equal(fsSync.existsSync(path.join(dir, '.aioson', 'context', 'workflow.state.json')), false);
  const next = cli(dir, ['workflow:next', '--json'], env);
  assert.equal(next.json.error.code, 'workflow_feature_required');
  assert.equal(fsSync.existsSync(path.join(dir, '.aioson', 'context', 'workflow.state.json')), false);
  const chosen = cli(dir, ['workflow:next', '--expect-feature=orders', '--json'], hostEnv());
  assert.equal(chosen.json.featureSlug, 'orders', chosen.stdout);
});

test('concurrent workflow activations preserve both features across the shared binding', async t => {
  const dir = await withContext(await makeProject([['orders', 'in_progress'], ['billing', 'in_progress']]));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const run = require('node:util').promisify(require('node:child_process').execFile);
  const features = ['orders', 'billing'];
  await Promise.all(features.map(async slug => {
    const { stdout } = await run(process.execPath, [CLI, 'workflow:next', dir, '--expect-feature=' + slug, '--json'],
      { env: hostEnv({ CODEX_THREAD_ID: 'concurrent-' + slug }), timeout: 60000 });
    assert.equal(JSON.parse(stdout).featureSlug, slug);
  }));
  const state = async (...parts) => JSON.parse(await fs.readFile(path.join(dir, '.aioson', 'context', ...parts, 'workflow.state.json'), 'utf8'));
  const live = await state();
  const other = features.find(slug => slug !== live.featureSlug);
  const parked = await state('features', other);
  assert.equal(parked.featureSlug, other);
  assert.equal(parked.current, 'product');
  assert.equal(live.current, 'product');
});

test('R2-F3 a lane worker is never told the feature it was dispatched for is another session\'s, and feature:current answers that feature', async (t) => {
  await withoutLiveEnv(async () => {
    const dir = await makeProject([['billing-export', 'in_progress'], ['other-feature', 'in_progress']]);
    try {
      await openTab(dir, 'supervisor-tab', 'billing-export');
      // The environment the adapter hands the worker.
      const out = path.join(dir, 'lane-env.json');
      const { createAdapter } = require('../src/agent-execution/adapters/base');
      const adapter = createAdapter('claude', () => ['-e', `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify({ session: process.env.AIOSON_LIVE_SESSION || null, parent: process.env.AIOSON_PARENT_SESSION || null, feature: process.env.AIOSON_FEATURE || null }))`]);
      adapter.probe = () => ({ external_process: true, executable: process.execPath, source: 'test' });
      process.env.AIOSON_LIVE_SESSION_KEY = 'supervisor-tab';
      process.env.AIOSON_LIVE_SESSION = 'supervisor-tab';
      t.after(() => { delete process.env.AIOSON_LIVE_SESSION_KEY; delete process.env.AIOSON_LIVE_SESSION; });
      const result = await adapter.execute({ mode: 'external', model: 'x', cwd: dir, prompt_text: 'x', timeout: 20000, spawn_context: { feature: 'billing-export', unit: 'u1' } });
      delete process.env.AIOSON_LIVE_SESSION_KEY;
      delete process.env.AIOSON_LIVE_SESSION;
      assert.equal(result.ok, true, JSON.stringify(result));
      const lane = JSON.parse(await fs.readFile(out, 'utf8'));
      assert.deepEqual(lane, { session: 'none', parent: 'supervisor-tab', feature: 'billing-export' });

      const worker = hostEnv({ AIOSON_LIVE_SESSION: lane.session, AIOSON_PARENT_SESSION: lane.parent, AIOSON_FEATURE: lane.feature, CLAUDE_CODE_SESSION_ID: 'worker-1' });
      assert.deepEqual(recap(dir, worker, sessionStart('worker-1', 'startup')).json, {}, 'the supervisor is no other session to its worker');
      const current = cli(dir, ['feature:current', '--json'], worker).json;
      assert.equal(current.slug, 'billing-export', JSON.stringify(current));
      assert.equal(current.source, 'lane');

      // Another tab is still another session to the worker.
      await openTab(dir, 'other-tab', 'other-feature');
      const notice = noticeOf(recap(dir, worker, sessionStart('worker-1', 'startup')).json);
      assert.match(notice, /other-feature \(another live session/);
      assert.doesNotMatch(notice, /billing-export \(/);
    } finally {
      for (const key of ['supervisor-tab', 'other-tab']) await closeTab(dir, key).catch(() => {});
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

test('R2-F3 a worker dispatched from a host chat names that chat its parent and never counts it as another session', async () => {
  const { laneEnv } = require('../src/agent-execution/adapters/base');
  const { writeChatFeature, resolveChatIdentity } = require('../src/lib/chat-session');
  const chatEnv = { CLAUDE_CODE_SESSION_ID: 'supervising-chat' };
  const parent = resolveChatIdentity(chatEnv);
  const lane = laneEnv(chatEnv, { feature: 'billing-export' });
  assert.equal(lane.AIOSON_LIVE_SESSION, 'none');
  assert.equal(lane.AIOSON_PARENT_SESSION, `chat:${parent.key}`);
  assert.equal(lane.AIOSON_FEATURE, 'billing-export');
  assert.equal(laneEnv({ AIOSON_LIVE_SESSION: 'none', AIOSON_PARENT_SESSION: 'play-root-tab' }).AIOSON_PARENT_SESSION, 'play-root-tab', 'a worker of a worker keeps the root');
  assert.equal(laneEnv({}, { feature: '../escape' }).AIOSON_FEATURE, undefined, 'only a feature slug');
  const dir = await makeProject([['billing-export', 'in_progress']]);
  try {
    await writeChatFeature(dir, parent, 'billing-export');
    const worker = { AIOSON_LIVE_SESSION: 'none', AIOSON_PARENT_SESSION: lane.AIOSON_PARENT_SESSION, CLAUDE_CODE_SESSION_ID: 'worker-2' };
    assert.deepEqual(await otherActiveFronts(dir, { env: worker }), []);
    assert.equal((await otherActiveFronts(dir, { env: { CLAUDE_CODE_SESSION_ID: 'someone-else' } })).length, 1, 'to anyone else it is a front');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('R2-F4 a live session whose harness exited is no front: a recorded harness pid that is gone, and live:start closing its run when the harness quits', async () => {
  await withoutLiveEnv(async () => {
    const dir = await makeProject([['ai-assisted-deploy', 'in_progress']]);
    const { resolveRuntimePaths, openRuntimeDb } = require('../src/runtime-store');
    try {
      await openTab(dir, 'crash-tab', 'ai-assisted-deploy');
      const stateFile = path.join(liveSessionDir(resolveRuntimePaths(dir).runtimeDir, 'crash-tab'), 'state.json');
      const withPid = async (pid) => {
        const state = JSON.parse(await fs.readFile(stateFile, 'utf8'));
        await fs.writeFile(stateFile, JSON.stringify({ ...state, child_pid: pid }), 'utf8');
      };
      await withPid(process.pid);
      assert.deepEqual((await otherActiveFronts(dir, { env: {} })).map((front) => front.feature), ['ai-assisted-deploy'], 'a harness still running is a front');
      const exited = spawnSync(process.execPath, ['-e', '0']);
      await withPid(exited.pid);
      assert.deepEqual(await otherActiveFronts(dir, { env: {} }), [], 'its harness is gone: nobody works there');
      await closeTab(dir, 'crash-tab');

      // A terminal live:start whose harness quits closes its own run.
      const logger = { lines: [], log(line) { this.lines.push(String(line)); }, error() {} };
      const started = await runLiveStart({
        args: [dir],
        options: { tool: 'claude', 'tool-bin': process.execPath, 'tool-args': '["-e","0"]', agent: 'dev', feature: 'ai-assisted-deploy', 'no-health-check': true, 'no-health': true },
        logger,
        t: tr
      });
      assert.equal(started.childExitCode, 0);
      assert.equal(started.open, false, 'the result says the session ended with its harness');
      const { db } = await openRuntimeDb(dir, { mustExist: true });
      try {
        const run = db.prepare('SELECT status, summary FROM agent_runs WHERE run_key = ?').get(started.runKey);
        assert.equal(run.status, 'completed', JSON.stringify(run));
        assert.match(run.summary, /harness exited/i);
      } finally {
        db.close();
      }
      assert.deepEqual(await otherActiveFronts(dir, { env: {} }), []);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

test('F03 a front whose feature the registry closed is no front; a front with no registry row (a Simple Plan) still is', async () => {
  await withoutLiveEnv(async () => {
    const dir = await makeProject([['shipped', 'done'], ['dropped', 'abandoned'], ['ongoing', 'in_progress']]);
    const { writeChatFeature, resolveChatIdentity } = require('../src/lib/chat-session');
    try {
      await openTab(dir, 'tab-done', 'shipped');
      await openTab(dir, 'tab-dropped', 'dropped');
      await openTab(dir, 'tab-plan', 'quick-fix');
      await writeChatFeature(dir, resolveChatIdentity({ CODEX_THREAD_ID: 'done-chat' }), 'shipped');
      await writeChatFeature(dir, resolveChatIdentity({ CODEX_THREAD_ID: 'live-chat' }), 'ongoing');
      assert.deepEqual((await otherActiveFronts(dir, { env: {} })).map((front) => front.feature).sort(), ['ongoing', 'quick-fix']);
    } finally {
      for (const key of ['tab-done', 'tab-dropped', 'tab-plan']) await closeTab(dir, key).catch(() => {});
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

test('R2-F5 a pulse written by a session with no feature of its own never says another tab\'s feature is the writer\'s', async () => {
  await withoutLiveEnv(async () => {
    const dir = await makeProject([['vps-server-setup', 'in_progress']]);
    const pulseFile = path.join(dir, '.aioson', 'context', 'project-pulse.md');
    try {
      await openTab(dir, 'play-tab-1', 'vps-server-setup');
      await openTab(dir, 'play-tab-2', null);
      await runPulseUpdate({ args: [dir], options: { json: true, feature: 'vps-server-setup' }, logger: silent, env: sessionEnv('play-tab-1') });
      await runPulseUpdate({ args: [dir], options: { json: true, agent: 'qa' }, logger: silent, env: sessionEnv('play-tab-2') });
      const pulse = await fs.readFile(pulseFile, 'utf8');
      assert.doesNotMatch(pulse, /the session that wrote this pulse/, pulse);
      assert.match(pulse, /^- \*\*Open fronts:\*\* vps-server-setup \(another live session/m);
      assert.match(pulse, /^open_fronts: "vps-server-setup"$/m);
    } finally {
      for (const key of ['play-tab-1', 'play-tab-2']) await closeTab(dir, key).catch(() => {});
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

test('R2-F6 feature:current --json leaves another session\'s feature out of the candidates and says what to do', async () => {
  const dir = await makeProject([['checkout-flow', 'in_progress'], ['billing', 'in_progress']]);
  try {
    cli(dir, ['pulse:update', '--feature=checkout-flow', '--json'], hostEnv({ CLAUDE_CODE_SESSION_ID: 'owner' }));
    const held = cli(dir, ['feature:current', '--json'], hostEnv({ CLAUDE_CODE_SESSION_ID: 'newcomer' }));
    assert.equal(held.json.ambiguous, true);
    assert.equal(held.json.held_by_other_chat.feature, 'checkout-flow');
    assert.deepEqual(held.json.candidates, ['billing'], 'the held feature is no candidate');
    assert.match(held.json.hint, /checkout-flow is the front of a claude chat/);
    assert.match(held.json.hint, /ask the user which feature this session continues/i);
    assert.equal(held.stderr, '', 'stdout carries all of it');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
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
