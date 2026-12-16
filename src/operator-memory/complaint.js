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
 * continua respondendo", "you keep replying", "sigues usando"); the clause
 * after it is the unwanted behavior. The rule restates it when what the rule
 * asks for — the part before its contrast, if it has one ("instead of", "em vez
 * de", ", not") — says the same thing with the same polarity (negations and
 * verbs of omission counted alike on both sides: a complaint about forgetting
 * the tests is answered by "always run the tests"). "The same thing" is the
 * language the clause names, when it names one — the only word a pt-BR
 * complaint and an English rule share — or else most of the clause's content
 * words, for a rule written in the complaint's own words. A rule saying
 * something else ("only with the app closed" for "with the app open") shares
 * too little to be read as a restatement. A false refusal costs more than a
 * missed complaint (the agent is told to invert a right rule), so the frame
 * errs toward "not a complaint".
 */

const { foldText } = require('./project-scope');
const { signature } = require('./equivalence');

// The frame of a complaint about what the agent keeps doing (folded text); the
// group after it runs to the end of the quote. What follows the frame is the
// complained action in its continuous or habitual form ("você continua
// respondendo", "you keep replying", "you're still using", "you still forget")
// or the state the agent is still in, said with a preposition ("você continua
// em inglês", "continua sem rodar os testes", "you're still in English", "you
// keep on with English answers"). The same words before a duty or a permission
// ("you still need to", "you are still supposed to", "você continua
// responsável por", "continua sendo o responsável", "continua tendo que",
// "continua com acesso", "you're still in charge of", "you keep the changelog
// updated") are an instruction, and refusing the rule it became would invert a
// right one. Without a subject, a pt-BR "continua usando npm" is as often the
// imperative ("keep using npm") as a complaint: only "ainda" or a sentence
// opening with "de novo" reads as one, and only before the action itself
// ("Novamente em português" asks for Portuguese).
const CLITIC = String.raw`(?:(?:me|te|se|nos|lhe|le)\s+)?`;
// Words that end like a gerund and are none: "you keep everything updated", "segue segundo o plano".
const NOT_GERUND = String.raw`(?!\S*(?:thing|string|during|segundo|mundo|fundo|quando|cuando|comando)\b)`;
// A gerund that states a duty or a permission, not something the agent did.
const DUTY_GERUND = String.raw`(?!(?:sendo\s+(?:[oa]\s+)?(?:responsavel|encarregad[oa]|don[oa])|tendo\s+(?:que|de)|podendo|precisando|devendo|needing|having\s+to|being\s+(?:responsible|allowed|supposed|expected|required|able|free))\b)`;
// A Spanish gerund carries its pronoun: "sigues respondiéndome".
const GERUND = String.raw`(?=${CLITIC}${NOT_GERUND}${DUTY_GERUND}\S+(?:ndo(?:me|te|se|nos|le|les|lo|los|la|las)?|ing)\b)`;
const INFINITIVE = String.raw`(?=${CLITIC}\S+(?:ar|er|ir|re)\b)`;
// The state the agent is still in; never a duty, an access or a permission it still holds.
const PT_STATE = String.raw`(?=(?:em|no|na|nos|nas|sem|com)\s+(?!(?:[oa]s?\s+|uma?\s+)?(?:permiss|acesso|autoriz|responsab|liberdade|direito|obrigac|dever|tarefa|missao|controle|comando|cargo)))`;
const EN_STATE = String.raw`(?=(?:in|on|with|without)\s+(?!(?:the\s+|an?\s+|my\s+|your\s+|full\s+)?(?:charge|control|command|duty|call|hook|loop|access|permission|approval|authorization|ownership)))`;
const ES_STATE = String.raw`(?=(?:en|sin|con)\s+(?!(?:el\s+|la\s+|una?\s+)?(?:permiso|acceso|autoriz|responsab|control|cargo|derecho)))`;
const OBLIGATION = String.raw`(?:need|needs|have|has|had|must|should|ought|can|could|may|might|will|would|shall|get|got|want|wants|own|owns|owe|owes|are|is|am|be|keep|remain|remains|depend|depends)`;
const PT_SUBJECT = String.raw`\b(?:voce|vc|tu)\s+(?:ainda\s+)?`;
const FRAMES = [
  String.raw`${PT_SUBJECT}(?:continua|continuas|segue|segues|vive|vives|fica|ficas)\s+(?:${GERUND}|${PT_STATE})`,
  String.raw`${PT_SUBJECT}(?:continuas? a|insiste em|insistes em|voltou a|volta a|teima em)\s+${INFINITIVE}`,
  // "insistir" is never a duty: "você insiste no inglês".
  String.raw`${PT_SUBJECT}(?:insiste|insistes|teima|teimas)\s+(?=(?:no|na|nos|nas)\s)`,
  String.raw`\bainda\s+(?:continua|segue)\s+${GERUND}`,
  String.raw`(?:^|[.!?]\s+)(?:e\s+)?(?:de novo|outra vez|novamente)\s+${GERUND}`,
  String.raw`\byou\s+(?:still\s+)?keep(?:\s+on)?\s+${GERUND}`,
  String.raw`\byou\s+(?:still\s+)?keep\s+on\s+(?=with\s)`,
  String.raw`\byou(?:'re|\s+are)\s+still\s+(?:${GERUND}|${EN_STATE})`,
  String.raw`\byou\s+still\s+(?!${OBLIGATION}\b)(?=[a-z])`,
  String.raw`\b(?:sigues|continuas)\s+(?:${GERUND}|${ES_STATE})`,
  String.raw`\b(?:insistes en|vuelves a)\s+${INFINITIVE}`,
  String.raw`\b(?:tu continues a|vous continuez a)\s+${INFINITIVE}`
];
const COMPLAINT_FRAME = new RegExp(String.raw`(?:${FRAMES.join('|')})(.+)`);
// Said before the frame, these make it an instruction: "from now on you keep
// running the linter", "por favor, você continua usando pnpm".
const INSTRUCTION_CUE = /\b(?:from now on|going forward|daqui (?:pra|para) frente|a partir de agora|de agora em diante|de ahora en adelante|a partir de ahora|please|por favor|make sure|garanta que|certifique-se)\b/;
// Where the complained behavior ends: a stop, or the turn to what is wanted.
// The French "mais" only before a French pronoun: in pt-BR it is "more".
const CLAUSE_END = /[.;:!?,\n]|\s(?:mas|but|pero|porem|porque|because|quando|when|cuando)\s|\smais\s+(?=(?:je|j'|moi|nous|il|on|c'est|ce)\b)/;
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
  const folded = foldText(quote);
  const match = COMPLAINT_FRAME.exec(folded);
  if (!match || INSTRUCTION_CUE.test(folded.slice(0, match.index))) return null;
  // In the quote the contrast introduces the desired alternative. In a
  // proposed rule the same words usually introduce what must be avoided.
  return match[1].split(CLAUSE_END)[0].split(CONTRAST)[0].trim() || null;
}

