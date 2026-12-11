'use strict';

const { isValidatorMessage } = require('../harness/validator-output');

/**
 * The language and the closing of what the agent says to the person.
 *
 * Every agent kernel opens with a LANGUAGE BOUNDARY that points at the
 * project's `interaction_language`, and the session digest carries the field —
 * yet replies drifted to English: measured on pt-BR projects over one week,
 * 12% of turn-final messages, and 25% of the turns that a background-task
 * notice (English text) started, against 5% of the turns the person started.
 * A pointer to a field loses to a context full of English tool output; the
 * agents' closing templates (English labels, internal IDs) were copied as
 * written; and nothing told the person whether the work was finished or what
 * to type next.
 *
 * Two legs, both deterministic:
 *  - the block: install/update/setup/locale:apply write into the auto-loaded
 *    gateway kernel one short block in the project's own language, naming it,
 *    with the three-line closing (done · status · next step);
 *  - the check: the end-of-turn hook reads the final message — wrong language
 *    (stopword counts on the prose, code stripped; near-zero false positives),
 *    no next step, internal IDs — and on a wrong language asks the agent once
 *    to rewrite it.
 */

const fs = require('node:fs');
const path = require('node:path');

const BLOCK_BEGIN = '<!-- AIOSON:REPLY -->';
const BLOCK_END = '<!-- /AIOSON:REPLY -->';
const BLOCK_RE = /<!-- AIOSON:REPLY -->[\s\S]*?<!-- \/AIOSON:REPLY -->\n?/;

// The block, in each language the agents speak; any other language gets the
// English text naming that language in itself (Intl.DisplayNames).
const BLOCK_TEXT = {
  en: (name, code) => [
    '## Language and closing',
    `Always reply in ${name} (${code}), even after notices in another language; agent templates are structure, not wording. Finishing or pausing work, close in plain words, no internal IDs:`,
    '- **Done:** what changed for the user.',
    '- **Status:** finished, or what is left.',
    '- **Next step:** the exact command (e.g. `/qa`), or "none".'
  ],
  pt: (name, code) => [
    '## Idioma e fechamento',
    `Responda sempre em ${name} (${code}), mesmo após avisos em inglês; traduza os moldes dos agentes. Ao terminar ou pausar, feche em palavras simples, sem IDs internos:`,
    '- **Feito:** o que mudou para quem usa.',
    '- **Situação:** concluído, ou o que falta.',
    '- **Próximo passo:** o comando exato (ex.: `/qa`), ou "nenhum".'
  ],
  es: (name, code) => [
    '## Idioma y cierre',
    `Responde siempre en ${name} (${code}), incluso tras avisos en inglés; traduce las plantillas de los agentes. Al terminar o pausar, cierra en palabras simples, sin IDs internos:`,
    '- **Hecho:** qué cambió para quien lo usa.',
    '- **Estado:** terminado, o lo que falta.',
    '- **Siguiente paso:** el comando exacto (ej.: `/qa`), o "ninguno".'
  ],
  fr: (name, code) => [
    '## Langue et clôture',
    `Réponds toujours en ${name} (${code}), même après des avis en anglais ; traduis les modèles des agents. En fin ou pause de travail, conclus simplement, sans IDs internes :`,
    '- **Fait :** ce qui a changé pour l\'utilisateur.',
    '- **État :** terminé, ou ce qui reste.',
    '- **Prochaine étape :** la commande exacte (ex. : `/qa`), ou « aucune ».'
  ]
};

// The rewrite request, in the project's language.
const REWRITE_TEXT = {
  en: (name, seen) => `Your last message came out in ${seen}, but this project talks in ${name}. Rewrite that message in ${name}, in plain words, ending with what was done, the status and the next step — do not redo the work.`,
  pt: (name, seen) => `Sua última mensagem saiu em ${seen}, mas este projeto conversa em ${name}. Reescreva essa mensagem em ${name}, em palavras simples, terminando com o que foi feito, a situação e o próximo passo — sem refazer o trabalho.`,
  es: (name, seen) => `Tu último mensaje salió en ${seen}, pero este proyecto habla en ${name}. Reescribe ese mensaje en ${name}, con palabras simples, terminando con lo que se hizo, el estado y el siguiente paso — sin rehacer el trabajo.`,
  fr: (name, seen) => `Ton dernier message est sorti en ${seen}, mais ce projet parle ${name}. Réécris ce message en ${name}, en mots simples, en terminant par ce qui a été fait, l'état et la prochaine étape — sans refaire le travail.`
};

