'use strict';

// The other code a contract tests. A check may exercise what lives beside this
// project (`npm --prefix ../bot test`, a script that opens the bot by its full
// path) or above it (`cd ../.. && npm run build` in a monorepo), and the proof
// that stands for the next gate described this project only: with the neighbour
// broken, the gate still read the old green.
//
// It is found in the steps the commands run, in the script files those name, in
// the manifests of the folders they run in and in the packages linked into
// `node_modules`. What a script reaches by other means is stated in the `reads`
// of the check.
const fs = require('node:fs');
const path = require('node:path');
const { describeTree, isIgnored, isReplayedScript, hashOf, digestOf } = require('../lib/tree-content-identity');
const { stepsOf, scriptFilesOf, readPackage, readText } = require('./command-steps');

const MAX_PARENTS = 6;
// `../x`, `lib/../../x`, `..`, `C:/x`, `/x`: a whole word.
const MENTION = /(?<![^\s"'`|&;<>(),=])(?:[A-Za-z]:[\\/][^\s"'`|&;<>(),]*|[\\/][^\s"'`|&;<>(),]*|(?:[^\s"'`|&;<>(),=]*[\\/])?\.\.(?:[\\/][^\s"'`|&;<>(),]*|(?![^\s"'`|&;<>(),])))/g;
const LINK_PREFIX = /(["'\s])(?:file|link|portal|path):(?=\.{0,2}[\\/])/g;
const MANIFEST = /^(?:package\.json|[jt]sconfig[^/]*\.json|composer\.json|Cargo\.toml|go\.(?:mod|work)|pyproject\.toml|requirements[^/]*\.txt|Pipfile|pubspec\.yaml|Package\.swift|Gemfile|mix\.exs|(?:settings|build)\.gradle(?:\.kts)?|(?:docker-)?compose[^/]*\.ya?ml|[^/]+\.(?:cs|fs|vb)proj|[^/]+\.config\.[cm]?[jt]s)$/;
// What a build leaves is written BY a check, so it cannot be part of its proof.
const BUILT = /(?:^|\/)(?:node_modules|vendor|dist|build|out|output|target|bin|obj|coverage|tmp|\.next|\.nuxt|\.output|\.svelte-kit|\.cache)\//;

function contains(folder, target) {
  const relative = path.relative(folder, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function realPath(file) {
  try { return fs.realpathSync.native(file); } catch { return null; }
}

function isDirectory(file) {
  return fs.statSync(file).isDirectory();
}

function fromRoot(root, target) {
  return path.relative(root, target).replace(/\\/g, '/');
}

// Every existing path a text mentions outside the project, read from `bases`.
// `resolve(here, '..', 'bot')` and `${here}/../bot` read as `../bot`; a pattern
// says its folder.
function mentionsOutside(root, text, bases) {
  const joined = text.replace(/(["'`])\s*,\s*\1/g, '/').replace(/\$\{[^}]*\}/g, '.').replace(LINK_PREFIX, '$1');
  const names = new Set((joined.match(MENTION) || []).map(name => name.replace(/\\+/g, '/').replace(/[^/]*[*?].*$/, '').replace(/^(.{2,}?):.*$/, '$1')));
  const found = [];
  for (const name of names) {
    for (const base of name ? bases : []) {
      const target = realPath(path.resolve(base, name));
      if (target && target !== path.parse(target).root && !contains(root, target)) found.push({ target, relative: !path.isAbsolute(name) });
    }
  }
  return found;
}

// In a script `..` is counted from its own folder. Read from the project root
// it may as well name a neighbour, but never a folder above: `resolve(here,
// '..')` in `scripts/` is the project itself.
function mentionedByScript(root, file) {
  const text = readText(file);
  const fromHere = mentionsOutside(root, text, [path.dirname(file)]);
  return [...fromHere, ...mentionsOutside(root, text, [root]).filter(({ target }) => !contains(target, root))];
}

// The scripts of a package.json count when a check runs them, not for being there.
function manifestText(folder, name) {
  return name === 'package.json' ? JSON.stringify({ ...readPackage(folder), scripts: undefined }) : readText(path.join(folder, name));
}

function mentionedByManifests(root, folder) {
  let names;
  try { names = fs.readdirSync(folder).filter(name => MANIFEST.test(name)); } catch { return []; }
  return names.flatMap(name => mentionsOutside(root, manifestText(folder, name), [folder]));
}

function installedAt(folder, name) {
  let current = folder;
  for (let level = 0; level <= MAX_PARENTS; level += 1) {
    const target = realPath(path.join(current, 'node_modules', name));
    if (target) return target;
    current = path.dirname(current);
  }
  return null;
}

// The packages of a workspace, and whatever `npm link` or `file:` put in
// `node_modules`: a dependency whose real folder is not an installed one.
function linkedPackages(root, folder, seen = new Set()) {
  if (seen.has(folder)) return [];
  seen.add(folder);
  const { dependencies, devDependencies, optionalDependencies, peerDependencies } = readPackage(folder);
  const names = Object.keys({ ...dependencies, ...devDependencies, ...optionalDependencies, ...peerDependencies });
  const linked = names.map(name => installedAt(folder, name)).filter(target => target && !/[\\/]node_modules[\\/]/.test(target));
  return linked.flatMap(target => [...(contains(root, target) ? [] : [{ target }]), ...linkedPackages(root, target, seen)]);
}

// `reads` names a neighbour no command shows: `../bot/src/**` is its folder.
function statedOutside(root, criterion) {
  const entries = Array.isArray(criterion.reads) ? criterion.reads : [];
  return entries.flatMap(entry => mentionsOutside(root, entry.replace(/^!/, ''), [root]));
}

// Each outside path once, and whether a command or a list names it relative to here.
function outsidePaths(root, criteria) {
  const found = new Map();
  const add = (mentions, named) => {
    for (const { target, relative } of mentions) found.set(target, found.get(target) || Boolean(named && relative));
  };
  const folders = new Set([root]);
  for (const criterion of criteria) {
    const steps = stepsOf(root, criterion.verification || '');
    for (const step of steps) {
      if (contains(root, step.cwd)) folders.add(step.cwd);
      add(mentionsOutside(root, step.text, [step.cwd]), true);
      add(scriptFilesOf(step).filter(file => contains(root, file)).flatMap(file => mentionedByScript(root, file)), false);
    }
    add(statedOutside(root, criterion), true);
  }
  for (const folder of folders) add([...mentionedByManifests(root, folder), ...linkedPackages(root, folder)], false);
  return found;
}

function repositoryAround(target) {
  for (let folder = isDirectory(target) ? target : path.dirname(target); ; folder = path.dirname(folder)) {
    if (fs.existsSync(path.join(folder, '.git'))) return folder;
    if (folder === path.dirname(folder)) return null;
  }
}

// The whole repository a path belongs to; inside the repository around us, the
// folder or file where that path parts from ours, or the folder above itself.
// `why` when no repository describes it, and `installed` when nobody has to: a
// tool in the `node_modules` of the monorepo, the output of a build.
function projectOf(root, target) {
  const repository = repositoryAround(target);
  if (!repository) return { why: 'is not in a git repository' };
  if (isIgnored(repository, fromRoot(repository, target) || '.')) return { why: 'is ignored by its repository', installed: BUILT.test(fromRoot(repository, target) + '/') };
  if (!contains(repository, root)) return { project: repository };
  let apart = target;
  while (!contains(path.dirname(apart), root)) apart = path.dirname(apart);
  return { project: apart };
}

// Null when a command names a folder outside ours that no repository describes.
// The same path in a full form or inside a script may be an installed tool.
function siblingProjects(root, criteria) {
  const projects = new Set();
  for (const [target, named] of outsidePaths(root, criteria)) {
    const { project, why, installed } = projectOf(root, target);
    if (project) projects.add(project);
    else if (named && !installed) return { projects: null, why: `${fromRoot(root, target)}, which a check runs in or reads, ${why}` };
  }
  const outermost = [...projects].filter(project => ![...projects].some(other => other !== project && contains(other, project)));
  return { projects: outermost.sort() };
}

// The files of a neighbour under the names they have from here. A folder above
// ours is described without us: this project is already counted.
function siblingFiles(root, target, places) {
  const name = fromRoot(root, target);
  if (!isDirectory(target)) return { files: new Map([[name, hashOf(target)]]) };
  const above = contains(target, root);
  const ours = '/' + fromRoot(target, root);
  const { files, why } = describeTree(target, { places, except: above ? ours.slice(1) : null });
  if (!files) return { files, why: `${name}: ${why}` };
  const named = above ? file => path.posix.relative(ours, '/' + file) : file => name + '/' + file;
  return { files: new Map([...files].filter(([file]) => !isReplayedScript(file)).map(([file, id]) => [named(file), id])) };
}

// `.aioson/` is tool state, except what a check states it reads there.
function statedToolFiles(criterion) {
  return Array.isArray(criterion?.reads) ? criterion.reads.filter(entry => entry.startsWith('.aioson/')) : [];
}

function replayedBeside(root, file) {
  const folder = path.dirname(file);
  if (!isReplayedScript(fromRoot(root, file))) return [];
  return fs.readdirSync(folder, { recursive: true }).map(name => path.join(folder, name)).filter(name => isReplayedScript(fromRoot(root, name)));
}

// A script a command names and git ignores: with `.aioson/` ignored, the walk
// through the app was rewritten and its old green stood.
function unseenScripts(root, criteria, files) {
  const named = criteria.flatMap(criterion => scriptsNamedBy(root, criterion)).filter(name => !files.has(name) && !BUILT.test(name));
  const beside = named.flatMap(name => [path.join(root, name), ...replayedBeside(root, path.join(root, name))]);
  return [...new Set(beside)].filter(file => !files.has(fromRoot(root, file)));
}

/**
 * Every file a contract is proven on, with the id of its content: this project,
 * and each one its checks reach under `../<project>/`. Null when any of them
 * cannot be described; the caller then has no proof to compare.
 */
function contentFiles(targetDir, criteria = []) {
  return contentReader(targetDir, criteria)();
}

/**
 * The same, to be read several times: which projects the checks reach is found
 * out once. `read.why()` tells what the last reading could not describe, and
 * readers of one run may share `places`.
 */
function contentReader(targetDir, criteria = [], places = new Map()) {
  const root = realPath(targetDir);
  const known = criteria.filter(Boolean);
  const alsoCounted = known.flatMap(statedToolFiles);
  let siblings;
  let why = null;
  const read = () => {
    const own = root ? describeTree(targetDir, { alsoCounted, places }) : { files: null, why: 'the folder does not exist' };
    why = own.why || null;
    if (!own.files) return null;
    siblings ||= siblingProjects(root, known);
    why = siblings.why || null;
    if (!siblings.projects) return null;
    for (const file of unseenScripts(root, known, own.files)) own.files.set(fromRoot(root, file), hashOf(file));
    for (const project of siblings.projects) {
      const beside = siblingFiles(root, project, places);
      if (!beside.files) { why = beside.why; return null; }
      for (const [name, id] of beside.files) own.files.set(name, id);
    }
    return own.files;
  };
  return Object.assign(read, { why: () => why });
}

/** The script files of this project a criterion's command names, directly or through a package script. */
function scriptsNamedBy(targetDir, criterion) {
  const root = realPath(targetDir) || targetDir;
  const files = stepsOf(root, criterion.verification || '').flatMap(scriptFilesOf);
  return [...new Set(files)].filter(file => contains(root, file)).map(file => fromRoot(root, file));
}

function contractCriteria(targetDir, slug) {
  try {
    const contract = JSON.parse(fs.readFileSync(path.join(targetDir, '.aioson', 'plans', slug, 'harness-contract.json'), 'utf8'));
    return Array.isArray(contract.criteria) ? contract.criteria : [];
  } catch {
    return [];
  }
}

/** The content of a delivery as one value: this project, and the ones its contract tests. */
function deliveryContent(targetDir, slug) {
  const files = contentFiles(targetDir, contractCriteria(targetDir, slug));
  return files && digestOf(files);
}

module.exports = { contentFiles, contentReader, scriptsNamedBy, deliveryContent };
