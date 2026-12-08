'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  buildClaudeHooks,
  runHooksInstall,
  runHooksUninstall
} = require('../src/commands/hooks-install');
const { buildAntigravityHooks, scrubAntigravityHookFile } = require('../src/lib/antigravity-hooks');
const { normalizeHookAgentName } = require('../src/lib/hook-commands');
const {
  configPaths,
  isAiosonHandler,
  isAiosonHookEntry,
  readJsonForMerge
} = require('../src/lib/hook-settings-files');

// A temporary home with the harnesses' own overrides cleared, so nothing here
// ever reads or writes the real ~/.claude, ~/.codex or ~/.config/opencode.
async function withTempHome(fn) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-guard-home-'));
  const keys = ['HOME', 'USERPROFILE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  for (const key of keys.slice(2)) delete process.env[key];
  try {
    return await fn(home);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(home, { recursive: true, force: true });
  }
}

function captureLogger() {
  const lines = [];
  return { lines, log(value) { lines.push(String(value)); } };
}

test('buildClaudeHooks wires a PreToolUse context:guard hook by default', () => {
  const hooks = buildClaudeHooks('dev');
  assert.ok(Array.isArray(hooks.PreToolUse), 'PreToolUse section is present');
  const entry = hooks.PreToolUse[0];
  assert.equal(entry.matcher, 'Write|Edit|MultiEdit|NotebookEdit');
  const cmd = entry.hooks[0].command;
  assert.match(cmd, /aioson context:guard/);
  assert.match(cmd, /--tool=claude/);
  assert.match(cmd, /--agent='dev'/);
  assert.match(cmd, /--json/);
  assert.match(cmd, /2>\/dev\/null \|\| true/); // advisory, never blocks the tool
});

test('buildClaudeHooks omits the guard hook when opted out', () => {
  const hooks = buildClaudeHooks('dev', false);
  const commands = (hooks.PreToolUse || []).flatMap((group) => group.hooks.map((handler) => handler.command));
  assert.equal(commands.some((command) => /context:guard/.test(command)), false);
  // Telemetry hooks remain regardless of the guard opt-out.
  assert.ok(hooks.PostToolUse, 'PostToolUse telemetry stays');
  assert.ok(hooks.Stop, 'Stop hook stays');
  assert.equal(buildClaudeHooks('dev', false, 'dev', false).PreToolUse, undefined, 'both guards off: no PreToolUse at all');
});

test('buildClaudeHooks wires the read guard on Read, Bash and PowerShell by default, after the write guard', () => {
  const hooks = buildClaudeHooks('dev');
  assert.equal(hooks.PreToolUse.length, 2);
  const [write, read] = hooks.PreToolUse;
  assert.match(write.hooks[0].command, /^aioson context:guard /);
  assert.equal(read.matcher, 'Read|Bash|PowerShell');
  assert.equal(read.hooks[0].command, 'aioson-read-guard "$PWD" 2>/dev/null || true');
  assert.equal(isAiosonHandler(read.hooks[0]), true, 'reinstall and uninstall recognize it as AIOSON\'s');
  assert.equal(buildClaudeHooks('dev', true, 'dev', false).PreToolUse.length, 1, '--no-read-guard leaves only the write guard');
});

