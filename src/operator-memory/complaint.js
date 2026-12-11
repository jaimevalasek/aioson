'use strict';

/**
 * operator-memory — a complaint never comes back as the rule it complains about.
 *
 * The agent paraphrases the user's words into a rule, and a correction is saved
 * on its first detection. When the words complain about what the agent keeps
 * doing ("você continua me respondendo em inglês"), the paraphrase can turn
 * them inside out: on a real store, that complaint was saved as "Always reply
 * to the user in English in every session" and loaded into every later session
 * of its project — the opposite of what was asked. Measured on that store: 3 of
 * 902 entries quote a complaint frame; this one alone was restated.
 *
 * Read from the text alone. The quote opens a complaint frame ("você
 * continua", "you keep", "sigues"); the clause after it is the unwanted
 * behavior. The rule restates it when it says the same thing with the same
 * polarity (negations and verbs of omission counted alike on both sides: a
 * complaint about forgetting the tests is answered by "always run the tests")
 * and with no contrast ("instead of", "em vez de"). "The same thing" is the
 * language the clause names, when it names one — the only word a pt-BR
 * complaint and an English rule share — or else most of the clause's content
 * words, for a rule written in the complaint's own words. A rule saying
 * something else ("only with the app closed" for "with the app open") shares
 * too little to be read as a restatement.
 */

const { foldText } = require('./project-scope');
const { signature } = require('./equivalence');

// The frame of a complaint about what the agent keeps doing (folded text);
// the group after it runs to the end of the quote.
const FRAMES = [
  String.raw`\b(?:voce|vc|tu)\s+(?:ainda\s+)?(?:continua|continuas|segue|insiste em|vive|voltou a|teima em)`,
  String.raw`\byou\s+(?:still\s+)?keep(?:\s+on)?`,
  String.raw`\byou(?:'re|\s+are)?\s+still`,
  String.raw`\b(?:sigues|continuas|insistes en|vuelves a)`,
  String.raw`\b(?:tu continues a|vous continuez a)`
];
const COMPLAINT_FRAME = new RegExp(String.raw`(?:${FRAMES.join('|')})\s+(.+)`);
// Where the complained behavior ends: a stop, or the turn to what is wanted.
const CLAUSE_END = /[.;:!?,\n]|\s(?:mas|but|pero|mais|porem|porque|because|quando|when|cuando)\s/;
// Omission said with a verb: a complaint about it is answered by a positive rule.
const OMISSION = /\b(?:esquec\w*|ignor(?:a|ar|ando|ou|e|es|ed|ing)|pul(?:a|ar|ando|ou)|deix(?:a|ar|ando|ou) de|forget\w*|forgot\w*|skip(?:s|ped|ping)?|miss(?:es|ed|ing)?|olvid\w*|omit\w*)\b/g;
const CONTRAST = /\b(?:em vez d|ao inves d|no lugar d|instead of|rather than|en vez de|en lugar de|au lieu d)/;
const LANGUAGES = {
  en: /\b(?:english|ingles|anglais|en-us|en-gb)\b/,
  pt: /\b(?:portuguese|portugues|portugais|pt-br|pt-pt)\b/,
  es: /\b(?:spanish|espanhol|espanol|castellano|espagnol)\b/,
  fr: /\b(?:french|frances|francais)\b/,
  de: /\b(?:german|alemao|aleman|allemand|deutsch)\b/,
  it: /\b(?:italian|italiano|italien)\b/
};
const MIN_CLAUSE_WORDS = 2;
const RESTATED_SHARE = 0.75;

/** The unwanted behavior a complaint quote names, folded, or null. */
function complaintClause(quote) {
  const match = COMPLAINT_FRAME.exec(foldText(quote));
  if (!match) return null;
  // In the quote the contrast introduces the desired alternative. In a
  // proposed rule the same words usually introduce what must be avoided.
  return match[1].split(CLAUSE_END)[0].split(CONTRAST)[0].trim() || null;
}

function polarity(text) {
  return signature(text).negations + (foldText(text).match(OMISSION) || []).length;
}

function languagesOf(text) {
  const folded = foldText(text);
  return new Set(Object.keys(LANGUAGES).filter((code) => LANGUAGES[code].test(folded)));
}

function sameLanguages(a, b) {
  return a.size === b.size && [...a].every((code) => b.has(code));
}

/** True when `rule` says what `clause` complains about, the same way round. */
function restatesClause(clause, rule) {
  if (CONTRAST.test(foldText(rule))) return false;
  if (polarity(clause) % 2 !== polarity(rule) % 2) return false;
  const named = languagesOf(clause);
  if (named.size > 0) return sameLanguages(named, languagesOf(rule));
  // The verb of omission is polarity, already counted; the words are what was omitted.
  const words = signature(foldText(clause).replace(OMISSION, ' ')).words;
  if (words.size < MIN_CLAUSE_WORDS) return false;
  const ruleWords = signature(rule).words;
  let shared = 0;
  for (const word of words) if (ruleWords.has(word)) shared += 1;
  return shared / words.size >= RESTATED_SHARE;
}

/** The complained behavior `rule` restates, from the first quote that shows it; else null. */
function restatedComplaint(quotes, rule) {
  for (const quote of (Array.isArray(quotes) ? quotes : [quotes]).filter(Boolean)) {
    const clause = complaintClause(String(quote));
    if (clause && restatesClause(clause, String(rule || ''))) return clause;
  }
  return null;
}

module.exports = { restatedComplaint, complaintClause };
