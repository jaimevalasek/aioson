'use strict';

// hooks:install on a harness whose settings file it cannot read (not valid
// JSON, locked) leaves that harness without hooks. It answered ok (exit 0)
// while hooks:uninstall failed on the same file: automation read "installed".

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runHooksInstall, runHooksUninstall } = require('../src/commands/hooks-install');
const { configPaths } = require('../src/lib/hook-settings-files');

// A temporary home with the harnesses' own overrides cleared, so nothing here
// ever reads or writes the real ~/.claude, ~/.codex or ~/.config/opencode.
async function withTempHome(fn) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-hooks-review-home-'));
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

const quiet = { log() {} };
const BROKEN = '{ "permissions": { "allow": ["Bash(make:*)"], }, }\n';

test('hooks:install fails, like hooks:uninstall, on a harness settings file that is not valid JSON', async () => {
  await withTempHome(async (home) => {
    const settings = configPaths().claude;
    await fs.mkdir(path.dirname(settings), { recursive: true });
    await fs.writeFile(settings, BROKEN);
    const project = path.join(home, 'project');
    await fs.mkdir(project, { recursive: true });

    for (const dryRun of [false, true]) {
      const installed = await runHooksInstall({ args: [project], options: { tool: 'claude', 'dry-run': dryRun }, logger: quiet });
      assert.equal(installed.ok, false, `dry-run=${dryRun}`);
      assert.deepEqual(installed.failed, ['claude']);
      assert.equal(installed.results[0].skipped, 'invalid-config');
    }
    const uninstalled = await runHooksUninstall({ args: [project], options: { tool: 'claude' }, logger: quiet });
    assert.equal(uninstalled.ok, false);
    assert.equal(await fs.readFile(settings, 'utf8'), BROKEN, 'the file is left untouched');
  });
});

test('one broken harness fails the run while the others still get their hooks', async () => {
  await withTempHome(async (home) => {
    const codex = configPaths().codex;
    await fs.mkdir(path.dirname(codex), { recursive: true });
    await fs.writeFile(codex, BROKEN);
    const project = path.join(home, 'project');
    await fs.mkdir(project, { recursive: true });
    const result = await runHooksInstall({ args: [project], options: { tool: 'claude,codex' }, logger: quiet });
    assert.equal(result.ok, false);
    assert.deepEqual(result.failed, ['codex']);
    const claude = result.results.find((entry) => entry.tool === 'claude');
    assert.ok(claude && !claude.skipped && !claude.error, JSON.stringify(claude));
    assert.match(await fs.readFile(configPaths().claude, 'utf8'), /aioson/);
  });
});
