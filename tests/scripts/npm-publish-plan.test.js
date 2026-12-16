'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  MIN_NPM_VERSION,
  isAtLeast,
  planPublish,
  readPublished
} = require('../../scripts/release/npm-publish-plan');

const ROOT = path.join(__dirname, '..', '..');

const BASE = {
  tag: 'v1.96.0',
  name: '@scope/pkg',
  version: '1.96.0',
  repository: { type: 'git', url: 'git+https://github.com/owner/pkg.git' },
  githubRepository: 'owner/pkg',
  npmVersion: '11.6.2',
  published: false
};

test('npm version floor compares numerically and accepts the minimum itself', () => {
  assert.equal(isAtLeast(MIN_NPM_VERSION, MIN_NPM_VERSION), true);
  assert.equal(isAtLeast('11.10.0', '11.5.1'), true);
  assert.equal(isAtLeast('12.0.0', '11.5.1'), true);
  assert.equal(isAtLeast('11.5.0', '11.5.1'), false);
  assert.equal(isAtLeast('10.9.2', '11.5.1'), false);
  assert.equal(isAtLeast('', '11.5.1'), false);
});

test('a matching tag publishes a stable version under latest', () => {
  const plan = planPublish(BASE);
  assert.equal(plan.ok, true);
  assert.equal(plan.publish, true);
  assert.equal(plan.distTag, 'latest');
});

test('a prerelease version publishes under next, never latest', () => {
  const plan = planPublish({ ...BASE, tag: 'v2.0.0-beta.1', version: '2.0.0-beta.1' });
  assert.equal(plan.publish, true);
  assert.equal(plan.distTag, 'next');
});

test('a version already on npm is skipped without failing', () => {
  const plan = planPublish({ ...BASE, published: true });
  assert.equal(plan.ok, true);
  assert.equal(plan.publish, false);
  assert.match(plan.reason, /already on npm/);
});

test('a tag that does not name the package.json version blocks publication', () => {
  const plan = planPublish({ ...BASE, tag: 'v1.95.9' });
  assert.equal(plan.ok, false);
  assert.equal(plan.publish, false);
  assert.match(plan.errors[0], /does not match package\.json version 1\.96\.0/);
});

test('a missing or foreign repository field blocks publication before the registry rejects provenance', () => {
  const missing = planPublish({ ...BASE, repository: undefined });
  assert.equal(missing.ok, false);
  assert.match(missing.errors[0], /repository points to \(none\)/);
  const foreign = planPublish({ ...BASE, repository: 'https://github.com/someone-else/pkg' });
  assert.equal(foreign.ok, false);
  assert.match(foreign.errors[0], /someone-else\/pkg/);
  const shorthand = planPublish({ ...BASE, repository: 'git@github.com:owner/pkg.git' });
  assert.equal(shorthand.ok, true);
});

test('an npm older than the trusted-publishing floor blocks publication', () => {
  const plan = planPublish({ ...BASE, npmVersion: '10.9.2' });
  assert.equal(plan.ok, false);
  assert.match(plan.errors[0], /too old for trusted publishing/);
});

test('every failed precondition is reported together', () => {
  const plan = planPublish({ ...BASE, tag: 'v0.0.1', repository: undefined, npmVersion: '10.0.0' });
  assert.equal(plan.errors.length, 3);
});

test('the registry read treats 404 as absent, a matching body as present, other statuses as errors', async () => {
  const urls = [];
  const fake = (status, body) => async (url) => {
    urls.push(url);
    return { status, ok: status >= 200 && status < 300, json: async () => body };
  };
  assert.equal(await readPublished('@scope/pkg', '1.0.0', fake(404)), false);
  assert.equal(await readPublished('@scope/pkg', '1.0.0', fake(200, { version: '1.0.0' })), true);
  assert.equal(urls[0], 'https://registry.npmjs.org/@scope%2fpkg/1.0.0');
  await assert.rejects(readPublished('@scope/pkg', '1.0.0', fake(503)), /HTTP 503/);
});

test('this package names its own repository, so the release workflow can publish it', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const plan = planPublish({
    ...BASE,
    tag: `v${pkg.version}`,
    name: pkg.name,
    version: pkg.version,
    repository: pkg.repository,
    githubRepository: 'jaimevalasek/aioson'
  });
  assert.deepEqual(plan.errors, []);
});

test('the release workflow publishes only after the full gate, through OIDC, guarded by the plan', () => {
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
  const publishJob = workflow.slice(workflow.indexOf('\n  publish:'));
  assert.match(publishJob, /needs: validate/);
  assert.match(publishJob, /if: startsWith\(github\.ref, 'refs\/tags\/v'\)/);
  assert.match(publishJob, /id-token: write/);
  assert.match(publishJob, /node scripts\/release\/npm-publish-plan\.js/);
  assert.match(publishJob, /if: steps\.plan\.outputs\.publish == 'true'/);
  assert.doesNotMatch(workflow, /NPM_TOKEN|secrets\./, 'trusted publishing stores no npm token');
});
