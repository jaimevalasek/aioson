'use strict';

// A client project may refuse any edit to its files. The contract measured
// here: install and update add files under .aioson/ (and the host command
// folders a host only reads from there); a project file that already exists
// changes only by the pointer block in CLAUDE.md / AGENTS.md / OPENCODE.md —
// once, and never again on a later update.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { installTemplate } = require('../src/installer');
const {
  MARKER_BEGIN,
  MARKER_END,
  PROJECT_PART_MARKER,
  GATEWAY_KERNELS,
  buildPointerBlock,
  buildKernel
} = require('../src/gateway-pointer-merge');

const TEMPLATE = path.join(__dirname, '..', 'template');

async function makeTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'aioson-gateway-'));
}

async function fileExists(p) {
  try { await fs.access(p); return true; } catch { return false; }
}

const read = (dir, rel) => fs.readFile(path.join(dir, ...rel.split('/')), 'utf8');

function hasGit() {
  return spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
}

function git(dir, ...args) {
  const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}

async function walk(dir, base = dir, out = []) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(abs, base, out);
    else out.push(path.relative(base, abs).split(path.sep).join('/'));
  }
  return out;
}

async function hashes(dir) {
  const out = {};
  for (const rel of await walk(dir)) out[rel] = crypto.createHash('sha1').update(await fs.readFile(path.join(dir, rel))).digest('hex');
  return out;
}

// What install may add outside .aioson/: the root gateway files a host needs
// and the namespaced files hosts read from their own folders.
function allowedOutsideAioson(rel) {
  return ['CLAUDE.md', 'AGENTS.md', 'OPENCODE.md'].includes(rel)
    || rel.startsWith('.claude/commands/aioson/')
    || /^\.claude\/skills\/aioson-[a-z-]+\/SKILL\.md$/.test(rel)
    || rel === '.claude/agents/aioson-researcher.md'
    || rel === '.codex/agents/aioson-researcher.toml'
    || rel === '.claude/settings.local.json'
    || rel === '.codex/permissions.json'
    || rel === '.opencode/permissions.yaml';
}

test('fresh install: CLAUDE.md is only the pointer block, the instructions are the kernel', async () => {
  const dir = await makeTempDir();
  await installTemplate(dir, { mode: 'install' });

  assert.equal(await read(dir, 'CLAUDE.md'), buildPointerBlock('CLAUDE.md'));
  const kernel = await read(dir, GATEWAY_KERNELS['CLAUDE.md']);
  assert.ok(kernel.includes('You operate as AIOSON.'), 'template body missing from the kernel');
  assert.equal(kernel, buildKernel(await fs.readFile(path.join(TEMPLATE, 'CLAUDE.md'), 'utf8')));
  assert.ok(kernel.includes(PROJECT_PART_MARKER));
});

test('every gateway points at its own kernel, and Claude imports it with @', async () => {
  const dir = await makeTempDir();
  await installTemplate(dir, { mode: 'install' });

  for (const [rel, kernelRel] of Object.entries(GATEWAY_KERNELS)) {
    const content = await read(dir, rel);
    assert.ok(content.startsWith(MARKER_BEGIN) && content.trimEnd().endsWith(MARKER_END), `${rel} is the pointer block`);
    assert.ok(content.includes(kernelRel), `${rel} names ${kernelRel}`);
    assert.ok(Buffer.byteLength(content) < 200, `${rel} is ${Buffer.byteLength(content)} bytes`);
    assert.equal(await fileExists(path.join(dir, ...kernelRel.split('/'))), true, `${kernelRel} written`);
    // A kernel is never named like a host file: Claude Code loads a nested
    // CLAUDE.md on its own, and Windows does not tell claude.md from CLAUDE.md.
    assert.doesNotMatch(path.basename(kernelRel), /^(claude|agents|opencode)\.md$/i);
  }
  assert.match(await read(dir, 'CLAUDE.md'), /^@\.aioson\/gateway\/claude\.kernel\.md$/m);
});

test('install into an existing CLAUDE.md keeps it byte for byte and only appends the pointer', async () => {
  const dir = await makeTempDir();
  const userContent = '# My Project\n\nProject-specific notes only the user wrote.\n';
  await fs.writeFile(path.join(dir, 'CLAUDE.md'), userContent, 'utf8');

  await installTemplate(dir, { mode: 'install' });

  assert.equal(await read(dir, 'CLAUDE.md'), `${userContent}\n${buildPointerBlock('CLAUDE.md')}`);
});

