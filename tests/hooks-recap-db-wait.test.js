'use strict';

// hooks:recap runs inside a harness's session start (and, for Claude Code and
// Codex, its compaction) hook, which the session waits for — agy runs its hooks
// one after another and blocks on each. A runtime db another writer holds must
// cost the notice, never the 5 s default busy wait of every other caller.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');

const CLI = path.join(__dirname, '..', 'bin', 'aioson.js');

function cleanEnv() {
  const env = { ...process.env, AIOSON_OUTCOME_SHARE: 'off', AIOSON_FEEDBACK: 'off' };
  for (const key of ['AIOSON_LIVE_SESSION_KEY', 'AIOSON_LIVE_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'ANTIGRAVITY_CONVERSATION_ID']) delete env[key];
  return env;
}

/** An agy hook payload, shaped as captured live (agy 1.5.19). */
function agyPayload(project, event, toolCall = null) {
  return {
    conversationId: 'ca8b359d-57af-4cc0-855a-df80ce8e8645',
    cwd: project,
    hookEventName: event,
    lastUserInput: 'list the files',
    ...(toolCall ? { toolCall } : {}),
    workspacePaths: [project]
  };
}

function runAsAgy(command, payload) {
  const started = Date.now();
  const result = spawnSync(process.execPath, [CLI, command, '.', '--agent=dev', '--source=antigravity'], {
    cwd: os.tmpdir(),
    input: JSON.stringify(payload),
    env: cleanEnv(),
    encoding: 'utf8'
  });
  return { result, ms: Date.now() - started };
}

test('a session-start recap gives up quickly on a runtime db another writer holds', (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-recap-wait-'));
  fs.mkdirSync(path.join(project, '.aioson'), { recursive: true });
  fs.writeFileSync(path.join(project, '.aioson', 'config.md'), '# project\n', 'utf8');
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  // The db exists once a first event is recorded.
  assert.equal(runAsAgy('hooks:emit', agyPayload(project, 'PostToolUse', { name: 'run_command', args: { CommandLine: 'ls' } })).result.status, 0);
  const free = runAsAgy('hooks:recap', agyPayload(project, 'SessionStart'));
  assert.equal(free.result.status, 0, free.result.stderr);
  const holder = new Database(path.join(project, '.aioson', 'runtime', 'aios.sqlite'));
  holder.pragma('journal_mode = WAL');
  holder.exec('BEGIN EXCLUSIVE');
  try {
    const { result, ms } = runAsAgy('hooks:recap', agyPayload(project, 'SessionStart'));
    assert.equal(result.status, 0, result.stderr);
    assert.ok(ms - free.ms < 2500, `a held db added ${ms - free.ms} ms to the recap (free: ${free.ms} ms, held: ${ms} ms); the default wait alone is 5,000`);
  } finally {
    holder.exec('ROLLBACK');
    holder.close();
  }
});