test('Antigravity: the read guard is a named hook in agy\'s shared hooks file, beside the user\'s, and uninstall removes only it', async () => {
  await withTempHome(async (home) => {
    const project = path.join(home, 'project');
    await fs.mkdir(project, { recursive: true });
    const shared = configPaths().antigravity_shared;
    assert.equal(shared, path.join(home, '.gemini', 'config', 'hooks.json'));
    await fs.mkdir(path.dirname(shared), { recursive: true });
    const mine = { PostToolUse: [{ matcher: 'run_command', hooks: [{ command: './lint.sh' }] }] };
    await fs.writeFile(shared, JSON.stringify({ 'my-lint': mine }, null, 2), 'utf8');
    const install = () => runHooksInstall({ args: [project], options: { tool: 'antigravity', agent: 'dev' }, logger: captureLogger() });
    await install();
    await install();
    const written = JSON.parse(await fs.readFile(shared, 'utf8'));
    assert.deepEqual(written['my-lint'], mine, 'the user\'s named hook stays as it was');
    const guard = written['aioson-read-guard'].PreToolUse[0];
    assert.equal(guard.matcher, 'read_file|view_file|run_command', 'agy\'s own tool names: read_file (measured live), view_file (older agy and the app)');
    const expected = process.platform === 'win32' ? 'aioson-read-guard . --host=antigravity 2>nul & exit /b 0' : 'aioson-read-guard "$PWD" --host=antigravity 2>/dev/null || true';
    assert.equal(guard.hooks[0].command, expected, 'agy runs the line with cmd /c on Windows');
    assert.equal(isAiosonHandler(guard.hooks[0]), true);
    assert.deepEqual(Object.keys(written).sort(), ['aioson', 'aioson-read-guard', 'my-lint'], 'a reinstall writes the same named hooks once');
    await runHooksUninstall({ args: [project], options: { tool: 'antigravity' }, logger: captureLogger() });
    assert.deepEqual(JSON.parse(await fs.readFile(shared, 'utf8')), { 'my-lint': mine });
  });
});

