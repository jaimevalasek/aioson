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
const { groupFindings, placeFindings, packLanes, laneVerdict } = require('../src/lib/correction-lanes');
const { recordedCopies, sweepCopies } = require('../src/lib/project-copies');

// Findings of four files that nobody shares: the first is corrected in the
// project, and the next three each in a copy (lane-1 a, lane-2 b, lane-3 c).
const FOUR = ['src/home.js', 'src/a.js', 'src/b.js', 'src/c.js'];

const logger = { log() {}, error() {} };
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });

function report(rows) {
  return `---\nfeature: demo\nverdict: fail\n---\n\n## Correction packet\n\n| # | AC | Severity | Reproduction | Expected | Observed | Suspected paths |\n|---|---|---|---|---|---|---|\n${rows.map((paths, index) => `| ${index + 1} | AC-demo-0${index + 1} | High | \`node t${index}.js\` | right | wrong | ${paths} |`).join('\n')}\n`;
}

// `folder`: the project is a folder of a larger repository.
async function project(t, rows, { folder = '', files = [], before = () => {} } = {}) {
  const top = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-lanes-')));
  const root = path.join(top, folder);
  const write = async (relative, text) => {
    await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await fs.writeFile(path.join(root, relative), text);
  };
  t.after(async () => {
    for (const feature of ['demo', 'other']) await runCorrectionLanes({ args: [root], options: { feature, drop: true, json: true }, logger }).catch(() => {});
    await fs.rm(top, { recursive: true, force: true, maxRetries: 5 });
  });
  for (const file of ['src/home.js', 'src/a.js', 'src/b.js', 'src/c.js', ...files]) await write(file, `module.exports = '${file}';\n`);
  await write('.gitignore', 'node_modules/\n.env\n.aioson/runtime/\n');
  await write('node_modules/dep/index.js', 'module.exports = 1;\n');
  await write('.env', 'TOKEN=local\n');
  git(top, 'init', '-q');
  await before(write, root);
  git(top, 'add', '-A');
  git(top, 'commit', '-qm', 'base');
  await write('src/a.js', "module.exports = 'a, not committed yet';\n");
  await write('src/new.js', "module.exports = 'new';\n");
  await write('.aioson/context/qa-report-demo.md', report(rows));
  const lanes = options => runCorrectionLanes({ args: [root], options: { feature: 'demo', json: true, ...options }, logger });
  const dependency = () => fsSync.existsSync(path.join(root, 'node_modules/dep/index.js'));
  return { root, write, lanes, dependency };
}

test('findings are grouped by the files they suspect, and a packet that cannot be split says why', () => {
  const finding = (index, paths) => ({ index, places: paths.map(file => ({ path: file, folder: false })) });
  const { groups } = groupFindings([finding(1, ['src/a.js']), finding(2, ['src/b.js']), finding(3, ['src/c.js', 'src/a.js']), finding(4, ['src/c.js'])]);
  assert.deepEqual(groups.map(group => group.findings.map(item => item.index)), [[1, 3, 4], [2]]);
  assert.deepEqual(groups[0].places.map(place => place.path), ['src/a.js', 'src/c.js']);
  assert.equal(groupFindings([finding(1, [])]).unplaced.length, 1);
});

test('the plan says when the packet splits and why not', async t => {
  const split = await project(t, ['`src/a.js:12`', 'src/b.js', 'src/c.js, src/a.js', '']);
  const plan = await split.lanes();
  assert.equal(plan.parallel, true, plan.reason);
  assert.deepEqual(plan.yours.findings, [4], 'a finding that names no file stays with DEV');
  assert.deepEqual(plan.copies.map(lane => lane.findings), [[1, 3], [2]]);
  const why = async rows => {
    await split.write('.aioson/context/qa-report-demo.md', report(rows));
    return (await split.lanes()).reason;
  };
  assert.match(await why(['src/a.js', 'src/b.js', 'src/c.js']), /3 finding\(s\) are corrected faster in order/);
  assert.match(await why(['src/a.js', 'src/a.js', 'src/a.js', 'src/a.js']), /every finding meets another in a file/);
  assert.match(await why(['', '', '', '']), /no finding names a suspected file/);
  await split.write('.aioson/config/verification.json', JSON.stringify({ budget: { correction_lanes: 1 } }));
  assert.match(await why(FOUR), /budget\.correction_lanes is 1/);
});

test('every finding has a lane, and code a copy would compile from zero stays in the project', () => {
  const finding = (index, ...paths) => ({ index, places: paths.map(file => ({ path: file, folder: false })) });
  const sizes = ({ home, away }) => [home, ...away].map(lane => lane.findings.length);
  const web = groupFindings(Array.from({ length: 20 }, (_, index) => finding(index + 1, `src/${index}.ts`)));
  assert.deepEqual(sizes(packLanes(web, 3)), [5, 5, 5, 5], 'not only the three largest groups');
  const mixed = groupFindings([finding(1, 'core/a.rs'), finding(2, 'core/b.rs', 'ui/b.ts'), finding(3, 'ui/c.ts'), finding(4, 'ui/d.ts')]);
  assert.deepEqual(packLanes(mixed, 3).home.findings.map(item => item.index), [1, 2]);
  assert.equal(laneVerdict(mixed, packLanes(mixed, 3)).parallel, true);
  const native = groupFindings([...Array.from({ length: 17 }, (_, index) => finding(index + 1, `core/${index}.rs`)), finding(18, 'ui/a.ts')]);
  assert.match(laneVerdict(native, packLanes(native, 3)).reason, /17 of 18 findings have to be corrected here/);
});

test('each lane works in a copy of the code as it is now; what it changed comes back unless it touched what a correction leaves alone', async t => {
  const { root, write, lanes } = await project(t, FOUR);
  const started = await lanes({ start: true });
  assert.equal(started.started, true, started.message);
  assert.equal(started.lanes.length, 3);
  assert.deepEqual(started.yours, [1]);
  assert.match(started.message, /Start one worker per lane at once, in one message, in the background, with write access/);
  assert.match(started.message, /Findings 1 are yours: correct them in the project while the workers run \(src\/home\.js\)/);
  assert.deepEqual(recordedCopies(root).map(item => [item.kind, item.feature, item.copies.length]), [['lanes', 'demo', 3]], 'the copies are written down');
  assert.equal((await lanes({ start: true })).reason, 'lanes_open');
  const [one, two, three] = started.lanes;
  assert.equal((await fs.readFile(path.join(one.dir, 'src/a.js'), 'utf8')).replace(/\r\n/g, '\n'), "module.exports = 'a, not committed yet';\n", 'uncommitted work is in the copy');
  assert.equal(fsSync.existsSync(path.join(one.dir, 'src/new.js')), true, 'and so is a new file');
  assert.equal(await fs.readFile(path.join(one.dir, 'node_modules/dep/index.js'), 'utf8'), 'module.exports = 1;\n', 'dependencies are linked');
  assert.equal(await fs.readFile(path.join(one.dir, '.env'), 'utf8'), 'TOKEN=local\n');
  const brief = await fs.readFile(path.join(root, two.brief), 'utf8');
  assert.match(brief, new RegExp(`Work only inside \`${two.dir.replace(/[\\.]/g, '\\$&')}\``));
  assert.match(brief, /\| 3 \| AC-demo-03 \| High \|/);
  assert.equal(git(root, 'diff', '--cached', '--name-only'), '', 'the project index is left alone');

  await fs.writeFile(path.join(one.dir, 'src/a.js'), "module.exports = 'a fixed';\n");
  await fs.mkdir(path.join(one.dir, 'tests'), { recursive: true });
  await fs.writeFile(path.join(one.dir, 'tests/a.test.js'), 'test\n');
  await fs.writeFile(path.join(two.dir, 'src/b.js'), "module.exports = 'b fixed';\n");
  await fs.writeFile(path.join(two.dir, 'package.json'), '{}\n');
  await fs.writeFile(path.join(three.dir, 'src/c.js'), "module.exports = 'c fixed';\n");
  await write('src/c.js', "module.exports = 'c changed in the project meanwhile';\n");

  const collected = await lanes({ collect: true });
  const byId = Object.fromEntries(collected.lanes.map(lane => [lane.id, lane]));
  assert.equal(byId['lane-1'].applied, true);
  assert.match(byId['lane-2'].reason, /changed what no finding of it names: package\.json/);
  assert.match(byId['lane-3'].reason, /changed the same lines of src\/c\.js/);
  assert.equal(await fs.readFile(path.join(root, 'src/c.js'), 'utf8'), "module.exports = 'c changed in the project meanwhile';\n");
  // Line endings follow the settings of the repository, as a checkout does.
  const text = async file => (await fs.readFile(path.join(root, file), 'utf8')).replace(/\r\n/g, '\n');
  assert.equal(await text('src/a.js'), "module.exports = 'a fixed';\n");
  assert.equal(await text('tests/a.test.js'), 'test\n', 'its test comes back too');
  assert.equal(await fs.readFile(path.join(root, 'src/b.js'), 'utf8'), "module.exports = 'src/b.js';\n");
  assert.equal(fsSync.existsSync(path.join(root, 'package.json')), false);
  assert.match(collected.message, /1 of 3 lane\(s\) applied\. Not applied: lane-2.*Findings 3, 4 are still to correct/);
  assert.deepEqual(recordedCopies(root), [], 'and nothing is left written down');
  assert.match(await fs.readFile(path.join(root, byId['lane-2'].patch), 'utf8'), /b fixed/, 'what was not applied is kept, never thrown away');
  for (const lane of started.lanes) assert.equal(fsSync.existsSync(lane.dir), false, `${lane.id} is closed`);
  assert.equal(await fs.readFile(path.join(root, 'node_modules/dep/index.js'), 'utf8'), 'module.exports = 1;\n', 'closing a copy never reaches the dependencies');
  assert.equal(git(root, 'worktree', 'list').trim().split('\n').length, 1);
  assert.equal(git(root, 'diff', '--cached', '--name-only'), '');
});

