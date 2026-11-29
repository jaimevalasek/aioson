'use strict';

// OpenCode has no shell hooks: the adapter is a plugin on its hook API that
// turns tool calls and replies into runtime events and hands a compacted
// session its checkpoint back. The generated file is loaded for real here and
// driven with the shapes @opencode-ai/plugin documents.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const {
  buildOpencodePlugin,
  runHooksInstall,
  runHooksUninstall
} = require('../src/commands/hooks-install');
const { configPaths } = require('../src/lib/hook-settings-files');
const { OPENCODE_PLUGIN_SIGNATURE } = require('../src/lib/opencode-plugin');
const { HEADER } = require('../src/lib/compaction-recap');

const CLI = path.join(__dirname, '..', 'bin', 'aioson.js');

function captureLogger() {
  const lines = [];
  return { lines, log: (line) => lines.push(String(line)), error: (line) => lines.push(String(line)) };
}

function makeProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-oc-plugin-'));
  fs.mkdirSync(path.join(dir, '.aioson'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.aioson', 'config.md'), '# project\n', 'utf8');
  return dir;
}

async function loadPlugin(dir, agent = 'dev') {
  const file = path.join(dir, 'aioson-plugin.mjs');
  fs.writeFileSync(file, buildOpencodePlugin(agent), 'utf8');
  const mod = await import(pathToFileURL(file).href);
  return mod.AiosonPlugin;
}

// The plugin spawns `aioson`; the suite points it at this checkout, and no
// inherited live session may capture the events.
async function withPluginEnv(fn) {
  const saved = {
    AIOSON_BIN: process.env.AIOSON_BIN,
    AIOSON_LIVE_SESSION_KEY: process.env.AIOSON_LIVE_SESSION_KEY,
    AIOSON_LIVE_SESSION: process.env.AIOSON_LIVE_SESSION
  };
  process.env.AIOSON_BIN = `node ${CLI}`;
  delete process.env.AIOSON_LIVE_SESSION_KEY;
  delete process.env.AIOSON_LIVE_SESSION;
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('buildOpencodePlugin bakes the agent in, signs the file and refuses shell-control names', () => {
  const source = buildOpencodePlugin('qa');
  assert.ok(source.startsWith(OPENCODE_PLUGIN_SIGNATURE));
  assert.match(source, /const AGENT = "qa";/);
  assert.match(source, /export const AiosonPlugin = async/);
  for (const hook of ['tool.execute.after', 'chat.message', 'experimental.text.complete', 'experimental.session.compacting', 'experimental.chat.system.transform']) {
    assert.ok(source.includes(`"${hook}"`), `hook ${hook} is wired`);
  }
  assert.throws(() => buildOpencodePlugin('dev; echo x'), /invalid agent name/);
});

test('the plugin records tool calls and replies, then gives a compacted session its checkpoint back, once', async () => {
  const dir = makeProject();
  try {
    await withPluginEnv(async () => {
      const AiosonPlugin = await loadPlugin(dir);
      const hooks = await AiosonPlugin({ directory: dir, worktree: dir, project: {}, client: null, $: null });

      await hooks['tool.execute.after'](
        { tool: 'write', sessionID: 's1', callID: 'c1', args: { filePath: path.join(dir, 'src', 'refund.js'), content: '' } },
        { title: 'refund.js', output: '', metadata: {} }
      );
      await hooks['tool.execute.after'](
        { tool: 'bash', sessionID: 's1', callID: 'c2', args: { command: 'npm test' } },
        { title: 'npm test', output: 'FAIL src/refund.test.js\n Tests  1 failed | 12 passed (13)', metadata: { exit: 1 } }
      );
      await hooks['tool.execute.after'](
        { tool: 'read', sessionID: 's1', callID: 'c3', args: { filePath: path.join(dir, 'README.md') } },
        { title: 'README.md', output: '', metadata: {} }
      );
      await hooks['experimental.text.complete'](
        { sessionID: 's1', messageID: 'm1', partID: 'p1' },
        { text: 'Corrigi o refund; falta o teste de borda.' }
      );

      const compacting = { context: [] };
      await hooks['experimental.session.compacting']({ sessionID: 's1' }, compacting);
      assert.equal(compacting.context.length, 1, 'the checkpoint goes into the compaction prompt');
      const checkpoint = compacting.context[0];
      assert.ok(checkpoint.startsWith(HEADER), checkpoint);
      assert.match(checkpoint, /Files changed, newest first: src\/refund\.js/);
      assert.doesNotMatch(checkpoint, /README/, 'reads are not recorded');
      assert.match(checkpoint, /Still failing \(latest run\): \$ npm test → FAIL src\/refund\.test\.js · Tests 1 failed \| 12 passed \(13\)/);
      assert.match(checkpoint, /Agent's last message \(its own claim\): Corrigi o refund/);

      await hooks.event({ event: { type: 'session.compacted', properties: { sessionID: 's1' } } });
      const system = { system: ['base prompt'] };
      await hooks['experimental.chat.system.transform']({ sessionID: 's1' }, system);
      assert.equal(system.system.length, 2, 'the first turn after the compaction gets the checkpoint');
      assert.ok(system.system[1].startsWith(HEADER));

      const again = { system: [] };
      await hooks['experimental.chat.system.transform']({ sessionID: 's1' }, again);
      assert.equal(again.system.length, 0, 'injected once per compaction');
      const other = { system: [] };
      await hooks['experimental.chat.system.transform']({ sessionID: 's2' }, other);
      assert.equal(other.system.length, 0, 'another session is untouched');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('edits through apply_patch (and the older patch) are recorded: GPT models in OpenCode edit with it', async (t) => {
  const dir = makeProject();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await withPluginEnv(async () => {
    const hooks = await (await loadPlugin(dir))({ directory: dir, worktree: dir });
    await hooks['tool.execute.after'](
      { tool: 'apply_patch', sessionID: 'p1', callID: 'c1', args: { patchText: '*** Begin Patch\n*** Update File: src/refund.js\n@@\n-a\n+b\n*** End Patch' } },
      { title: 'apply_patch', output: 'Success', metadata: { files: [{ type: 'update', filePath: path.join(dir, 'src', 'refund.js'), relativePath: 'src/refund.js' }] } }
    );
    await hooks['tool.execute.after'](
      { tool: 'patch', sessionID: 'p1', callID: 'c2', args: {} },
      { title: 'patch', output: 'Success', metadata: { files: [{ type: 'update', filePath: path.join(dir, 'src', 'other.js'), relativePath: 'src/other.js' }] } }
    );
    const compacting = { context: [] };
    await hooks['experimental.session.compacting']({ sessionID: 'p1' }, compacting);
    assert.match(compacting.context[0] || '', /Files changed, newest first: src\/other\.js, src\/refund\.js/, compacting.context[0]);
  });
});

test('the checkpoint speaks for the OpenCode session that compacted, not for another one on the project', async (t) => {
  const dir = makeProject();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await withPluginEnv(async () => {
    const hooks = await (await loadPlugin(dir))({ directory: dir, worktree: dir });
    const write = (session, file) => hooks['tool.execute.after']({ tool: 'write', sessionID: session, callID: file, args: { filePath: path.join(dir, file) } }, { title: '', output: '', metadata: {} });
    await write('s1', 'a.js');
    await write('s2', 'b.js');
    const compacting = { context: [] };
    await hooks['experimental.session.compacting']({ sessionID: 's1' }, compacting);
    assert.match(compacting.context[0] || '', /Files changed, newest first: a\.js/);
    assert.doesNotMatch(compacting.context[0] || '', /b\.js/);
  });
});

test('a hook never holds OpenCode: the telemetry is queued, and a compaction waits for the queue first', async (t) => {
  const dir = makeProject();
  const marker = path.join(dir, 'emits.log');
  const fake = path.join(dir, 'slow-aioson.js');
  fs.writeFileSync(fake, [
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    "if (args[0] === 'hooks:recap') { process.stdout.write(JSON.stringify({ additionalContext: 'checkpoint' })); process.exit(0); }",
    `setTimeout(() => { fs.appendFileSync(${JSON.stringify(marker)}, args[0] + '\\n'); process.exit(0); }, 1500);`
  ].join('\n'), 'utf8');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await withPluginEnv(async () => {
    process.env.AIOSON_BIN = `node ${fake}`;
    const hooks = await (await loadPlugin(dir))({ directory: dir, worktree: dir });
    await hooks['tool.execute.after']({ tool: 'bash', sessionID: 'q1', callID: 'c1', args: { command: 'npm test' } }, { title: '', output: 'ok', metadata: { exit: 0 } });
    assert.equal(fs.existsSync(marker), false, 'the tool call returned before the event was written');
    const compacting = { context: [] };
    await hooks['experimental.session.compacting']({ sessionID: 'q1' }, compacting);
    assert.deepEqual(fs.readFileSync(marker, 'utf8').trim().split('\n'), ['hooks:emit', 'hooks:emit'], 'the queued event first, then the compaction marker');
    assert.deepEqual(compacting.context, ['checkpoint']);
  });
});

test('an aioson that exits without reading a 70 KB payload never throws into OpenCode', async (t) => {
  const dir = makeProject();
  const fake = path.join(dir, 'gone-aioson.js');
  fs.writeFileSync(fake, 'process.exit(0);\n', 'utf8');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await withPluginEnv(async () => {
    process.env.AIOSON_BIN = `node ${fake}`;
    const hooks = await (await loadPlugin(dir))({ directory: dir, worktree: dir });
    // A task list is sent as it comes: 70 KB is past the pipe's buffer, so the
    // write fails after the child is gone (EPIPE/EOF) — inside the plugin.
    const todos = Array.from({ length: 700 }, (_, i) => ({ content: `${'x'.repeat(90)} ${i}`, status: 'pending' }));
    await hooks['tool.execute.after']({ tool: 'todowrite', sessionID: 'g1', callID: 'c1', args: { todos } }, { title: '', output: '', metadata: {} });
    await hooks['chat.message']({ sessionID: 'g1' }, { parts: [{ type: 'text', text: 'y'.repeat(300000) }] });
    const compacting = { context: [] };
    await hooks['experimental.session.compacting']({ sessionID: 'g1' }, compacting);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(compacting.context, [], 'nothing to restore, and nothing thrown');
  });
});

test('each payload field is bounded: prompt and reply are cut with a marker, a patch keeps only its file headers', async (t) => {
  const dir = makeProject();
  const log = path.join(dir, 'payloads.ndjson');
  const fake = path.join(dir, 'recording-aioson.js');
  fs.writeFileSync(fake, [
    "const fs = require('node:fs');",
    "if (process.argv[2] === 'hooks:recap') { process.stdout.write('{}'); process.exit(0); }",
    "let raw = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => { raw += chunk; });",
    `process.stdin.on('end', () => { fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ length: raw.length, payload: JSON.parse(raw || '{}') }) + '\\n'); });`
  ].join('\n'), 'utf8');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await withPluginEnv(async () => {
    process.env.AIOSON_BIN = `node ${fake}`;
    const hooks = await (await loadPlugin(dir))({ directory: dir, worktree: dir });
    const body = Array.from({ length: 6000 }, (_, i) => `+const line${i} = ${i};`).join('\n');
    await hooks['chat.message']({ sessionID: 'b1' }, { parts: [{ type: 'text', text: `/dev ${'p'.repeat(300000)}` }] });
    await hooks['tool.execute.after'](
      { tool: 'apply_patch', sessionID: 'b1', callID: 'c1', args: { patchText: `*** Begin Patch\n*** Add File: src/big.js\n${body}\n*** Update File: src/other.js\n@@\n-a\n+b\n*** End Patch` } },
      { title: 'apply_patch', output: 'Success', metadata: {} }
    );
    await hooks['experimental.text.complete']({ sessionID: 'b1', messageID: 'm1', partID: 'p1' }, { text: 'r'.repeat(300000) });
    await hooks['experimental.session.compacting']({ sessionID: 'b1' }, { context: [] });

    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(calls.every((call) => call.length < 9000), calls.map((call) => call.length).join(', '));
    const prompt = calls.find((call) => call.payload.hook_event_name === 'UserPromptSubmit').payload.prompt;
    assert.ok(prompt.startsWith('/dev ') && prompt.endsWith('[truncated by the AIOSON plugin]'), 'the activation stays readable, the cut is marked');
    assert.ok(calls.find((call) => call.payload.hook_event_name === 'Stop').payload.last_assistant_message.endsWith('[truncated by the AIOSON plugin]'));
    assert.equal(calls.find((call) => call.payload.tool_name === 'apply_patch').payload.tool_input.command,
      '*** Begin Patch\n*** Add File: src/big.js\n*** Update File: src/other.js\n*** End Patch', 'the files of the patch, never its body');
  });
});

test('a plugin file that cannot be read right now (EACCES) is never written over or removed', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'aioson-oc-eacces-'));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.CODEX_HOME;
  delete process.env.CLAUDE_CONFIG_DIR;
  const original = fsp.readFile;
  try {
    const pluginPath = configPaths().opencode;
    await fsp.mkdir(path.dirname(pluginPath), { recursive: true });
    const theirs = '// a plugin of their own\nexport const Theirs = async () => ({});\n';
    await fsp.writeFile(pluginPath, theirs, 'utf8');
    fsp.readFile = async (target, ...rest) => {
      if (path.resolve(String(target)) === path.resolve(pluginPath)) {
        const error = new Error('permission denied');
        error.code = 'EACCES';
        throw error;
      }
      return original.call(fsp, target, ...rest);
    };
    const installed = await runHooksInstall({ args: [home], options: { tool: 'opencode', agent: 'dev' }, logger: captureLogger() });
    assert.equal(installed.results[0].skipped, 'foreign-file', 'unreadable is not "no plugin"');
    const removed = await runHooksUninstall({ args: [home], options: { tool: 'opencode' }, logger: captureLogger() });
    assert.equal(removed.results[0].removed, false);
    fsp.readFile = original;
    assert.equal(await fsp.readFile(pluginPath, 'utf8'), theirs, 'the file is exactly what it was');
  } finally {
    fsp.readFile = original;
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fsp.rm(home, { recursive: true, force: true });
  }
});

test('a project folder with a cmd metacharacter still gets its events (Windows runs the plugin through cmd.exe)', async (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-oc-meta-'));
  const dir = path.join(parent, 'R&D-app');
  fs.mkdirSync(path.join(dir, '.aioson'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.aioson', 'config.md'), '# project\n', 'utf8');
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  await withPluginEnv(async () => {
    const hooks = await (await loadPlugin(dir))({ directory: dir, worktree: dir });
    await hooks['tool.execute.after']({ tool: 'write', sessionID: 'm1', callID: 'c1', args: { filePath: path.join(dir, 'src', 'a.js') } }, { title: '', output: '', metadata: {} });
    const compacting = { context: [] };
    await hooks['experimental.session.compacting']({ sessionID: 'm1' }, compacting);
    assert.match(compacting.context[0] || '', /Files changed, newest first: src\/a\.js/);
  });
});

test('the read guard stops an OpenCode read or bash call that would print a large .aioson/ data file whole, and nothing else', async () => {
  const dir = makeProject();
  const saved = process.env.AIOSON_READ_GUARD_BIN;
  process.env.AIOSON_READ_GUARD_BIN = `node ${path.join(__dirname, '..', 'bin', 'aioson-read-guard.js')}`;
  try {
    const big = ['# PRD', ''].concat(Array.from({ length: 40 }, (_, i) => `## Part ${i}\n\n${'texto da parte '.repeat(30)}\n`)).join('\n');
    fs.mkdirSync(path.join(dir, '.aioson', 'context'), { recursive: true });
    const prd = path.join(dir, '.aioson', 'context', 'prd-x.md');
    fs.writeFileSync(prd, big, 'utf8');
    fs.writeFileSync(path.join(dir, 'notes.md'), big, 'utf8');
    const hooks = await (await loadPlugin(dir))({ directory: dir, worktree: dir, project: {}, client: null, $: null });
    const before = hooks['tool.execute.before'];
    await assert.rejects(before({ tool: 'read', sessionID: 's', callID: 'c1' }, { args: { filePath: prd } }), /AIOSON read guard: \.aioson\/context\/prd-x\.md is a large file[\s\S]*## Part 1/);
    await assert.rejects(before({ tool: 'bash', sessionID: 's', callID: 'c2' }, { args: { command: 'cat .aioson/context/prd-x.md' } }), /read guard/);
    await before({ tool: 'read', sessionID: 's', callID: 'c3' }, { args: { filePath: prd, offset: 1, limit: 30 } });
    await before({ tool: 'read', sessionID: 's', callID: 'c4' }, { args: { filePath: path.join(dir, 'notes.md') } });
    await before({ tool: 'bash', sessionID: 's', callID: 'c5' }, { args: { command: 'cat .aioson/context/prd-x.md | grep Part' } });
    await before({ tool: 'edit', sessionID: 's', callID: 'c6' }, { args: { filePath: prd } });
    process.env.AIOSON_READ_GUARD_BIN = 'aioson-read-guard-that-does-not-exist';
    await before({ tool: 'read', sessionID: 's', callID: 'c7' }, { args: { filePath: prd } });
  } finally {
    if (saved === undefined) delete process.env.AIOSON_READ_GUARD_BIN;
    else process.env.AIOSON_READ_GUARD_BIN = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The guard as OpenCode calls it, pointed at this checkout.
async function withGuardBin(fn, bin = `node ${path.join(__dirname, '..', 'bin', 'aioson-read-guard.js')}`) {
  const saved = { AIOSON_READ_GUARD_BIN: process.env.AIOSON_READ_GUARD_BIN, AIOSON_BIN: process.env.AIOSON_BIN, AIOSON_READ_GUARD: process.env.AIOSON_READ_GUARD };
  delete process.env.AIOSON_READ_GUARD;
  delete process.env.AIOSON_BIN;
  if (bin) process.env.AIOSON_READ_GUARD_BIN = bin;
  else delete process.env.AIOSON_READ_GUARD_BIN;
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const bigDoc = () => ['# PRD', ''].concat(Array.from({ length: 40 }, (_, i) => `## Part ${i}\n\n${'texto da parte '.repeat(30)}\n`)).join('\n');

test('an OpenCode read offset is taken as OpenCode 1.19 sends it, 1-based: the range judged is the range read', async (t) => {
  const dir = makeProject();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.aioson', 'context'), { recursive: true });
  // Lines of 9,000 / 2,000 / 11,000 chars: lines 1-2 return 11,001 chars (fits), lines 2-3 return 13,001 (does not).
  const sized = path.join(dir, '.aioson', 'context', 'sized-notes.md');
  fs.writeFileSync(sized, ['a'.repeat(9000), 'b'.repeat(2000), 'c'.repeat(11000), 'd'.repeat(100), ...Array.from({ length: 20 }, () => 'e'.repeat(50))].join('\n'), 'utf8');
  await withGuardBin(async () => {
    const before = (await (await loadPlugin(dir))({ directory: dir, worktree: dir }))['tool.execute.before'];
    await before({ tool: 'read', sessionID: 's', callID: 'c1' }, { args: { filePath: sized, offset: 1, limit: 2 } });
    await assert.rejects(before({ tool: 'read', sessionID: 's', callID: 'c2' }, { args: { filePath: sized, offset: 2, limit: 2 } }), /read guard/);
  });
});

test('an OpenCode bash call in a workdir is judged in that folder, the way OpenCode runs it', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-oc-workdir-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // A monorepo: OpenCode opened at the root (itself a project), the command run in apps/web.
  const web = path.join(root, 'apps', 'web');
  for (const dir of [root, web]) {
    fs.mkdirSync(path.join(dir, '.aioson', 'context'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.aioson', 'config.md'), '# project\n', 'utf8');
  }
  fs.writeFileSync(path.join(web, '.aioson', 'context', 'big-notes.md'), bigDoc(), 'utf8');
  await withGuardBin(async () => {
    const before = (await (await loadPlugin(root))({ directory: root, worktree: root }))['tool.execute.before'];
    await assert.rejects(before({ tool: 'bash', sessionID: 's', callID: 'c1' }, { args: { command: 'cat big-notes.md', workdir: path.join(web, '.aioson', 'context') } }), /read guard/);
    await assert.rejects(before({ tool: 'bash', sessionID: 's', callID: 'c2' }, { args: { command: 'cat .aioson/context/big-notes.md', workdir: 'apps/web' } }), /read guard/, 'a relative workdir is OpenCode\'s directory joined with it');
    await before({ tool: 'bash', sessionID: 's', callID: 'c3' }, { args: { command: 'cat .aioson/context/big-notes.md' } });
  });
});

test('the OpenCode guard follows AIOSON_BIN when aioson-read-guard is not on PATH, and a .AIOSON path is not skipped', async (t) => {
  const dir = makeProject();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.aioson', 'context'), { recursive: true });
  const prd = path.join(dir, '.aioson', 'context', 'prd-x.md');
  fs.writeFileSync(prd, bigDoc(), 'utf8');
  // A PATH with `node` only: no aioson-read-guard anywhere on it.
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-oc-nodeonly-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'node.cmd'), `@"${process.execPath}" %*\r\n`, 'utf8');
  else fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') || 'PATH';
  const savedPath = process.env[pathKey];
  process.env[pathKey] = bin;
  t.after(() => { process.env[pathKey] = savedPath; });
  await withGuardBin(async () => {
    process.env.AIOSON_BIN = `node ${CLI}`;
    const before = (await (await loadPlugin(dir))({ directory: dir, worktree: dir }))['tool.execute.before'];
    await assert.rejects(before({ tool: 'read', sessionID: 's', callID: 'c1' }, { args: { filePath: prd } }), /read guard/, 'the guard beside the aioson AIOSON_BIN names');
    // On a case-insensitive file system `.AIOSON/` is the same folder, and the guard judges it so.
    if (fs.existsSync(prd.replace(`${path.sep}.aioson${path.sep}`, `${path.sep}.AIOSON${path.sep}`))) {
      await assert.rejects(before({ tool: 'bash', sessionID: 's', callID: 'c2' }, { args: { command: 'cat .AIOSON/context/prd-x.md' } }), /read guard/, 'the pre-filter ignores case, like the guard');
    }
  }, null);
});

test('a directory without .aioson gets no hooks at all', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-oc-none-'));
  try {
    const AiosonPlugin = await loadPlugin(dir);
    const hooks = await AiosonPlugin({ directory: dir, worktree: dir, project: {}, client: null, $: null });
    assert.deepEqual(hooks, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hooks:install --tool=opencode writes the plugin into the OpenCode config; uninstall removes only ours', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'aioson-oc-home-'));
  // The home redirected and the harnesses' own overrides cleared: nothing here
  // reads or writes the real ~/.config/opencode.
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.CODEX_HOME;
  delete process.env.CLAUDE_CONFIG_DIR;
  try {
    const pluginPath = configPaths().opencode;
    assert.equal(pluginPath, path.join(home, '.config', 'opencode', 'plugins', 'aioson.js'));

    const out = captureLogger();
    const installed = await runHooksInstall({ args: ['.'], options: { tool: 'opencode', agent: 'dev' }, logger: out });
    assert.equal(installed.ok, true);
    assert.ok((await fsp.readFile(pluginPath, 'utf8')).startsWith(OPENCODE_PLUGIN_SIGNATURE));
    assert.ok(out.lines.some((line) => /restart/i.test(line)), 'OpenCode loads plugins at startup');

    await fsp.writeFile(pluginPath, '// someone else\'s plugin\nexport const Mine = async () => ({});\n', 'utf8');
    const refused = await runHooksInstall({ args: ['.'], options: { tool: 'opencode', agent: 'dev' }, logger: captureLogger() });
    assert.equal(refused.results[0].skipped, 'foreign-file', 'a file that is not ours is never overwritten');
    const kept = await runHooksUninstall({ args: ['.'], options: { tool: 'opencode' }, logger: captureLogger() });
    assert.equal(kept.results[0].removed, false);
    assert.match(await fsp.readFile(pluginPath, 'utf8'), /someone else/);

    await fsp.unlink(pluginPath);
    await runHooksInstall({ args: ['.'], options: { tool: 'opencode', agent: 'dev' }, logger: captureLogger() });
    const removed = await runHooksUninstall({ args: ['.'], options: { tool: 'opencode' }, logger: captureLogger() });
    assert.equal(removed.results[0].removed, true);
    await assert.rejects(fsp.access(pluginPath));
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fsp.rm(home, { recursive: true, force: true });
  }
});
