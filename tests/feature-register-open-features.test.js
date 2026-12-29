'use strict';

// Opening a feature is the one moment every tracked feature goes through:
// the answer names the ones still open and the command for each choice.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { runFeatureRegister } = require('../src/commands/feature-registry');
const { runFeatureTriage } = require('../src/commands/feature-triage');
const { otherOpenFeatures } = require('../src/lib/open-features');
const { parseFeaturesMap } = require('../src/preflight-engine');

const DAY = 24 * 60 * 60 * 1000;

async function project(t, rows) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-open-features-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const write = async (rel, content, ageDays = 0) => {
    const file = path.join(root, '.aioson', rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content, 'utf8');
    const when = new Date(Date.now() - ageDays * DAY);
    await fs.utimes(file, when, when);
  };
  await write('context/features.md', ['| slug | status | started | completed |', '|---|---|---|---|', ...rows.map(([slug, status]) => `| ${slug} | ${status} | 2026-09-01 | — |`), ''].join('\n'));
  const registry = async () => parseFeaturesMap(await fs.readFile(path.join(root, '.aioson/context/features.md'), 'utf8'));
  const register = async (options) => {
    const lines = [];
    const result = await runFeatureRegister({ args: [root], options, logger: { log: (line) => lines.push(line) } });
    return { result, text: lines.join('\n') };
  };
  return { root, write, register, registry };
}

async function pileUp(t) {
  const p = await project(t, [['approved', 'in_progress'], ['waits', 'in_progress'], ['quiet', 'in_progress'], ['working', 'in_progress'],
    ['idea', 'planning'], ['parked', 'paused'], ['shipped', 'done']]);
  await p.write('context/qa-report-approved.md', '---\nverdict: PASS\n---\n', 30);
  await p.write('context/qa-report-waits.md', '---\nverdict: awaiting_validation\n---\n', 3);
  await p.write('context/prd-quiet.md', '# Quiet\n', 60);
  await p.write('context/prd-working.md', '# Working\n', 1);
  await p.write('context/project-pulse.md', '---\nactive_feature: quiet\n---\n');
  return p;
}

test('a new feature answers with every other one in progress, where it stands and what settles it', async (t) => {
  const { register, registry, root } = await pileUp(t);
  const { result, text } = await register({ feature: 'fresh' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.open_features.map((item) => [item.slug, item.state]),
    [['approved', 'approved'], ['waits', 'awaiting_owner'], ['quiet', 'quiet'], ['working', 'in_progress']]);
  assert.match(text, /4 other feature\(s\) still open:/);
  assert.match(text, /approved: QA approved it and it was never closed, 30 day\(s\) without activity/);
  assert.match(text, /no answer means keep/);
  assert.equal((await registry()).get('fresh'), 'in_progress', 'open features never block a new one');

  // The command offered for the active feature is one feature:triage accepts.
  const quiet = result.open_features.find((item) => item.slug === 'quiet');
  assert.match(quiet.choices.pause, /--pause=quiet --include-active$/);
  const paused = await runFeatureTriage({ args: [root], options: { json: true, pause: 'quiet', 'include-active': true }, logger: { log() {} } });
  assert.equal(paused.ok, true, JSON.stringify(paused));
  assert.equal((await registry()).get('quiet'), 'paused');
});

test('starting a planned feature asks too; moving a row or registering it again does not', async (t) => {
  const { register } = await pileUp(t);
  assert.equal((await register({ feature: 'idea' })).result.open_features.length, 4);
  for (const options of [{ feature: 'idea' }, { feature: 'parked' }, { feature: 'later', status: 'planning' }]) {
    const { result, text } = await register(options);
    assert.equal(result.open_features, undefined, JSON.stringify(options));
    assert.doesNotMatch(text, /still open/);
  }
});

test('nothing is said when nothing else is in progress', async (t) => {
  const { register } = await project(t, [['shipped', 'done'], ['parked', 'paused']]);
  const { result, text } = await register({ feature: 'fresh' });
  assert.equal(result.open_features, undefined);
  assert.equal(text.split('\n').length, 1);
});

test('a feature another chat is on is named and never offered', async (t) => {
  const { root, write } = await project(t, [['theirs', 'in_progress'], ['mine', 'in_progress']]);
  await write('context/prd-theirs.md', '# Theirs\n', 60);
  const now = new Date().toISOString();
  const chat = 'a1b2c3d4e5f60718';
  await write(`runtime/chats/${chat}.json`, JSON.stringify({ chat, hosts: ['claude'], feature: 'theirs', bound_at: now, seen_at: now }));
  const items = await otherOpenFeatures(root, 'mine', { env: {} });
  assert.deepEqual(items.map((item) => [item.slug, item.state, item.choices]), [['theirs', 'in_use', {}]]);
});

test('a long pile is cut short and points at the whole report', async (t) => {
  const { register } = await project(t, Array.from({ length: 9 }, (_, index) => [`feature-${index}`, 'in_progress']));
  const { result, text } = await register({ feature: 'fresh' });
  assert.equal(result.open_features.length, 9);
  assert.match(text, /and 3 more: aioson feature:triage \./);
});
