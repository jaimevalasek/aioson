'use strict';

// Whose artifact is it? The read guard lets the agent that writes or reviews
// an artifact whole read it whole. That agent used to be "the latest brief of
// the project in the last 120 minutes": a brief from another chat, from a
// subagent of this chat (Claude Code subagents share the parent's session id),
// a brief without --agent (recorded as dev) and the 120-minute clock all moved
// the exemption inside one conversation.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');
const { hookResponse } = require('../src/lib/read-guard');
const { resolveActiveAgent, ACTIVE_WINDOW_MS } = require('../src/lib/active-agent');
const { openRuntimeDb } = require('../src/runtime-store');
const { cleanupTmpDir } = require('./helpers/sqlite-cleanup');

const CLI = path.join(__dirname, '..', 'bin', 'aioson.js');

function bigMarkdown(parts = 30) {
  const lines = ['# Doc', ''];
  for (let i = 1; i <= parts; i += 1) {
    lines.push(`## Part ${i}`, '');
    for (let j = 0; j < 8; j += 1) lines.push(`Linha ${j} da parte ${i} com texto suficiente para pesar no arquivo inteiro.`);
    lines.push('');
  }
  return lines.join('\n');
}

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-read-owner-'));
  const write = (rel, text) => { const file = path.join(root, rel); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
  write('.aioson/context/project.context.md', '---\nframework: Node.js\n---\n# Project\n');
  return {
    root,
    prd: write('.aioson/context/prd-x.md', bigMarkdown()),
    qa: write('.aioson/context/qa-report-x.md', bigMarkdown()),
    notes: write('.aioson/context/features/x/notes.md', '## Small\n')
  };
}

const NO_ENV = {};
const brief = (root, session, agent, extra = {}) => ({ tool_name: 'Bash', cwd: root, session_id: session, tool_input: { command: `aioson context:brief . ${agent ? `--agent=${agent} ` : ''}--task="start"` }, ...extra });
const read = (root, file, session, extra = {}) => ({ tool_name: 'Read', cwd: root, session_id: session, tool_input: { file_path: file }, ...extra });
const denied = (answer) => Boolean(answer && answer.hookSpecificOutput && answer.hookSpecificOutput.permissionDecision === 'deny');
const ask = (event, now) => hookResponse(event, { env: NO_ENV, now });

test('a brief seen in a chat makes its agent the owner in that chat only', async () => {
  const p = project();
  try {
    await ask(brief(p.root, 'chat-one', 'product'));
    assert.equal(denied(await ask(read(p.root, p.prd, 'chat-one'))), false, 'the product chat reads its PRD whole');
    assert.equal(denied(await ask(read(p.root, p.prd, 'chat-two'))), true, 'another chat reads it by part');
    await ask(brief(p.root, 'chat-two', 'dev'));
    assert.equal(denied(await ask(read(p.root, p.prd, 'chat-one'))), false, 'a brief of another chat changes nothing here');
  } finally {
    await cleanupTmpDir(p.root);
  }
});

test('a subagent\'s brief does not move the main thread\'s owner, and a subagent reads by its own brief', async () => {
  const p = project();
  try {
    await ask(brief(p.root, 'chat-one', 'qa'));
    await ask(brief(p.root, 'chat-one', 'validator', { agent_id: 'a1', agent_type: 'general-purpose' }));
    assert.equal(denied(await ask(read(p.root, p.qa, 'chat-one'))), false, '@qa keeps its report after spawning a validator');
    assert.equal(denied(await ask(read(p.root, p.qa, 'chat-one', { agent_id: 'a1' }))), true, 'the validator subagent is not @qa');
    await ask(brief(p.root, 'chat-one', 'sheldon', { agent_id: 'a2' }));
    assert.equal(denied(await ask(read(p.root, p.prd, 'chat-one', { agent_id: 'a2' }))), false, 'a @sheldon subagent reads the PRD whole');
    assert.equal(denied(await ask(read(p.root, p.prd, 'chat-one'))), true, 'its parent does not gain the PRD');
    assert.equal(denied(await ask(read(p.root, p.prd, 'chat-one', { agent_id: 'a3' }))), true, 'a subagent that ran no brief inherits nothing');
  } finally {
    await cleanupTmpDir(p.root);
  }
});

