'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { judgeRead, hookResponse, shellReads, guardedTarget, nativePath } = require('../src/lib/read-guard');
const { RANGE_LIMIT } = require('../src/lib/read-tools');

const BIN = path.join(__dirname, '..', 'bin', 'aioson-read-guard.js');

function bigMarkdown(title = 'Doc', parts = 30) {
  const lines = [`# ${title}`, ''];
  for (let i = 1; i <= parts; i += 1) {
    lines.push(`## Part ${i}`, '');
    for (let j = 0; j < 8; j += 1) lines.push(`Linha ${j} da parte ${i} com texto suficiente para pesar no arquivo inteiro.`);
    lines.push('');
  }
  return lines.join('\n');
}

// One project with every kind of file the guard has an opinion about.
function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-read-guard-'));
  const write = (rel, text) => { const file = path.join(root, rel); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
  const big = bigMarkdown();
  assert.ok(big.length > RANGE_LIMIT, `fixture is ${big.length} chars`);
  return {
    root,
    prd: write('.aioson/context/prd-x.md', big),
    plan: write('.aioson/context/implementation-plan-x.md', big),
    dossier: write('.aioson/context/features/x/dossier.md', big),
    small: write('.aioson/context/features/x/notes.md', '## Small\n\nshort\n'),
    store: write('.aioson/context/observations.json', JSON.stringify({ schema_version: 'v1', items: Array.from({ length: 80 }, (_, i) => ({ id: `OBS-${i}`, summary: 'x'.repeat(200) })) }, null, 2)),
    kernel: write('.aioson/agents/dev.md', big),
    doc: write('.aioson/docs/dev/phase-loop.md', big),
    rule: write('.aioson/rules/security-baseline.md', big),
    planning: write('.aioson/plans/x/plan.md', big),
    context: write('.aioson/context/project.context.md', big),
    always: write('.aioson/context/bootstrap.md', `---\nload_tier: always\n---\n${big}`),
    config: write('.aioson/config.md', big),
    script: write('.aioson/qa/walkthroughs/x/proof.mjs', big),
    source: write('src/notes.md', big)
  };
}

const read = (file, extra = {}) => ({ tool_name: 'Read', tool_input: { file_path: file, ...extra } });
const bash = (command, cwd) => ({ tool_name: 'Bash', cwd, tool_input: { command } });
const pwsh = (command, cwd) => ({ tool_name: 'PowerShell', cwd, tool_input: { command } });
const nobody = async () => null;