test('a CRLF CLAUDE.md keeps its line endings', async () => {
  const dir = await makeTempDir();
  await fs.writeFile(path.join(dir, 'CLAUDE.md'), '# Win\r\n\r\nRules.\r\n', 'utf8');
  await installTemplate(dir, { mode: 'install' });
  const content = await read(dir, 'CLAUDE.md');
  assert.equal(content, `# Win\r\n\r\nRules.\r\n\r\n${buildPointerBlock('CLAUDE.md', '\r\n')}`);
});

test('an update rewrites the kernel and leaves the root files byte-identical', async () => {
  const dir = await makeTempDir();
  await fs.writeFile(path.join(dir, 'CLAUDE.md'), '# Mine\n', 'utf8');
  await installTemplate(dir, { mode: 'install' });
  const rootAfterInstall = await read(dir, 'CLAUDE.md');

  const kernelPath = path.join(dir, ...GATEWAY_KERNELS['CLAUDE.md'].split('/'));
  const stale = (await fs.readFile(kernelPath, 'utf8')).replace('You operate as AIOSON.', 'You operate as STALE-VERSION.');
  await fs.writeFile(kernelPath, stale, 'utf8');

  await installTemplate(dir, { mode: 'update', overwrite: true, backupOnOverwrite: true });
  await installTemplate(dir, { mode: 'update', overwrite: true, backupOnOverwrite: true });

  assert.equal(await read(dir, 'CLAUDE.md'), rootAfterInstall, 'the root file did not move');
  const kernel = await fs.readFile(kernelPath, 'utf8');
  assert.equal(kernel.includes('STALE-VERSION'), false, 'the kernel was refreshed');
  assert.ok(kernel.includes('You operate as AIOSON.'));
});

test('the kernel keeps the project part below its marker across updates', async () => {
  const dir = await makeTempDir();
  await installTemplate(dir, { mode: 'install' });
  const kernelPath = path.join(dir, ...GATEWAY_KERNELS['AGENTS.md'].split('/'));
  await fs.appendFile(kernelPath, '\n## My agents\n- @bot → `.aioson/my-agents/bot.md`\n', 'utf8');

  await installTemplate(dir, { mode: 'update', overwrite: true });

  const kernel = await fs.readFile(kernelPath, 'utf8');
  assert.ok(kernel.indexOf('## My agents') > kernel.indexOf(PROJECT_PART_MARKER), 'the entry is in the project part');
  assert.ok(kernel.includes('- @bot → `.aioson/my-agents/bot.md`'));
});

test('a pre-pointer project is converted once: the full block becomes the pointer, project entries move to the kernel', async () => {
  const dir = await makeTempDir();
  const template = await fs.readFile(path.join(TEMPLATE, 'CLAUDE.md'), 'utf8');
  const legacy = [
    '# User header above',
    '',
    MARKER_BEGIN,
    '> AIOSON-managed: `aioson update` replaces this block. Keep project rules outside it.',
    '',
    template.trimEnd(),
    MARKER_END,
    '',
    '<!-- AIOSON-SQUAD:content-team:START -->',
    '- Squad Content team — `.aioson/squads/content-team/` (roles in `agents/`)',
    '<!-- AIOSON-SQUAD:content-team:END -->',
    '',
    '## My agents',
    '- /my-bot -> `.aioson/my-agents/my-bot.md`',
    '',
    '## Notes the user wrote',
    'Keep me.',
    ''
  ].join('\n');
  await fs.writeFile(path.join(dir, 'CLAUDE.md'), legacy, 'utf8');

  await installTemplate(dir, { mode: 'update', overwrite: true, backupOnOverwrite: true });

  const root = await read(dir, 'CLAUDE.md');
  assert.equal(root, `# User header above\n\n${buildPointerBlock('CLAUDE.md')}\n## Notes the user wrote\nKeep me.\n`);
  const kernel = await read(dir, GATEWAY_KERNELS['CLAUDE.md']);
  const projectPart = kernel.slice(kernel.indexOf(PROJECT_PART_MARKER));
  assert.ok(projectPart.includes('<!-- AIOSON-SQUAD:content-team:START -->'), 'the squad entry moved to the kernel');
  assert.ok(projectPart.includes('- /my-bot -> `.aioson/my-agents/my-bot.md`'), 'the my-agents line moved to the kernel');
  assert.equal(kernel.match(/You operate as AIOSON\./g).length, 1);
});

test('update prunes a legacy unmanaged AIOSON preamble and replaces a standalone legacy gateway', async () => {
  const dir = await makeTempDir();
  const legacy = [
    '# AIOSON',
    '',
    'You operate as AIOSON — legacy gateway.',
    '',
    '## Mandatory first action',
    '1. Read `.aioson/config.md`',
    '2. Check whether `.aioson/context/project.context.md` exists',
    '',
    '## Agent files',
    '- @dev -> `.aioson/agents/dev.md`',
    ''
  ].join('\n');
  await fs.writeFile(path.join(dir, 'AGENTS.md'), legacy, 'utf8');
  await fs.writeFile(path.join(dir, 'OPENCODE.md'), legacy.replace('## Mandatory first action', '## Boot'), 'utf8');

  await installTemplate(dir, { mode: 'update', overwrite: true, backupOnOverwrite: true });

  assert.equal(await read(dir, 'AGENTS.md'), buildPointerBlock('AGENTS.md'));
  assert.equal(await read(dir, 'OPENCODE.md'), buildPointerBlock('OPENCODE.md'));
});