test('two changes of one file join where they touch different lines, and a file beyond the findings is named', async t => {
  const lines = change => Array.from({ length: 30 }, (_, index) => change[index] ?? `line ${index}`).join('\n') + '\n';
  const { root, write, lanes } = await project(t, FOUR, { before: async put => { await put('src/texts.js', lines({})); } });
  const { lanes: [one, two] } = await lanes({ start: true });
  await fs.writeFile(path.join(one.dir, 'src/a.js'), 'a fixed\n');
  await fs.writeFile(path.join(one.dir, 'src/texts.js'), lines({ 2: 'text of a' }));
  await fs.writeFile(path.join(two.dir, 'src/b.js'), 'b fixed\n');
  await fs.writeFile(path.join(two.dir, 'src/texts.js'), lines({ 15: 'text of b' }));
  await write('src/home.js', 'home fixed\n');
  await write('src/texts.js', lines({ 28: 'text of home' }));
  const collected = await lanes({ collect: true });
  assert.deepEqual(collected.lanes.slice(0, 2).map(lane => [lane.applied, lane.beyond]), [[true, ['src/texts.js']], [true, ['src/texts.js']]], collected.message);
  const text = async file => (await fs.readFile(path.join(root, file), 'utf8')).replace(/\r\n/g, '\n');
  assert.equal(await text('src/texts.js'), lines({ 2: 'text of a', 15: 'text of b', 28: 'text of home' }));
  assert.equal(await text('src/home.js'), 'home fixed\n', 'what DEV did meanwhile stays');
  assert.match(collected.message, /lane-1 also changed src\/texts\.js, which no finding of it names: read that change/);
  assert.equal(git(root, 'diff', '--cached', '--name-only'), '');
});

