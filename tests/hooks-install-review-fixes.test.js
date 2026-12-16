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

// A second QA pass: the partly failed run exited 1 and still ended on
// "Hooks installed. From now on: …" — the one warning above it was all that
// said a harness was left out. The last line now names both lists.
test('a partly failed run ends on what failed and what was written, never on the success summary', async () => {
  await withTempHome(async (home) => {
    const codex = configPaths().codex;
    await fs.mkdir(path.dirname(codex), { recursive: true });
    await fs.writeFile(codex, BROKEN);
    const project = path.join(home, 'project');
    await fs.mkdir(project, { recursive: true });
    const lastLine = (lines) => lines.filter((line) => String(line).trim()).pop();

    const keyed = [];
    const t = (key, params) => `${key} ${JSON.stringify(params)}`;
    await runHooksInstall({ args: [project], options: { tool: 'claude,codex' }, logger: { log: (line) => keyed.push(line) }, t });
    assert.equal(lastLine(keyed), 'hooks_install.partial_failure {"failed":"codex","written":"claude"}', keyed.join('\n'));

    // From the CLI, which hands hooks:install no translator: the English line.
    const plain = [];
    await runHooksInstall({ args: [project], options: { tool: 'claude,codex' }, logger: { log: (line) => plain.push(line) } });
    assert.equal(lastLine(plain), 'Hooks not installed for codex (see the warning above); installed for claude. Fix that file and re-run: aioson hooks:install');

    await fs.writeFile(configPaths().claude, BROKEN);
    const none = [];
    await runHooksInstall({ args: [project], options: { tool: 'claude,codex' }, logger: { log: (line) => none.push(line) }, t });
    assert.equal(lastLine(none), 'hooks_install.none_written {"failed":"claude, codex"}', none.join('\n'));

    // Nothing failed: no closing line after the summary.
    await fs.writeFile(configPaths().claude, '{}\n');
    await fs.writeFile(codex, '{}\n');
    const fine = [];
    await runHooksInstall({ args: [project], options: { tool: 'claude,codex' }, logger: { log: (line) => fine.push(line) }, t });
    assert.ok(!fine.some((line) => /^hooks_install\./.test(String(line))), fine.join('\n'));
  });
});
