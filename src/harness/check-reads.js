'use strict';

// Which checks a change touches.
//
// A correction of one line repeated the whole contract: three fixes in a row,
// two of them in a test, ran twelve checks three times. A criterion may state
// what it `reads`, and then its last green run stands until one of those files
// changes. It also reads what the checks it comes `after` read, less what its
// own list leaves out (`!src/shell/**`).
//
// A list that says too little would keep a green that no longer holds, so the
// doubt always runs the check: what is not described by any list touches every
// check, and so do dependencies, environment and tool configuration. A check
// that fails with nothing it reads changed shows its list is incomplete, and
// the list is ignored until it is corrected.
const { matchGlob } = require('./glob-match');
const { isTodoPlaceholder } = require('./contract-schema');
const { isReplayedScript } = require('../lib/tree-content-identity');

const SHOWN_FILES = 3;
const ID_LENGTH = 12;
// What every check stands on, wherever it is: the environment, the versions of
// the tools, the dependencies and the configuration of the build, by stack.
const GROUND_NAMES = [
  '\\.env[^/]*', 'Dockerfile[^/]*', '[^/]+\\.Dockerfile', '(?:docker-)?compose[^/]*\\.ya?ml', 'Makefile',
  '\\.(?:nvmrc|node-version|python-version|ruby-version|java-version|tool-versions)', 'mise\\.toml', 'rust-toolchain(?:\\.toml)?', 'global\\.json',
  'package(?:-lock)?\\.json', 'npm-shrinkwrap\\.json', 'pnpm-(?:lock|workspace)\\.yaml', 'yarn\\.lock', 'bun\\.lockb?', 'bunfig\\.toml', '\\.npmrc', '\\.yarnrc(?:\\.yml)?',
  'deno\\.(?:jsonc?|lock)', '[jt]sconfig[^/]*\\.json', '[^/]+\\.config\\.(?:[cm]?[jt]s|json)', '(?:turbo|nx|lerna)\\.json',
  '(?:jest|vitest)\\.(?:setup|workspace)\\.[cm]?[jt]s', '\\.(?:eslintrc|babelrc|swcrc|prettierrc|postcssrc|browserslistrc|mocharc)[^/]*',
  'Cargo\\.(?:toml|lock)', 'composer\\.(?:json|lock)', 'phpunit\\.xml(?:\\.dist)?', 'go\\.(?:mod|sum|work)', 'Gemfile(?:\\.lock)?',
  'requirements[^/]*\\.txt', 'requirements/[^/]+\\.txt', 'pyproject\\.toml', '(?:poetry|uv|pdm)\\.lock', 'Pipfile(?:\\.lock)?', 'setup\\.(?:py|cfg)', '(?:tox|pytest)\\.ini',
  'pom\\.xml', '(?:build|settings)\\.gradle(?:\\.kts)?', 'gradle\\.(?:properties|lockfile)', '[^/]+\\.versions\\.toml', 'build\\.sbt',
  '[^/]+\\.(?:cs|fs|vb)proj', '[^/]+\\.slnx?', 'Directory\\.(?:Build|Packages)\\.(?:props|targets)', 'packages\\.lock\\.json', 'nuget\\.config',
  'mix\\.(?:exs|lock)', 'pubspec\\.(?:yaml|lock)', 'Package\\.(?:swift|resolved)', 'CMakeLists\\.txt'
];
const GROUND = new RegExp(`(?:^|/)(?:${GROUND_NAMES.join('|')})$`);

/** What a run was made on, short enough to keep: `{ path: id }`. */
function snapshotOf(files) {
  return Object.fromEntries([...files].map(([name, id]) => [name, id.slice(0, ID_LENGTH)]));
}

/**
 * The files that differ between an earlier run and now. A script QA added since
 * took no part in that run.
 */
function changedSince(snapshot, files) {
  const now = snapshotOf(files);
  const added = Object.keys(now).filter(name => !Object.hasOwn(snapshot, name) && !isReplayedScript(name));
  return [...Object.keys(snapshot).filter(name => snapshot[name] !== now[name]), ...added].sort();
}

// `src` and `src/` say the folder.
function asGlob(entry, names) {
  const plain = entry.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  return names.some(name => name.startsWith(plain + '/')) ? plain + '/**' : plain;
}

function asEntry(text, names) {
  const out = text.startsWith('!');
  return { text, out, glob: asGlob(out ? text.slice(1) : text, names) };
}

// What a criterion's own list says, or why it cannot be used.
function ownList(criterion, names, incomplete) {
  if (!Array.isArray(criterion.reads)) return { why: 'does not state what it reads' };
  if (incomplete.includes(criterion.id)) return { why: 'failed before with nothing it reads changed: its `reads` misses something' };
  if (isTodoPlaceholder(criterion.reads[0])) return { why: 'its `reads` is still to be filled in' };
  const entries = criterion.reads.map(text => asEntry(text, names));
  const unknown = entries.find(entry => !entry.out && !names.some(name => matchGlob(entry.glob, name)));
  return unknown ? { why: `its \`reads\` entry "${unknown.text}" matches no file` } : { entries };
}

// The last entry that names a file decides, as in .gitignore; undefined when
// none does.
function verdictOf(entries, file) {
  const entry = entries.findLast(item => matchGlob(item.glob, file));
  return entry && !entry.out;
}

// Its own list first; where that says nothing, what the checks before it read.
function readsFile(item, file) {
  if (item.scripts.includes(file)) return true;
  return verdictOf(item.entries, file) ?? item.before.some(earlier => readsFile(earlier, file));
}

/**
 * The map of a contract over the files of now. `namedBy(criterion)` lists the
 * scripts its command names, and `incomplete` the ids whose list proved short.
 */
function impactMap({ criteria, files, namedBy, incomplete = [] }) {
  const names = [...files.keys()];
  const items = new Map();
  // `after` looks back only, so what comes before is already here.
  for (const criterion of criteria) {
    const { entries = [], why } = ownList(criterion, names, incomplete);
    const before = (criterion.after || []).map(id => items.get(id)).filter(Boolean);
    const silent = before.find(item => item.why);
    items.set(criterion.id, {
      id: criterion.id, entries, before, scripts: namedBy(criterion),
      why: why || (silent ? `comes after ${silent.id}, which ${silent.why}` : null)
    });
  }
  const described = file => [...items.values()].some(item => item.scripts.includes(file) || verdictOf(item.entries, file));
  return {
    /** Of the changed files, those that send this check back to work. */
    touching(id, changed) {
      const item = items.get(id);
      if (!item || item.why) return changed;
      return changed.filter(file => GROUND.test(file) || readsFile(item, file) || !described(file));
    },
    /** Changed files no list describes: they repeat every check. */
    undescribed: changed => changed.filter(file => !GROUND.test(file) && !described(file)),
    whyWhole: id => items.get(id)?.why || null
  };
}

function someOf(files) {
  return files.slice(0, SHOWN_FILES).join(', ') + (files.length > SHOWN_FILES ? ` and ${files.length - SHOWN_FILES} more` : '');
}

module.exports = { snapshotOf, changedSince, impactMap, someOf };