test('a reinstall replaces the read guard instead of stacking it, and --no-read-guard removes it', async () => {
  await withTempHome(async (home) => {
    const install = (options = {}) => runHooksInstall({ args: [home], options: { tool: 'claude', agent: 'dev', ...options }, logger: captureLogger() });
    const readGuards = async () => JSON.parse(await fs.readFile(configPaths().claude, 'utf8')).hooks.PreToolUse
      .flatMap((group) => group.hooks).filter((handler) => /^aioson-read-guard |aioson-read-guard\.js' /.test(handler.command)).length;
    await install();
    await install();
    assert.equal(await readGuards(), 1);
    await install({ 'no-read-guard': true });
    assert.equal(await readGuards(), 0);
  });
});

test('buildClaudeHooks bakes the requested agent into the guard command', () => {
  const hooks = buildClaudeHooks('qa');
  assert.match(hooks.PreToolUse[0].hooks[0].command, /--agent='qa'/);
});

test('normalizeHookAgentName accepts known agents, aliases, and kebab-case custom agents', () => {
  assert.equal(normalizeHookAgentName('@QA'), 'qa');
  assert.equal(normalizeHookAgentName('/dev'), 'dev');
  // pair/deyvin are retired ids folded into @dev.
  assert.equal(normalizeHookAgentName('@pair'), 'dev');
  assert.equal(normalizeHookAgentName('deyvin'), 'dev');
  assert.equal(normalizeHookAgentName('custom-agent-2'), 'custom-agent-2');
});

test('hook builders reject shell-control payloads in agent names', () => {
  const payloads = [
    'dev; echo AIOSON_PENTEST',
    'dev && echo AIOSON_PENTEST',
    'dev$(echo AIOSON_PENTEST)',
    'dev name',
    'dev\nname',
    'dev"name',
    "dev'name",
    '`dev`'
  ];

  for (const payload of payloads) {
    assert.throws(() => buildClaudeHooks(payload), /invalid agent name/);
    assert.throws(() => buildAntigravityHooks(payload), /invalid agent name/);
  }
});

test('runHooksInstall rejects invalid agent names before hook generation', async () => {
  const logs = [];
  const result = await runHooksInstall({
    args: ['.'],
    options: {
      tool: 'claude',
      agent: 'dev; echo AIOSON_PENTEST',
      'dry-run': true
    },
    logger: { log: (line) => logs.push(line) }
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'invalid_agent_name');
  assert.match(result.error, /invalid agent name/);
  assert.ok(logs.some((line) => line.includes('Invalid agent name')));
  assert.ok(logs.every((line) => !line.includes('--agent=dev; echo AIOSON_PENTEST')));
});

test('isAiosonHookEntry recognizes AIOSON-owned hooks and leaves user hooks alone', () => {
  const guard = { hooks: [{ type: 'command', command: 'aioson context:guard "$PWD" --tool=claude --json 2>/dev/null || true' }] };
  const emit = { hooks: [{ type: 'command', command: 'aioson hooks:emit "$PWD" --agent=dev --source=claude 2>/dev/null || true' }] };
  const done = { hooks: [{ type: 'command', command: 'aioson agent:done "$PWD" --agent=dev 2>/dev/null || true' }] };
  const userHook = { hooks: [{ type: 'command', command: 'npm run lint' }] };

  assert.equal(isAiosonHookEntry(guard), true);
  assert.equal(isAiosonHookEntry(emit), true);
  assert.equal(isAiosonHookEntry(done), true);
  assert.equal(isAiosonHookEntry(userHook), false);
  assert.equal(isAiosonHookEntry({}), false);
});

test('scrubAntigravityHookFile removes only AIOSON entries and preserves user hooks (P2)', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-hooks-uninst-'));
  const file = path.join(tmp, 'hooks.json');
  try {
    await fs.writeFile(file, JSON.stringify({
      hooks: {
        PostToolUse: [
          { matcher: 'Write', hooks: [{ command: 'aioson hooks:emit "$PWD" --agent=dev 2>/dev/null || true' }] },
          { matcher: 'Write', hooks: [{ command: 'my-own-tool log' }] }
        ],
        SessionStart: [{ type: 'command', command: 'aioson live:start "$PWD" --tool=antigravity' }]
      }
    }, null, 2), 'utf8');

    const res = await scrubAntigravityHookFile(file, false, captureLogger(), 'test');
    assert.equal(res.removed, true);

    const after = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.equal(after.hooks.PostToolUse.length, 1, 'only the user hook survives PostToolUse');
    assert.equal(after.hooks.PostToolUse[0].hooks[0].command, 'my-own-tool log');
    assert.equal(after.hooks.SessionStart, undefined, 'an emptied event key is dropped');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('runHooksUninstall handles antigravity and codex instead of a silent no-op (P2)', async () => {
  const out = captureLogger();
  // dry-run keeps it from touching the real HOME while still exercising dispatch.
  const res = await runHooksUninstall({
    args: ['.'],
    options: { tool: 'antigravity,codex', 'dry-run': true },
    logger: out
  });

  assert.equal(res.ok, true);
  const tools = res.results.map((r) => r.tool);
  assert.ok(tools.includes('antigravity'), 'antigravity is dispatched');
  assert.ok(tools.includes('codex'), 'codex is dispatched');
  assert.equal(out.lines.some((line) => /Unknown tool/.test(line)), false, 'no unsupported-tool warning');
});

test('runHooksUninstall flags a genuinely unknown tool as unsupported (P2)', async () => {
  const out = captureLogger();
  const res = await runHooksUninstall({
    args: ['.'],
    options: { tool: 'sublime', 'dry-run': true },
    logger: out
  });

  assert.equal(res.ok, true);
  assert.equal(res.results[0].tool, 'sublime');
  assert.equal(res.results[0].reason, 'unsupported');
  assert.ok(out.lines.some((line) => /Unknown tool: sublime/.test(line)));
});

// ─── Corrupted-config guard ──────────────────────────────────────────────────
// Merging over a settings file we could not parse would rewrite it as a
// hooks-only object and destroy every other setting the user keeps there.
// readJsonForMerge is the classifier every merge site consults first.

test('readJsonForMerge treats a missing file as a fresh start', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-hooks-merge-'));
  const result = await readJsonForMerge(path.join(dir, 'does-not-exist.json'));
  assert.deepEqual(result, { data: {}, corrupted: false });
  await fs.rm(dir, { recursive: true, force: true });
});

test('readJsonForMerge parses a valid file', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-hooks-merge-'));
  const file = path.join(dir, 'settings.json');
  await fs.writeFile(file, '{"model":"opus","hooks":{}}', 'utf8');
  const result = await readJsonForMerge(file);
  assert.equal(result.corrupted, false);
  assert.equal(result.data.model, 'opus');
  await fs.rm(dir, { recursive: true, force: true });
});

test('only a command AIOSON generated is AIOSON\'s, and a mixed group is not', () => {
  assert.equal(isAiosonHandler({ command: 'aioson hooks:emit "$PWD" --agent=dev --source=claude 2>/dev/null || true' }), true);
  assert.equal(isAiosonHandler({ command: 'aioson hooks:recap . --agent=dev --source=codex --json 2>nul & exit /b 0' }), true);
  assert.equal(isAiosonHandler({ command: 'npx aioson live:start . --tool=codex --no-launch; python3 ~/notify.py' }), false);
  assert.equal(isAiosonHandler({ command: 'echo remember to run aioson hooks:emit later' }), false);
  assert.equal(isAiosonHookEntry({ hooks: [{ command: 'aioson hooks:emit "$PWD"' }, { command: 'python3 x.py' }] }), false);
});

test('readJsonForMerge: a file that exists but cannot be read is unreadable, never a fresh start', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-hooks-merge-'));
  const result = await readJsonForMerge(dir);
  assert.equal(result.data, null);
  assert.equal(result.unreadable, 'EISDIR');
  await fs.rm(dir, { recursive: true, force: true });
});

test('a settings file another process holds (EBUSY) is left whole: the install skips it with a warning', async () => {
  await withTempHome(async () => {
    const file = configPaths().claude;
    await fs.mkdir(path.dirname(file), { recursive: true });
    const content = { model: 'opus', permissions: { allow: ['Bash(npm test:*)'] }, env: { FOO: '1' } };
    await fs.writeFile(file, JSON.stringify(content, null, 2), 'utf8');
    const original = fs.readFile;
    fs.readFile = async (target, ...rest) => {
      if (path.resolve(String(target)) === path.resolve(file)) {
        const error = new Error('resource busy or locked');
        error.code = 'EBUSY';
        throw error;
      }
      return original.call(fs, target, ...rest);
    };
    const out = captureLogger();
    let result;
    try {
      result = await runHooksInstall({ args: ['.'], options: { tool: 'claude', agent: 'dev' }, logger: out });
    } finally {
      fs.readFile = original;
    }
    assert.equal(result.results[0].skipped, 'unreadable-config');
    assert.ok(out.lines.some((line) => /could not be read \(EBUSY\)/.test(line)), out.lines.join('\n'));
    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), content, 'not one setting lost');
  });
});

