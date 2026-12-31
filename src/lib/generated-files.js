'use strict';

/**
 * The files aioson and its agents write again by themselves — the one list the
 * ignore policy (installer), the commit (commit:prepare) and the cleanup
 * (storage:triage, driven by @neo) read.
 *
 * Why this module exists: 30 of 42 consumer repositories versioned
 * `handoff-protocol.json`, 28 the workflow event log and the
 * `verify-artifact-*` reports, 23 `audit-code.json`. Every DEV or QA session
 * rewrote them, so each one sat as "modified" beside the real work and entered
 * up to 27 commits. This repository ignored its own copies and never shipped
 * the rule; consumers patched their `.gitignore` by hand, one path at a time.
 *
 * What belongs here: a file whose next run rewrites it, or that no other
 * checkout reads. What does not: the memory another checkout resumes from
 * (features.md, dossiers, dev-state.md, project-pulse.md, workflow.state.json,
 * observations.json, QA reports). A walkthrough report is regenerable while
 * its feature moves; `feature:archive` carries the last one into `done/`,
 * where it is versioned once, as the delivery's evidence.
 */

const { execFileSync } = require('node:child_process');
const { listTrackedIgnoredPaths, chunkByLength, cleanGitStderr } = require('./git-stage');

/**
 * `rules` are root-relative .gitignore lines. `keepVersioned`: new files stay
 * out of git, and the ones a project already committed are the project's
 * decision — nothing here takes them out.
 */
const GENERATED_FILES = Object.freeze([
  {
    id: 'gate_reports',
    what: 'gate reports, rewritten by every audit:code, rules:check, verify:artifact, spec:analyze and harness:check',
    rules: [
      '.aioson/context/audit-code.json',
      '.aioson/context/rules-check.json',
      '.aioson/context/verify-artifact-*.json',
      '.aioson/context/spec-analyze-*.json',
      '.aioson/plans/*/last-check-output.json'
    ]
  },
  {
    id: 'engine_logs',
    what: 'workflow event and error logs, one line per run on this machine',
    rules: ['.aioson/context/workflow.events.jsonl', '.aioson/context/workflow.errors.jsonl']
  },
  {
    id: 'session_handoff',
    what: 'the last session handoff, rewritten at the end of every session',
    rules: ['.aioson/context/last-handoff.json', '.aioson/context/handoff-protocol.json']
  },
  {
    id: 'walkthrough_reports',
    what: 'browser walkthrough reports of a feature still moving (feature:archive versions the last one in done/)',
    rules: ['.aioson/context/browser/', '.aioson/context/features/*/browser/', '.aioson/briefings/*/browser/']
  },
  {
    id: 'process_logs',
    what: 'command output and exit codes an agent saved while verifying',
    rules: ['.aioson/**/*.log', '.aioson/**/*.exitcode', '.aioson/**/*.exit-code', '.aioson/**/*.exit']
  },
  {
    id: 'scratch',
    what: 'scratch an agent left in .aioson/tmp (browser profiles included)',
    rules: ['.aioson/tmp/']
  },
  {
    id: 'preview_state',
    what: 'preview state the AIOSON Play rewrites at every start',
    rules: ['.aioson/preview.json']
  },
  {
    id: 'qa_captures',
    what: 'captures and recordings of hand-written QA scripts',
    keepVersioned: true,
    rules: ['.aioson/qa/walkthroughs/*/out/', '.aioson/qa/**/*.webm', '.aioson/qa/**/*.mp4', '.aioson/qa/**/*.wav']
  }
]);

const GENERATED_IGNORE_RULES = Object.freeze(GENERATED_FILES.flatMap((group) => group.rules));

/**
 * The gitignore subset the policy uses mid-path: `**` (any depth), `*` (one
 * segment), and a trailing `/` (a directory and everything beneath it).
 */
function policyRuleToRegExp(rule) {
  const parts = rule.replace(/\/$/, '').split('/');
  let source = '^';
  for (const part of parts) {
    if (part === '**') { source += '(?:[^/]+/)*'; continue; }
    source += `${part.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}/`;
  }
  return new RegExp(rule.endsWith('/') ? `${source}.*` : `${source.slice(0, -1)}(?:/.*)?$`);
}

const MATCHERS = GENERATED_FILES.map((group) => ({ group, tests: group.rules.map(policyRuleToRegExp) }));

/** The catalog group a project-relative path belongs to, or null. */
function generatedGroupOf(relPath) {
  const rel = String(relPath).replace(/\\/g, '/');
  const match = MATCHERS.find(({ tests }) => tests.some((test) => test.test(rel)));
  return match ? match.group : null;
}

/**
 * Generated files git still versions in this project, project-relative. Git
 * decides that the path is ignored, so a project that re-includes one of them
 * on purpose (`!/context/audit-code.json` in `.aioson/.gitignore`) keeps it.
 */
function listVersionedGenerated(targetDir) {
  return listTrackedIgnoredPaths(targetDir)
    .map((relPath) => ({ path: relPath, group: generatedGroupOf(relPath) }))
    .filter((item) => item.group && !item.group.keepVersioned);
}

/** `[{ id, what, count, sample }]`, in catalog order. */
function summarizeGroups(items) {
  return GENERATED_FILES
    .map((group) => ({ group, paths: items.filter((item) => item.group === group).map((item) => item.path) }))
    .filter(({ paths }) => paths.length > 0)
    .map(({ group, paths }) => ({ id: group.id, what: group.what, count: paths.length, sample: paths.slice(0, 3) }));
}

/** Advisory params for `aioson update`, or null when nothing is versioned. */
function versionedGeneratedParams(targetDir) {
  const count = listVersionedGenerated(targetDir).length;
  return count > 0 ? { count } : null;
}

/**
 * Takes the paths out of the index and leaves every file on disk; the removal
 * goes in the next commit. `-f` only skips git's check that the index matches
 * the file, which a report rewritten since its last `git add` always fails.
 */
function stopVersioning(targetDir, relPaths) {
  const done = [];
  for (const chunk of chunkByLength(relPaths)) {
    try {
      execFileSync('git', ['--literal-pathspecs', 'rm', '--cached', '-f', '-q', '--ignore-unmatch', '--', ...chunk], {
        cwd: targetDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
      done.push(...chunk);
    } catch (error) {
      const message = cleanGitStderr(error && error.stderr)[0] || String((error && error.message) || error).split('\n')[0];
      return { ok: false, paths: done, error: message };
    }
  }
  return { ok: true, paths: done };
}

module.exports = {
  GENERATED_IGNORE_RULES,
  policyRuleToRegExp,
  generatedGroupOf,
  listVersionedGenerated,
  summarizeGroups,
  versionedGeneratedParams,
  stopVersioning
};
