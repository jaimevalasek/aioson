'use strict';

/**
 * aioson commit:apply — commit the prepared stage with the agent's message,
 * without asking anyone whether the text is good.
 *
 * Usage:
 *   aioson commit:apply . --message-file=<path> [--slug=<feature>] [--state-line="<summary>"] [--no-state-line] [--json]
 *
 * The question it replaces ("is this draft acceptable? may I commit?") was
 * answered yes every time it was asked, and stalled sessions while it waited.
 * What it was protecting is checked here instead, by the machine:
 *   - the message passes the commit-message checks before the commit, so a
 *     flagged subject goes back to the agent instead of into an amend;
 *   - the stage is exactly the one commit:prepare inspected and the message
 *     was written from (same index tree on the same HEAD) — a file staged
 *     again after the draft refuses the commit instead of riding on it;
 *   - the commit runs git's hooks (never --no-verify), so the pre-commit
 *     guard still has the last word.
 * After the commit, the line for `## What the system already has` in
 * bootstrap/current-state.md travels inside that same commit (no amend, no
 * dirty tree), and commit-prep.json is removed so it is never reused.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { resolveTargetDir } = require('../lib/project-root');
const { normalizeCommitMessage, commitSubject, evaluateCommitMessage, adviseCommitMessage } = require('../lib/commit-message');
const { cleanGitStderr } = require('../lib/git-stage');

const STATE_FILE = '.aioson/context/bootstrap/current-state.md';
const STATE_HEADING = '## What the system already has';

function runGit(gitRoot, args, input) {
  return execFileSync('git', args, {
    cwd: gitRoot,
    encoding: 'utf8',
    input,
    maxBuffer: 16 * 1024 * 1024,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']
  });
}

function tryGit(gitRoot, args) {
  try {
    return String(runGit(gitRoot, args)).trim() || null;
  } catch {
    return null;
  }
}

function readPrep(prepPath) {
  try {
    return JSON.parse(fs.readFileSync(prepPath, 'utf8'));
  } catch {
    return null;
  }
}

/** Why the prepared stage cannot be committed as is, or null. */
function prepProblem(prep, snapshot) {
  if (!prep) return ['no_prep', 'No commit-prep.json: run `aioson commit:prepare . --agent-safe --staged-only --mode=headless --json` and write the message from its diff.'];
  if (!prep.ready) return ['prep_not_ready', 'commit-prep.json is not ready (its guard did not pass): run commit:prepare again.'];
  if (!snapshot.indexTree) return ['index_unmerged', 'The index has unmerged entries: resolve the conflict and stage the result first.'];
  if (prep.indexTree !== snapshot.indexTree || prep.head !== snapshot.head) {
    return ['stage_changed', 'The stage is not the one the message was written for (staged content or HEAD changed after commit:prepare): run commit:prepare again and write the message from its new diff.'];
  }
  return null;
}

/** The text with `entry` as the last line of the state section; the same text when it is already there; null without the section. */
function insertStateLine(text, entry) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === STATE_HEADING);
  if (start === -1) return null;
  if (lines.some((line) => line.trim() === entry)) return text;
  let end = lines.findIndex((line, index) => index > start && /^## /.test(line));
  if (end === -1) end = lines.length;
  while (end > start + 1 && !lines[end - 1].trim()) end -= 1;
  lines.splice(end, 0, entry);
  return lines.join(eol);
}

function stateEntry(options, subject) {
  const scope = /^[a-z]+\(([^)]+)\)/.exec(subject);
  const slug = String(options.slug || (scope && scope[1]) || 'project').trim();
  const now = new Date();
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const text = String(options['state-line'] || options.stateLine || subject).replace(/\s+/g, ' ').trim();
  return `- [${slug} · ${date}] ${text}`;
}

/**
 * Stage the state line into the index copy of current-state.md (and the
 * working copy), leaving any other unstaged edit of that file out of the
 * commit. Returns what to restore when the commit fails.
 */
function stageStateLine(gitRoot, entry) {
  const indexEntry = tryGit(gitRoot, ['ls-files', '-s', '--', STATE_FILE]);
  if (!indexEntry) return { status: 'skipped', reason: `${STATE_FILE} is not tracked` };
  const [mode, oldBlob] = indexEntry.split(/\s+/);
  const indexText = runGit(gitRoot, ['show', `:${STATE_FILE}`]);
  const nextIndex = insertStateLine(indexText, entry);
  if (nextIndex === null) return { status: 'skipped', reason: `${STATE_FILE} has no "${STATE_HEADING}" section` };
  if (nextIndex === indexText) return { status: 'present', line: entry };
  const blob = String(runGit(gitRoot, ['hash-object', '-w', '--stdin'], nextIndex)).trim();
  const worktreePath = path.join(gitRoot, STATE_FILE);
  const worktreeText = fs.existsSync(worktreePath) ? fs.readFileSync(worktreePath, 'utf8') : null;
  const nextWorktree = worktreeText === null ? null : insertStateLine(worktreeText, entry);
  runGit(gitRoot, ['update-index', '--cacheinfo', `${mode},${blob},${STATE_FILE}`]);
  try {
    if (nextWorktree && nextWorktree !== worktreeText) fs.writeFileSync(worktreePath, nextWorktree, 'utf8');
  } catch (error) {
    runGit(gitRoot, ['update-index', '--cacheinfo', `${mode},${oldBlob},${STATE_FILE}`]);
    throw error;
  }
  return { status: 'staged', line: entry, restore: { mode, oldBlob, blob, worktreePath, worktreeText, nextWorktree } };
}

