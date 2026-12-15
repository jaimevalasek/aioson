'use strict';

// A literal key that no dictionary holds reaches the user raw: t() returns the
// key itself, so a `t('x.y') || 'fallback'` never falls back either.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const en = require(path.join(SRC, 'i18n', 'messages', 'en.js'));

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

function lookup(dictionary, key) {
  return key.split('.').reduce((node, part) => (node && typeof node === 'object' ? node[part] : undefined), dictionary);
}

test('every literal t() key in src/ resolves in the English dictionary', () => {
  const unresolved = [];
  let seen = 0;
  for (const file of sourceFiles(SRC)) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(/\bt\(\s*(['"])([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)\1/gi)) {
      seen += 1;
      if (typeof lookup(en, match[2]) === 'string') continue;
      const line = text.slice(0, match.index).split('\n').length;
      unresolved.push(`${path.relative(ROOT, file).replace(/\\/g, '/')}:${line} ${match[2]}`);
    }
  }
  assert.ok(seen > 500, `expected to scan the CLI's message calls, saw ${seen}`);
  assert.deepEqual(unresolved, [], `keys printed raw to the user:\n${unresolved.join('\n')}`);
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