test('--drop closes every copy and applies nothing', async t => {
  const { root, lanes } = await project(t, FOUR);
  const started = await lanes({ start: true });
  await fs.writeFile(path.join(started.lanes[0].dir, 'src/a.js'), 'changed\n');
  const dropped = await lanes({ drop: true });
  assert.match(dropped.message, /nothing was applied/);
  assert.equal(await fs.readFile(path.join(root, 'src/a.js'), 'utf8'), "module.exports = 'a, not committed yet';\n");
  assert.equal(fsSync.existsSync(path.dirname(started.lanes[0].dir)), false, 'nor the folder that held them');
  assert.equal(await fs.readFile(path.join(root, 'node_modules/dep/index.js'), 'utf8'), 'module.exports = 1;\n');
  assert.equal((await lanes({ collect: true })).reason, 'no_lanes');
});

test('what QA writes in the files column is read as places of the tree', async t => {
  const { root } = await project(t, ['src/a.js'], { files: ['src/shell/x.js', 'src/shell/state.ts'] });
  const repository = { top: root, prefix: '' };
  const read = (...paths) => placeFindings(repository, [{ index: 1, paths }])[0].places.map(place => place.path + (place.folder ? '/' : ''));
  assert.deepEqual(read('src/shell/', 'src/a.js'), ['src/shell/', 'src/a.js']);
  assert.deepEqual(read('src/shell/**', 'src//.js'), ['src/shell/', 'src/'], 'a pattern is the folder it starts from');
  assert.deepEqual(read('(src/a.js)', 'flow.', 'session.connected'), ['src/a.js'], 'a word of the comment is no file');
  assert.deepEqual(read('src/shell/x.js', 'state.ts'), ['src/shell/x.js', 'src/shell/state.ts'], 'a short name is beside the one before');
  assert.deepEqual(read('src/not-yet/new.js'), ['src/not-yet/new.js'], 'a file still to be written counts');
  assert.deepEqual(read('../elsewhere.js'), []);
  const whole = groupFindings(placeFindings(repository, [{ index: 1, paths: ['src/shell/'] }, { index: 2, paths: ['src/shell/x.js'] }, { index: 3, paths: ['src/a.js'] }]));
  assert.deepEqual(whole.groups.map(group => group.findings.map(item => item.index)), [[1, 2], [3]], 'a folder meets the files inside it');
});

