'use strict';

// Claude Code on Windows runs each hook line in Git Bash, where `aioson` and
// `aioson-read-guard` resolve to npm's sh shim: sed, uname and cygpath run
// before node on every Read, Bash, Write and Edit (measured: ~0.6 s a call
// through the shim, ~0.2 s calling node on the script). The installer writes
// what that shim would run instead — the node beside it on the script it names
// — and keeps the bare name wherever that is not a stable npm install.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { buildClaudeHooks, runHooksInstall, runHooksUninstall } = require('../src/commands/hooks-install');
const { npmShimLauncher } = require('../src/lib/hook-commands');
const { configPaths, isAiosonHandler } = require('../src/lib/hook-settings-files');

// npm's sh shim, as `npm i -g` writes it on Windows.
const shShim = (script) => [
  '#!/bin/sh',
  'basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")',
  '',
  'case `uname` in',
  '    *CYGWIN*|*MINGW*|*MSYS*)',
  '        if command -v cygpath > /dev/null 2>&1; then',
  '            basedir=`cygpath -w "$basedir"`',
  '        fi',
  '    ;;',
  'esac',
  '',
  'if [ -x "$basedir/node" ]; then',
  `  exec "$basedir/node"  "$basedir/${script}" "$@"`,
  'else ',
  `  exec node  "$basedir/${script}" "$@"`,
  'fi',
  ''
].join('\n');

/** A global npm prefix with the two shims and the package they point at. */
function fakePrefix(root, { withNode = true } = {}) {
  const prefix = path.join(root, 'npm prefix');
  const bin = path.join(prefix, 'node_modules', '@jaimevalasek', 'aioson', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ['aioson', 'aioson-read-guard']) {
    fs.writeFileSync(path.join(bin, `${name}.js`), '// stub\n', 'utf8');
    fs.writeFileSync(path.join(prefix, name), shShim(`node_modules/@jaimevalasek/aioson/bin/${name}.js`), 'utf8');
  }
  if (withNode) fs.writeFileSync(path.join(prefix, 'node.exe'), '', 'utf8');
  return { prefix, bin };
}

test('the launcher is what npm\'s sh shim on PATH would run: the node beside it, on the script it names', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-launcher-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { prefix, bin } = fakePrefix(root);
  const env = { PATH: [path.join(root, 'empty'), prefix].join(';') };
  const launcher = npmShimLauncher('aioson-read-guard', { platform: 'win32', env });
  assert.deepEqual(launcher, { node: path.join(prefix, 'node.exe'), script: path.join(bin, 'aioson-read-guard.js') });
  assert.equal(npmShimLauncher('aioson-read-guard', { platform: 'linux', env }), null, 'elsewhere the npm bin is a link, no shim cost');

  const { prefix: bare } = fakePrefix(path.join(root, 'b'), { withNode: false });
  assert.equal(npmShimLauncher('aioson', { platform: 'win32', env: { PATH: bare } }).node, 'node', 'no node.exe beside the shim: the shim runs node from PATH, so does the line');
});

test('no launcher for a transient or a foreign shim: an npx cache, a shim of another shape, nothing on PATH', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-launcher-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const npx = path.join(root, '_npx', '1a2b', 'node_modules', '.bin');
  fs.mkdirSync(path.join(root, '_npx', '1a2b', 'node_modules', '@jaimevalasek', 'aioson', 'bin'), { recursive: true });
  fs.mkdirSync(npx, { recursive: true });
  fs.writeFileSync(path.join(root, '_npx', '1a2b', 'node_modules', '@jaimevalasek', 'aioson', 'bin', 'aioson.js'), '', 'utf8');
  fs.writeFileSync(path.join(npx, 'aioson'), shShim('../@jaimevalasek/aioson/bin/aioson.js'), 'utf8');
  assert.equal(npmShimLauncher('aioson', { platform: 'win32', env: { PATH: npx } }), null, 'an npx run must not pin its cache');
  const volta = path.join(root, 'volta');
  fs.mkdirSync(volta, { recursive: true });
  fs.writeFileSync(path.join(volta, 'aioson.exe'), '', 'utf8');
  assert.equal(npmShimLauncher('aioson', { platform: 'win32', env: { PATH: volta } }), null);
  assert.equal(npmShimLauncher('aioson', { platform: 'win32', env: { PATH: path.join(root, 'nothing') } }), null);
  const { prefix } = fakePrefix(path.join(root, 'gone'));
  fs.rmSync(path.join(prefix, 'node_modules'), { recursive: true, force: true });
  assert.equal(npmShimLauncher('aioson', { platform: 'win32', env: { PATH: prefix } }), null, 'a shim whose package is gone');
});

