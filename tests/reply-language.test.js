'use strict';

// Replies drifted to English in projects set to another language (12% of the
// turn-final messages of pt-BR projects in a week, 25% after a background-task
// notice), the agents' English closing templates were copied as written, and
// many endings never said whether the work was done or what to type next.
// The gateway kernels now carry a block in the project's language, and the
// Stop hook asks once for a rewrite when the final message came out in another.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  replyLanguageBlock,
  blockLanguage,
  applyReplyLanguageBlock,
  detectReplyLanguage,
  checkReply,
  rewriteReason,
  stopHookReplyCheck,
  noteUserPrompt
} = require('../src/lib/reply-language');
const { buildKernel, mergeGatewayPointer, syncReplyLanguage, replyLanguageStatus } = require('../src/gateway-pointer-merge');
const { saveProjectContext } = require('../src/context-writer');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'aioson.js');

const ENGLISH = 'The native tests are still compiling; I will write the phase checkpoint as soon as that result arrives. Everything else for phase 6 is in place: the screen tests pass, the type-check and the text checks are green, and the walkthrough of the new modal ran on the compiled build.';
const PORTUGUESE = 'A primeira leva está pronta e passou na verificação de segurança. Proponho três commits, nesta ordem: a atualização na main, depois os cartões de ferramenta, que já foram testados, e por fim o plano. Você confirma? Se sim, eu faço os commits agora e te mostro o resultado de cada um deles.';

