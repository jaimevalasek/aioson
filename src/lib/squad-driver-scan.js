'use strict';

/**
 * Does application code of this project read the squads folder?
 *
 * A squad whose prompts an application sends to a model is checked for
 * markers, hand-off, model tier and a drifted bundle only when its manifest
 * declares `driver`. Nothing noticed the opposite case: source that loads
 * `.aioson/squads` while no manifest says so — every runtime check then stays
 * silent, on the squads that cost the most. This module finds that source with
 * a bounded, read-only walk of the project's own code.
 *
 * A path in a source file is evidence, not proof, so what it finds is advisory.
 */

const fs = require('node:fs');
const path = require('node:path');

const CODE_EXTENSIONS = new Set([
  '.js', '.cjs', '.mjs', '.jsx', '.ts', '.mts', '.cts', '.tsx', '.py', '.rb', '.php', '.go',
  '.rs', '.java', '.kt', '.cs', '.swift', '.ex', '.exs', '.scala', '.dart', '.lua'
]);
// Dependencies, build output, tests and documentation are not the application.
const SKIPPED_DIRS = new Set([
  'node_modules', 'bower_components', 'vendor', 'site-packages', 'venv', '__pycache__',
  'dist', 'build', 'out', 'target', 'coverage', 'tmp', 'temp', 'logs',
  'test', 'tests', '__tests__', 'spec', 'specs', 'e2e', 'fixtures', '__fixtures__', 'mocks', '__mocks__',
  'docs', 'doc', 'examples'
]);
const TEST_FILE = /^test_|[._-](?:test|spec)\.[a-z]+$/i;
// `.aioson/squads`, `.aioson\\squads`, `join(root, '.aioson', 'squads')`, or the manifest by name.
const SQUADS_REFERENCE = /\.aioson\b[^\n]{0,40}?\bsquads\b|squad\.manifest\.json/;
// The same folder followed by one squad's name, as a path or as the arguments of a join: `$1` or `$2` is the name.
const ONE_SQUAD = /\.aioson[\\/]+squads[\\/]+([a-z0-9][a-z0-9-]*)[^\s'"`]*|\.aioson['"`],\s*['"`]squads['"`],\s*['"`]([a-z0-9][a-z0-9-]*)['"`][^\n)]*/g;
const COMMENT_LINE = /^[ \t]*(?:\/\/|\/?\*|#).*$/gm;

const MAX_FILES = 4000;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_DEPTH = 8;
const MAX_READERS = 20;

function byName(a, b) {
  if (a.name === b.name) return 0;
  return a.name < b.name ? -1 : 1;
}

function listDir(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).sort(byName); } catch { return []; }
}

function isSourceFile(name) {
  return CODE_EXTENSIONS.has(path.extname(name).toLowerCase()) && !TEST_FILE.test(name);
}

function isWalkedDir(name) {
  return !name.startsWith('.') && !SKIPPED_DIRS.has(name.toLowerCase());
}

/** One folder's own source files and the folders to walk next; links are never followed. */
function readFolder({ dir, depth }) {
  const entries = listDir(dir).filter((entry) => !entry.isSymbolicLink());
  const at = (entry) => path.join(dir, entry.name);
  const folders = depth < MAX_DEPTH ? entries.filter((entry) => entry.isDirectory() && isWalkedDir(entry.name)) : [];
  return {
    files: entries.filter((entry) => entry.isFile() && isSourceFile(entry.name)).map(at),
    folders: folders.map((entry) => ({ dir: at(entry), depth: depth + 1 }))
  };
}

/** The project's own source files, shallow ones first, up to MAX_FILES. */
function sourceFiles(root) {
  const queue = [{ dir: root, depth: 0 }];
  const found = [];
  while (queue.length > 0 && found.length < MAX_FILES) {
    const { files, folders } = readFolder(queue.shift());
    found.push(...files);
    queue.push(...folders);
  }
  return found.slice(0, MAX_FILES);
}

function readSource(file) {
  try {
    if (fs.statSync(file).size > MAX_FILE_BYTES) return null;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/**
 * What a source text reaches: the project squads it names one by one, and
 * whether it also loads the folder itself. A squad that no longer exists, or a
 * path in a comment, reaches nothing.
 */
function reachOf(source, slugs) {
  const text = source.replace(COMMENT_LINE, '');
  const named = [...text.matchAll(ONE_SQUAD)].map((match) => match[1] || match[2]);
  return { slugs: slugs.filter((slug) => named.includes(slug)), folder: SQUADS_REFERENCE.test(text.replace(ONE_SQUAD, '')) };
}

function projectSquads(root) {
  const dir = path.join(root, '.aioson', 'squads');
  return listDir(dir)
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(dir, entry.name, 'squad.manifest.json')))
    .map((entry) => entry.name);
}

/**
 * Source files that reference the squads folder: `{ file, slugs, folder }` —
 * the squads the file names, and whether it loads the whole folder.
 */
function findSquadReaders(targetDir) {
  const root = path.resolve(targetDir || '.');
  const slugs = projectSquads(root);
  const readers = [];
  for (const file of sourceFiles(root)) {
    const text = readSource(file);
    if (text === null || !SQUADS_REFERENCE.test(text)) continue;
    const reach = reachOf(text, slugs);
    if (!reach.folder && reach.slugs.length === 0) continue;
    readers.push({ file: path.relative(root, file).split(path.sep).join('/'), ...reach });
    if (readers.length >= MAX_READERS) break;
  }
  return readers;
}

/** The files through which an application reaches this squad: by its name, or by loading the whole folder. */
function readersOfSquad(targetDir, slug) {
  return findSquadReaders(targetDir)
    .filter((reader) => reader.folder || reader.slugs.includes(slug))
    .map((reader) => reader.file);
}

module.exports = { findSquadReaders, readersOfSquad };