test('Claude lines with a launcher stay AIOSON\'s: recognized, replaced on reinstall, removed on uninstall', () => {
  const launchers = {
    aioson: { node: 'C:\\Program Files\\nodejs\\node.exe', script: 'C:\\Program Files\\nodejs\\node_modules\\@jaimevalasek\\aioson\\bin\\aioson.js' },
    'aioson-read-guard': { node: 'C:\\Program Files\\nodejs\\node.exe', script: 'C:\\Program Files\\nodejs\\node_modules\\@jaimevalasek\\aioson\\bin\\aioson-read-guard.js' }
  };
  const hooks = buildClaudeHooks('dev', true, 'auto', true, { launchers });
  const read = hooks.PreToolUse.find((group) => group.matcher === 'Read|Bash|PowerShell').hooks[0].command;
  assert.equal(read, '\'C:/Program Files/nodejs/node.exe\' \'C:/Program Files/nodejs/node_modules/@jaimevalasek/aioson/bin/aioson-read-guard.js\' "$PWD" 2>/dev/null || true');
  const emit = hooks.PostToolUse[0].hooks[0].command;
  assert.match(emit, /^'C:\/Program Files\/nodejs\/node\.exe' 'C:\/Program Files\/nodejs\/node_modules\/@jaimevalasek\/aioson\/bin\/aioson\.js' hooks:emit "\$PWD" --agent='dev'/);
  for (const group of Object.values(hooks).flat()) {
    for (const handler of group.hooks) assert.equal(isAiosonHandler(handler), true, handler.command);
  }
  assert.equal(isAiosonHandler({ command: '\'C:/tools/node.exe\' \'C:/my/notify.js\' "$PWD"' }), false, 'a user\'s own node script is not ours');
});

test('on Windows the installed Claude lines run node on the shim\'s script, and a reinstall or uninstall finds them', { skip: process.platform !== 'win32' ? 'Git Bash and npm\'s sh shim are Windows-only' : false }, async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'aioson-launcher-home-'));
  const { prefix } = fakePrefix(root);
  const keys = ['HOME', 'USERPROFILE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME'];
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') || 'PATH';
  const saved = Object.fromEntries([...keys, pathKey].map((key) => [key, process.env[key]]));
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fsp.rm(root, { recursive: true, force: true });
  });
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  for (const key of keys.slice(2)) delete process.env[key];
  process.env[pathKey] = `${prefix};${saved[pathKey]}`;
  const silent = { log() {} };
  await runHooksInstall({ args: [root], options: { tool: 'claude', agent: 'dev' }, logger: silent });
  await runHooksInstall({ args: [root], options: { tool: 'claude', agent: 'dev' }, logger: silent });
  const settings = JSON.parse(await fsp.readFile(configPaths().claude, 'utf8'));
  const commands = Object.values(settings.hooks).flat().flatMap((group) => group.hooks.map((handler) => handler.command));
  const guards = commands.filter((command) => command.includes('aioson-read-guard.js'));
  assert.equal(guards.length, 1, 'a reinstall replaces the line instead of stacking it');
  assert.ok(guards[0].startsWith(`'${prefix.replace(/\\/g, '/')}/node.exe' `), guards[0]);
  await runHooksUninstall({ args: [root], options: { tool: 'claude' }, logger: silent });
  assert.equal(fs.existsSync(configPaths().claude) ? JSON.stringify(JSON.parse(fs.readFileSync(configPaths().claude, 'utf8')).hooks || {}) : '{}', '{}');
});

test('a launcher line whose package is gone passes silently in Git Bash, as a missing shim does', { skip: process.platform !== 'win32' || !fs.existsSync('C:\\Program Files\\Git\\bin\\bash.exe') ? 'needs Git Bash' : false }, () => {
  const hooks = buildClaudeHooks('dev', false, 'dev', true, { launchers: { 'aioson-read-guard': { node: process.execPath, script: path.join(os.tmpdir(), 'aioson-gone', 'bin', 'aioson-read-guard.js') } } });
  const line = hooks.PreToolUse[0].hooks[0].command;
  const result = spawnSync('C:\\Program Files\\Git\\bin\\bash.exe', ['-c', line], { input: '{"tool_name":"Read","tool_input":{"file_path":"x"}}', encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
});
