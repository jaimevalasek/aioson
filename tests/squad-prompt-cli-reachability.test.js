'use strict';

// Every `aioson <command>` an @squad prompt surface tells the agent to run must
// be a command the CLI actually registers. For months the package contract and
// the create task said `squad:agent:create` while only `squad:agent-create`
// existed — the one documented door into the executor generator fell through
// to "unknown command", and no test noticed because docs and cli.js were
// never compared. This pins the comparison for the whole squad surface.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { resolveSquadPreflight, OPERATIONS, OPERATION_ALIASES } = require('../src/lib/squad-preflight');

const ROOT = path.join(__dirname, '..');
const TEMPLATE = path.join(ROOT, 'template', '.aioson');

function walk(dir) {
  let out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out = out.concat(walk(full));
    else if (entry.name.endsWith('.md')) out.push(full);
  }
  return out;
}

function squadSurfaces() {
  const files = [path.join(TEMPLATE, 'agents', 'squad.md')];
  for (const f of fs.readdirSync(path.join(TEMPLATE, 'tasks'))) if (/^squad-.*\.md$/.test(f)) files.push(path.join(TEMPLATE, 'tasks', f));
  files.push(...walk(path.join(TEMPLATE, 'docs', 'squad')));
  files.push(...walk(path.join(TEMPLATE, 'skills', 'squad')));
  return files;
}

function registeredCommands() {
  const cli = fs.readFileSync(path.join(ROOT, 'src', 'cli.js'), 'utf8');
  const set = new Set();
  for (const m of cli.matchAll(/command === '([a-z0-9:-]+)'/g)) set.add(m[1]);
  // Plain commands are COMMAND_TABLE rows, `[[names], (input) => run(input)]`.
  for (const [, list] of cli.matchAll(/^\s*\[\[([^\]]*)\], \(input\) => /gm)) {
    for (const m of list.matchAll(/'([a-z0-9:-]+)'/g)) set.add(m[1]);
  }
  return set;
}

test('every aioson command named by a squad prompt surface is registered in the CLI', () => {
  const registered = registeredCommands();
  assert.ok(registered.has('squad:validate'));
  const unknown = [];
  for (const file of squadSurfaces()) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/\baioson\s+([a-z][a-z0-9]*(?::[a-z0-9-]+)+)/g)) {
      const cmd = m[1];
      if (!registered.has(cmd)) unknown.push(`${path.relative(ROOT, file)} → aioson ${cmd}`);
    }
  }
  assert.deepEqual([...new Set(unknown)], [], `commands documented but not registered:\n${unknown.join('\n')}`);
});

test('the executor generator answers to both spellings the docs ever used', () => {
  const registered = registeredCommands();
  assert.ok(registered.has('squad:agent-create'));
  assert.ok(registered.has('squad:agent:create'));
});

test('every explicit squad operation in the shipped kernel resolves its declared task and shipped modules', () => {
  const kernel = fs.readFileSync(path.join(TEMPLATE, 'agents/squad.md'), 'utf8');
  const routes = [...kernel.matchAll(/- `@squad ([a-z-]+) [^`]*` → `([^`]+)`/g)];
  assert.ok(routes.length >= 17, 'the test must inspect the actual public routing table');
  for (const [, operation, task] of routes) {
    const result = resolveSquadPreflight({ operation });
    assert.equal(result.ok, true, `public operation ${operation} must resolve`);
    assert.ok(result.tasks.includes(task), `${operation} must select ${task}`);
    for (const file of [...result.tasks, ...result.modules.map((module) => module.file)]) {
      assert.ok(fs.existsSync(path.join(ROOT, 'template', file)), `${operation}: missing ${file}`);
    }
  }
});

test('preflight support and completion commands are registered and aliases have explicit canonical targets', () => {
  const registered = registeredCommands();
  for (const operation of OPERATIONS) {
    const result = resolveSquadPreflight({ operation });
    for (const command of [...result.doneGate, ...(result.execution?.commands || [])]) {
      const match = command.match(/^aioson ([a-z0-9:-]+)/);
      if (match) assert.ok(registered.has(match[1]), `${operation}: unregistered ${match[1]}`);
    }
  }
  for (const [alias, canonical] of Object.entries(OPERATION_ALIASES)) {
    assert.ok(OPERATIONS.includes(canonical));
    assert.equal(resolveSquadPreflight({ operation: alias }).operation, canonical);
  }
});

test('learning review examples pass explicit project and subcommand arguments to the CLI', async t => {
  const os = require('node:os');
  const { spawnSync } = require('node:child_process');
  const { openRuntimeDb } = require('../src/runtime-store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-learning-doc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { db } = await openRuntimeDb(dir);
  db.close();
  const doc = fs.readFileSync(path.join(TEMPLATE, 'tasks/squad-learning-review.md'), 'utf8');
  const commands = [...doc.matchAll(/`aioson squad:learning ([^`]+)`/g)].map(match => match[1]);
  assert.equal(commands.length, 5);
  for (const command of commands) {
    assert.ok(command.startsWith('. --sub='));
    assert.ok(command.includes('--squad=<slug>'));
    if (command.includes('--sub=promote')) {
      assert.ok(command.includes('--id=<id>'));
      continue;
    }
    const args = command.replace('<slug>', 'fixture').split(' ');
    args[0] = dir;
    const child = spawnSync(process.execPath, [path.join(ROOT, 'bin/aioson.js'), 'squad:learning', ...args, '--json'], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    const result = JSON.parse(child.stdout);
    assert.ok(result.found === true || result.exported === true || result.archived === 0, child.stdout);
  }
});
