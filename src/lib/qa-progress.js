'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const { contentHash, readProjectFile } = require('./plan-document');
const { extractSection, parseFirstMarkdownTable } = require('./feature-completeness-format');

// Tool state, dependencies and caches: writing there is not a correction.
const SKIP_TOP = new Set(['.aioson', '.git', '.claude', '.codex', '.gemini', '.opencode', '.agents', '.cursor', '.vscode', '.idea',
  'coverage', '.nyc_output', '.cache', '.next', '.nuxt', 'tmp', '.tmp', '.venv', 'venv', 'logs']);
const SKIP_ANY = new Set(['node_modules', '__pycache__', '.git']);
const WALK_LIMIT = 5000;
const HASH_BUDGET = 32 * 1024 * 1024;

function rows(markdown, title) {
  const parsed = parseFirstMarkdownTable(extractSection(markdown, [title]));
  return parsed && !parsed.malformed.length ? parsed.rows : [];
}

function plannedFiles(plan) {
  const cells = [
    ...rows(plan, 'Implementation Delta').map(row => row[3]),
    ...rows(plan, 'Capability Delivery Plan').map(row => row[2])
  ];
  return cells.flatMap(cell => String(cell || '').replace(/`/g, '').split(/[,;]|<br\s*\/?>/i).map(file => file.trim())).filter(Boolean);
}

function skipped(relative) {
  const parts = relative.split('/');
  return SKIP_TOP.has(parts[0]) || parts.some(part => SKIP_ANY.has(part)) || /\.log$/i.test(relative);
}

function streamHash(file) {
  return new Promise(resolve => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('data', chunk => hash.update(chunk))
      .on('error', () => resolve('unreadable'))
      .on('end', () => resolve(hash.digest('hex')));
  });
}

// A deleted (retired) file is "absent", a big one is streamed: neither ends
// the measurement. Past the hashing budget, size and mtime stand in.
async function fileState(root, relative, budget) {
  const target = path.resolve(root, relative);
  const inside = path.relative(root, target);
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return 'outside';
  let stat;
  try { stat = await fs.promises.lstat(target); }
  catch (error) { return ['ENOENT', 'ENOTDIR'].includes(error.code) ? 'absent' : 'unreadable'; }
  if (stat.isSymbolicLink()) return 'link:' + await fs.promises.readlink(target).catch(() => '');
  if (!stat.isFile()) return stat.isDirectory() ? 'directory' : 'other';
  if (stat.size > budget.left) return 'size:' + stat.size + ':' + stat.mtimeMs;
  budget.left -= stat.size;
  return streamHash(target);
}

async function states(root, files, budget) {
  const result = [];
  for (const file of [...new Set(files)].sort()) result.push([file, await fileState(root, file, budget)]);
  return result;
}

// A repository named by the caller's environment (a hook's GIT_DIR) is not this project's.
const REPO_ENV = /^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|PREFIX)$/;

function git(root, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !REPO_ENV.test(name)));
  return execFile('git', ['--no-optional-locks', '-C', root, ...args], { env, timeout: 15000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }).then(out => out.stdout);
}

// `git status -z` entries, with the source path of a rename or copy too.
function porcelainPaths(text) {
  const tokens = text.split('\0');
  const paths = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const entry = tokens[index];
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    if (!/[RC]/.test(entry[0])) continue;
    index += 1;
    if (tokens[index]) paths.push(tokens[index]);
  }
  return paths;
}

// What the last commit holds for this project, tool state left out: an empty
// commit, or one that only records `.aioson`, is not a correction.
async function committedTree(root) {
  const listing = await git(root, ['ls-tree', '-z', 'HEAD']).catch(() => null);
  if (listing === null) return 'unborn';
  const kept = listing.split('\0').filter(line => line && !skipped(line.slice(line.indexOf('\t') + 1)));
  return contentHash(kept.join('\n'));
}

// A project the enclosing repository ignores has no status there.
function ignoredByRepository(root) {
  return git(root, ['check-ignore', '-q', '.']).then(() => true, () => false);
}

// What changed in the working tree, planned or not: tracked edits, deletions
// and untracked files, plus what the commit they sit on holds. Paths are read
// against git's own prefix, so a project reached through a junction or a
// symlink measures the same. Null outside a git work tree, when the repository
// ignores the project, or when git cannot answer.
async function gitChanges(root) {
  try {
    const prefix = (await git(root, ['rev-parse', '--show-prefix'])).trim();
    if (await ignoredByRepository(root)) return null;
    const status = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.']);
    const files = porcelainPaths(status).filter(file => file.startsWith(prefix)).map(file => file.slice(prefix.length));
    return { head: await committedTree(root), files };
  } catch {
    return null;
  }
}

async function directoryEntries(root, relative) {
  const entries = await fs.promises.readdir(path.join(root, relative), { withFileTypes: true }).catch(() => []);
  return entries.map(entry => ({ entry, relative: relative ? relative + '/' + entry.name : entry.name }))
    .filter(item => !skipped(item.relative))
    .sort((a, b) => (a.relative < b.relative ? -1 : 1));
}

// Without git, the project files themselves (bounded), so a fix in a file the
// plan does not list still counts.
async function walkProject(root) {
  const files = [];
  const pending = [''];
  while (pending.length && files.length < WALK_LIMIT) {
    for (const { entry, relative } of await directoryEntries(root, pending.shift())) {
      if (entry.isDirectory()) pending.push(relative);
      else if (entry.isFile() && files.length < WALK_LIMIT) files.push(relative);
    }
  }
  return { head: 'no-git', files };
}

async function workingTree(root, report) {
  const tree = await gitChanges(root) || await walkProject(root);
  const own = String(report || '').replace(/\\/g, '/');
  const files = tree.files.map(file => file.replace(/\\/g, '/')).filter(file => file && file !== own && !skipped(file));
  return [tree.head, await states(root, files, { left: HASH_BUDGET })];
}

// Only stop early on measured repetition. Rewording the verdict or touching
// generated logs is not progress; changing a planned file or any other
// project file (outside tool state) permits a new try.
async function failureFingerprint(root, slug, report, source, target, maxCycles) {
  if (source !== 'qa' || target !== 'dev' || maxCycles <= 1) return null;
  try {
    const qa = await readProjectFile(root, report);
    const failed = rows(qa, 'CAP/AC evidence table')
      .filter(row => row[2]?.toUpperCase() === 'FAIL')
      .flatMap(row => row[1].toUpperCase().match(/\bAC-[\w-]+/g) || []).sort();
    if (!failed.length) return null;
    const files = plannedFiles(await readProjectFile(root, '.aioson/context/implementation-plan-' + slug + '.md'));
    if (!files.length) return null;
    const planned = await states(root, files, { left: Infinity });
    return contentHash(JSON.stringify([failed, planned, await workingTree(root, report)]));
  } catch {
    // Legacy plans and dynamic paths still have the ordinary finite limit.
    return null;
  }
}

module.exports = { failureFingerprint };