test('a brief without --agent is no activation', async () => {
  const p = project();
  try {
    await ask(brief(p.root, 'chat-one', 'product'));
    await ask(brief(p.root, 'chat-one', null));
    await ask(brief(p.root, 'chat-one', 'auto'));
    assert.equal(denied(await ask(read(p.root, p.prd, 'chat-one'))), false);
  } finally {
    await cleanupTmpDir(p.root);
  }
});

test('the owner\'s window renews while the same chat keeps working', async () => {
  const p = project();
  try {
    const t0 = Date.now();
    const minutes = (m) => t0 + m * 60 * 1000;
    await ask(brief(p.root, 'chat-one', 'product'), t0);
    await ask(read(p.root, p.notes, 'chat-one'), minutes(100));
    await ask(read(p.root, p.notes, 'chat-one'), minutes(200));
    assert.equal(denied(await ask(read(p.root, p.prd, 'chat-one'), minutes(300))), false, 'five hours of work under one brief');
    assert.equal(denied(await ask(read(p.root, p.prd, 'chat-one'), minutes(300) + ACTIVE_WINDOW_MS + 60_000)), true, 'two idle hours end it');
  } finally {
    await cleanupTmpDir(p.root);
  }
});

test('the CLI brief stamps its chat: a stamped brief resolves for that chat only, and a brief without --agent stamps nothing', async () => {
  const p = project();
  try {
    (await openRuntimeDb(p.root)).db.close();
    const env = { ...process.env, CLAUDE_CODE_SESSION_ID: 'chat-cli', AIOSON_AGENT: '' };
    const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: p.root, env, encoding: 'utf8' });
    assert.equal(run('context:brief', '.', '--agent=product', '--task=write the PRD', '--json').status, 0);
    const mine = await resolveActiveAgent(p.root, { event: { session_id: 'chat-cli' }, env: NO_ENV, host: 'claude' });
    assert.deepEqual(mine, { agent: 'product', source: 'runtime' });
    const other = await resolveActiveAgent(p.root, { event: { session_id: 'chat-other' }, env: NO_ENV, host: 'claude' });
    assert.equal(other.agent, null);
    assert.equal(run('context:brief', '.', '--task=what next', '--json').status, 0);
    assert.equal((await resolveActiveAgent(p.root, { event: { session_id: 'chat-cli' }, env: NO_ENV, host: 'claude' })).agent, 'product', 'the default dev of a bare brief is no activation');
    const db = new Database(path.join(p.root, '.aioson', 'runtime', 'aios.sqlite'), { readonly: true });
    try {
      const rows = db.prepare("SELECT agent_name, payload_json FROM execution_events WHERE event_type = 'brief_built' ORDER BY id").all();
      assert.equal(rows.length, 2);
      assert.ok(JSON.parse(rows[0].payload_json).activation.chat, 'the explicit brief carries its chat');
      assert.equal(JSON.parse(rows[1].payload_json).activation, undefined);
    } finally {
      db.close();
    }
  } finally {
    await cleanupTmpDir(p.root);
  }
});

test('a CLI selection stamps its chat like a brief, and a selection without --agent is no activation', async () => {
  const p = project();
  try {
    (await openRuntimeDb(p.root)).db.close();
    const env = { ...process.env, CLAUDE_CODE_SESSION_ID: 'chat-select', AIOSON_AGENT: '' };
    const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: p.root, env, encoding: 'utf8' });
    assert.equal(run('context:select', '.', '--agent=product', '--task=write the PRD', '--json').status, 0);
    assert.deepEqual(await resolveActiveAgent(p.root, { event: { session_id: 'chat-select' }, env: NO_ENV, host: 'claude' }), { agent: 'product', source: 'runtime' });
    assert.equal(run('context:select', '.', '--task=what next', '--json').status, 0);
    assert.equal((await resolveActiveAgent(p.root, { event: { session_id: 'chat-select' }, env: NO_ENV, host: 'claude' })).agent, 'product', 'the default dev of a bare selection is no activation');
    assert.equal((await resolveActiveAgent(p.root, { env: NO_ENV })).agent, 'product', 'nor for a caller no host identifies');
  } finally {
    await cleanupTmpDir(p.root);
  }
});