function makeProject(language = 'pt-BR') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-reply-language-'));
  fs.mkdirSync(path.join(dir, '.aioson', 'context'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.aioson', 'config.md'), '# project\n', 'utf8');
  if (language) writeContext(dir, language);
  return dir;
}

function writeContext(dir, language) {
  fs.writeFileSync(path.join(dir, '.aioson', 'context', 'project.context.md'), `---\nproject_name: "x"\ninteraction_language: "${language}"\nconversation_language: "${language}"\n---\n\n# x\n`, 'utf8');
}

async function installGateways(dir) {
  for (const name of ['CLAUDE.md', 'AGENTS.md', 'OPENCODE.md']) {
    await mergeGatewayPointer({ templatePath: path.join(ROOT, 'template', name), targetPath: path.join(dir, name) });
  }
}

function read(dir, rel) {
  return fs.readFileSync(path.join(dir, rel), 'utf8');
}

function emit(dir, payload, source = 'claude') {
  const env = { ...process.env };
  delete env.AIOSON_LIVE_SESSION_KEY;
  delete env.AIOSON_LIVE_SESSION;
  const result = spawnSync(process.execPath, [CLI, 'hooks:emit', dir, '--agent=dev', `--source=${source}`], { input: JSON.stringify(payload), env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test('the block names the language in itself and carries the three-line closing', () => {
  const pt = replyLanguageBlock('pt-BR');
  assert.match(pt, /Responda sempre em português \(pt-BR\)/);
  assert.match(pt, /\*\*Feito:\*\*[\s\S]*\*\*Situação:\*\*[\s\S]*\*\*Próximo passo:\*\*/);
  assert.match(replyLanguageBlock('es'), /Responde siempre en español \(es\)/);
  assert.match(replyLanguageBlock('fr'), /Réponds toujours en français \(fr\)/);
  assert.match(replyLanguageBlock('en'), /Always reply in English \(en\)[\s\S]*\*\*Next step:\*\*/);
  // A language the agents do not speak gets the English text naming it in itself.
  assert.match(replyLanguageBlock('de'), /Always reply in Deutsch \(de\)/);
  for (const code of ['pt-BR', 'es', 'fr', 'en', 'de', 'ja']) assert.equal(blockLanguage(replyLanguageBlock(code)), code);
  assert.equal(replyLanguageBlock(''), null);
});

test('applying the block replaces an earlier one and keeps the project entries', () => {
  const entries = '## My agents\n- @analyst';
  const once = applyReplyLanguageBlock(entries, 'pt-BR');
  assert.ok(once.startsWith('<!-- AIOSON:REPLY -->'));
  assert.ok(once.endsWith(entries));
  assert.equal(applyReplyLanguageBlock(once, 'pt-BR'), once, 'idempotent');
  const switched = applyReplyLanguageBlock(once, 'es');
  assert.equal(blockLanguage(switched), 'es');
  assert.equal((switched.match(/<!-- AIOSON:REPLY -->/g) || []).length, 1, 'one block, never two');
  assert.equal(applyReplyLanguageBlock(entries, null), entries, 'no language, nothing written');
});

test('every gateway kernel fits the activation budget with the longest block', () => {
  const longest = Math.max(...['pt-BR', 'es', 'fr', 'en', 'de', 'zh-Hant-TW'].map((code) => replyLanguageBlock(code).length));
  for (const name of ['CLAUDE.md', 'AGENTS.md', 'OPENCODE.md']) {
    const template = fs.readFileSync(path.join(ROOT, 'template', name), 'utf8');
    const installed = buildKernel(template, '#'.repeat(longest));
    assert.ok(installed.length < 4000, `installed ${name} with the reply block is ${installed.length} chars`);
  }
});

test('the detector names English, Portuguese, Spanish and French prose and abstains on short or code-heavy text', () => {
  assert.equal(detectReplyLanguage(ENGLISH).language, 'en');
  assert.equal(detectReplyLanguage(PORTUGUESE).language, 'pt');
  assert.equal(detectReplyLanguage('Ya terminé la primera parte y los tests pasan. Ahora estoy revisando el resto del código con calma, porque hay muchos archivos y todavía falta una parte del trabajo. Después te muestro el resultado y lo que cambió en cada archivo del proyecto.').language, 'es');
  assert.equal(detectReplyLanguage('Le build est terminé et les tests sont passés. Je vérifie maintenant le reste du code avec soin, car il y a encore des fichiers dans la liste et ce travail prend du temps. Après, je vous montre ce qui a été fait dans chaque fichier.').language, 'fr');
  assert.equal(detectReplyLanguage('Rebuilding; back when the build ends.').language, null, 'a short note is left alone');
  const ptWithEnglishCode = `${PORTUGUESE}\n\n\`\`\`text\n${ENGLISH}\n${ENGLISH}\n\`\`\`\nE o \`npm test\` passou com \`the build is green\`.`;
  assert.equal(detectReplyLanguage(ptWithEnglishCode).language, 'pt', 'code blocks and inline code are not prose');
});

test('checkReply asks for a rewrite only on a wrong language and flags a missing next step and internal IDs', () => {
  const wrong = checkReply(ENGLISH, 'pt-BR');
  assert.equal(wrong.rewrite, true);
  assert.deepEqual(wrong.issues.sort(), ['no_next_step', 'wrong_language']);
  assert.equal(checkReply(PORTUGUESE, 'pt-BR').rewrite, false);
  assert.equal(checkReply(ENGLISH, 'en').rewrite, false);
  assert.ok(!checkReply(`${PORTUGUESE}\n\n**Próximo passo:** \`/qa\``, 'pt-BR').issues.includes('no_next_step'));
  assert.ok(checkReply(`${PORTUGUESE} Cobre CAP-01, AC-02, AC-03 e PROM-4.`, 'pt-BR').issues.includes('internal_ids'));
  assert.match(rewriteReason('pt-BR', 'en'), /^Sua última mensagem saiu em inglês, mas este projeto conversa em português\./);
});

test('install and update write the block into every kernel from the project language and never touch the root files', async () => {
  const dir = makeProject('pt-BR');
  try {
    await installGateways(dir);
    for (const kernel of ['claude', 'agents', 'opencode']) {
      assert.equal(blockLanguage(read(dir, `.aioson/gateway/${kernel}.kernel.md`)), 'pt-BR', kernel);
    }
    assert.equal(read(dir, 'CLAUDE.md'), '<!-- AIOSON:BEGIN -->\n@.aioson/gateway/claude.kernel.md\n<!-- AIOSON:END -->\n');
    assert.equal(blockLanguage(read(dir, 'CLAUDE.md')), null);
    // The update after it changes nothing.
    const again = await mergeGatewayPointer({ templatePath: path.join(ROOT, 'template', 'CLAUDE.md'), targetPath: path.join(dir, 'CLAUDE.md') });
    assert.equal(again.action, 'unchanged');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a project with no context yet gets no block until its setup writes one', async () => {
  const dir = makeProject(null);
  try {
    await installGateways(dir);
    assert.equal(blockLanguage(read(dir, '.aioson/gateway/claude.kernel.md')), null);
    await saveProjectContext(dir, '---\nproject_name: "x"\ninteraction_language: "es"\nconversation_language: "es"\n---\n\n# x\n');
    assert.equal(blockLanguage(read(dir, '.aioson/gateway/claude.kernel.md')), 'es', 'setup:context resyncs the kernels');
    assert.equal(blockLanguage(read(dir, '.aioson/gateway/agents.kernel.md')), 'es');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a language change is drift the status sees, and the sync repairs it without touching a root-only gateway', async () => {
  const dir = makeProject('pt-BR');
  try {
    await installGateways(dir);
    writeContext(dir, 'fr');
    const drift = replyLanguageStatus(dir);
    assert.equal(drift.expected, 'fr');
    assert.ok(drift.kernels.length === 3 && drift.kernels.every((kernel) => kernel.block === 'pt-BR' && !kernel.ok));
    const synced = syncReplyLanguage(dir);
    assert.equal(synced.files.filter((file) => file.changed).length, 3);
    assert.ok(replyLanguageStatus(dir).kernels.every((kernel) => kernel.ok));
    // A project still on a full root gateway (no kernel): the root file is the client's, never edited.
    const legacy = makeProject('pt-BR');
    fs.writeFileSync(path.join(legacy, 'CLAUDE.md'), '# My own notes\n', 'utf8');
    assert.deepEqual(syncReplyLanguage(legacy).files, []);
    assert.equal(read(legacy, 'CLAUDE.md'), '# My own notes\n');
    fs.rmSync(legacy, { recursive: true, force: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('doctor warns on a stale block and --fix rewrites it', async () => {
  const dir = makeProject('pt-BR');
  try {
    await installGateways(dir);
    writeContext(dir, 'es');
    const doctor = (args) => JSON.parse(spawnSync(process.execPath, [CLI, 'doctor', dir, '--json', ...args], { encoding: 'utf8' }).stdout);
    const check = doctor([]).report.checks.find((item) => item.id === 'gateway:reply_language');
    assert.equal(check.ok, false);
    assert.equal(check.severity, 'warning');
    assert.match(check.params.files, /claude\.kernel\.md/);
    doctor(['--fix']);
    assert.equal(blockLanguage(read(dir, '.aioson/gateway/opencode.kernel.md')), 'es');
    assert.equal(doctor([]).report.checks.find((item) => item.id === 'gateway:reply_language').ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the Stop hook asks once for a rewrite in the project language and the rewrite end passes', () => {
  const dir = makeProject('pt-BR');
  try {
    const first = JSON.parse(emit(dir, { hook_event_name: 'Stop', session_id: 's1', last_assistant_message: ENGLISH }));
    assert.equal(first.decision, 'block');
    assert.match(first.reason, /Reescreva essa mensagem em português/);
    assert.equal(emit(dir, { hook_event_name: 'Stop', session_id: 's1', last_assistant_message: ENGLISH }), '', 'the Stop that ends the rewrite never loops');
    assert.equal(JSON.parse(emit(dir, { hook_event_name: 'Stop', session_id: 's1', last_assistant_message: ENGLISH })).decision, 'block', 'a new turn is checked again');
    assert.equal(emit(dir, { hook_event_name: 'Stop', session_id: 's2', stop_hook_active: true, last_assistant_message: ENGLISH }), '', 'never while the host already continues from a Stop hook');
    assert.equal(emit(dir, { hook_event_name: 'Stop', last_assistant_message: ENGLISH }), '', 'never without a session to key the once-only mark');
    assert.equal(emit(dir, { hook_event_name: 'Stop', session_id: 's3', last_assistant_message: PORTUGUESE }), '');
    assert.equal(emit(dir, { hook_event_name: 'Stop', session_id: 's4', last_assistant_message: ENGLISH }, 'opencode'), '', 'OpenCode only records');
    assert.equal(JSON.parse(emit(dir, { hook_event_name: 'Stop', session_id: 's5', last_assistant_message: ENGLISH }, 'codex')).decision, 'block');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a person who writes in another language keeps replies in it', () => {
  const dir = makeProject('pt-BR');
  try {
    assert.equal(noteUserPrompt(dir, 'u1', 'I am writing in English and I want the answer in English, with the tests that ran.'), 'en');
    const spared = stopHookReplyCheck(dir, { session_id: 'u1', last_assistant_message: ENGLISH }, 'claude');
    assert.equal(spared.hookOutput, null);
    assert.ok(!spared.check.issues.includes('wrong_language'));
    // A short prompt says nothing; a prompt back in the project language clears the mark.
    assert.equal(noteUserPrompt(dir, 'u1', 'ok'), null);
    assert.equal(stopHookReplyCheck(dir, { session_id: 'u1', last_assistant_message: ENGLISH }, 'claude').hookOutput, null);
    assert.equal(noteUserPrompt(dir, 'u1', 'Agora você pode seguir com isso, por favor, e depois me diga o que falta.'), 'pt');
    assert.equal(stopHookReplyCheck(dir, { session_id: 'u1', last_assistant_message: ENGLISH }, 'claude').hookOutput.decision, 'block');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the Codex Stop hook waits for its answer, so the rewrite request reaches the turn', () => {
  const { buildCodexHooks } = require('../src/commands/hooks-install');
  assert.notEqual(buildCodexHooks('dev').Stop[0].hooks[0].async, true);
});