test('settings files are written next to the target and renamed over it: no partial file, no leftover', async () => {
  await withTempHome(async () => {
    const result = await runHooksInstall({ args: ['.'], options: { tool: 'claude,codex', agent: 'dev' }, logger: captureLogger() });
    assert.equal(result.ok, true);
    for (const file of [configPaths().claude, configPaths().codex]) {
      JSON.parse(await fs.readFile(file, 'utf8'));
      const leftovers = (await fs.readdir(path.dirname(file))).filter((name) => name.endsWith('.tmp'));
      assert.deepEqual(leftovers, [], file);
    }
  });
});

test('a settings file kept elsewhere and linked into place is written through the link, which survives', async (t) => {
  await withTempHome(async (home) => {
    const target = path.join(home, 'dotfiles', 'claude-settings.json');
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, JSON.stringify({ theme: 'dark' }), 'utf8');
    const link = configPaths().claude;
    await fs.mkdir(path.dirname(link), { recursive: true });
    try {
      await fs.symlink(target, link, 'file');
    } catch (error) {
      t.skip(`this machine does not allow symlinks (${error.code})`);
      return;
    }
    await runHooksInstall({ args: [home], options: { tool: 'claude', agent: 'dev' }, logger: captureLogger() });
    assert.equal((await fs.lstat(link)).isSymbolicLink(), true, 'the link is still a link');
    const written = JSON.parse(await fs.readFile(target, 'utf8'));
    assert.equal(written.theme, 'dark');
    assert.ok(written.hooks && written.hooks.PostToolUse, 'the hooks reached the file the link points to');
    assert.deepEqual((await fs.readdir(path.dirname(target))).filter((name) => name.endsWith('.tmp')), []);
  });
});