test('lanes of two features, and a start after one that died, never touch the copies already open', async t => {
  const { root, write, lanes, dependency } = await project(t, FOUR);
  await write('.aioson/context/qa-report-other.md', report(FOUR).replaceAll('demo', 'other'));
  const mine = await lanes({ start: true });
  await fs.writeFile(path.join(mine.lanes[0].dir, 'src/a.js'), 'half done\n');
  assert.equal((await lanes({ feature: 'other', start: true })).started, true);
  await fs.rm(path.join(root, '.aioson/runtime/review-cycles/demo/lanes/lanes.json'));
  const again = await lanes({ start: true });
  assert.equal(again.started, true, again.message);
  assert.equal(await fs.readFile(path.join(mine.lanes[0].dir, 'src/a.js'), 'utf8'), 'half done\n');
  assert.equal(dependency(), true);
  // The copies of the start that died have no correction any more: the next cleanup closes them.
  const swept = sweepCopies(root, { now: Date.now() + 2 * 60 * 60 * 1000 });
  assert.equal(swept.length, 1, 'the two starts still open stay');
  assert.match(swept[0].reason, /its correction ended/);
  assert.match(await fs.readFile(path.join(root, swept[0].patches[0]), 'utf8'), /half done/, 'and their work is kept');
  for (const lane of mine.lanes) assert.equal(fsSync.existsSync(lane.dir), false);
  assert.equal(dependency(), true);
});

test('a project in a folder of a larger repository, accented names, and a rename of a file nobody named', async t => {
  const { root, lanes } = await project(t, ['src/home.js', 'src/ação.js', 'src/b.js', 'src/c.js'], { folder: 'apps/web', files: ['src/ação.js', 'src/d.js'] });
  const { lanes: [one, two] } = await lanes({ start: true });
  assert.equal(fsSync.existsSync(path.join(one.dir, 'node_modules/dep/index.js')), true, 'the copy opens in the project, not at the top');
  await fs.writeFile(path.join(one.dir, 'src/ação.js'), 'fixed\n');
  await fs.mkdir(path.join(two.dir, 'tests'));
  await fs.rename(path.join(two.dir, 'src/d.js'), path.join(two.dir, 'tests/d.js'));
  const { lanes: [first, second] } = await lanes({ collect: true });
  assert.equal(first.applied, true, first.reason);
  assert.equal((await fs.readFile(path.join(root, 'src/ação.js'), 'utf8')).trim(), 'fixed');
  assert.equal(second.applied, true, second.reason);
  assert.deepEqual(second.beyond, ['apps/web/src/d.js'], 'a rename takes the file away from where it was');
  assert.deepEqual(['src/d.js', 'tests/d.js'].map(file => fsSync.existsSync(path.join(root, file))), [false, true]);
});

