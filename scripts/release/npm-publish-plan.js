#!/usr/bin/env node
'use strict';

// Decides whether the Release workflow publishes the tagged version to npm.
// It runs inside GitHub Actions after the full release gate. npm trusted
// publishing (OIDC) needs no stored token, but it only works when the npm CLI is
// new enough and package.json `repository` names this repository: provenance is
// checked against it. Every precondition fails here with a readable reason, not
// later as an opaque registry error. A version already on the registry is
// skipped, so re-running the workflow never fails on "cannot publish over".

const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');
const { parseGithubRemote } = require('../testing/release-readiness');

const MIN_NPM_VERSION = '11.5.1';

function parseVersionCore(value) {
  const match = String(value || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  return match ? match.slice(1, 4).map(Number) : null;
}

function isAtLeast(version, minimum) {
  const have = parseVersionCore(version);
  const need = parseVersionCore(minimum);
  if (!have || !need) return false;
  for (let index = 0; index < 3; index += 1) {
    if (have[index] !== need[index]) return have[index] > need[index];
  }
  return true;
}

function repositoryUrlOf(repository) {
  if (!repository) return '';
  return typeof repository === 'string' ? repository : String(repository.url || '');
}

/**
 * Pure decision: { ok, publish, distTag, reason, errors }.
 * `published` is true when the registry already holds this exact version.
 */
function planPublish({ tag, name, version, repository, githubRepository, npmVersion, published }) {
  const errors = [];
  const expectedTag = `v${version}`;
  if (tag !== expectedTag) {
    errors.push(`tag ${tag || '(none)'} does not match package.json version ${version} (expected ${expectedTag})`);
  }
  const packageRepo = parseGithubRemote(repositoryUrlOf(repository));
  if (githubRepository && packageRepo !== githubRepository) {
    errors.push(`package.json repository points to ${packageRepo || '(none)'}, but this workflow runs in ${githubRepository}; npm provenance requires them to match exactly`);
  }
  if (!isAtLeast(npmVersion, MIN_NPM_VERSION)) {
    errors.push(`npm ${npmVersion || '(unknown)'} is too old for trusted publishing (needs ${MIN_NPM_VERSION} or newer)`);
  }
  if (errors.length) return { ok: false, publish: false, distTag: null, reason: errors.join('; '), errors };
  if (published) {
    return { ok: true, publish: false, distTag: null, reason: `${name}@${version} is already on npm; nothing to publish`, errors };
  }
  const distTag = String(version).includes('-') ? 'next' : 'latest';
  return { ok: true, publish: true, distTag, reason: `publishing ${name}@${version} with dist-tag ${distTag}`, errors };
}

function readNpmVersion() {
  try {
    return String(execSync('npm --version', { encoding: 'utf8' }) || '').trim();
  } catch {
    return '';
  }
}

// Read over plain HTTPS, not `npm view`: setup-node's registry-url writes a
// placeholder auth token that npm would send with the request.
/** true = on the registry, false = absent; throws when the registry cannot be read. */
async function readPublished(name, version, fetchImpl = globalThis.fetch) {
  const url = `https://registry.npmjs.org/${String(name).replace('/', '%2f')}/${encodeURIComponent(version)}`;
  const response = await fetchImpl(url, { headers: { accept: 'application/json' } });
  if (response.status === 404) return false;
  if (!response.ok) throw new Error(`could not read ${name}@${version} from the npm registry (HTTP ${response.status})`);
  const body = await response.json();
  return Boolean(body && body.version === version);
}

function writeOutputs(outputs) {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  const lines = Object.entries(outputs).map(([key, value]) => `${key}=${value == null ? '' : value}`);
  fs.appendFileSync(file, `${lines.join('\n')}\n`);
}

async function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
  const input = {
    tag: process.env.GITHUB_REF_NAME || '',
    name: pkg.name,
    version: pkg.version,
    repository: pkg.repository,
    githubRepository: process.env.GITHUB_REPOSITORY || '',
    npmVersion: readNpmVersion()
  };
  // The registry is read only once the local preconditions hold.
  let plan = planPublish({ ...input, published: false });
  if (plan.ok) plan = planPublish({ ...input, published: await readPublished(pkg.name, pkg.version) });
  writeOutputs({ publish: plan.publish ? 'true' : 'false', dist_tag: plan.distTag || '' });
  if (!plan.ok) {
    for (const error of plan.errors) process.stderr.write(`npm publish blocked: ${error}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`${plan.reason}\n`);
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`npm publish blocked: ${error.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = { MIN_NPM_VERSION, isAtLeast, planPublish, readPublished };