test('a rewritten settings file keeps its permission bits', { skip: process.platform === 'win32' ? 'Windows keeps no POSIX permission bits' : false }, async () => {
  await withTempHome(async (home) => {
    const file = configPaths().claude;
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ env: { SERVICE_TOKEN: 'kept-private' } }), 'utf8');
    await fs.chmod(file, 0o600);
    await runHooksInstall({ args: [home], options: { tool: 'claude', agent: 'dev' }, logger: captureLogger() });
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600, 'a 0600 file holding tokens stays 0600');
  });
});

// agy reads named hooks from ~/.gemini/config/hooks.json with its own tool names,
// runs the line through cmd /c (Windows) in the folder of hooks.json, and has no
// SessionEnd: measured in its hook reference and live ("loaded 0 named hooks"
// from the Claude-shaped lines older versions wrote elsewhere).
test('Antigravity: the telemetry is a named hook in agy\'s shared file with agy\'s tool names; the old lines it never read are removed, user hooks stay', async () => {
  await withTempHome(async (home) => {
    const legacy = configPaths().antigravity;
    const shared = configPaths().antigravity_shared;
    const project = path.join(home, 'project');
    const workspace = path.join(project, '.agents', 'hooks.json');
    await fs.mkdir(path.dirname(workspace), { recursive: true });
    await fs.mkdir(path.dirname(legacy), { recursive: true });
    const userStart = { type: 'command', command: 'npx aioson live:start . --no-launch; ~/notify.sh' };
    const userLint = { type: 'command', command: 'my-linter' };
    await fs.writeFile(legacy, JSON.stringify({ hooks: {
      SessionStart: [userStart, { type: 'command', command: 'aioson live:start "$PWD" --agent=dev --tool=antigravity --no-launch 2>/dev/null || true' }],
      PostToolUse: [{ matcher: 'Bash', hooks: [userLint, { type: 'command', command: 'aioson hooks:emit "$PWD" --agent=dev --source=antigravity 2>/dev/null || true' }] }],
      Stop: [{ type: 'command', command: 'aioson agent:done "$PWD" --agent=dev --summary="Session ended via dev hook" 2>/dev/null || true' }]
    } }, null, 2), 'utf8');
    await fs.writeFile(workspace, JSON.stringify({ hooks: { Stop: [{ type: 'command', command: 'aioson hooks:emit "$PWD" --then=agent:done --agent=\'dev\' --source=\'antigravity\' 2>/dev/null || true' }] } }, null, 2), 'utf8');

    const install = () => runHooksInstall({ args: [project], options: { tool: 'antigravity', agent: 'dev' }, logger: captureLogger() });
    await install();
    const first = await fs.readFile(shared, 'utf8');
    await install();
    assert.equal(await fs.readFile(shared, 'utf8'), first, 'a second install changes nothing');

    const named = JSON.parse(first);
    assert.deepEqual(Object.keys(named).sort(), ['aioson', 'aioson-read-guard']);
    const telemetry = named.aioson;
    // Measured live (agy 1.5.19 CLI): write_file creates, edit_file edits, run_command runs. The
    // app's names (write_to_file, replace_file_content, multi_replace_file_content) are in the same binary.
    assert.equal(telemetry.PostToolUse[0].matcher, 'run_command|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content');
    assert.equal(telemetry.SessionEnd, undefined, 'agy has no SessionEnd');
    const windows = process.platform === 'win32';
    assert.equal(telemetry.Stop[0].command, windows
      ? 'aioson hooks:emit . --agent=dev --source=antigravity --then=agent:done >nul 2>nul & exit /b 0'
      : 'aioson hooks:emit . --agent=dev --source=antigravity --then=agent:done >/dev/null 2>/dev/null || true');
    assert.match(telemetry.SessionStart[0].command, /^aioson hooks:recap \. --agent=dev --source=antigravity --json /);
    assert.doesNotMatch(JSON.stringify(telemetry), /\$PWD/, 'agy runs hooks in its own folder: the project comes from the payload');

    const old = JSON.parse(await fs.readFile(legacy, 'utf8')).hooks;
    assert.deepEqual(old, { SessionStart: [userStart], PostToolUse: [{ matcher: 'Bash', hooks: [userLint] }] }, 'only AIOSON\'s old lines left the old file');
    await assert.rejects(fs.access(workspace), 'the project file held only AIOSON\'s old lines: it is gone, not left as {} (a diff in the project)');
    await assert.rejects(fs.access(path.dirname(workspace)), 'and its .agents/ folder, left empty');

    await fs.writeFile(shared, JSON.stringify({ ...named, 'my-lint': { PostToolUse: [{ matcher: 'run_command', hooks: [{ command: './lint.sh' }] }] } }, null, 2), 'utf8');
    await runHooksUninstall({ args: [project], options: { tool: 'antigravity' }, logger: captureLogger() });
    assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(shared, 'utf8'))), ['my-lint'], 'uninstall removes AIOSON\'s named hooks only');
  });
});