test('Codex and Antigravity payload ids map to the same chat as the variable their commands inherit', async () => {
  const p = project();
  try {
    const handle = await openRuntimeDb(p.root);
    try {
      const { appendContextBriefEvent } = require('../src/runtime-store');
      const { activationStamp } = require('../src/lib/active-agent');
      appendContextBriefEvent(handle.db, { agentName: 'planner', message: 'brief_built:planning', payload: { activation: activationStamp('planner', { CODEX_THREAD_ID: 'thread-7' }) } });
      appendContextBriefEvent(handle.db, { agentName: 'qa', message: 'brief_built:planning', payload: { activation: activationStamp('qa', { ANTIGRAVITY_CONVERSATION_ID: 'conv-9' }) } });
    } finally {
      handle.db.close();
    }
    assert.equal((await resolveActiveAgent(p.root, { event: { session_id: 'thread-7' }, env: NO_ENV, host: 'codex' })).agent, 'planner');
    assert.equal((await resolveActiveAgent(p.root, { event: { conversationId: 'conv-9', toolCall: { name: 'read_file' } }, env: NO_ENV })).agent, 'qa');
    assert.equal((await resolveActiveAgent(p.root, { event: { session_id: 'thread-7' }, env: NO_ENV, host: 'claude' })).agent, null, 'the same id from another host is another chat');
  } finally {
    await cleanupTmpDir(p.root);
  }
});

test('activation records of chats nobody refreshed in two weeks are cleared', async () => {
  const p = project();
  try {
    const dir = path.join(p.root, '.aioson', 'runtime', 'active-agents');
    fs.mkdirSync(dir, { recursive: true });
    const old = path.join(dir, '0123456789abcdef.json');
    fs.writeFileSync(old, JSON.stringify({ chat: '0123456789abcdef', hosts: ['claude'], seen_at: new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString(), threads: { main: { agent: 'dev', at: '2026-01-01T00:00:00.000Z' } } }));
    await ask(brief(p.root, 'chat-one', 'product'));
    assert.equal(fs.existsSync(old), false);
    assert.equal(fs.readdirSync(dir).length, 1);
  } finally {
    await cleanupTmpDir(p.root);
  }
});

test('a runtime store held by another writer answers within a short wait, read-only', async () => {
  const p = project();
  try {
    (await openRuntimeDb(p.root)).db.close();
    spawnSync(process.execPath, [CLI, 'context:brief', '.', '--agent=product', '--task=x', '--json'], { cwd: p.root, env: { ...process.env, CLAUDE_CODE_SESSION_ID: 'chat-lock' }, encoding: 'utf8' });
    const holder = new Database(path.join(p.root, '.aioson', 'runtime', 'aios.sqlite'));
    holder.exec('BEGIN EXCLUSIVE');
    try {
      const started = Date.now();
      const active = await resolveActiveAgent(p.root, { event: { session_id: 'chat-lock' }, env: NO_ENV, host: 'claude' });
      assert.ok(Date.now() - started < 1500, `${Date.now() - started} ms`);
      assert.equal(active.agent, 'product');
    } finally {
      holder.exec('ROLLBACK');
      holder.close();
    }
  } finally {
    await cleanupTmpDir(p.root);
  }
});

// Every activation reads the agent's kernel first; the brief can come late or
// never (measured: a @qa read its kernel, ran preflight without the brief, and
// was refused its own QA report).
const bash = (root, command, session, extra = {}) => ({ tool_name: 'Bash', cwd: root, session_id: session, tool_input: { command }, ...extra });

