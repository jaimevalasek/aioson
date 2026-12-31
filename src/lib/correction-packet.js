'use strict';

// The findings of a QA correction packet, as reports really write them.
//
// The round record and the correction lanes read one table under one heading.
// Of the reports of real projects, most wrote a heading per finding with a
// list under it (`### QA-F4 — Médio — AC-x-11`, `- **Caminhos:** …`), so both
// went blind without a word. Both shapes are read here; `readable` says when a
// packet has text and no finding could be read from it.
//
// `missing` is QA's answer to "what information would have prevented this?": the
// place that should have said it and a short name (`rule:double-submit`), so the
// same gap in another feature is the same key (missing-information.js).
const { parseFirstMarkdownTable, normalizeLabel, cleanCell } = require('./feature-completeness-format');

const PACKET_HEADINGS = ['correction-packet', 'pacote-de-correcao', 'paquete-de-correccion'];
const COLUMNS = {
  ac: ['ac', 'acs', 'ac-id', 'ac-rule', 'ac-regra', 'criterion', 'criterio'],
  origin: ['origin', 'origem', 'origen'],
  severity: ['severity', 'severidade', 'severidad', 'gravidade', 'gravedad'],
  paths: ['suspected-paths', 'suspected-files', 'responsible-paths', 'paths', 'files', 'caminhos-suspeitos', 'arquivos-suspeitos', 'caminhos-responsaveis',
    'caminhos', 'arquivos', 'rutas-sospechosas', 'archivos-sospechosos', 'rutas', 'archivos'],
  missing: ['missing', 'missing-information', 'faltou', 'informacao-que-faltou', 'falto', 'informacion-que-falto']
};
// A regression first: "new regression", "new (caused by the last correction)".
const ORIGINS = [
  ['regression', /regress|correction|correcao|correccion/],
  ['open', /^(open|still-open|aberto|aberta|abierto|abierta|continua-|persist)/],
  ['new', /^(new|novo|nova|nuevo|nueva|pre-existing|preexist|pre-existente|ja-existia|ya-existia)/]
];
const SEVERITIES = [
  ['critical', /^(critical|critica|critico)$/],
  ['high', /^(high|alta|alto|blocker|bloqueante)$/],
  ['medium', /^(medium|media|medio|moderate|moderada|moderado)$/],
  ['low', /^(low|baixa|baixo|baja|bajo|minor|menor)$/]
];
const MINOR = new Set(['medium', 'low']);
const MISSING_IN = [['briefing', /^briefing$/], ['prd', /^prd$/], ['plan', /^plano?$/], ['rule', /^(rule|regra|regla)$/]];
const NOTHING_MISSING = /^(none|nothing|nenhum|nenhuma|nada|ninguna|ninguno)(-|$)/;
const MISSING_NAME_MAX = 60;
const SETTLED = /(?<!nao-)(?<!no-)(?<!not-)\b(resolvid[oa]|corrigid[oa]|fechad[oa]|resolved|fixed|closed|resuelt[oa]|corregid[oa])\b/;
const LINE_NUMBER = /(?::\d[\d:-]*|#L\d[\dL-]*)([)\]}"'>.]*)$/;

function acIds(text) {
  return [...new Set(String(text || '').toUpperCase().match(/\bAC-[\w-]+/g) || [])];
}

// `src/a.ts:12-20, \`src/b.ts\` (`handler`)` → the names, without the lines.
// What is no file of the project is left to whoever knows the tree.
function pathsOf(cell) {
  return [...new Set(String(cell || '').replace(/`/g, ' ').split(/[\s,;]+/)
    .map(item => item.replace(/\\/g, '/').replace(/^\.\//, '').replace(LINE_NUMBER, '$1'))
    .filter(item => /[./]/.test(item) && /[\p{L}\p{N}]/u.test(item) && !/^https?:/.test(item)))];
}

function originOf(cell) {
  const label = normalizeLabel(cell);
  return (ORIGINS.find(([, pattern]) => pattern.test(label)) || [null])[0];
}

/** critical, high, medium or low, in any of the three languages; null for another word. */
function severityOf(text) {
  const label = normalizeLabel(text);
  return (SEVERITIES.find(([, pattern]) => pattern.test(label)) || [null])[0];
}

/** `plano: conta de teste` → `plan:conta-de-teste`; `none` when the information was there; null when unstated. */
function missingOf(cell) {
  if (NOTHING_MISSING.test(normalizeLabel(cell))) return 'none';
  const [, place, name] = String(cell || '').match(/^([^:]+):(.+)$/s) || [];
  const [source] = MISSING_IN.find(([, pattern]) => pattern.test(normalizeLabel(place))) || [];
  const key = normalizeLabel(name).slice(0, MISSING_NAME_MAX).replace(/-+$/, '');
  return source && key ? `${source}:${key}` : null;
}

function headingOf(line) {
  const match = line.match(/^(#{1,6})\s+(\S.*)$/);
  return match && { level: match[1].length, label: normalizeLabel(match[2]).replace(/^\d+-(?:\d+-)*/, ''), text: match[2].trim() };
}

// The first heading that names the packet, with the smaller headings under it:
// earlier rounds stay below, under a heading of the same size.
function packetLines(report) {
  const lines = String(report || '').split(/\r?\n/);
  const start = lines.findIndex(line => {
    const heading = headingOf(line);
    return heading && heading.level > 1 && PACKET_HEADINGS.some(name => heading.label.startsWith(name));
  });
  if (start === -1) return [];
  const { level } = headingOf(lines[start]);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(line => (headingOf(line)?.level || 9) <= level);
  return end === -1 ? rest : rest.slice(0, end);
}

function finding({ index, cells, text, ac, origin, severity, paths, missing }) {
  const level = severityOf(severity);
  return {
    index, cells, text, acs: acIds(ac), origin: origin === undefined ? null : originOf(origin),
    severity: level, minor: MINOR.has(level), missing: missingOf(missing), paths: pathsOf(paths)
  };
}

function fromTable(lines) {
  const table = parseFirstMarkdownTable(lines.join('\n'));
  if (!table) return null;
  const headers = table.headers.map(normalizeLabel);
  const at = Object.fromEntries(Object.entries(COLUMNS).map(([key, names]) => [key, headers.findIndex(header => names.includes(header))]));
  // A table of something else under the heading (what was resolved, a summary).
  if (at.paths === -1 && at.severity === -1 && at.origin === -1 && at.ac === -1) return null;
  if (table.malformed.length) return [];
  const cell = (row, key) => (at[key] === -1 ? undefined : row[at[key]]);
  return table.rows.map((row, index) => finding({
    index: index + 1, cells: Object.fromEntries(table.headers.map((header, column) => [header, row[column]])),
    ac: cell(row, 'ac') ?? row.join(' '), origin: cell(row, 'origin'), severity: cell(row, 'severity'), paths: cell(row, 'paths'), missing: cell(row, 'missing')
  }));
}

// `- **Label:** value`, `- Label: value`, `**Label:** value`, with the lines
// that continue it.
function labelledFields(lines) {
  const fields = {};
  let open = null;
  for (const line of lines) {
    const match = line.match(/^\s{0,3}(?:[-*+]\s+)?(?:\*\*)?([^:*`|]{2,40}?)(?:\*\*)?\s*:(?:\*\*)?\s*(.*)$/);
    if (match) {
      open = normalizeLabel(match[1]);
      fields[open] = fields[open] ? `${fields[open]} ${match[2]}` : match[2];
    } else if (open && line.trim() && !/^\s{0,3}[-*+]\s/.test(line)) fields[open] += ` ${line.trim()}`;
    else open = null;
  }
  return fields;
}