// Function words that tell the four apart; a word two of them share is left out.
const STOPWORDS = {
  en: 'the and is are was were with this that it its now still will have has been which from but not for of to you your what when there they be by an on at or if so all can into than then only also after before once while i\'ll it\'s don\'t isn\'t'.split(' '),
  pt: 'e os não você vocês está estão estava também então isso isto esse essa nesta neste nessa nesse na nas num numa são foi foram já pelo pela pelos pelas ao aos às da das dos uma umas uns com agora ainda depois só até será tem têm feito ficou pronto falta quando onde sem muito nós eu seu sua seus suas há fazer pode deve sim aqui assim mesmo ele ela eles elas rodando próximo passo'.split(' '),
  es: 'y el los las del al están estaba también pero con una unas es son fue ya más muy hay esto eso estos estas ahora todavía después sin hasta cuando donde puede hacer siguiente paso listo lo yo mi aquí así todo nada algo'.split(' '),
  fr: 'le les des est sont une avec pour dans pas plus ce cette qui été aussi déjà maintenant encore après et je vous nous sur au aux du il elle ne ont fait être très tout ici ça comme car donc'.split(' ')
};
const STOP_SETS = Object.fromEntries(Object.entries(STOPWORDS).map(([lang, words]) => [lang, new Set(words)]));

// A verdict needs prose enough to be sure: short notes ("Rebuilding; back
// when the build ends.") are left alone.
const MIN_WORDS = 30;
const MIN_HITS = 8;
const MIN_SHARE = 0.7;
const INTERNAL_IDS_ADVISORY = 3;

/** `pt-BR` → `pt`; null for nothing usable. */
function baseLanguage(code) {
  const match = /^([a-z]{2,3})(?:[-_]|$)/i.exec(String(code || '').trim());
  return match ? match[1].toLowerCase() : null;
}

function languageName(code, inLocale) {
  try {
    const name = new Intl.DisplayNames([inLocale || code], { type: 'language' }).of(code);
    if (name && name !== code) return name;
  } catch { /* an unknown tag */ }
  return code;
}