test('a squad entry, a my-agents line and an installed skill land in the kernels, never in CLAUDE.md or AGENTS.md', async () => {
  const dir = await makeTempDir();
  await fs.writeFile(path.join(dir, 'CLAUDE.md'), '# Client\n', 'utf8');
  await installTemplate(dir, { mode: 'install' });
  const rootsBefore = { claude: await read(dir, 'CLAUDE.md'), agents: await read(dir, 'AGENTS.md') };
  const silent = { log() {}, error() {}, warn() {} };

  await fs.mkdir(path.join(dir, '.aioson', 'squads', 'content-team', 'agents'), { recursive: true });
  await fs.writeFile(path.join(dir, '.aioson', 'squads', 'content-team', 'squad.manifest.json'), JSON.stringify({ slug: 'content-team', name: 'Content team', mission: 'Writes posts.' }));
  const squad = require('../src/squad/gateway-entry').writeSquadGatewayEntry(dir, 'content-team');
  assert.deepEqual(squad.files.sort(), [GATEWAY_KERNELS['AGENTS.md'], GATEWAY_KERNELS['CLAUDE.md']].sort());

  const created = await require('../src/commands/squad-agent-create').runSquadAgentCreate({ args: [dir], options: { name: 'release-bot', mission: 'Ships releases' }, logger: silent });
  assert.notEqual(created && created.ok, false, 'my-agents prompt created');

  const skillSource = path.join(dir, 'skill-src');
  await fs.mkdir(skillSource, { recursive: true });
  await fs.writeFile(path.join(skillSource, 'SKILL.md'), '---\nname: tidy\ndescription: Keeps things tidy\n---\n# Tidy\n', 'utf8');
  await require('../src/commands/skill').runSkillInstall({ args: [dir], options: { slug: 'tidy', from: 'skill-src' }, logger: silent });

  assert.equal(await read(dir, 'CLAUDE.md'), rootsBefore.claude, 'CLAUDE.md did not move');
  assert.equal(await read(dir, 'AGENTS.md'), rootsBefore.agents, 'AGENTS.md did not move');
  const claudeKernel = await read(dir, GATEWAY_KERNELS['CLAUDE.md']);
  const agentsKernel = await read(dir, GATEWAY_KERNELS['AGENTS.md']);
  const projectPart = (kernel) => kernel.slice(kernel.indexOf(PROJECT_PART_MARKER));
  assert.match(projectPart(claudeKernel), /AIOSON-SQUAD:content-team:START/);
  assert.match(projectPart(claudeKernel), /- \/release-bot -> `/);
  assert.match(projectPart(agentsKernel), /AIOSON-SQUAD:content-team:START/);
  assert.match(projectPart(agentsKernel), /- @release-bot → `/);
  assert.match(projectPart(agentsKernel), /## Installed skills[\s\S]*\| @tidy \|/);

  // …and every one of them survives the next update.
  await installTemplate(dir, { mode: 'update', overwrite: true });
  const after = await read(dir, GATEWAY_KERNELS['AGENTS.md']);
  for (const needle of ['AIOSON-SQUAD:content-team:START', '- @release-bot → `', '| @tidy |']) {
    assert.ok(projectPart(after).includes(needle), `${needle} kept by the update`);
  }
  assert.equal(await read(dir, 'AGENTS.md'), rootsBefore.agents);
});

test('install and update change no project file but the pointer line, and git sees nothing else', async (t) => {
  if (!hasGit()) return t.skip('git not available');
  const dir = await makeTempDir();
  git(dir, 'init', '-q');
  const client = {
    'CLAUDE.md': '# Client\n\nUse tabs.\n',
    'AGENTS.md': '# Client\n\nRules.\n',
    '.gitignore': 'node_modules/\n.env\n',
    '.claude/settings.json': `${JSON.stringify({ permissions: { allow: ['Bash(make:*)'] }, model: 'x' }, null, 2)}\n`,
    'src/index.js': 'console.log(1);\n'
  };
  for (const [rel, body] of Object.entries(client)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), body, 'utf8');
  }
  const before = await hashes(dir);

  await installTemplate(dir, { mode: 'install' });
  await installTemplate(dir, { mode: 'update', overwrite: true });
  const afterFirst = await hashes(dir);
  await installTemplate(dir, { mode: 'update', overwrite: true });

  for (const rel of Object.keys(client)) {
    const content = await read(dir, rel);
    if (rel === 'CLAUDE.md' || rel === 'AGENTS.md') {
      assert.equal(content, `${client[rel]}\n${buildPointerBlock(rel)}`, `${rel} gained only the pointer block`);
    } else {
      assert.equal(content, client[rel], `${rel} is untouched`);
    }
  }
  const added = Object.keys(afterFirst).filter((rel) => !(rel in before) && !rel.startsWith('.aioson/'));
  assert.deepEqual(added.filter((rel) => !allowedOutsideAioson(rel)), [], 'nothing else lands outside .aioson/');
  for (const root of ['agents', 'researchs', 'squad-searches', 'aioson-logs', 'aioson-models.json']) {
    assert.equal(await fileExists(path.join(dir, root)), false, `${root} is not seeded at the root`);
  }
  for (const [rel, hash] of Object.entries(afterFirst)) {
    if (rel.startsWith('.aioson/runtime/') || rel.startsWith('.aioson/backups/') || rel === '.aioson/install.json') continue;
    const now = crypto.createHash('sha1').update(await fs.readFile(path.join(dir, rel))).digest('hex');
    assert.equal(now, hash, `${rel} moved on the second update`);
  }
  // The ignore policy works without the project's .gitignore.
  const ignored = (rel) => spawnSync('git', ['check-ignore', '-q', rel], { cwd: dir }).status === 0;
  assert.equal(ignored('.aioson/runtime/aios.sqlite'), true);
  assert.equal(ignored('.aioson/config.md'), true);
  assert.equal(ignored('.claude/settings.local.json'), true);
  assert.equal(ignored('aioson-models.json'), true);
  assert.equal(ignored('.aioson/context/prd.md'), false);
  assert.equal(ignored('.aioson/gateway/claude.kernel.md'), false, 'the kernel is shared with the team');
});

