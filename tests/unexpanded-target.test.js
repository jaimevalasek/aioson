'use strict';

// Older versions wrote Claude-shaped lines into a project's `.agents/hooks.json`
// (`aioson live:start "$PWD" --agent='dev' ...`). agy 1.5.20 loads that file's
// `hooks` key as a named hook and runs it with `cmd /s /c` in the `.agents/`
// folder, where "$PWD" stays literal: measured live, every session wrote
// `.agents/$PWD/.aioson/runtime/` (a 684 KB aios.sqlite) and every turn ran
// agent:done for an agent named `'dev'`. The CLI now never runs on a folder that
// is an unexpanded variable, and the old lines are retired by their own call.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { isUnexpandedVariable, legacyAgyHookFile } = require('../src/lib/unexpanded-target');

const BIN = path.resolve(__dirname, '..', 'bin', 'aioson.js');

function withProject(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-unexpanded-'));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(project, '.aioson'), { recursive: true });
  fs.writeFileSync(path.join(project, '.aioson', 'config.md'), '# project\n', 'utf8');
  try {
    return fn({ home, project });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function run(args, { cwd, home }) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home, AIOSON_LIVE_SESSION: '', AIOSON_LIVE_SESSION_KEY: '' },
    timeout: 60000
  });
}

const USER_HOOK = { type: 'command', command: 'my-notifier --start' };
const LEGACY = {
  hooks: {
    SessionStart: [
      USER_HOOK,
      { type: 'command', command: 'aioson live:start "$PWD" --agent=\'dev\' --tool=antigravity --no-launch 2>/dev/null || true' }
    ],
    PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'aioson hooks:emit "$PWD" --agent=\'dev\' --source=\'antigravity\' 2>/dev/null || true' }] }],
    Stop: [{ type: 'command', command: 'aioson agent:done "$PWD" --agent=\'dev\' --summary=\'Session ended via dev hook\' 2>/dev/null || true' }]
  }
};

function writeLegacy(project, data = LEGACY) {
  const dir = path.join(project, '.agents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'hooks.json'), JSON.stringify(data, null, 2), 'utf8');
  return dir;
}

test('a variable passed on as its own name is recognized; a real path is not', () => {
  for (const value of ['$PWD', '${PWD}', '%CD%', '$HOME']) assert.equal(isUnexpandedVariable(value), true, value);
  for (const value of ['.', 'C:\\dev\\app', '/w/app', '$PWD/app', 'my$dir', '', undefined]) assert.equal(isUnexpandedVariable(value), false, String(value));
});

test('the old agy line run under cmd ("$PWD" literal) writes nothing, prints nothing, and retires the old lines', () => {
  withProject(({ home, project }) => {
    const agents = writeLegacy(project);
    const start = run(['live:start', '$PWD', "--agent='dev'", '--tool=antigravity', '--no-launch'], { cwd: agents, home });
    assert.equal(start.status, 0, start.stderr);
    assert.equal(start.stdout, '', 'agy fails a hook whose answer is not JSON: nothing is printed');
    assert.equal(fs.existsSync(path.join(agents, '$PWD')), false, 'no .agents/$PWD/ store');
    assert.equal(fs.existsSync(path.join(project, '.aioson', 'runtime')), false, 'and no run recorded in the project for an agent named \'dev\'');
    const left = JSON.parse(fs.readFileSync(path.join(agents, 'hooks.json'), 'utf8'));
    assert.deepEqual(left, { hooks: { SessionStart: [USER_HOOK] } }, 'only AIOSON\'s old lines left; the user\'s hook stays');

    const stop = run(['agent:done', '$PWD', "--agent='dev'", "--summary='Session", 'ended', "hook'"], { cwd: agents, home });
    assert.equal(stop.status, 0, stop.stderr);
    assert.equal(stop.stdout, '');
    assert.equal(fs.existsSync(path.join(project, '.aioson', 'runtime')), false, 'a later turn records nothing either');
  });
});

test('a project file holding only the old lines goes away, not left as {}', () => {
  withProject(({ home, project }) => {
    const agents = writeLegacy(project, { hooks: { Stop: LEGACY.hooks.Stop } });
    const result = run(['agent:done', '$PWD', "--agent='dev'"], { cwd: agents, home });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(path.join(agents, 'hooks.json')), false);
    // The hook runs inside .agents/: Windows keeps a process's own folder, so it
    // may stay behind — empty, which git does not show.
    assert.deepEqual(fs.existsSync(agents) ? fs.readdirSync(agents) : [], []);
  });
});

test('under sh, where $PWD expands to the .agents/ folder, the old lines are recognized by that folder', () => {
  withProject(({ home, project }) => {
    const agents = writeLegacy(project);
    assert.equal(legacyAgyHookFile('hooks:emit', agents, agents), path.join(agents, 'hooks.json'));
    const result = run(['hooks:emit', agents, '--agent=dev', '--source=antigravity'], { cwd: agents, home });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(fs.existsSync(path.join(agents, '.aioson')), false, 'no .agents/.aioson/ store');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(agents, 'hooks.json'), 'utf8')), { hooks: { SessionStart: [USER_HOOK] } });
  });
});

test('a hook with an unexpanded folder and no old lines around ends silently and writes nothing', () => {
  withProject(({ home, project }) => {
    const result = run(['live:start', '$PWD', '--agent=dev', '--tool=antigravity', '--no-launch'], { cwd: project, home });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(fs.existsSync(path.join(project, '$PWD')), false);
    assert.equal(fs.existsSync(path.join(project, '.aioson', 'runtime')), false);
  });
});

test('any other command refuses a folder that is an unexpanded variable', () => {
  withProject(({ home, project }) => {
    const result = run(['doctor', '$PWD', '--json'], { cwd: project, home });
    assert.equal(result.status, 1);
    const out = JSON.parse(result.stdout);
    assert.equal(out.ok, false);
    assert.equal(out.error.code, 'unexpanded_target');
    assert.match(out.error.message, /never expanded/);
    assert.equal(fs.existsSync(path.join(project, '$PWD')), false);
  });
});

test('a .agents/ folder without AIOSON\'s old lines is left alone', () => {
  withProject(({ project }) => {
    const agents = writeLegacy(project, { hooks: { Stop: [USER_HOOK] } });
    assert.equal(legacyAgyHookFile('agent:done', '$PWD', agents), null);
    assert.equal(legacyAgyHookFile('doctor', '$PWD', agents), null, 'only the commands a hook line runs');
  });
});