test('hooks:emit reads agy\'s own payload: the project from its cwd, its tool names, a failed command as a failure', () => {
  const { fromAntigravity } = require('../src/commands/hooks-emit');
  const base = { conversationId: 'c-1', cwd: '/w/app', workspacePaths: ['/w/app'], hookEventName: 'PostToolUse' };
  assert.deepEqual(fromAntigravity({ ...base, toolCall: { id: 't', name: 'run_command', args: { CommandLine: 'npm test' } } }),
    { session_id: 'c-1', cwd: '/w/app', transcript_path: null, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' } });
  assert.equal(fromAntigravity({ ...base, toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } }, error: 'exit status 1' }).hook_event_name, 'PostToolUseFailure');
  assert.deepEqual(fromAntigravity({ ...base, error: '', toolCall: { name: 'edit_file', args: { Path: '/w/app/src/a.js', Target: 'a', Replacement: 'b' } } }),
    { session_id: 'c-1', cwd: '/w/app', transcript_path: null, hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: '/w/app/src/a.js' } }, 'an edit as agy\'s CLI sends it ("error": "" is a success)');
  assert.deepEqual(fromAntigravity({ ...base, error: '', toolCall: { name: 'write_file', args: { Path: '/w/app/src/new.js', Content: 'x' } } }).tool_input, { file_path: '/w/app/src/new.js' }, 'and a file it creates');
  assert.equal(fromAntigravity({ ...base, hookEventName: 'Stop' }).hook_event_name, 'Stop');
  const claude = { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } };
  assert.equal(fromAntigravity(claude), claude, 'a Claude-shaped payload passes untouched');
});

test('the install summary says agent:done only for the tools whose hooks run it', async () => {
  await withTempHome(async (home) => {
    const out = captureLogger();
    await runHooksInstall({ args: [home], options: { tool: 'claude,codex', agent: 'dev' }, logger: out });
    assert.ok(out.lines.includes('  • End of each turn → logged as agent:done (claude)'), out.lines.join('\n'));
    assert.ok(!out.lines.some((line) => /Session end → logged as agent:done/.test(line)), 'Codex\'s session end closes the hooks session, it runs no agent:done');
  });
});

// ─── Review round 2: BOM, summary, detection, uninstall, choices ─────────────

const BOM = '\uFEFF';

test('a hooks file saved with a UTF-8 BOM is read past, not called invalid: the hooks go in beside the user\'s', async () => {
  await withTempHome(async (home) => {
    const shared = configPaths().antigravity_shared;
    await fs.mkdir(path.dirname(shared), { recursive: true });
    const mine = { PostToolUse: [{ matcher: 'run_command', hooks: [{ command: './lint.sh' }] }] };
    await fs.writeFile(shared, `${BOM}${JSON.stringify({ 'my-lint': mine }, null, 2)}`, 'utf8');
    const claude = configPaths().claude;
    await fs.mkdir(path.dirname(claude), { recursive: true });
    await fs.writeFile(claude, `${BOM}${JSON.stringify({ model: 'opus' })}`, 'utf8');
    const out = captureLogger();
    const result = await runHooksInstall({ args: [home], options: { tool: 'antigravity,claude', agent: 'dev' }, logger: out });
    assert.deepEqual(result.results.map((r) => r.skipped || null), [null, null], out.lines.join('\n'));
    assert.ok(!out.lines.some((line) => /not valid JSON/.test(line)), out.lines.join('\n'));
    const agy = JSON.parse(await fs.readFile(shared, 'utf8'));
    assert.deepEqual(agy['my-lint'], mine);
    assert.ok(agy.aioson && agy['aioson-read-guard']);
    assert.equal(JSON.parse(await fs.readFile(claude, 'utf8')).model, 'opus');
  });
});

