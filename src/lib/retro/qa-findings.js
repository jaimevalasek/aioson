'use strict';

/**
 * The defects of a QA report, in the shapes reports really use.
 *
 * The miner read a table row or a heading whose id was `C-01`. Of 183 reports
 * of real projects it read 14: the others write `- **QA-F1 (High) — fixed.**`,
 * `### QA-F4 — Médio — AC-x-11`, `| QA-NVW-01 | Alta | …`, or the numbered table
 * of the correction packet. An id alone proves nothing (a criterion, a control
 * and a decision have one too), so every new shape also needs a severity.
 */

const { severityOf, severityInTitle, acIds } = require('../correction-packet');
const { normalizeLabel } = require('../feature-completeness-format');

const ID_AT_START = /^[\s*`[(]*((?:[A-Z][A-Za-z0-9]*-){0,2}[A-Za-z]{0,12}-?\d{1,3})(?!\w|\.\d)/;
const NOT_A_FINDING = /^(?:AC|CAP|RG|EC|PROM|RULE|REQ|BR|DEC|OBS|SEC|SRC|US|FR|NFR|DD|PD|UTF|SHA|HTTP|WCAG|RFC)(?=[-\d])/i;
// The shape the miner always read, with or without a severity.
const PLAIN_ID = /^[A-Z]{1,2}-\d{1,2}$/;
const SEVERITY_FIELD = /^\s*(?:[-*+]\s+)?\**(?:severity|severidade|severidad|gravidade|gravedad)\**\s*:\**\s*(.+)$/i;
const INFO = /^(info|informational|informativ[oa])$/;
const TITLE_REACH = 80;
const FIELD_REACH = 12;

function idAt(text) {
  const [, id] = ID_AT_START.exec(text) || [];
  return id && /^[A-Z]/.test(id) && !NOT_A_FINDING.test(id) ? id : null;
}

function levelOf(text) {
  return severityOf(text) || (INFO.test(normalizeLabel(text)) ? 'info' : null);
}

function levelInTitle(text) {
  return severityOf(severityInTitle(text));
}

function withoutId(text, id) {
  return text.slice(text.indexOf(id) + id.length).replace(/^[\]\s*—–:·-]+/, '');
}

// `| QA-F1 | High | … |`, and `| 1 | AC-x-01 | new | Medium | … |` of a packet.
function fromRow(line) {
  const cells = line.split(/(?<!\\)\|/).slice(1).map((cell) => cell.trim());
  const severity = cells.slice(1).map(levelOf).find(Boolean);
  if (!severity) return null;
  const id = idAt(cells[0]);
  if (id) return { id, severity, title: cells[2] || cells[1] || id };
  const acs = acIds(cells.slice(1).find((cell) => /\bAC-/i.test(cell)));
  return /^#?\d{1,2}$/.test(cells[0]) && acs.length ? { id: `${acs.join('+')}#${cells[0].replace('#', '')}`, severity, title: acs.join(', ') } : null;
}

function severityBelow(lines, index) {
  const rest = lines.slice(index + 1, index + 1 + FIELD_REACH);
  const end = rest.findIndex((line) => /^#{1,6}\s/.test(line));
  const [, value] = (end === -1 ? rest : rest.slice(0, end)).map((line) => SEVERITY_FIELD.exec(line)).find(Boolean) || [];
  return value ? levelInTitle(value) : null;
}

// `### QA-F4 — Médio — …`, `#### [H-04] …` with a severity in its fields.
function fromHeading(text, lines, index) {
  const id = idAt(text);
  if (!id) return null;
  const severity = levelInTitle(text) || severityBelow(lines, index) || (PLAIN_ID.test(id) ? 'unknown' : null);
  return severity && { id, severity, title: withoutId(text, id).replace(/\(.*$/, '').trim() || id };
}

// `- **QA-F1 (High) — fixed.** …`
function fromBullet(text) {
  const id = idAt(text);
  const severity = id && levelInTitle(text.slice(0, TITLE_REACH));
  return severity ? { id, severity, title: withoutId(text, id).replace(/\*\*/g, '') } : null;
}

function findingAt(lines, index) {
  const line = lines[index].trim();
  if (line.startsWith('|')) return fromRow(line);
  const [, heading] = /^#{2,5}\s+(.*)$/.exec(lines[index]) || [];
  if (heading) return fromHeading(heading, lines, index);
  const [, bullet] = /^[-*+]\s+(\*\*.*)$/.exec(line) || [];
  return bullet ? fromBullet(bullet) : null;
}

/** → [{ id, severity, title }], each id once: the first place that names it wins. */
function findingsOfReport(body) {
  const found = new Map();
  const lines = body.split(/\r?\n/);
  lines.forEach((_, index) => {
    const finding = findingAt(lines, index);
    if (finding && !found.has(finding.id)) found.set(finding.id, finding);
  });
  return [...found.values()];
}

/**
 * The same, from the rounds the engine recorded: complete where the report,
 * rewritten at each round, only keeps the last word. A finding still open from
 * the round before is the same finding. The id counts the rounds on record: a
 * feature delivered twice has two rounds number 1.
 */
function findingsOfRounds(rounds) {
  const passedAfter = (index) => rounds.slice(index + 1).some((entry) => /^(pass|accepted_with_followups)$/.test(entry.verdict));
  return rounds.flatMap(({ at, findings }, index) => findings
    .map((finding, position) => ({ ...finding, position }))
    .filter(({ origin }) => index === 0 || origin !== 'open')
    .map(({ acs = [], severity, missing, position }) => ({
      id: `QA-R${index + 1}-${position + 1}`,
      severity: severity || 'unknown',
      title: [acs.join(', '), missing && missing !== 'none' ? `missing ${missing}` : ''].filter(Boolean).join(' — '),
      date: at,
      status: passedAfter(index) ? 'fixed' : 'open'
    })));
}

module.exports = { findingsOfReport, findingsOfRounds, levelOf };
