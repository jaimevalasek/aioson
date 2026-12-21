'use strict';

// What a contract command runs, step by step and each in its folder.
//
// `cd ../.. && npm run build` says nothing about the project until it is read
// the way a shell would: the second step runs two folders up, and `build` is a
// script of the package.json found there, which may run others in turn. Reading
// the text alone missed scripts of another package, the ones npm runs before
// and after, and any name with a flag in front.
const fs = require('node:fs');
const path = require('node:path');

const MAX_TEXT_BYTES = 512 * 1024;
const MAX_PARENTS = 6;
const TOKEN = /"[^"]*"|'[^']*'|&&|\|\||[;|&\n()]|[^"'&|;\n()]+/g;
const SEPARATOR = /^(?:&&|\|\||[;|&\n()])$/;
const CHANGE_FOLDER = /^(cd|chdir|pushd)\s+(?:\/d\s+)?["']?([^"']+?)["']?\s*$/i;
// A command line of its own inside quotes: `sh -c "cd api && npm test"`.
const QUOTED_COMMAND = /(["'])((?:(?!\1)[^\n])*?\b(?:cd|pushd)\s(?:(?!\1)[^\n])*)\1/g;
const PACKAGE_MANAGER = /(?:^|[\s"'])(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+([^"'\n]+)/g;
const FOLDER_FLAG = /^(?:--prefix|--dir|--cwd|-C)(?:=(.+))?$/;
const VALUE_FLAG = /^(?:--filter|-F|--workspace|-w|--loglevel|--script-shell)$/;
// Tools that take the names of several scripts.
const SCRIPT_RUNNER = /\b(?:run-[sp]|npm-run-all2?|concurrently|turbo|wireit)\b/;
const SCRIPT_FILE = /[^\s"'`|&;<>(),=]+\.(?:[cm]?[jt]sx?|py|rb|php|sh|ps1)\b/gi;

function readText(file) {
  try {
    return fs.statSync(file).size <= MAX_TEXT_BYTES ? fs.readFileSync(file, 'utf8') : '';
  } catch {
    return '';
  }
}

function readPackage(folder) {
  try { return JSON.parse(readText(path.join(folder, 'package.json'))) || {}; } catch { return {}; }
}

// The steps of one command line, following `cd`, `popd` and parentheses.
function splitSteps(command, start) {
  const steps = [];
  const outer = [];
  const pushed = [];
  let cwd = start;
  let text = '';
  const close = () => {
    const step = text.trim();
    text = '';
    if (!step) return;
    steps.push({ cwd, text: step }, ...[...step.matchAll(QUOTED_COMMAND)].flatMap(match => splitSteps(match[2], cwd)));
    const change = step.match(CHANGE_FOLDER);
    if (change?.[1].toLowerCase() === 'pushd') pushed.push(cwd);
    if (change) cwd = path.resolve(cwd, change[2]);
    else if (/^popd\b/i.test(step)) cwd = pushed.pop() || cwd;
  };
  for (const token of command.match(TOKEN) || []) {
    if (!SEPARATOR.test(token)) { text += token; continue; }
    close();
    if (token === '(') outer.push(cwd);
    if (token === ')') cwd = outer.pop() || cwd;
  }
  close();
  return steps;
}

function nearestPackage(folder) {
  let current = folder;
  for (let level = 0; level <= MAX_PARENTS; level += 1) {
    if (fs.existsSync(path.join(current, 'package.json'))) return current;
    current = path.dirname(current);
  }
  return folder;
}

// `npm --prefix ../bot run --silent smoke -- --fast`: the script and the folder
// whose package.json has it.
function calledScript(rest, cwd) {
  const words = rest.trim().split(/\s+/);
  const names = [];
  let folder = null;
  for (let index = 0; index < words.length && words[index] !== '--'; index += 1) {
    const flag = words[index].match(FOLDER_FLAG);
    if (flag) folder = path.resolve(cwd, flag[1] || words[++index] || '.');
    else if (VALUE_FLAG.test(words[index])) index += 1;
    else if (!words[index].startsWith('-')) names.push(words[index]);
  }
  const name = ['run', 'run-script'].includes(names[0]) ? names[1] : names[0];
  return { folder: folder || nearestPackage(cwd), name };
}

function namedScripts(step, scriptsOf) {
  const called = [...step.text.matchAll(PACKAGE_MANAGER)].map(match => calledScript(match[1], step.cwd));
  if (!SCRIPT_RUNNER.test(step.text)) return called;
  const folder = nearestPackage(step.cwd);
  const words = step.text.split(/[\s"']+/).map(word => word.replace(/^npm:/, ''));
  const matches = name => words.some(word => word === name || (word.endsWith('*') && name.startsWith(word.replace(/\*+$/, ''))));
  return [...called, ...Object.keys(scriptsOf(folder)).filter(matches).map(name => ({ folder, name }))];
}

/**
 * Every step a command runs from `root`, `{ cwd, text }`, the package scripts
 * it calls included, with what npm runs before and after each.
 */
function stepsOf(root, command) {
  const packages = new Map();
  const scriptsOf = folder => {
    if (!packages.has(folder)) packages.set(folder, readPackage(folder).scripts || {});
    return packages.get(folder);
  };
  const seen = new Set();
  const expand = (text, cwd) => splitSteps(text, cwd).flatMap(step => [step, ...namedScripts(step, scriptsOf).flatMap(({ folder, name }) => {
    if (!name || seen.has(folder + '\0' + name)) return [];
    seen.add(folder + '\0' + name);
    const scripts = scriptsOf(folder);
    return ['pre' + name, name, 'post' + name].filter(key => typeof scripts[key] === 'string').flatMap(key => expand(scripts[key], folder));
  })]);
  return expand(command, root);
}

/** The script files a step names. */
function scriptFilesOf({ cwd, text }) {
  return [...new Set((text.match(SCRIPT_FILE) || []).map(name => path.resolve(cwd, name)))].filter(file => fs.existsSync(file));
}

module.exports = { stepsOf, scriptFilesOf, readPackage, readText };