// "X, not Y" names what it replaces like "X instead of Y".
const RULE_CONTRAST = new RegExp(String.raw`${CONTRAST.source}|,\s*(?:not|nao|no|never|nunca)\s`);

/**
 * What a rule asks for: the part before its contrast ("Reply in English
 * instead of Portuguese" asks for English, whatever it replaces), or, when the
 * rule opens with the contrast ("Em vez de inglês, responder em português"),
 * the part after that clause; the whole rule when it has none. Folded.
 */
function askedFor(rule) {
  const folded = foldText(rule);
  const match = RULE_CONTRAST.exec(folded);
  if (!match) return folded;
  const before = folded.slice(0, match.index);
  if (/[a-z]/.test(before)) return before;
  const rest = folded.slice(match.index + match[0].length);
  const comma = rest.search(/[,;]/);
  return comma === -1 ? '' : rest.slice(comma + 1);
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

/** True when `asked` holds most of the clause's content words. */
function sharesMostWords(clause, asked) {
  // The verb of omission is polarity, already counted; the words are what was omitted.
  const words = signature(foldText(clause).replace(OMISSION, ' ')).words;
  if (words.size < MIN_CLAUSE_WORDS) return false;
  const askedWords = signature(asked).words;
  let shared = 0;
  for (const word of words) if (askedWords.has(word)) shared += 1;
  return shared / words.size >= RESTATED_SHARE;
}

/**
 * True when `rule` asks for what `clause` complains about, the same way round.
 * A contrast passes only mirrored: "Reply in Portuguese instead of English"
 * asks for what the complaint wanted; "Reply in English instead of
 * Portuguese" asks for what it complained about.
 */
function restatesClause(clause, rule) {
  const asked = askedFor(rule);
  if (polarity(clause) % 2 !== polarity(asked) % 2) return false;
  const named = languagesOf(clause);
  if (named.size > 0) return sameLanguages(named, languagesOf(asked));
  return sharesMostWords(clause, asked);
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
