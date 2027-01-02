'use strict';

/**
 * What a working session leaves in a project that nobody reads again: scratch
 * under `.aioson/runtime/` and `.aioson/tmp/`, logs in the project root, and
 * the caches the project's own tools rebuild. storage:triage lists each kind
 * as one group with samples; the owner removes a group, or one path of it, by
 * name.
 *
 * Why this module exists: only paths of 50 MB or more were reported, so 1,088
 * differently named leftovers across the operator's projects — a session's
 * probes, test output, commit drafts — were invisible to @neo.
 *
 * Nothing git versions is ever a leftover, and neither is anything touched
 * recently: a QA session may still be reading its own trace.
 */

const path = require('node:path');
const { execFileSync } = require('node:child_process');

const DAY_MS = 24 * 60 * 60 * 1000;
// Scratch in .aioson: a feature can rest for days and be picked up again.
const SCRATCH_IDLE_MS = 7 * DAY_MS;
// Root logs and tool caches: rebuilt by the next run.
const LEFTOVER_IDLE_MS = DAY_MS;

// Every name aioson and the Play write directly under .aioson/runtime/.
// tests/project-leftovers.test.js reads src/ and fails when one is missing.
const RUNTIME_OWNED = new Set([
  '.sessions', 'active-agents', 'adapter-prompts', 'backups', 'browser-state', 'chats', 'checkpoints',
  'commit-message.txt', 'copies', 'dashboard-recovery', 'dev-progress', 'devstate-history', 'execution-detached',
  'execution-temp', 'harness-evidence.json', 'harness-runs', 'live', 'outcome-feedback',
  'outcomes-simple-plans.json', 'phase-loop', 'project-cron.lock', 'publish', 'qa-dev-cycle.json', 'quality',
  'reflect-prompt.json', 'reply-check.json', 'review-cycles', 'scouts', 'session-confirmations.jsonl',
  'squad-runtime', 'technical-evidence.json'
]);
const RUNTIME_STORE = /^(?:aios|context-search)\.sqlite/;

// Rebuilt by the tool that wrote them. Build output an app may be running from
// (dist, .next, target) is not here, and neither is an installed dependency.
const TOOL_CACHES = new Set([
  '.cache', '.turbo', '.parcel-cache', '.eslintcache', '.stylelintcache', '.sass-cache', '.jest-cache', '.vitest',
  '.nyc_output', 'coverage', 'test-results', 'playwright-report', 'blob-report',
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache',
  '.phpunit.cache', '.phpunit.result.cache', '.php-cs-fixer.cache',
  '.ds_store', 'thumbs.db',
  'aioson-logs', 'aios-qa-screenshots'
]);
// An `aioson-logs/` holding only its .gitkeep is not worth a line.
const CACHE_MIN_BYTES = 1024;
const ROOT_LOG = /\.(?:log|err|out|tmp|rej|exitcode|stackdump|heapsnapshot|cpuprofile)$/i;

function gitList(targetDir, args) {
  try {
    const output = execFileSync('git', ['ls-files', '-o', '--directory', '-z', ...args], {
      cwd: targetDir,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true
    });
    return output.split('\0').filter(Boolean);
  } catch {
    return []; // outside git nothing says what the project considers its own
  }
}

function baseName(relPath) {
  return path.posix.basename(relPath.replace(/\/$/, '')).toLowerCase();
}

/** Root files git does not version whose name says command output. */
function rootLogs(targetDir) {
  return gitList(targetDir, []).filter((rel) => !rel.includes('/') && ROOT_LOG.test(rel));
}

/** Known tool caches the project itself ignores; `node_modules/` stays whole. */
function toolCaches(targetDir) {
  return gitList(targetDir, ['-i', '--exclude-standard'])
    .filter((rel) => !rel.startsWith('.aioson/') && (TOOL_CACHES.has(baseName(rel)) || /\.tsbuildinfo$/i.test(rel)))
    .map((rel) => rel.replace(/\/$/, ''));
}

/** A child of runtime/ or tmp/ (`runtime/qa-probes`) aioson did not write. */
function isAgentScratch(unit) {
  const [top, name] = unit.split('/');
  if (top !== 'runtime') return true;
  return !RUNTIME_OWNED.has(name) && !RUNTIME_STORE.test(name);
}

const GROUPS = {
  agent_scratch: {
    path: 'agent-scratch',
    idleMs: SCRATCH_IDLE_MS,
    reason: (count, size) => `${count} leftover(s) (${size}) agents wrote under .aioson/runtime or .aioson/tmp, untouched for 7 days`
  },
  root_logs: {
    path: 'root-logs',
    idleMs: LEFTOVER_IDLE_MS,
    reason: (count, size) => `${count} log or temporary file(s) (${size}) in the project root that git does not version`
  },
  tool_caches: {
    path: 'tool-caches',
    idleMs: LEFTOVER_IDLE_MS,
    reason: (count, size) => `${count} cache or test report(s) (${size}) the project ignores and its tools rebuild`
  }
};

/**
 * The leftover groups of a project. `scratch` is `[{ path, bytes, files,
 * newest }]` from the walk storage-footprint already made; `weigh(rel)`
 * returns the same shape for a path outside `.aioson/`. A path in
 * `retained` (hygiene-retention.md) belongs to no group.
 */
function leftoverGroups(targetDir, { scratch, weigh, retained, now, formatBytes }) {
  const measured = (paths) => paths.map((rel) => ({ path: rel, ...weigh(rel) }));
  const candidates = {
    agent_scratch: scratch,
    root_logs: measured(rootLogs(targetDir)),
    tool_caches: measured(toolCaches(targetDir)).filter((entry) => entry.bytes >= CACHE_MIN_BYTES)
  };
  return Object.entries(GROUPS).flatMap(([kind, group]) => {
    const entries = candidates[kind]
      .filter((entry) => !retained.has(entry.path) && now - entry.newest >= group.idleMs)
      .sort((a, b) => b.bytes - a.bytes)
      .map(({ path: rel, bytes, files }) => ({ path: rel, bytes, files }));
    if (entries.length === 0) return [];
    const bytes = entries.reduce((total, entry) => total + entry.bytes, 0);
    const files = entries.reduce((total, entry) => total + entry.files, 0);
    return [{ kind, path: group.path, count: entries.length, bytes, files, entries, reason: group.reason(entries.length, formatBytes(bytes)) }];
  });
}

module.exports = {
  RUNTIME_OWNED,
  RUNTIME_STORE,
  isAgentScratch,
  leftoverGroups
};