test('two lanes that touch one test: the first comes back, the second is kept as a patch', async t => {
  const { root, lanes } = await project(t, FOUR);
  const started = await lanes({ start: true });
  for (const [index, name] of ['a', 'b'].entries()) {
    await fs.writeFile(path.join(started.lanes[index].dir, `src/${name}.js`), `${name} fixed\n`);
    await fs.mkdir(path.join(started.lanes[index].dir, 'tests'));
    await fs.writeFile(path.join(started.lanes[index].dir, 'tests/all.test.js'), `${name}\n`);
  }
  const { lanes: [first, second] } = await lanes({ collect: true });
  assert.equal(first.applied, true);
  assert.equal(second.applied, false);
  assert.match(await fs.readFile(path.join(root, second.patch), 'utf8'), /b fixed/);
});

test('a copy that cannot be read stays open with its work, and the others come back', async t => {
  const { root, lanes, dependency } = await project(t, FOUR);
  const { lanes: [one, two] } = await lanes({ start: true });
  await fs.writeFile(path.join(one.dir, 'src/a.js'), 'a fixed\n');
  await fs.writeFile(path.join(two.dir, 'src/b.js'), 'b fixed\n');
  const link = await fs.readFile(path.join(two.dir, '.git'), 'utf8');
  await fs.rm(path.join(two.dir, '.git'));
  await fs.writeFile(path.join(two.dir, '.git'), 'broken\n');
  const first = await lanes({ collect: true });
  assert.deepEqual(first.lanes.map(lane => [lane.applied, Boolean(lane.open)]), [[true, false], [false, true], [false, false]]);
  assert.match(first.message, /lane-2 stay\(s\) open: --collect tries again/);
  await fs.writeFile(path.join(two.dir, '.git'), link);
  assert.equal((await lanes({ collect: true })).lanes[0].applied, true);
  assert.equal((await fs.readFile(path.join(root, 'src/b.js'), 'utf8')).trim(), 'b fixed');
  assert.equal(dependency(), true);
});

test('a loader that finds the code from where it is, and a package of the project itself, are the ones of the copy', async t => {
  const { root, lanes } = await project(t, FOUR, {
    files: ['packages/lib/index.js'],
    async before(write, project) {
      await write('.gitignore', 'node_modules\nvendor\n.aioson/runtime/\n');
      await write('composer.json', '{}');
      await write('vendor/autoload.php', '<?php');
      await write('vendor/composer/autoload_real.php', '<?php');
      await write('vendor/acme/tool/tool.php', '<?php');
      await fs.symlink(path.join(project, 'packages/lib'), path.join(project, 'node_modules/lib'), process.platform === 'win32' ? 'junction' : 'dir');
    }
  });
  const { lanes: [{ dir }] } = await lanes({ start: true });
  const real = file => fsSync.realpathSync.native(path.join(dir, file));
  const copy = fsSync.realpathSync.native(dir);
  assert.equal(real('vendor/composer/autoload_real.php'), path.join(copy, 'vendor/composer/autoload_real.php'));
  assert.equal(real('vendor/acme/tool/tool.php'), path.join(root, 'vendor/acme/tool/tool.php'), 'an installed package is linked');
  assert.equal(real('node_modules/lib/index.js'), path.join(copy, 'packages/lib/index.js'));
  assert.equal(real('node_modules/dep/index.js'), path.join(root, 'node_modules/dep/index.js'));
  await lanes({ drop: true });
  for (const file of ['vendor/composer/autoload_real.php', 'vendor/acme/tool/tool.php', 'node_modules/dep/index.js', 'packages/lib/index.js']) assert.equal(fsSync.existsSync(path.join(root, file)), true, file);
});

test('outside a repository the packet is corrected in order, with the reason', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-no-git-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const answer = await runCorrectionLanes({ args: [root], options: { feature: 'demo', start: true, json: true }, logger });
  assert.equal(answer.ok, false);
  assert.match(answer.message, /need a git repository with a commit/);
});