test('loading an agent\'s kernel makes it the owner in that chat, before any brief', async () => {
  const p = project();
  try {
    assert.equal(denied(await ask(read(p.root, path.join(p.root, '.aioson', 'agents', 'qa.md'), 'chat-k'))), false, 'the kernel itself is never refused');
    assert.equal(denied(await ask(read(p.root, p.qa, 'chat-k'))), false, '@qa reads its report whole');
    assert.equal(denied(await ask(read(p.root, p.qa, 'chat-other'))), true, 'another chat reads it by part');
    assert.equal(denied(await ask(bash(p.root, 'cat .aioson/agents/qa.md; cat .aioson/context/qa-report-x.md', 'chat-same-call'))), false, 'the kernel and the report in one call');
    await ask(read(p.root, path.join(p.root, '.aioson', 'agents', 'dev.md'), 'chat-k'));
    assert.equal(denied(await ask(read(p.root, p.qa, 'chat-k'))), true, 'a later kernel load is a new activation');
  } finally {
    await cleanupTmpDir(p.root);
  }
});

test('a kernel load counts only from its top, for a known agent, in a set-up project, on its own thread', async () => {
  const p = project();
  try {
    await ask({ ...read(p.root, path.join(p.root, '.aioson', 'agents', 'qa.md'), 'chat-r'), tool_input: { file_path: path.join(p.root, '.aioson', 'agents', 'qa.md'), offset: 80, limit: 20 } });
    assert.equal(denied(await ask(read(p.root, p.qa, 'chat-r'))), true, 'a range in the middle of a kernel is no activation');
    await ask(bash(p.root, 'cat .aioson/agents/not-an-agent.md', 'chat-u'));
    assert.equal(fs.existsSync(path.join(p.root, '.aioson', 'runtime', 'active-agents')), false, 'an unknown name records nothing');
    await ask(read(p.root, path.join(p.root, '.aioson', 'agents', 'qa.md'), 'chat-s', { agent_id: 'sub1', agent_type: 'general-purpose' }));
    assert.equal(denied(await ask(read(p.root, p.qa, 'chat-s'))), true, 'a subagent\'s kernel load does not move the main thread');
    assert.equal(denied(await ask(read(p.root, p.qa, 'chat-s', { agent_id: 'sub1' }))), false, 'the subagent owns what it loaded');
    fs.rmSync(path.join(p.root, '.aioson', 'context', 'project.context.md'));
    await ask(read(p.root, path.join(p.root, '.aioson', 'agents', 'qa.md'), 'chat-t'));
    const records = fs.readdirSync(path.join(p.root, '.aioson', 'runtime', 'active-agents'));
    assert.equal(records.length, 1, 'a tree without project.context.md (a template copy) gets no record');
  } finally {
    await cleanupTmpDir(p.root);
  }
});

test('a kernel load names the owner on Antigravity and through PowerShell too', async () => {
  const p = project();
  try {
    const kernel = path.join(p.root, '.aioson', 'agents', 'qa.md');
    const view = (file, id) => ({ conversationId: id, cwd: p.root, toolCall: { name: 'view_file', args: { AbsolutePath: file } } });
    await hookResponse(view(kernel, 'agy-1'), { env: NO_ENV, host: 'antigravity' });
    assert.equal(await hookResponse(view(p.qa, 'agy-1'), { env: NO_ENV, host: 'antigravity' }), null, 'agy\'s @qa reads its report');
    assert.equal((await hookResponse(view(p.qa, 'agy-2'), { env: NO_ENV, host: 'antigravity' })).decision, 'deny');
    const ps = (command, id) => ({ tool_name: 'PowerShell', cwd: p.root, session_id: id, tool_input: { command } });
    const report = String.raw`Get-Content .aioson\context\qa-report-x.md -Raw`;
    assert.equal(denied(await ask(ps(report, 'ps-1'))), true, 'refused before the kernel load');
    await ask(ps(String.raw`Get-Content .aioson\agents\qa.md -Raw`, 'ps-1'));
    assert.equal(denied(await ask(ps(report, 'ps-1'))), false, 'PowerShell\'s @qa reads its report');
  } finally {
    await cleanupTmpDir(p.root);
  }
});