test('a whole read of a large .aioson/ data file is refused with its outline; a range that fits one read passes', async () => {
  const p = project();
  try {
    const verdict = await judgeRead(read(p.prd), { resolveAgent: nobody });
    assert.equal(verdict.rel, '.aioson/context/prd-x.md');
    assert.match(verdict.reason, /Read with offset\/limit/);
    assert.match(verdict.reason, /aioson read:section/);
    assert.match(verdict.reason, /\n {2}\d+-\d+ · [\d.]+k? · ## Part 1\n/);
    assert.equal(await judgeRead(read(p.prd, { offset: 3, limit: 40 }), { resolveAgent: nobody }), null);
    const wide = await judgeRead(read(p.prd, { offset: 1, limit: 5000 }), { resolveAgent: nobody });
    assert.ok(wide, 'a range wider than one read is refused too');
    assert.ok(await judgeRead(read(p.prd, { offset: 2 }), { resolveAgent: nobody }), 'offset alone reads 2000 lines');
    assert.ok(await judgeRead(read(p.dossier), { resolveAgent: nobody }));
    assert.ok(await judgeRead(read(p.store), { resolveAgent: nobody }));
  } finally {
    fs.rmSync(p.root, { recursive: true, force: true });
  }
});

test('instructions, planning files, binding context, code, small files and anything outside .aioson/ are never refused', async () => {
  const p = project();
  try {
    for (const file of [p.kernel, p.doc, p.rule, p.planning, p.context, p.always, p.config, p.script, p.source, p.small]) {
      assert.equal(await judgeRead(read(file), { resolveAgent: nobody }), null, path.relative(p.root, file));
    }
    assert.equal(await judgeRead(read(path.join(p.root, '.aioson/context/missing.md')), { resolveAgent: nobody }), null);
    assert.equal(await judgeRead({ tool_name: 'Write', tool_input: { file_path: p.prd } }, { resolveAgent: nobody }), null);
    assert.equal(await judgeRead(null), null);
  } finally {
    fs.rmSync(p.root, { recursive: true, force: true });
  }
});

test('the agent that writes or reviews an artifact whole reads it whole; any other agent reads it by part', async () => {
  const p = project();
  try {
    const as = (agent) => ({ resolveAgent: async () => agent });
    for (const agent of ['product', 'sheldon', 'planner']) assert.equal(await judgeRead(read(p.prd), as(agent)), null, agent);
    assert.ok(await judgeRead(read(p.prd), as('dev')));
    assert.ok(await judgeRead(read(p.prd), as('qa')));
    assert.equal(await judgeRead(read(p.plan), as('planner')), null);
    assert.ok(await judgeRead(read(p.plan), as('dev')), '@dev starts a phase from its capsule');
    assert.ok(await judgeRead(read(p.dossier), as('sheldon')), 'the dossier belongs to no one agent');
  } finally {
    fs.rmSync(p.root, { recursive: true, force: true });
  }
});

test('shell reads: a whole print is refused; filtered, redirected and small ranged prints pass', async () => {
  const p = project();
  try {
    const judge = (event) => judgeRead(event, { resolveAgent: nobody });
    assert.ok(await judge(bash('cat .aioson/context/prd-x.md', p.root)));
    assert.ok(await judge(bash(`cd "${p.root}" && cat .aioson/context/prd-x.md`, os.tmpdir())), 'cd moves the directory the next statement reads from');
    assert.ok(await judge(bash('cat .aioson/context/prd-x.md | cat -n', p.root)), 'cat -n passes the whole print through');
    assert.ok(await judge(bash("sed -n '1,4000p' .aioson/context/prd-x.md", p.root)));
    assert.ok(await judge(bash('tail -n +1 .aioson/context/prd-x.md', p.root)));
    assert.equal(await judge(bash('cat .aioson/context/prd-x.md | grep -n Part', p.root)), null);
    assert.equal(await judge(bash("sed -n '1,40p' .aioson/context/prd-x.md", p.root)), null);
    assert.equal(await judge(bash('head -n 30 .aioson/context/prd-x.md', p.root)), null);
    assert.equal(await judge(bash('cat .aioson/context/prd-x.md > /tmp/copy.md', p.root)), null);
    assert.equal(await judge(bash("cat > .aioson/context/new.md <<'EOF'\nhi\nEOF", p.root)), null);
    assert.equal(await judge(bash('cat .aioson/agents/dev.md', p.root)), null);
    assert.equal(await judge(bash('type cat', p.root)), null, '`type` names a command in a POSIX shell');
    assert.ok(await judge(pwsh('Get-Content .aioson\\context\\prd-x.md 2>$null', p.root)));
    assert.ok(await judge(pwsh('type .aioson\\context\\observations.json', p.root)));
    assert.equal(await judge(pwsh('Get-Content .aioson\\context\\prd-x.md | Select-Object -First 20', p.root)), null);
    assert.equal(await judge(pwsh('Get-Content .aioson\\context\\prd-x.md -TotalCount 20', p.root)), null);
  } finally {
    fs.rmSync(p.root, { recursive: true, force: true });
  }
});

test('the shell parser reads quotes, sed print ranges, head/tail counts and Get-Content parameters', () => {
  const reads = shellReads("cat 'a b.md' c.md; sed -n -e '5,9p' d.md && head -20 e.md || tail -n 3 f.md", '/w');
  assert.deepEqual(reads.map((item) => [item.file, item.request.type]), [['a b.md', 'whole'], ['c.md', 'whole'], ['d.md', 'ranges'], ['e.md', 'lines'], ['f.md', 'tail']]);
  assert.deepEqual(reads[2].request.ranges, [{ start: 5, end: 9 }]);
  assert.deepEqual(reads[3].request, { type: 'lines', start: 1, end: 20 });
  assert.deepEqual(shellReads("sed 's/a/b/' g.md", '/w'), [], 'a sed that edits is not judged');
  const ps = shellReads('Get-Content -Path h.md -Tail 5; gc i.md -Encoding utf8', '/w', { posix: false });
  assert.deepEqual(ps.map((item) => [item.file, item.request.type]), [['h.md', 'tail'], ['i.md', 'whole']]);
});

test('AIOSON_READ_GUARD=off lets every read through, =advise injects the outline without refusing', async () => {
  const p = project();
  try {
    const event = read(p.prd);
    const deny = await hookResponse(event, { env: {}, resolveAgent: nobody });
    assert.equal(deny.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.equal(deny.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(deny.hookSpecificOutput.permissionDecisionReason, /read guard/);
    assert.deepEqual(await hookResponse(event, { env: { AIOSON_READ_GUARD: 'off' }, resolveAgent: nobody }), {});
    const advise = await hookResponse(event, { env: { AIOSON_READ_GUARD: 'advise' }, resolveAgent: nobody });
    assert.equal(advise.hookSpecificOutput.permissionDecision, undefined);
    assert.match(advise.hookSpecificOutput.additionalContext, /read guard/);
  } finally {
    fs.rmSync(p.root, { recursive: true, force: true });
  }
});

test('the hook entry point answers on stdout and exits 0 — on a refusal, on a pass and on garbage', () => {
  const p = project();
  try {
    const run = (input) => spawnSync(process.execPath, [BIN], { input, encoding: 'utf8', env: { ...process.env, AIOSON_READ_GUARD: '', AIOSON_AGENT: '' } });
    const refused = run(JSON.stringify(read(p.dossier)));
    assert.equal(refused.status, 0);
    assert.equal(JSON.parse(refused.stdout).hookSpecificOutput.permissionDecision, 'deny');
    const passed = run(JSON.stringify(read(p.kernel)));
    assert.equal(passed.status, 0);
    assert.deepEqual(JSON.parse(passed.stdout), {});
    const garbage = run('not json at all');
    assert.equal(garbage.status, 0);
    assert.deepEqual(JSON.parse(garbage.stdout), {});
  } finally {
    fs.rmSync(p.root, { recursive: true, force: true });
  }
});

test('Codex: its Bash (any shell), its command tools and a code-mode exec script are read; a deny comes in its PreToolUse shape', async () => {
  const p = project();
  try {
    const judge = (event, host = 'codex') => judgeRead(event, { resolveAgent: nobody, host });
    assert.ok(await judge({ tool_name: 'Bash', cwd: p.root, tool_input: { command: 'Get-Content .aioson\\context\\prd-x.md' } }), 'Codex on Windows runs PowerShell behind its Bash tool');
    assert.ok(await judge({ tool_name: 'Bash', cwd: p.root, tool_input: { command: 'cat .aioson/context/prd-x.md' } }));
    assert.ok(await judge({ tool_name: 'exec_command', cwd: p.root, tool_input: { cmd: ['bash', '-lc', 'cat .aioson/context/prd-x.md'] } }), 'argv form: the shell script is the last element');
    const script = "text((await tools.exec_command({cmd:'Get-Content .aioson\\\\context\\\\observations.json'})).output)";
    assert.ok(await judge({ tool_name: 'exec', cwd: p.root, tool_input: script }), 'a code-mode script is read command by command');
    const multi = 'const r = await tools.exec_command({cmd:`aioson feature:current . --json\nGet-Content .aioson/context/features/x/dossier.md`});';
    assert.ok(await judge({ tool_name: 'exec', cwd: p.root, tool_input: { code: multi } }), 'a template literal with several lines');
    assert.equal(await judge({ tool_name: 'exec', cwd: p.root, tool_input: "tools.exec_command({cmd:'Get-Content .aioson/context/prd-x.md | Select-Object -First 30'})" }), null);
    assert.equal(await judge({ tool_name: 'Bash', cwd: p.root, tool_input: { command: 'rg -n Part .aioson/context/prd-x.md' } }), null);
    const answer = await hookResponse({ tool_name: 'Bash', cwd: p.root, tool_input: { command: 'cat .aioson/context/prd-x.md' } }, { env: {}, resolveAgent: nobody, host: 'codex' });
    assert.equal(answer.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(answer.hookSpecificOutput.permissionDecisionReason, /aioson read:section \.aioson\/context\/prd-x\.md --lines=A-B/, 'Codex has no Read tool: the ranged read is the command');
  } finally {
    fs.rmSync(p.root, { recursive: true, force: true });
  }
});

test('Antigravity (agy): read_file/view_file and run_command are read from its own event; a refusal is { decision, reason }, a pass is no output at all', async () => {
  const p = project();
  try {
    const call = (name, args) => ({ hookEventName: 'PreToolUse', cwd: p.root, workspacePaths: [p.root], toolCall: { id: 't1', name, args } });
    const refused = await hookResponse(call('read_file', { Path: p.prd }), { env: {}, resolveAgent: nobody });
    assert.equal(refused.decision, 'deny', 'the event shape names the host');
    assert.match(refused.reason, /view_file with StartLine\/EndLine/);
    assert.equal((await hookResponse(call('view_file', { AbsolutePath: p.prd }), { env: {}, resolveAgent: nobody })).decision, 'deny');
    // Measured live: agy reads `{}` and an empty decision as a deny; only silence passes.
    assert.equal(await hookResponse(call('read_file', { Path: p.prd, StartLine: 3, EndLine: 40 }), { env: {}, resolveAgent: nobody }), null);
    assert.equal(await hookResponse(call('read_file', { Path: p.kernel }), { env: {}, resolveAgent: nobody }), null);
    assert.equal(await hookResponse(call('list_dir', { Path: p.root }), { env: {}, resolveAgent: nobody }), null);
    const command = call('run_command', { CommandLine: 'type .aioson\\context\\observations.json' });
    assert.equal((await hookResponse(command, { env: {}, resolveAgent: nobody })).decision, 'deny');
    assert.equal(await hookResponse(call('read_file', { Path: p.prd }), { env: { AIOSON_READ_GUARD: 'advise' }, resolveAgent: nobody }), null, 'no advisory channel: advise lets it through, never "allow"');
    assert.equal(await hookResponse(call('read_file', { Path: p.prd }), { env: { AIOSON_READ_GUARD: 'off' }, resolveAgent: nobody }), null);
  } finally {
    fs.rmSync(p.root, { recursive: true, force: true });
  }
});

test('the hook entry point says nothing when it lets an Antigravity call through, and still exits 0', () => {
  const p = project();
  try {
    const run = (event) => spawnSync(process.execPath, [BIN, '.', '--host=antigravity'], { input: JSON.stringify(event), encoding: 'utf8', env: { ...process.env, AIOSON_READ_GUARD: '', AIOSON_AGENT: '' } });
    const passed = run({ cwd: p.root, toolCall: { name: 'read_file', args: { Path: p.small } } });
    assert.equal(passed.status, 0);
    assert.equal(passed.stdout, '');
    const refused = run({ cwd: p.root, toolCall: { name: 'read_file', args: { Path: p.dossier } } });
    assert.equal(JSON.parse(refused.stdout).decision, 'deny');
    const garbage = spawnSync(process.execPath, [BIN, '.', '--host=antigravity'], { input: 'nope', encoding: 'utf8' });
    assert.equal(garbage.stdout, '');
    assert.equal(garbage.status, 0);
  } finally {
    fs.rmSync(p.root, { recursive: true, force: true });
  }
});

test('OpenCode: the plugin\'s Shell event is read as either dialect', async () => {
  const p = project();
  try {
    const judge = (command) => judgeRead({ tool_name: 'Shell', cwd: p.root, tool_input: { command } }, { resolveAgent: nobody, host: 'opencode' });
    assert.ok(await judge('cat .aioson/context/prd-x.md'));
    assert.ok(await judge('Get-Content .aioson/context/prd-x.md'));
    assert.equal(await judge('cat .aioson/context/prd-x.md | head -n 20'), null);
  } finally {
    fs.rmSync(p.root, { recursive: true, force: true });
  }
});

test('the guarded target is the path under the first .aioson/ — never a root inside it', () => {
  const target = guardedTarget('/w/app/.aioson/context/prd-x.md', '/');
  assert.equal(target.rel, '.aioson/context/prd-x.md');
  assert.equal(target.inner, 'context/prd-x.md');
  assert.equal(guardedTarget('/w/app/.aioson/rules/a.md', '/'), null);
  assert.equal(guardedTarget('/w/app/.aioson/config.md', '/'), null);
  assert.equal(guardedTarget('/w/app/src/a.md', '/'), null);
  assert.equal(guardedTarget('/w/app/.aioson/context/a.png', '/'), null);
});

test('a Git Bash path names the Windows drive', { skip: process.platform !== 'win32' ? 'Windows paths only' : false }, () => {
  assert.equal(nativePath('/c/dev/app/.aioson/context/prd.md'), 'C:/dev/app/.aioson/context/prd.md');
  assert.equal(nativePath('relative/x.md'), 'relative/x.md');
});