function severityInTitle(title) {
  return title.split(/\s[—–·|-]\s|[:,;()]/).map(part => cleanCell(part)).find(severityOf);
}

// One heading per finding; a heading that states none of what a finding has
// (how to prepare the bench, a decision of the owner) is not one.
function fromHeadings(lines) {
  const starts = lines.map((line, index) => ({ index, heading: headingOf(line) })).filter(item => item.heading);
  const found = [];
  starts.forEach(({ index, heading }, position) => {
    const body = lines.slice(index + 1, starts[position + 1]?.index ?? lines.length);
    const fields = labelledFields(body);
    const field = key => COLUMNS[key].map(name => fields[name]).find(value => value !== undefined);
    const status = normalizeLabel(fields.status ?? fields.situacao ?? '');
    if (SETTLED.test(heading.label) || SETTLED.test(status)) return;
    const paths = field('paths');
    const severity = field('severity') ?? severityInTitle(heading.text);
    if (paths === undefined && severity === undefined) return;
    found.push(finding({
      index: found.length + 1, cells: null, text: [heading.text, '', ...body].join('\n').trim(),
      ac: `${heading.text} ${field('ac') || ''}`, origin: field('origin'), severity, paths, missing: field('missing')
    }));
  });
  return found;
}

/**
 * Every finding of the packet, in the order QA wrote them: `cells` by heading
 * for a table, `text` for a heading of its own; the criteria, the origin
 * (null when unstated), the severity and whether it is `minor`, the
 * information that was `missing`, and the names it suspects. Unstated or
 * unknown severity is null and never minor.
 */
function packetRows(report) {
  const lines = packetLines(report);
  return fromTable(lines) ?? fromHeadings(lines);
}

module.exports = { packetRows, acIds, severityOf, severityInTitle };