// A hook or editor may have changed either copy. Only undo our own insertion.
function unstageStateLine(gitRoot, state) {
  if (!state || state.status !== 'staged') return;
  const { mode, oldBlob, blob, worktreePath, worktreeText, nextWorktree } = state.restore;
  const current = tryGit(gitRoot, ['ls-files', '-s', '--', STATE_FILE]);
  if (current === `${mode} ${blob} 0\t${STATE_FILE}`) {
    runGit(gitRoot, ['update-index', '--cacheinfo', `${mode},${oldBlob},${STATE_FILE}`]);
  }
  if (!nextWorktree || nextWorktree === worktreeText || !fs.existsSync(worktreePath)) return;
  const text = fs.readFileSync(worktreePath, 'utf8');
  if (text === nextWorktree) return fs.writeFileSync(worktreePath, worktreeText, 'utf8');
  const lines = text.split(/(?<=\n)/);
  const matches = lines.filter(line => line.trimEnd() === state.line);
  if (matches.length === 1) fs.writeFileSync(worktreePath, lines.filter(line => line !== matches[0]).join(''), 'utf8');
}

function publicState(state) {
  if (!state) return null;
  const { restore, ...shown } = state;
  return shown;
}

function readMessage(projectDir, options) {
  const file = options['message-file'] || options.messageFile || options.file;
  if (!file || file === true) return { error: ['message_file_required', 'Pass the message as a file: --message-file=<path>.'] };
  try {
    return { message: normalizeCommitMessage(fs.readFileSync(path.resolve(projectDir, String(file)), 'utf8')) };
  } catch (error) {
    return { error: ['message_file_unreadable', `Cannot read ${file}: ${error.message}`] };
  }
}

function report(result, { jsonMode, logger }) {
  if (!result.ok) process.exitCode = 1;
  if (jsonMode) return result;
  if (result.ok) {
    logger.log(`✔ ${result.commit.slice(0, 8)} ${result.subject}`);
    logger.log(`  ${result.stagedCount} file(s) committed${result.stateLine && result.stateLine.status === 'staged' ? `, plus the line in ${STATE_FILE}` : ''}.`);
    for (const advice of result.advice) logger.log(`  advice: ${advice}`);
  } else {
    logger.error(`✖ ${result.message}`);
    for (const issue of result.issues || []) logger.error(`  - ${issue}`);
    for (const line of result.gitMessage || []) logger.error(`  ${line}`);
  }
  return result;
}

function commitWithHooks(gitRoot, message) {
  const res = spawnSync('git', ['commit', '-q', '-F', '-'], { cwd: gitRoot, input: message, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (res.status === 0) return null;
  const lines = cleanGitStderr(`${res.stderr || ''}\n${res.stdout || ''}`);
  return lines.length > 0 ? lines.slice(-20) : [String(res.error ? res.error.message : `git commit exited ${res.status}`)];
}

async function runCommitApply({ args, options = {}, logger }) {
  const projectDir = resolveTargetDir(args);
  const io = { jsonMode: Boolean(options.json), logger };
  const fail = (error, message, extra = {}) => report({ ok: false, error, message, ...extra }, io);

  const gitRoot = tryGit(projectDir, ['rev-parse', '--show-toplevel']);
  if (!gitRoot) return fail('not_a_git_repository', `No git repository at ${projectDir}.`);

  const read = readMessage(projectDir, options);
  if (read.error) return fail(...read.error);
  const { message } = read;
  const issues = evaluateCommitMessage(message);
  if (issues.length > 0) return fail('message_rejected', 'The commit message needs a fix before it is committed — rewrite it and run commit:apply again.', { issues });

  const prepPath = path.join(gitRoot, '.aioson', 'context', 'commit-prep.json');
  const prep = readPrep(prepPath);
  const snapshot = { indexTree: tryGit(gitRoot, ['write-tree']), head: tryGit(gitRoot, ['rev-parse', '--verify', '-q', 'HEAD']) };
  const problem = prepProblem(prep, snapshot);
  if (problem) return fail(...problem);

  const subject = commitSubject(message);
  const state = options['no-state-line'] || options.noStateLine ? null : stageStateLine(gitRoot, stateEntry(options, subject));
  const gitMessage = commitWithHooks(gitRoot, message);
  if (gitMessage) {
    unstageStateLine(gitRoot, state);
    return fail('commit_failed', 'git commit failed (a hook or git refused it). Check the stage before retrying.', { gitMessage });
  }

  fs.rmSync(prepPath, { force: true });
  const stagedFiles = Array.isArray(prep.stagedFiles) ? prep.stagedFiles : [];
  return report({
    ok: true,
    commit: tryGit(gitRoot, ['rev-parse', 'HEAD']),
    subject,
    stagedCount: stagedFiles.length,
    heldBack: (prep.advisories && prep.advisories.heldBack) || [],
    stateLine: publicState(state),
    advice: adviseCommitMessage(message, { fileCount: stagedFiles.length })
  }, io);
}

module.exports = { runCommitApply, insertStateLine };