test('the install summary names only the harnesses the hooks really went into', async () => {
  await withTempHome(async (home) => {
    const claude = configPaths().claude;
    await fs.mkdir(path.dirname(claude), { recursive: true });
    await fs.writeFile(claude, '{"model":"opus",}', 'utf8');
    const out = captureLogger();
    await runHooksInstall({ args: [home], options: { tool: 'claude,codex', agent: 'dev' }, logger: out });
    const text = out.lines.join('\n');
    assert.match(text, /Before each read of a large \.aioson\/ data file .*\(codex;/);
    assert.match(text, /To uninstall: aioson hooks:uninstall --tool=codex$/m);
    assert.doesNotMatch(text, /Before each file write\/edit → context:guard/, 'the write guard is Claude\'s, and Claude was skipped');

    const none = captureLogger();
    await runHooksInstall({ args: [home], options: { tool: 'claude', agent: 'dev' }, logger: none });
    assert.ok(!none.lines.includes('Hooks installed. From now on:'), none.lines.join('\n'));
    assert.ok(none.lines.some((line) => /No hooks were installed/.test(line)), none.lines.join('\n'));
  });
});

test('agy is detected from its IDE folder or from its shared hooks file, not only from the CLI\'s', async () => {
  for (const marker of [['.gemini', 'antigravity-ide'], ['.gemini', 'config', 'hooks.json']]) {
    await withTempHome(async (home) => {
      const target = path.join(home, ...marker);
      if (marker[marker.length - 1].endsWith('.json')) {
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, '{}', 'utf8');
      } else {
        await fs.mkdir(target, { recursive: true });
      }
      const result = await runHooksInstall({ args: [home], options: { tool: 'all', 'dry-run': true }, logger: captureLogger() });
      assert.equal(result.ok, true, marker.join('/'));
      assert.deepEqual(result.results.map((r) => r.tool), ['antigravity'], marker.join('/'));
    });
  }
});

test('uninstall leaves a settings file that holds nothing of AIOSON byte for byte, and says nothing was removed', async () => {
  await withTempHome(async () => {
    const claude = configPaths().claude;
    await fs.mkdir(path.dirname(claude), { recursive: true });
    const original = JSON.stringify({ model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'notify-send done' }] }] } }, null, 4);
    await fs.writeFile(claude, original, 'utf8');
    const out = captureLogger();
    const result = await runHooksUninstall({ args: ['.'], options: { tool: 'claude' }, logger: out });
    assert.equal(await fs.readFile(claude, 'utf8'), original, 'not reformatted');
    assert.equal(result.results[0].removed, false);
    assert.ok(!out.lines.some((line) => /hooks removed/.test(line)), out.lines.join('\n'));
  });
});

test('agy\'s shared hooks file that held only AIOSON\'s named hooks is deleted by uninstall, not left as {}', async () => {
  await withTempHome(async (home) => {
    await runHooksInstall({ args: [home], options: { tool: 'antigravity', agent: 'dev' }, logger: captureLogger() });
    const shared = configPaths().antigravity_shared;
    await fs.access(shared);
    await runHooksUninstall({ args: [home], options: { tool: 'antigravity' }, logger: captureLogger() });
    await assert.rejects(fs.access(shared), 'nothing of the user\'s was in it');
  });
});

