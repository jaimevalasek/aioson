'use strict';

/**
 * The read guard's refusal (src/lib/read-guard.js): what the agent reads
 * instead of the file — its size, the commands that read a part of it and
 * the outline with line ranges, so the next read names the lines at once.
 */

const { RANGE_LIMIT, splitLines, outlineOf, formatOutline, quotePath, longLinesOf } = require('./read-tools');

// How each harness reads a line range with its own file tool (Codex has none: the command is it).
const RANGED_READ = {
  claude: '- Read with offset/limit on the lines below (that is also how you read the part you are about to edit), or',
  opencode: '- read with offset/limit on the lines below (that is also how you read the part you are about to edit), or',
  antigravity: '- view_file with StartLine/EndLine on the lines below (that is also how you read the part you are about to edit), or',
  codex: '- aioson read:section <file> --lines=A-B on the lines below (it prints them numbered), or'
};

// The arguments each sentence takes, in order: `{file}` in a sentence is its first argument, and so on.
const SENTENCE_ARGS = {
  lead: ['file', 'chars', 'asked', 'limit'],
  leadLong: ['file', 'chars', 'asked'],
  whole: ['n'],
  range: ['n'],
  first: ['n'],
  long: ['line', 'n'],
  huge: ['file', 'bytes', 'limit']
};

/** One language's sentences as functions of their arguments; `number` and `outline` stay as written. */
function localeWords({ number, outline, ...sentences }) {
  const words = { number, outline };
  for (const [key, template] of Object.entries(sentences)) {
    const names = SENTENCE_ARGS[key];
    words[key] = (...args) => template.replace(/\{(\w+)\}/g, (_, name) => String(args[names.indexOf(name)]));
  }
  return words;
}

// The sentences a person reads first (Claude Code shows the reason as a
// "hook error"): the project's language when it names one, English otherwise.
// Commands and the outline stay as they run.
const REFUSAL_WORDS = {
  en: localeWords({
    number: 'en-US',
    lead: 'AIOSON read guard: {file} is a large file ({chars} chars) — {asked}, and one read here returns at most {limit}. This is a size rule, not an error or a permission one: everything in the file is yours to read, a part at a time. Read only the part you need:',
    leadLong: 'AIOSON read guard: {file} is a large file ({chars} chars) — {asked}. This is a size rule, not an error: a native ranged read cannot return that line, the command below prints it a piece at a time:',
    whole: 'the whole file is {n} chars',
    range: 'the range you asked returns {n} chars',
    first: 'a read with no range returns its first 2,000 lines, {n} chars',
    long: 'the range you asked holds line {line} ({n} chars), longer than one read',
    huge: 'AIOSON read guard: {file} is {bytes} bytes — too large to map here, and one read returns at most {limit} chars. This is a size rule, not an error: read it a range at a time:',
    outline: 'Outline (lines · size · part):'
  }),
  'pt-BR': localeWords({
    number: 'pt-BR',
    lead: 'AIOSON read guard: {file} é um arquivo grande ({chars} caracteres) — {asked}, e uma leitura aqui devolve no máximo {limit}. É uma regra de tamanho, não é um erro nem uma permissão: tudo no arquivo pode ser lido, uma parte por vez. Leia só a parte de que precisa:',
    leadLong: 'AIOSON read guard: {file} é um arquivo grande ({chars} caracteres) — {asked}. É uma regra de tamanho, não é um erro: uma leitura nativa por faixa não devolve essa linha, o comando abaixo a imprime em pedaços:',
    whole: 'o arquivo inteiro tem {n} caracteres',
    range: 'a faixa pedida devolve {n} caracteres',
    first: 'uma leitura sem faixa devolve as primeiras 2.000 linhas, {n} caracteres',
    long: 'a faixa pedida contém a linha {line} ({n} caracteres), maior que uma leitura',
    huge: 'AIOSON read guard: {file} tem {bytes} bytes — grande demais para mapear aqui, e uma leitura devolve no máximo {limit} caracteres. É uma regra de tamanho, não é um erro: leia uma faixa por vez:',
    outline: 'Mapa (linhas · tamanho · parte):'
  }),
  es: localeWords({
    number: 'es-ES',
    lead: 'AIOSON read guard: {file} es un archivo grande ({chars} caracteres) — {asked}, y una lectura aquí devuelve como máximo {limit}. Es una regla de tamaño, no un error ni un permiso: todo el archivo se puede leer, una parte a la vez. Lee solo la parte que necesitas:',
    leadLong: 'AIOSON read guard: {file} es un archivo grande ({chars} caracteres) — {asked}. Es una regla de tamaño, no un error: una lectura nativa por rango no devuelve esa línea, el comando de abajo la imprime por partes:',
    whole: 'el archivo entero tiene {n} caracteres',
    range: 'el rango pedido devuelve {n} caracteres',
    first: 'una lectura sin rango devuelve las primeras 2.000 líneas, {n} caracteres',
    long: 'el rango pedido contiene la línea {line} ({n} caracteres), más larga que una lectura',
    huge: 'AIOSON read guard: {file} tiene {bytes} bytes — demasiado grande para mapearlo aquí, y una lectura devuelve como máximo {limit} caracteres. Es una regla de tamaño, no un error: léelo un rango a la vez:',
    outline: 'Mapa (líneas · tamaño · parte):'
  }),
  fr: localeWords({
    number: 'fr-FR',
    lead: 'AIOSON read guard : {file} est un gros fichier ({chars} caractères) — {asked}, et une lecture ici renvoie au plus {limit}. C’est une règle de taille, pas une erreur ni une permission : tout le fichier se lit, une partie à la fois. Lisez seulement la partie utile :',
    leadLong: 'AIOSON read guard : {file} est un gros fichier ({chars} caractères) — {asked}. C’est une règle de taille, pas une erreur : une lecture native par plage ne renvoie pas cette ligne, la commande ci-dessous l’imprime par morceaux :',
    whole: 'le fichier entier fait {n} caractères',
    range: 'la plage demandée renvoie {n} caractères',
    first: 'une lecture sans plage renvoie les 2 000 premières lignes, {n} caractères',
    long: 'la plage demandée contient la ligne {line} ({n} caractères), plus longue qu’une lecture',
    huge: 'AIOSON read guard : {file} fait {bytes} octets — trop gros pour être cartographié ici, et une lecture renvoie au plus {limit} caractères. C’est une règle de taille, pas une erreur : lisez-le une plage à la fois :',
    outline: 'Carte (lignes · taille · partie) :'
  })
};

