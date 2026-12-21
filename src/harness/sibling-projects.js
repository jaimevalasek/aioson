'use strict';

// The other projects a contract tests. A check may exercise code that lives
// beside this project (`npm --prefix ../bot test`, a script that opens the bot
// by its full path), and the proof that stands for the next gate described this
// project only: with the neighbour broken, the gate still read the old green.
//
// They are found in what the commands say, in the package scripts those run and
// in the script files they name. One a script reaches by other means is stated
// in the `reads` of the check.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { treeFiles, isReplayedScript, digestOf } = require('../lib/tree-content-identity');

const MAX_SCRIPT_BYTES = 512 * 1024;
const SCRIPT_FILE = /[^\s"'`|&;<>(),=]+\.(?:[cm]?[jt]sx?|py|rb|php|sh|ps1)\b/gi;
const PACKAGE_SCRIPT = /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([\w:.-]+)/g;
const CHANGED_FOLDER = /(?:^|&&|;|\|\|)\s*(?:cd|pushd)\s+["']?([^\s"'&;|]+)/g;
// `../x`, `lib/../../x`, `C:/x`, `/x`, from the start of a word.
const MENTION = /(?<![^\s"'`|&;<>(),=])(?:[A-Za-z]:[\\/]|[^\s"'`|&;<>(),=]*\.\.[\\/]|[\\/])[^\s"'`|&;<>(),]*/g;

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

function readText(file) {
  try {
    return fs.statSync(file).size <= MAX_SCRIPT_BYTES ? fs.readFileSync(file, 'utf8') : '';
  } catch {
    return '';
  }
}

function packageScripts(root) {
  try { return JSON.parse(readText(path.join(root, 'package.json'))).scripts || {}; } catch { return {}; }
}

// A command with the package scripts it runs, and those they run in turn.
function expandedCommand(command, scripts) {
  const seen = new Set();
  let text = command;
  for (const [, name] of command.matchAll(PACKAGE_SCRIPT)) {
    if (seen.has(name) || typeof scripts[name] !== 'string') continue;
    seen.add(name);
    const { [name]: own, ...others } = scripts;
    text += '\n' + expandedCommand(own, others);
  }
  return text;
}

// Every existing path a text mentions outside the project and not above it.
// `resolve(here, '..', 'bot')` and `${here}/../bot` read as `../bot`.
function mentionsOutside(root, text, bases) {
  const joined = text.replace(/(["'`])\s*,\s*\1/g, '/').replace(/\$\{[^}]*\}/g, '.');
  const names = new Set((joined.match(MENTION) || []).map(name => name.replace(/\\+/g, '/')));
  const found = [];
  for (const name of names) {
    for (const base of bases) {
      const target = realPath(path.resolve(base, name));
      if (target && !contains(root, target) && !contains(target, root)) found.push({ target, relative: !path.isAbsolute(name) });
    }
  }
  return found;
}

function repositoryAround(target) {
  try {
    const folder = isDirectory(target) ? target : path.dirname(target);
    return realPath(execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: folder, encoding: 'utf8', timeout: 30000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
    }).trim());
  } catch {
    return null;
  }
}

// The whole repository a path belongs to; inside our own repository, the
// folder or file where that path parts from ours.
function projectOf(root, target) {
  const repository = repositoryAround(target);
  if (!repository || !contains(repository, root)) return repository;
  let apart = target;
  while (!contains(path.dirname(apart), root)) apart = path.dirname(apart);
  return apart;
}

// The folders a command runs in: the project, and each one it changes to.
function workingFolders(root, command) {
  return [root, ...[...command.matchAll(CHANGED_FOLDER)].map(match => path.resolve(root, match[1]))];
}

function scriptFiles(root, command) {
  const names = command.match(SCRIPT_FILE) || [];
  return [...new Set(workingFolders(root, command).flatMap(base => names.map(name => path.resolve(base, name))))];
}

function mentionedBy(root, command) {
  return {
    byCommand: mentionsOutside(root, command, workingFolders(root, command)),
    byScripts: scriptFiles(root, command).flatMap(file => mentionsOutside(root, readText(file), [root, path.dirname(file)]))
  };
}

// `reads` names a neighbour no command shows: `../bot/src/**` is its folder.
function statedOutside(root, criterion) {
  const entries = Array.isArray(criterion.reads) ? criterion.reads : [];
  return entries.flatMap(entry => mentionsOutside(root, entry.replace(/^!|[^\\/]*[*?].*$/g, ''), [root]));
}

// Each outside path once, and whether a command or a list names it relative to here.
function outsidePaths(root, criteria) {
  const scripts = packageScripts(root);
  const found = new Map();
  for (const criterion of criteria) {
    const { byCommand, byScripts } = mentionedBy(root, expandedCommand(criterion.verification || '', scripts));
    for (const { target } of byScripts) found.set(target, found.get(target) || false);
    for (const { target, relative } of [...byCommand, ...statedOutside(root, criterion)]) found.set(target, found.get(target) || relative);
  }
  return found;
}

// Null when a command names a folder beside ours that no repository describes.
// The same path in a full form or inside a script may be an installed tool.
function siblingProjects(root, criteria) {
  const projects = [...outsidePaths(root, criteria)].map(([target, named]) => projectOf(root, target) || (named ? 'unknown' : null));
  return projects.includes('unknown') ? null : [...new Set(projects.filter(Boolean))].sort();
}

function siblingFiles(target) {
  if (!isDirectory(target)) return new Map([['', crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex')]]);
  const files = treeFiles(target);
  return files && new Map([...files].filter(([name]) => !isReplayedScript(name)).map(([name, id]) => ['/' + name, id]));
}

function fromRoot(root, target) {
  return path.relative(root, target).replace(/\\/g, '/');
}

// `.aioson/` is tool state, except what a check states it reads there.
function statedToolFiles(criterion) {
  return Array.isArray(criterion?.reads) ? criterion.reads.filter(entry => entry.startsWith('.aioson/')) : [];
}

/**
 * Every file a contract is proven on, with the id of its content: this project,
 * and each one its checks reach under `../<project>/`. Null when any of them
 * cannot be described; the caller then has no proof to compare.
 */
function contentFiles(targetDir, criteria = []) {
  return contentReader(targetDir, criteria)();
}

/** The same, to be read several times: which projects the checks reach is found out once. */
function contentReader(targetDir, criteria = []) {
  const root = realPath(targetDir);
  const stated = criteria.flatMap(statedToolFiles);
  let projects;
  return () => {
    const files = root && treeFiles(targetDir, stated);
    if (files && projects === undefined) projects = siblingProjects(root, criteria.filter(Boolean));
    if (!files || !projects) return null;
    for (const project of projects) {
      const beside = siblingFiles(project);
      if (!beside) return null;
      for (const [name, id] of beside) files.set(fromRoot(root, project) + name, id);
    }
    return files;
  };
}

/** The script files of this project a criterion's command names, directly or through a package script. */
function scriptsNamedBy(targetDir, criterion) {
  const root = realPath(targetDir) || targetDir;
  return scriptFiles(root, expandedCommand(criterion.verification || '', packageScripts(root)))
    .filter(file => fs.existsSync(file) && contains(root, file)).map(file => fromRoot(root, file));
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