test('a default reinstall (init/install/update) keeps the read guard a person turned off, on all four harnesses, until --read-guard', async () => {
  await withTempHome(async (home) => {
    const { installDefaultHooks } = require('../src/commands/hooks-install');
    const { t } = require('../src/i18n').createTranslator('en');
    for (const dir of [['.claude'], ['.codex'], ['.gemini', 'antigravity-cli'], ['.config', 'opencode']]) await fs.mkdir(path.join(home, ...dir), { recursive: true });
    const tools = 'claude,codex,antigravity,opencode';
    const guards = async () => ({
      claude: JSON.parse(await fs.readFile(configPaths().claude, 'utf8')).hooks.PreToolUse.some((g) => g.hooks.some((h) => /aioson-read-guard/.test(h.command))),
      codex: Boolean(JSON.parse(await fs.readFile(configPaths().codex, 'utf8')).hooks.PreToolUse),
      antigravity: Boolean(JSON.parse(await fs.readFile(configPaths().antigravity_shared, 'utf8'))['aioson-read-guard']),
      opencode: /const READ_GUARD = true;/.test(await fs.readFile(configPaths().opencode, 'utf8'))
    });
    await runHooksInstall({ args: [home], options: { tool: tools, 'no-read-guard': true }, logger: captureLogger() });
    assert.deepEqual(await guards(), { claude: false, codex: false, antigravity: false, opencode: false });
    const out = captureLogger();
    await installDefaultHooks({ targetDir: home, options: {}, logger: out, t });
    assert.deepEqual(await guards(), { claude: false, codex: false, antigravity: false, opencode: false }, 'the update does not undo --no-read-guard');
    assert.ok(out.lines.some((line) => /--read-guard/.test(line)), `the way back is said: ${out.lines.join('\n')}`);
    await runHooksInstall({ args: [home], options: { tool: tools, 'read-guard': true }, logger: captureLogger() });
    assert.deepEqual(await guards(), { claude: true, codex: true, antigravity: true, opencode: true });
    await installDefaultHooks({ targetDir: home, options: {}, logger: captureLogger(), t });
    assert.deepEqual(await guards(), { claude: true, codex: true, antigravity: true, opencode: true }, 'and it stays back on');
  });
});

test('a default reinstall keeps the agent each harness was installed with, agy included', async () => {
  await withTempHome(async (home) => {
    const { installDefaultHooks } = require('../src/commands/hooks-install');
    const { t } = require('../src/i18n').createTranslator('en');
    await fs.mkdir(path.join(home, '.claude'), { recursive: true });
    await fs.mkdir(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    await runHooksInstall({ args: [home], options: { tool: 'claude', agent: 'dev' }, logger: captureLogger() });
    await runHooksInstall({ args: [home], options: { tool: 'antigravity', agent: 'qa' }, logger: captureLogger() });
    await installDefaultHooks({ targetDir: home, options: {}, logger: captureLogger(), t });
    const agy = JSON.parse(await fs.readFile(configPaths().antigravity_shared, 'utf8')).aioson;
    assert.match(agy.Stop[0].command, /--agent=qa /, 'agy keeps @qa');
    const claude = JSON.parse(await fs.readFile(configPaths().claude, 'utf8'));
    assert.match(claude.hooks.PostToolUse[0].hooks[0].command, /--agent='dev'/, 'and Claude keeps @dev');
  });
});

test('readJsonForMerge flags an existing unparseable file as corrupted', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-hooks-merge-'));
  const file = path.join(dir, 'settings.json');
  // trailing comma — the classic hand-edit that must NOT become a rewrite
  await fs.writeFile(file, '{"model":"opus",}', 'utf8');
  const result = await readJsonForMerge(file);
  assert.equal(result.corrupted, true);
  assert.equal(result.data, null);
  await fs.rm(dir, { recursive: true, force: true });
});

test('a harness whose hooks could not be written fails hooks:install (ok false, failed names it)', async () => {
  await withTempHome(async () => {
    const file = configPaths().claude;
    await fs.mkdir(path.dirname(file), { recursive: true });
    // A hooks event that is not a list cannot be merged: the install throws for this tool.
    await fs.writeFile(file, JSON.stringify({ hooks: { Stop: { command: 'x' } } }), 'utf8');
    const out = captureLogger();
    const result = await runHooksInstall({ args: ['.'], options: { tool: 'claude', agent: 'dev' }, logger: out });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.deepEqual(result.failed, ['claude']);
    assert.ok(result.results[0].error);
  });
});
