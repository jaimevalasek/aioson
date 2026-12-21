'use strict';

// Findings that share no suspected file are corrected at the same time, each
// in a copy of the project of its own, and come back as patches. These hold
// how the packet is split, what a copy holds, what comes back, and that
// closing a copy never reaches into the project.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { runCorrectionLanes } = require('../src/commands/correction-lanes');
const { groupFindings } = require('../src/lib/correction-lanes');

const logger = { log() {}, error() {} };
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });

function report(rows) {
  return `---\nfeature: demo\nverdict: fail\n---\n\n## Correction packet\n\n| # | AC | Severity | Reproduction | Expected | Observed | Suspected paths |\n|---|---|---|---|---|---|---|\n${rows.map((paths, index) => `| ${index + 1} | AC-demo-0${index + 1} | High | \`node t${index}.js\` | right | wrong | ${paths} |`).join('\n')}\n`;
}

async function project(t, rows) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-lanes-')));
  const write = async (relative, text) => {
    await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await fs.writeFile(path.join(root, relative), text);
  };
  t.after(async () => {
    await runCorrectionLanes({ args: [root], options: { feature: 'demo', drop: true, json: true }, logger }).catch(() => {});
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  for (const file of ['src/a.js', 'src/b.js', 'src/c.js']) await write(file, `module.exports = '${file}';\n`);
  await write('.gitignore', 'node_modules/\n.env\n.aioson/runtime/\n');
  await write('node_modules/dep/index.js', 'module.exports = 1;\n');
  await write('.env', 'TOKEN=local\n');
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'base');
  await write('src/a.js', "module.exports = 'a, not committed yet';\n");
  await write('src/new.js', "module.exports = 'new';\n");
  await write('.aioson/context/qa-report-demo.md', report(rows));
  const lanes = options => runCorrectionLanes({ args: [root], options: { feature: 'demo', json: true, ...options }, logger });
  return { root, write, lanes };
}

test('findings are grouped by the files they suspect, and a packet that cannot be split says why', () => {
  const finding = (index, paths) => ({ index, paths, cells: {} });
  const { groups } = groupFindings([finding(1, ['src/a.js']), finding(2, ['src/b.js']), finding(3, ['src/c.js', 'src/a.js']), finding(4, ['src/c.js'])]);
  assert.deepEqual(groups.map(group => group.findings.map(item => item.index)), [[1, 3, 4], [2]]);
  assert.deepEqual(groups[0].paths, ['src/a.js', 'src/c.js']);
  assert.equal(groupFindings([finding(1, [])]).unplaced.length, 1);
});

test('the plan says when the packet splits and why not', async t => {
  const split = await project(t, ['`src/a.js:12`', 'src/b.js', 'src/c.js, src/a.js']);
  const plan = await split.lanes();
  assert.equal(plan.parallel, true);
  assert.deepEqual(plan.groups.map(group => group.findings), [[1, 3], [2]]);
  await split.write('.aioson/context/qa-report-demo.md', report(['src/a.js', '']));
  assert.match((await split.lanes()).reason, /1 finding\(s\) name no suspected file/);
  await split.write('.aioson/context/qa-report-demo.md', report(['src/a.js', 'src/a.js']));
  assert.match((await split.lanes()).reason, /every finding meets another in a file/);
  await split.write('.aioson/config/verification.json', JSON.stringify({ budget: { correction_lanes: 1 } }));
  await split.write('.aioson/context/qa-report-demo.md', report(['src/a.js', 'src/b.js']));
  assert.match((await split.lanes()).reason, /budget\.correction_lanes is 1/);
});

test('each lane works in a copy of the code as it is now; what stayed inside its findings comes back, the rest does not', async t => {
  const { root, write, lanes } = await project(t, ['src/a.js', 'src/b.js', 'src/c.js']);
  const started = await lanes({ start: true });
  assert.equal(started.started, true, started.message);
  assert.equal(started.lanes.length, 3);
  assert.match(started.message, /Start one worker per lane at once, in one message, with write access/);
  assert.equal((await lanes({ start: true })).reason, 'lanes_open');
  const [one, two, three] = started.lanes;
  assert.equal((await fs.readFile(path.join(one.dir, 'src/a.js'), 'utf8')).replace(/\r\n/g, '\n'), "module.exports = 'a, not committed yet';\n", 'uncommitted work is in the copy');
  assert.equal(fsSync.existsSync(path.join(one.dir, 'src/new.js')), true, 'and so is a new file');
  assert.equal(await fs.readFile(path.join(one.dir, 'node_modules/dep/index.js'), 'utf8'), 'module.exports = 1;\n', 'dependencies are linked');
  assert.equal(await fs.readFile(path.join(one.dir, '.env'), 'utf8'), 'TOKEN=local\n');
  const brief = await fs.readFile(path.join(root, two.brief), 'utf8');
  assert.match(brief, new RegExp(`Work only inside \`${two.dir.replace(/[\\.]/g, '\\$&')}\``));
  assert.match(brief, /\| 2 \| AC-demo-02 \| High \|/);
  assert.equal(git(root, 'diff', '--cached', '--name-only'), '', 'the project index is left alone');

  await fs.writeFile(path.join(one.dir, 'src/a.js'), "module.exports = 'a fixed';\n");
  await fs.mkdir(path.join(one.dir, 'tests'), { recursive: true });
  await fs.writeFile(path.join(one.dir, 'tests/a.test.js'), 'test\n');
  await fs.writeFile(path.join(two.dir, 'src/b.js'), "module.exports = 'b fixed';\n");
  await fs.writeFile(path.join(two.dir, 'src/z.js'), 'outside\n');
  await fs.writeFile(path.join(three.dir, 'src/c.js'), "module.exports = 'c fixed';\n");
  await write('src/c.js', "module.exports = 'c changed in the project meanwhile';\n");

  const collected = await lanes({ collect: true });
  const byId = Object.fromEntries(collected.lanes.map(lane => [lane.id, lane]));
  assert.equal(byId['lane-1'].applied, true);
  assert.match(byId['lane-2'].reason, /outside its findings: src\/z\.js/);
  assert.match(byId['lane-3'].reason, /changed elsewhere meanwhile: src\/c\.js/);
  // Line endings follow the settings of the repository, as a checkout does.
  const text = async file => (await fs.readFile(path.join(root, file), 'utf8')).replace(/\r\n/g, '\n');
  assert.equal(await text('src/a.js'), "module.exports = 'a fixed';\n");
  assert.equal(await text('tests/a.test.js'), 'test\n', 'its test comes back too');
  assert.equal(await fs.readFile(path.join(root, 'src/b.js'), 'utf8'), "module.exports = 'src/b.js';\n");
  assert.equal(fsSync.existsSync(path.join(root, 'src/z.js')), false);
  assert.match(collected.message, /1 of 3 lane\(s\) applied; not applied: lane-2.*correct those findings here/);
  for (const lane of started.lanes) assert.equal(fsSync.existsSync(lane.dir), false, `${lane.id} is closed`);
  assert.equal(await fs.readFile(path.join(root, 'node_modules/dep/index.js'), 'utf8'), 'module.exports = 1;\n', 'closing a copy never reaches the dependencies');
  assert.equal(git(root, 'worktree', 'list').trim().split('\n').length, 1);
  assert.equal(git(root, 'diff', '--cached', '--name-only'), '');
});

test('--drop closes every copy and applies nothing', async t => {
  const { root, lanes } = await project(t, ['src/a.js', 'src/b.js']);
  const started = await lanes({ start: true });
  await fs.writeFile(path.join(started.lanes[0].dir, 'src/a.js'), 'changed\n');
  const dropped = await lanes({ drop: true });
  assert.match(dropped.message, /nothing was applied/);
  assert.equal(await fs.readFile(path.join(root, 'src/a.js'), 'utf8'), "module.exports = 'a, not committed yet';\n");
  assert.equal(fsSync.existsSync(started.lanes[0].dir), false);
  assert.equal(await fs.readFile(path.join(root, 'node_modules/dep/index.js'), 'utf8'), 'module.exports = 1;\n');
  assert.equal((await lanes({ collect: true })).reason, 'no_lanes');
});
