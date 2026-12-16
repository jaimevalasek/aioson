'use strict';

// A message key that no dictionary holds reaches the user raw: t() returns the
// key itself, so a `t('x.y') || 'fallback'` never falls back either. And a
// message whose `{placeholder}` gets no value reaches the user with the braces
// ("Contract not found for slug: {slug}"). Read from the source: every form a
// literal key is written in, the keys built from a template, and the
// placeholders of both dictionaries.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const en = require(path.join(SRC, 'i18n', 'messages', 'en.js'));
const ptBR = require(path.join(SRC, 'i18n', 'messages', 'pt-BR.js'));

const KEY = String.raw`[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+`;
const LITERAL_KEY = String.raw`(['"])(${KEY})\1`;
// Key-shaped literals that are no message key: a namespace handed to a key
// builder and check ids that happen to start with a dictionary block's name.
const NOT_KEYS = new Set(['cli.doc_new', 'config.exists', 'config.parsed']);
const FILE_EXTENSION = /\.(?:md|json|js|cjs|mjs|ts|zip|toml|cfg|ya?ml|txt|html|css|sqlite|lock|log|sh|ps1)$/;

function sourceFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'i18n') sourceFiles(full, out);
    } else if (entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

const SOURCES = sourceFiles(SRC).map((file) => ({ rel: path.relative(ROOT, file).replace(/\\/g, '/'), text: fs.readFileSync(file, 'utf8') }));

function lookup(dictionary, key) {
  return key.split('.').reduce((node, part) => (node && typeof node === 'object' ? node[part] : undefined), dictionary);
}

function placeholders(template) {
  return [...new Set([...String(template).matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((match) => match[1]))].sort();
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

/** The text of a call's arguments, from just after its `(` to the matching `)`. */
function argumentSpan(text, from) {
  let depth = 1;
  let quote = null;
  for (let i = from; i < text.length; i += 1) {
    const char = text[i];
    if (quote) {
      if (char === '\\') i += 1;
      else if (char === quote) quote = null;
    } else if (char === '\'' || char === '"' || char === '`') quote = char;
    else if (char === '(') depth += 1;
    else if (char === ')' && (depth -= 1) === 0) return text.slice(from, i);
  }
  return text.slice(from);
}

/** The first argument of an argument span: up to its first comma outside brackets and strings. */
function firstArgument(span) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < span.length; i += 1) {
    const char = span[i];
    if (quote) {
      if (char === '\\') i += 1;
      else if (char === quote) quote = null;
    } else if (char === '\'' || char === '"' || char === '`') quote = char;
    else if ('([{'.includes(char)) depth += 1;
    else if (')]}'.includes(char)) depth -= 1;
    else if (char === ',' && depth === 0) return span.slice(0, i);
  }
  return span;
}

function literalKeys(fragment) {
  return [...fragment.matchAll(new RegExp(LITERAL_KEY, 'g'))].map((match) => match[2]);
}

/**
 * Every literal handed to a translation, whatever the form: t('k'), t(cond ?
 * 'a' : 'b'), tr('k'), translate('k'), translated(t, 'k'), tFn(t, 'k'),
 * say(input, io, 'k'), any call passing `t` right before the key, and the
 * `key:` / `hintKey:` properties a renderer translates later.
 */
function translatedLiterals(text) {
  const found = [];
  const add = (index, keys) => { for (const key of keys) found.push({ index, key }); };
  // In a helper's arguments or a `key:` property other dotted names live too
  // (`key: 'parallel.scheduling'` is a config key): there, a message key is
  // one whose first segment is a dictionary block.
  const inBlock = (key) => Object.prototype.hasOwnProperty.call(en, key.split('.')[0]);
  for (const match of text.matchAll(/\b(?:t|tr|translate)\(/g)) {
    add(match.index, literalKeys(firstArgument(argumentSpan(text, match.index + match[0].length))));
  }
  for (const match of text.matchAll(/\b(?:say|translated|tFn)\(/g)) {
    add(match.index, literalKeys(argumentSpan(text, match.index + match[0].length)).filter(inBlock));
  }
  for (const match of text.matchAll(new RegExp(String.raw`\bt,\s*(?:[^,()'"]*\?\s*)?${LITERAL_KEY}(?:\s*:\s*${LITERAL_KEY})?`, 'g'))) {
    add(match.index, [match[2], match[4]].filter(Boolean).filter(inBlock));
  }
  for (const match of text.matchAll(new RegExp(String.raw`\b(?:key|[a-zA-Z]+Key)\s*:\s*(?:[^,(){}'"]*\?\s*)?${LITERAL_KEY}(?:\s*:\s*${LITERAL_KEY})?`, 'g'))) {
    add(match.index, [match[2], match[4]].filter(Boolean).filter(inBlock));
  }
  return found.filter((entry) => !NOT_KEYS.has(entry.key) && !FILE_EXTENSION.test(entry.key));
}

test('every literal key handed to a translation, in any calling form, resolves in the English dictionary', () => {
  const unresolved = [];
  let seen = 0;
  for (const { rel, text } of SOURCES) {
    for (const { index, key } of translatedLiterals(text)) {
      seen += 1;
      if (typeof lookup(en, key) !== 'string') unresolved.push(`${rel}:${lineOf(text, index)} ${key}`);
    }
  }
  assert.ok(seen > 1500, `expected to scan the CLI's message keys in every form, saw ${seen}`);
  assert.deepEqual([...new Set(unresolved)], [], `keys printed raw to the user:\n${unresolved.join('\n')}`);
});

test('a key-shaped literal inside a dictionary block is a message of that block, wherever it is written', () => {
  // The forms above are the known ones. Any other literal that names an
  // existing block (`cli.operator_memory.something`) is read as a key too: a
  // new helper cannot hide a raw key. A literal that is no key goes in NOT_KEYS.
  const unresolved = [];
  for (const { rel, text } of SOURCES) {
    for (const match of text.matchAll(new RegExp(LITERAL_KEY, 'g'))) {
      const key = match[2];
      if (NOT_KEYS.has(key) || FILE_EXTENSION.test(key) || lookup(en, key) !== undefined) continue;
      const parent = lookup(en, key.split('.').slice(0, -1).join('.'));
      if (parent && typeof parent === 'object') unresolved.push(`${rel}:${lineOf(text, match.index)} ${key}`);
    }
  }
  assert.deepEqual(unresolved, [], `literals naming a dictionary block but no message of it:\n${unresolved.join('\n')}`);
});

test('a key built from a template names a block that holds a message with that stem', () => {
  // t(`cli.op_profile.habit_${id}`): the block must exist and hold at least one
  // `habit_…` message, so a renamed block or stem is caught without listing ids.
  const broken = [];
  let seen = 0;
  for (const { rel, text } of SOURCES) {
    for (const match of text.matchAll(/`([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)*\.[a-z0-9_]*)\$\{/g)) {
      const prefix = match[1];
      const block = prefix.slice(0, prefix.lastIndexOf('.'));
      if (!Object.prototype.hasOwnProperty.call(en, block.split('.')[0])) continue;
      const stem = prefix.slice(prefix.lastIndexOf('.') + 1);
      const node = lookup(en, block);
      seen += 1;
      const holds = node && typeof node === 'object' && Object.keys(node).some((name) => name.startsWith(stem));
      if (!holds) broken.push(`${rel}:${lineOf(text, match.index)} \`${prefix}\${…}\``);
    }
  }
  assert.ok(seen >= 5, `expected to find the CLI's template keys, saw ${seen}`);
  assert.deepEqual(broken, [], `template keys pointing at no message:\n${broken.join('\n')}`);
});

test('a literal t() call gives every {placeholder} of its message a value', () => {
  // t('harness.contract_not_found') with no params printed "… slug: {slug}".
  const unfilled = [];
  const call = new RegExp(String.raw`\bt\(\s*${LITERAL_KEY}\s*(?:,\s*\{([^{}]*)\})?\s*\)`, 'g');
  for (const { rel, text } of SOURCES) {
    for (const match of text.matchAll(call)) {
      const template = lookup(en, match[2]);
      const needed = typeof template === 'string' ? placeholders(template) : [];
      if (needed.length === 0) continue;
      const given = match[3];
      if (given !== undefined && given.includes('...')) continue;
      const names = given === undefined ? [] : given.split(',').map((part) => part.split(':')[0].trim()).filter(Boolean);
      const missing = needed.filter((name) => !names.includes(name));
      if (missing.length > 0) unfilled.push(`${rel}:${lineOf(text, match.index)} ${match[2]} leaves {${missing.join('}, {')}} unfilled`);
    }
  }
  assert.deepEqual(unfilled, [], `messages printed with a literal {placeholder}:\n${unfilled.join('\n')}`);
});

test('English and pt-BR messages name the same placeholders', () => {
  const mismatched = [];
  let compared = 0;
  (function walk(a, b, prefix) {
    for (const [name, value] of Object.entries(a)) {
      const key = prefix ? `${prefix}.${name}` : name;
      const other = b && typeof b === 'object' ? b[name] : undefined;
      if (value && typeof value === 'object') walk(value, other, key);
      else if (typeof value === 'string' && typeof other === 'string') {
        compared += 1;
        const left = placeholders(value).join(',');
        const right = placeholders(other).join(',');
        if (left !== right) mismatched.push(`${key}: en {${left}} vs pt-BR {${right}}`);
      }
    }
  })(en, ptBR, '');
  assert.ok(compared > 1500, `expected to compare the two dictionaries, compared ${compared}`);
  assert.deepEqual(mismatched, [], `a value given for one language is missing in the other:\n${mismatched.join('\n')}`);
});

test('no message lives twice: a top-level block never repeats a block of cli.*', () => {
  // chain:audit and context:load had their messages under cli.* and, later, a
  // second copy at the top level that drifted from the first.
  const twins = Object.keys(en).filter((block) => block !== 'cli' && en[block] && typeof en[block] === 'object'
    && en.cli[block] && typeof en.cli[block] === 'object'
    && Object.keys(en[block]).some((name) => typeof en.cli[block][name] === 'string' && en.cli[block][name] === en[block][name]));
  assert.deepEqual(twins, []);
});

test('squad:agent-create prints its usage line, not the message key', async () => {
  const { createTranslator } = require(path.join(SRC, 'i18n'));
  const { runSquadAgentCreate } = require(path.join(SRC, 'commands', 'squad-agent-create.js'));
  const { t } = createTranslator('en');
  const errors = [];
  const logger = { log() {}, error: (line) => errors.push(String(line)) };
  const result = await runSquadAgentCreate({ args: [path.join(ROOT, 'does-not-matter')], options: {}, logger, t });
  assert.equal(result.ok, false);
  assert.match(errors.join('\n'), /^Usage: aioson squad:agent-create/m);
  assert.doesNotMatch(errors.join('\n'), /squad_agent_create\./);
});

test('chain:audit and context:load print their messages, with the real argument order and every target kind', async () => {
  const { createTranslator } = require(path.join(SRC, 'i18n'));
  const { runChainAudit } = require(path.join(SRC, 'commands', 'chain-audit.js'));
  const { runContextLoad } = require(path.join(SRC, 'commands', 'context-load.js'));
  for (const locale of ['en', 'pt-BR']) {
    const { t } = createTranslator(locale);
    const lines = [];
    const logger = { log: (line) => lines.push(String(line)), error: (line) => lines.push(String(line)) };
    await runChainAudit({ args: [ROOT], options: {}, logger, t });
    await runContextLoad({ args: [ROOT], options: {}, logger, t });
    await runContextLoad({ args: [ROOT], options: { target: 'bogus:x', agent: 'dev' }, logger, t });
    const text = lines.join('\n');
    assert.doesNotMatch(text, /(?:chain_audit|context_load)\.[a-z_]+/, `${locale}: a raw key`);
    assert.match(text, /aioson chain:audit <\S+> <\S+> /, `${locale}: the file is the second argument`);
    assert.match(text, /--file=/, `${locale}`);
    assert.equal((text.match(/<rule\|brain\|doc\|skill>:<slug>/g) || []).length, 2, `${locale}: doc: and skill: targets are accepted, and said`);
  }
});
