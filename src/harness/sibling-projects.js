'use strict';

// The other projects a contract tests. A check may exercise code that lives
// beside this project (`npm --prefix ../bot test`, a script that opens the bot
// by its full path), and the proof that stands for the next gate described this
// project only: with the neighbour broken, the gate still read the old green.
//
// They are found in what the commands say, in the package scripts those run and
// in the script files they name. One a script reaches by other means is not
// seen here.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { treeContentIdentity } = require('../lib/tree-content-identity');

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

function mentionedBy(root, command) {
  const bases = [root, ...[...command.matchAll(CHANGED_FOLDER)].map(match => path.resolve(root, match[1]))];
  const files = bases.flatMap(base => (command.match(SCRIPT_FILE) || []).map(name => path.resolve(base, name)));
  return {
    byCommand: mentionsOutside(root, command, bases),
    byScripts: [...new Set(files)].flatMap(file => mentionsOutside(root, readText(file), [root, path.dirname(file)]))
  };
}

// Each outside path once, and whether a command names it relative to here.
function outsidePaths(root, criteria) {
  const scripts = packageScripts(root);
  const found = new Map();
  for (const criterion of criteria) {
    const { byCommand, byScripts } = mentionedBy(root, expandedCommand(criterion.verification || '', scripts));
    for (const { target } of byScripts) found.set(target, found.get(target) || false);
    for (const { target, relative } of byCommand) found.set(target, found.get(target) || relative);
  }
  return found;
}

// Null when a command names a folder beside ours that no repository describes.
// The same path in a full form or inside a script may be an installed tool.
function siblingProjects(root, criteria) {
  const projects = [...outsidePaths(root, criteria)].map(([target, named]) => projectOf(root, target) || (named ? 'unknown' : null));
  return projects.includes('unknown') ? null : [...new Set(projects.filter(Boolean))].sort();
}

function siblingIdentity(target) {
  if (isDirectory(target)) return treeContentIdentity(target)?.tree || null;
  return 'sha256:' + crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
}

/**
 * The content a contract is proven on: this project and each one its checks
 * reach. Null when any of them cannot be described; the caller then has no
 * proof to compare and runs its checks.
 */
function contentIdentity(targetDir, criteria = []) {
  const own = treeContentIdentity(targetDir);
  const root = own && realPath(targetDir);
  if (!root) return null;
  const projects = siblingProjects(root, criteria.filter(Boolean));
  if (!projects) return null;
  const siblings = {};
  for (const project of projects) {
    const identity = siblingIdentity(project);
    if (!identity) return null;
    siblings[path.relative(root, project).replace(/\\/g, '/')] = identity;
  }
  return { ...own, siblings };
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
  const identity = contentIdentity(targetDir, contractCriteria(targetDir, slug));
  if (!identity) return null;
  return [identity.tree, ...Object.entries(identity.siblings).map(([name, id]) => `${name}=${id}`)].join(' ');
}

module.exports = { contentIdentity, deliveryContent };
