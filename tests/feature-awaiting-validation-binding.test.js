'use strict';

// Final QA parks a feature in `awaiting_validation` and the owner keeps
// working around it. Every "which feature?" answer then fell to whatever row
// was still in_progress — a feature set aside weeks before — without a word,
// even in the session that had just named the parked one.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { TOOL_CAPS } = require('../src/lib/tool-capabilities');

const CLI = path.join(__dirname, '..', 'bin', 'aioson.js');
const PARKED = 'chat-bot';
const ASIDE = 'installers';
const CHAT = { CLAUDE_CODE_SESSION_ID: 'chat-parked-1' };

function cleanEnv(extra) {
  const env = { ...process.env, ...extra };
  const chatVars = Object.values(TOOL_CAPS).flatMap((cap) => cap.chat_env || []);
  for (const name of ['AIOSON_LIVE_SESSION_KEY', 'AIOSON_LIVE_SESSION', 'AIOSON_PLAY', 'CLAUDE_PID', ...chatVars]) {
    if (!(name in extra)) delete env[name];
  }
  return env;
}

async function project(t, { pulse = PARKED, rows } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-parked-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const ctx = path.join(dir, '.aioson', 'context');
  await fs.mkdir(ctx, { recursive: true });
  const statuses = rows || [[ASIDE, 'in_progress'], [PARKED, 'awaiting_validation']];
  await fs.writeFile(path.join(ctx, 'project.context.md'), '---\nproject_name: "parked"\nproject_type: "web_app"\nprofile: "developer"\nframework: "Node.js"\nframework_installed: true\nclassification: "MEDIUM"\ninteraction_language: "en"\nconversation_language: "en"\naioson_version: "1.0.0"\n---\n# Project Context\n');
  await fs.writeFile(path.join(ctx, 'features.md'), ['# Features', '', '| slug | status | started | completed |', '|---|---|---|---|',
    ...statuses.map(([slug, status]) => `| ${slug} | ${status} | 2026-11-26 | — |`), ''].join('\n'));
  await fs.writeFile(path.join(ctx, 'project-pulse.md'), `---\nactive_feature: ${pulse}\n---\n# Project Pulse\n`);
  await fs.writeFile(path.join(ctx, 'last-handoff.json'), JSON.stringify({ feature_slug: ASIDE, workflow_mode: 'feature' }));
  const run = (command, flags = [], env = {}) => {
    const result = spawnSync(process.execPath, [CLI, command, dir, ...flags], { env: cleanEnv(env), encoding: 'utf8' });
    const text = result.stdout.trim();
    return { ...result, json: text.startsWith('{') ? JSON.parse(text) : null };
  };
  return { dir, ctx, run };
}