/** The project's language (interaction_language, then conversation_language), or null without a readable context. */
function readProjectLanguage(projectDir) {
  let head;
  try {
    head = fs.readFileSync(path.join(projectDir, '.aioson', 'context', 'project.context.md'), 'utf8').slice(0, 4096);
  } catch {
    return null;
  }
  const match = /^interaction_language:\s*["']?([A-Za-z][\w-]*)/m.exec(head) || /^conversation_language:\s*["']?([A-Za-z][\w-]*)/m.exec(head);
  return match ? match[1].replace(/_/g, '-') : null;
}

/** The block for a language code, between its markers; null without a code. */
function replyLanguageBlock(code) {
  const base = baseLanguage(code);
  if (!base) return null;
  const lang = BLOCK_TEXT[base] ? base : 'en';
  // The language named in itself: "português", "Deutsch".
  const name = languageName(base, code);
  return [BLOCK_BEGIN, ...BLOCK_TEXT[lang](name, code), BLOCK_END].join('\n');
}

/** The language a block in `text` names, or null when there is none. */
function blockLanguage(text) {
  const block = BLOCK_RE.exec(String(text || '').replace(/\r\n/g, '\n'));
  if (!block) return null;
  const named = /\(([A-Za-z]{2,3}(?:-[A-Za-z0-9]+)*)\)/.exec(block[0]);
  return named ? named[1] : null;
}

/**
 * A kernel's project part with the block for `code` at its top, replacing any
 * earlier one. Without a code the part is returned as it is: a project with
 * no context yet gets the block from its setup.
 */
function applyReplyLanguageBlock(tail, code) {
  const block = replyLanguageBlock(code);
  const text = String(tail || '').replace(/\r\n/g, '\n');
  if (!block) return text;
  const rest = text.replace(BLOCK_RE, '').replace(/^\s+/, '').replace(/\s+$/, '');
  return rest ? `${block}\n\n${rest}` : block;
}

/** The prose of a message: code, links, paths and URLs out. */
function proseOf(text) {
  return String(text || '')
    .replace(/(```|~~~)[\s\S]*?(\1|$)/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/\]\([^)]*\)/g, ']')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/(?:[A-Za-z]:)?[\w.-]*[\\/][\w./\\-]+/g, ' ');
}

/**
 * The language of a message's prose among en/pt/es/fr, or null when it is
 * short or mixed. Words are split on letters (`\b` does not see accents).
 */
function detectReplyLanguage(text) {
  const words = proseOf(text).toLowerCase().split(/[^\p{L}']+/u).filter(Boolean);
  const hits = { en: 0, pt: 0, es: 0, fr: 0 };
  for (const word of words) {
    for (const lang of Object.keys(hits)) if (STOP_SETS[lang].has(word)) hits[lang] += 1;
  }
  const total = Object.values(hits).reduce((sum, n) => sum + n, 0);
  const [top, count] = Object.entries(hits).sort((a, b) => b[1] - a[1])[0];
  const share = total ? count / total : 0;
  const language = words.length >= MIN_WORDS && count >= MIN_HITS && share >= MIN_SHARE ? top : null;
  return { language, words: words.length, hits, share: Math.round(share * 100) / 100 };
}

const NEXT_STEP_RE = /(next step|next:|action:|próximo passo|próxima etapa|siguiente paso|próximo paso|prochaine étape|(^|\s)\/[a-z][a-z-]+\b|(^|\s)@[a-z][a-z-]+\b|\?\s*$)/im;
const INTERNAL_ID_RE = /\b(?:PROM|CAP|AC|RG|SG|REQ|NFR|OBS|ADR)-[A-Z0-9]/g;

/**
 * What the end-of-turn check sees in a final message, for the project's
 * language `code`. `rewrite` only on a wrong language — provable from the
 * text; the next step and the internal IDs are advisory.
 */
function checkReply(text, code) {
  const expected = baseLanguage(code);
  const detected = detectReplyLanguage(text);
  const mismatch = Boolean(expected && detected.language && detected.language !== expected);
  const prose = proseOf(text);
  const internalIds = (prose.match(INTERNAL_ID_RE) || []).length;
  const issues = [];
  if (mismatch) issues.push('wrong_language');
  if (detected.words >= MIN_WORDS && !NEXT_STEP_RE.test(String(text || '').trim())) issues.push('no_next_step');
  if (internalIds >= INTERNAL_IDS_ADVISORY) issues.push('internal_ids');
  return {
    expected: code || null,
    detected: detected.language,
    words: detected.words,
    internal_ids: internalIds,
    issues,
    rewrite: mismatch
  };
}

/** The request to rewrite the message, in the project's language. */
function rewriteReason(code, detected) {
  const base = baseLanguage(code);
  const lang = REWRITE_TEXT[base] ? base : 'en';
  const inLocale = REWRITE_TEXT[base] ? code : 'en';
  return REWRITE_TEXT[lang](languageName(base, inLocale), languageName(detected, inLocale));
}

// ─── The end-of-turn hook ──────────────────────────────────────────────────

// The hosts whose Stop hook waits for the answer and continues the turn on
// `{ decision: 'block', reason }`. OpenCode's plugin and agy only record.
const REWRITE_HOSTS = new Set(['claude', 'codex']);
const REPLY_CHECK_REL = path.join('.aioson', 'runtime', 'reply-check.json');
// A request older than this is not the one the current Stop answers.
const REWRITE_WINDOW_MS = 10 * 60 * 1000;

// A person's own language is kept this long after their last prompt in it.
const USER_LANGUAGE_MS = 24 * 60 * 60 * 1000;

function readCheckState(projectDir) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(projectDir, REPLY_CHECK_REL), 'utf8'));
    return { asked: state.asked || {}, user: state.user || {} };
  } catch {
    return { asked: {}, user: {} };
  }
}

function writeCheckState(projectDir, state) {
  const now = Date.now();
  for (const [key, at] of Object.entries(state.asked)) if (!(now - Date.parse(at) < REWRITE_WINDOW_MS)) delete state.asked[key];
  for (const [key, entry] of Object.entries(state.user)) if (!(now - Date.parse(entry.at) < USER_LANGUAGE_MS)) delete state.user[key];
  const file = path.join(projectDir, REPLY_CHECK_REL);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(state)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether this Stop may ask for a rewrite: once per rewrite — the Stop that
 * ends the rewrite clears the session's mark and passes, whatever language it
 * came out in, so a model that keeps answering in English never loops.
 */
function claimRewrite(projectDir, state, sessionId, wanted) {
  const asked = Boolean(state.asked[sessionId] && Date.now() - Date.parse(state.asked[sessionId]) < REWRITE_WINDOW_MS);
  if (asked) delete state.asked[sessionId];
  else if (wanted) state.asked[sessionId] = new Date().toISOString();
  if (!asked && !wanted) return false;
  return writeCheckState(projectDir, state) && wanted && !asked;
}

// A prompt is short: its language is read with a lower bar, and only ever
// used to spare a reply in that same language from a rewrite.
function promptLanguage(text) {
  const { hits } = detectReplyLanguage(text);
  const total = Object.values(hits).reduce((sum, n) => sum + n, 0);
  const [top, count] = Object.entries(hits).sort((a, b) => b[1] - a[1])[0];
  return count >= 3 && count / total >= 0.8 ? top : null;
}

/**
 * The person wrote in a language other than the project's (UserPromptSubmit):
 * replies in that language are theirs, not drift. A prompt in the project's
 * language clears the mark; a prompt too short to tell leaves it as it is.
 */
function noteUserPrompt(projectDir, sessionId, prompt) {
  if (!sessionId || typeof prompt !== 'string') return null;
  const expected = baseLanguage(readProjectLanguage(projectDir));
  const language = expected ? promptLanguage(prompt) : null;
  if (!language) return null;
  const state = readCheckState(projectDir);
  const sid = String(sessionId);
  if (language === expected) {
    if (!state.user[sid]) return language;
    delete state.user[sid];
  } else {
    state.user[sid] = { language, at: new Date().toISOString() };
  }
  writeCheckState(projectDir, state);
  return language;
}

/**
 * The Stop hook's check of the final message: `{ check, hookOutput }`, or null
 * outside a project with a language. `hookOutput` (the rewrite request) only
 * on a wrong language, on a host that continues the turn, never while the
 * host says the turn already continues from a Stop hook, and never without a
 * session to key the once-only mark on.
 */
function stopHookReplyCheck(projectDir, payload, source) {
  const text = payload && typeof payload.last_assistant_message === 'string' ? payload.last_assistant_message : '';
  if (isValidatorMessage(text)) return null;
  const language = text.trim() ? readProjectLanguage(projectDir) : null;
  if (!language) return null;
  const check = checkReply(text, language);
  const sessionId = payload.session_id ? String(payload.session_id) : null;
  const state = sessionId ? readCheckState(projectDir) : null;
  // The person writes in the language the reply came out in: their choice.
  if (check.rewrite && state && state.user[sessionId] && state.user[sessionId].language === check.detected) {
    check.rewrite = false;
    check.issues = check.issues.filter((issue) => issue !== 'wrong_language');
  }
  const canAsk = REWRITE_HOSTS.has(source) && payload.stop_hook_active !== true && Boolean(sessionId);
  const ask = canAsk && claimRewrite(projectDir, state, sessionId, check.rewrite);
  return { check, hookOutput: ask ? { decision: 'block', reason: rewriteReason(language, check.detected) } : null };
}

module.exports = {
  stopHookReplyCheck,
  noteUserPrompt,
  readProjectLanguage,
  replyLanguageBlock,
  blockLanguage,
  applyReplyLanguageBlock,
  detectReplyLanguage,
  checkReply,
  rewriteReason
};