test('an update takes AIOSON lines back out of the project .gitignore and settings.json, keeping the project\'s own', async (t) => {
  if (!hasGit()) return t.skip('git not available');
  const dir = await makeTempDir();
  git(dir, 'init', '-q');
  await installTemplate(dir, { mode: 'install' });
  const generated = JSON.parse(await read(dir, '.claude/settings.local.json'));
  // A project as an earlier release left it: the policy appended to its
  // .gitignore under AIOSON headers, the permissions merged into settings.json.
  const legacyIgnore = [
    'node_modules/',
    '.claude/settings.local.json',
    '# AIOSON — managed framework files (do not commit)',
    '.aioson/config.md',
    '.aioson/runtime/',
    '!.aioson/',
    'researchs/',
    '',
    'my-rule/',
    ''
  ].join('\n');
  await fs.writeFile(path.join(dir, '.gitignore'), legacyIgnore, 'utf8');
  await fs.mkdir(path.join(dir, '.claude'), { recursive: true });
  await fs.writeFile(path.join(dir, '.claude', 'settings.json'), `${JSON.stringify({
    permissions: { allow: ['Bash(make:*)', ...generated.permissions.allow], deny: generated.permissions.deny || [] },
    model: 'x'
  }, null, 2)}\n`, 'utf8');

  await installTemplate(dir, { mode: 'update', overwrite: true });

  assert.equal(await read(dir, '.gitignore'), 'node_modules/\n.claude/settings.local.json\n\nmy-rule/\n');
  assert.deepEqual(JSON.parse(await read(dir, '.claude/settings.json')), { permissions: { allow: ['Bash(make:*)'] }, model: 'x' });
  assert.deepEqual(JSON.parse(await read(dir, '.claude/settings.local.json')).permissions.allow, generated.permissions.allow);
});

test('a BEGIN marker that lost its END never pairs with a later block: the user text between them survives two updates', async () => {
  const dir = await makeTempDir();
  const userContent = `# My Project\n\n${MARKER_BEGIN}\nleft over from a hand edit\n\n## My rules\n\nNever touch the billing module.\n`;
  await fs.writeFile(path.join(dir, 'CLAUDE.md'), userContent, 'utf8');

  await installTemplate(dir, { mode: 'install' });
  const afterInstall = await read(dir, 'CLAUDE.md');
  assert.ok(afterInstall.startsWith(userContent), 'the first run appends the block after everything the user wrote');

  await installTemplate(dir, { mode: 'update' });
  await installTemplate(dir, { mode: 'update' });
  const afterUpdates = await read(dir, 'CLAUDE.md');
  assert.match(afterUpdates, /## My rules\n\nNever touch the billing module\./);
  assert.equal(afterUpdates, afterInstall, 'later updates leave the root file byte-identical');
});