test('the session that named the parked feature keeps it; another feature in progress never takes its place', async (t) => {
  const { run } = await project(t);
  run('context:brief', ['--agent=dev', `--feature=${PARKED}`, '--json'], CHAT);

  const current = run('feature:current', ['--json'], CHAT).json;
  assert.equal(current.slug, PARKED);
  assert.equal(current.source, 'chat');
  assert.equal(current.ambiguous, false);
  assert.equal(current.awaiting_validation.resume, `aioson feature:triage . --resume=${PARKED}`);
  assert.deepEqual(current.awaiting_validation.in_progress, [ASIDE]);

  const status = run('workflow:status', ['--json'], CHAT).json;
  assert.equal(status.featureSlug, null);
  assert.equal(status.binding.awaiting.feature, PARKED);
  assert.equal(status.suggestion.action, 'choose_feature');
  assert.match(status.suggestion.reason, /chat-bot is awaiting the owner's validation/);

  assert.equal(run('dev:resume-data', ['--json'], CHAT).json.data, null, 'the last handoff names the other feature');
});

test('a session that named none is asked, never handed the only feature in progress — with or without a host chat', async (t) => {
  const { ctx, run } = await project(t);
  for (const env of [{}, CHAT]) {
    const current = run('feature:current', ['--json'], env).json;
    assert.equal(current.slug, '');
    assert.equal(current.ambiguous, true);
    assert.deepEqual(current.candidates, [ASIDE]);
    assert.equal(current.awaiting_validation.feature, PARKED);
    assert.match(current.hint, /feature:triage \. --pause=<slug>/);
  }
  const plain = run('feature:current');
  assert.equal(plain.stdout.trim(), '', 'a shell substitution gets no guessed slug');
  assert.match(plain.stderr, /chat-bot is awaiting the owner's validation/);

  const routed = run('workflow:next', ['--json']);
  assert.notEqual(routed.status, 0);
  assert.match(routed.stdout + routed.stderr, /workflow_feature_required/);
  await assert.rejects(fs.access(path.join(ctx, 'workflow.state.json')), { code: 'ENOENT' });
});

test('naming a feature settles it: the one in progress binds, the parked one says how to reopen, and reopening brings it back', async (t) => {
  const { run } = await project(t);
  const chosen = run('workflow:status', [`--expect-feature=${ASIDE}`, '--json']).json;
  assert.equal(chosen.featureSlug, ASIDE, 'a terminal with no chat identity');

  const refused = run('workflow:next', [`--expect-feature=${PARKED}`, '--json'], CHAT);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stdout + refused.stderr, /feature:triage \. --resume=chat-bot/);

  assert.equal(run('feature:triage', [`--resume=${PARKED}`, '--json'], CHAT).json.ok, true);
  const current = run('feature:current', ['--json'], CHAT).json;
  assert.equal(current.slug, PARKED);
  assert.equal(current.awaiting_validation, undefined);
  assert.equal(run('workflow:status', ['--json'], CHAT).json.featureSlug, PARKED);
});

test('a feature the owner paused leaves the choice; a parked feature alone asks nothing', async (t) => {
  const { run } = await project(t);
  assert.equal(run('feature:triage', [`--pause=${ASIDE}`, '--json']).json.ok, true);
  const current = run('feature:current', ['--json']).json;
  assert.equal(current.slug, '');
  assert.equal(current.source, 'none');
  assert.equal(current.ambiguous, false);
  assert.equal(current.awaiting_validation.feature, PARKED);
  assert.deepEqual(current.awaiting_validation.in_progress, []);
});

test('a pulse on the feature in progress answers as before while another one waits', async (t) => {
  const { run } = await project(t, { pulse: ASIDE });
  const current = run('feature:current', ['--json']).json;
  assert.equal(current.slug, ASIDE);
  assert.equal(current.source, 'pulse');
  assert.equal(current.awaiting_validation, undefined);
  assert.equal(run('workflow:status', ['--json']).json.featureSlug, ASIDE);
});

test('the parked feature never exposes a feature another chat holds as free', async (t) => {
  const { run } = await project(t);
  run('context:brief', ['--agent=dev', `--feature=${ASIDE}`, '--json'], { CODEX_THREAD_ID: 'thread-other' });
  run('context:brief', ['--agent=dev', `--feature=${PARKED}`, '--json'], CHAT);
  const current = run('feature:current', ['--json'], CHAT).json;
  assert.equal(current.slug, PARKED);
  assert.deepEqual(current.awaiting_validation.in_progress, []);
  assert.equal(run('workflow:status', ['--json'], CHAT).json.featureSlug, null);
});

test('pulse:update and the session digest say the feature is parked', async (t) => {
  const { run } = await project(t);
  const pulse = run('pulse:update', ['--agent=dev', `--feature=${PARKED}`, '--action=Looked at the report'], CHAT);
  assert.match(pulse.stdout + pulse.stderr, /awaiting the owner's validation[\s\S]*--resume=chat-bot/);
  const digest = run('context:digest', ['--task=continue', '--json'], CHAT).json;
  assert.equal(digest.feature.slug, PARKED);
  assert.equal(digest.feature.awaiting_validation, PARKED);
});

test('a terminal with no chat is not offered the feature another chat is on', async (t) => {
  const { run } = await project(t);
  run('context:brief', ['--agent=dev', `--feature=${ASIDE}`, '--json'], CHAT);
  const current = run('feature:current', ['--json']).json;
  assert.equal(current.ambiguous, true);
  assert.deepEqual(current.candidates, []);
  assert.deepEqual(current.awaiting_validation.in_progress, []);
});

test('a hand-written spelling of the status parks the feature the same way', async (t) => {
  const { run } = await project(t, { rows: [[ASIDE, 'in_progress'], [PARKED, 'Awaiting-Validation']] });
  assert.equal(run('feature:current', ['--json']).json.awaiting_validation.feature, PARKED);
  run('context:brief', ['--agent=dev', `--feature=${PARKED}`, '--json'], CHAT);
  assert.equal(run('feature:current', ['--json'], CHAT).json.slug, PARKED);
  assert.equal(run('dev:resume-data', ['--json'], CHAT).json.data, null);
});

test('with nothing in progress the suggestion names what waits for the owner before any new work', async (t) => {
  const { run } = await project(t, { rows: [[PARKED, 'awaiting_validation']] });
  for (const env of [{}, CHAT]) {
    const { suggestion } = run('workflow:status', ['--suggest', '--json'], env).json;
    assert.deepEqual(suggestion.awaiting_validation, [PARKED]);
    assert.match(suggestion.reason, /^Awaiting the owner's validation: chat-bot .*--resume=chat-bot/);
  }
  const { run: plain } = await project(t, { pulse: '(none)', rows: [[PARKED, 'done']] });
  assert.equal(plain('workflow:status', ['--suggest', '--json']).json.suggestion.awaiting_validation, undefined);
});

const devState = (feature, next) => `---\nactive_feature: ${feature}\nactive_phase: "9"\nnext_step: "${next}"\nstatus: in_progress\n---\n# Dev State\n`;

test('reopening a parked feature brings back its phase and next step', async (t) => {
  const { dir, ctx, run } = await project(t);
  const own = path.join(ctx, 'features', PARKED, 'dev-state.md');
  const resume = () => run('dev:resume-data', [`--feature=${PARKED}`, '--json']).json.data;
  for (const [file, text] of [[own, devState(PARKED, 'Test on the phone')], [path.join(ctx, 'dev-state.md'), devState(PARKED, 'Test on the phone')]]) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  }
  const { retireDevStateForClosedFeature } = require('../src/commands/feature-close');
  assert.equal((await retireDevStateForClosedFeature(dir, ctx, PARKED)).retired, true);
  await fs.writeFile(path.join(dir, '.aioson/runtime/devstate-history/2099-01-01T00-00-00-000Z.md'), devState(ASIDE, 'Not this one'));

  const { actions } = run('feature:triage', [`--resume=${PARKED}`, '--json']).json;
  assert.equal(actions[0].dev_state, `.aioson/context/features/${PARKED}/dev-state.md`);
  assert.equal(resume().current_phase, '9');
  assert.equal(resume().next_step, 'Test on the phone');
  await assert.rejects(fs.access(path.join(ctx, 'dev-state.md')), { code: 'ENOENT' }, 'the project pointer stays where it was');

  await fs.writeFile(own, devState(PARKED, 'Written after the resume'));
  run('feature:triage', [`--pause=${PARKED}`, '--include-active', '--json']);
  const again = run('feature:triage', [`--resume=${PARKED}`, '--json']).json.actions[0];
  assert.equal(again.dev_state, undefined, 'a state the feature still has is never replaced');
  assert.equal(resume().next_step, 'Written after the resume');
});