/** `pt-BR`, `es`, `fr` or `en` for a language tag. */
function refusalLocale(tag) {
  const value = String(tag || '').trim().toLowerCase();
  if (value.startsWith('pt')) return 'pt-BR';
  if (value.startsWith('es')) return 'es';
  if (value.startsWith('fr')) return 'fr';
  return 'en';
}

function lineList(numbers, limit = 5) {
  const shown = numbers.slice(0, limit).join(', ');
  return numbers.length > limit ? `${shown} (+${numbers.length - limit})` : shown;
}

/**
 * What the agent reads instead of the file: its size, the outline with line
 * ranges (so the next read can name them at once) and the commands. `file`
 * is the path as the agent can run it (relative to its directory, or
 * absolute); `range` is the request's line span when it named one.
 */
function refusalText({ file, rel, text, kind, returned = null, host = 'claude', range = null, locale = 'en', firstLines = false }) {
  const shown = file || rel;
  const words = REFUSAL_WORDS[refusalLocale(locale)] || REFUSAL_WORDS.en;
  const number = (n) => Number(n).toLocaleString(words.number);
  const quoted = quotePath(shown);
  const lines = splitLines(text);
  const entries = outlineOf(text, kind);
  const long = longLinesOf(lines);
  const longInRange = range ? long.filter((n) => n >= range[0] && n <= range[1]) : [];
  const sectionLine = `- aioson read:section ${quoted} --heading="<heading>" | --id=<AC-…|CAP-…|OBS-…> | --lines=A-B`;
  const findLine = `- aioson read:find ${quoted} --query="<what you need>"`;
  const tail = [words.outline, ...formatOutline(entries, kind, { limit: 25, file: shown })];
  if (longInRange.length > 0) {
    const first = longInRange[0];
    return [
      words.leadLong(shown, number(text.length), words.long(first, number(lines[first - 1].length))),
      `- aioson read:section ${quoted} --lines=${range[0]}-${range[1]} — prints that range with data: URIs shortened and a long line cut by column; its last line says where the rest continues (--from-col), or`,
      (RANGED_READ[host] || RANGED_READ.claude).replace('<file>', quoted).replace(/ on the lines below/, ' on lines that skip it'),
      findLine,
      ...tail
    ].join('\n');
  }
  let asked = words.whole(number(text.length));
  if (returned != null && returned < text.length) asked = firstLines ? words.first(number(returned)) : words.range(number(returned));
  const out = [
    words.lead(shown, number(text.length), asked, number(RANGE_LIMIT)),
    (RANGED_READ[host] || RANGED_READ.claude).replace('<file>', quoted),
    sectionLine,
    findLine
  ];
  if (long.length > 0) {
    out.push(`- lines longer than one read (an embedded data: URI or minified code; a native ranged read cannot return them): ${lineList(long)} — aioson read:section ${quoted} --lines=${long[0]} shortens data: URIs and cuts a long line by column, its last line says where the rest continues`);
  }
  return [...out, ...tail].join('\n');
}

/** The refusal for a file too large to map here: the commands that read a range of it. */
function largeRefusalText({ file, bytes, host = 'claude', locale = 'en' }) {
  const words = REFUSAL_WORDS[refusalLocale(locale)] || REFUSAL_WORDS.en;
  const quoted = quotePath(file);
  const native = {
    claude: '- Read with offset/limit (e.g. offset=1 limit=10), or',
    opencode: '- read with offset/limit (e.g. offset=1 limit=10), or',
    antigravity: '- view_file with StartLine/EndLine (e.g. 1 and 10), or',
    codex: null
  }[host];
  return [
    words.huge(file, Number(bytes).toLocaleString(words.number), Number(RANGE_LIMIT).toLocaleString(words.number)),
    ...(native ? [native] : []),
    `- aioson read:section ${quoted} --lines=1-10 (any range; a long line is cut by column and its last line says where the rest continues)`
  ].join('\n');
}

module.exports = { refusalText, largeRefusalText };
