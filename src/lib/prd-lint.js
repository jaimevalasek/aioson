'use strict';

/**
 * Static PRD linter — the deterministic half of Sheldon's approval contract.
 *
 * Every bullet of the contract that is mechanically checkable is checked here
 * so approval never rests on the model having remembered to check it: PROM
 * coverage against the briefing, the CAP→Current System Fit→Acceptance
 * Criteria chain, evidence cells that assert instead of prove, and prototype
 * binding coherence. Same trade as the visual telemetry: pure RegExp over the
 * text, issues are provable defects, warnings are measurements a reviewer
 * judges in context. What needs product judgment (is this capability the
 * right one?) deliberately stays with Sheldon.
 */

const { parseFrontmatter, sectionBody } = require('./markdown-sections');

// A PRD's frontmatter values lose one pair of surrounding quotes: `feature: "x"` is x.
function readPrdFrontmatter(text) {
  return parseFrontmatter(text, { unquote: true });
}
const fs = require('node:fs');
const path = require('node:path');

const PLACEHOLDER = /\bTODO\b|\bFIXME\b|\bTBD\b|Lorem ipsum/;

// An evidence cell that IS one of these words asserts completion instead of
// naming a verification mechanism. The kernel bans them explicitly.
const FORBIDDEN_EVIDENCE = new Set([
  'works', 'working', 'done', 'integrated', 'ok', 'ready', 'complete', 'completed',
  'funciona', 'funcionando', 'pronto', 'pronta', 'integrado', 'integrada', 'feito', 'feita', 'completo', 'completa'
]);

// A believable evidence cell names some verification mechanism. Bilingual on
// purpose: PRDs are written in the project's conversation language.
const VERIFICATION_MECHANISM = /test|teste|smoke|fixture|snapshot|hash|inspe[cç]|matriz|matrix|execu[cç]|suite|lint|telemetr|screenshot|verifica|manual|compara|diff|log|npm |\bci\b|gate|review/i;

// Repository-path-looking tokens inside a Current System Fit evidence cell.
const PATH_TOKEN = /[\w@.-]+(?:\/[\w@.-]+)+\.[a-z]{1,6}\b/g;

// Rule language in prose — the signal that rules exist and were not tabled.
// Bilingual: PRDs are written in the project's conversation language.
//
// The boundaries are Latin-aware, not `\b`. JS treats an accented vowel as a
// NON-word character, so `deve(?:r[aá])?\b` could never match `deverá`: the
// trailing boundary fails after `á`, and backtracking to `deve` fails on the
// following `r`. That silently blinded the detector to `deverá` / `deverão` —
// the standard normative form of a Brazilian requirements document, and so
// exactly the prose this check exists to notice.
const RULE_LANGUAGE =/(?<![\wÀ-ɏ])(?:must(?:\s+not)?|never|always|only\s+if|cannot|may\s+not|shall(?:\s+not)?|nunca|sempre|somente\s+se|apenas\s+se|n[aã]o\s+podem?|dever[aáã]o?|deveriam?|devem|deve|obrigat[oó]ri[ao]s?)(?![\wÀ-ɏ])/gi;
const RULE_LANGUAGE_FLOOR = 3;
// Conditional clauses in prose — the branches nobody enumerated.
// `se` (pt) is a conditional only where it OPENS a clause: line start, a list
// bullet, or after sentence/comma punctuation. Everywhere else it is the
// reflexive pronoun — "o usuário se cadastra", "trata-se de" — which is not a
// branch, and counting it made a long pt-BR PRD trip the floor on grammar.
const CONDITIONAL_LANGUAGE = /(?<![\wÀ-ɏ])(?:if|when|whenever|unless|otherwise|else|in\s+case|quando|caso|sen[aã]o|a\s+menos\s+que|exceto)(?![\wÀ-ɏ])|(?:^|[.;:!?,)\]]|\n)\s*(?:[-*>]\s*)?se\s/gim;
const CONDITIONAL_LANGUAGE_FLOOR = 6;

// A qualifier that names a judgment instead of an observation: "loads fast",
// "validates correctly", "interface intuitiva". A criterion carrying one and
// no number cannot fail a test, so QA grades it by taste. Trilingual and
// Latin-aware like RULE_LANGUAGE (an accented vowel is not a `\w` char).
// Advisory only: "quickly (under 200 ms)" carries its number and stays silent.
// Speed ADJECTIVES (fast, slow, rápida, lenta) are left out on purpose: on
// real PRDs they mostly name the test's condition ("a slow query", "a quick
// switch from A to B"), not a verdict on the outcome — measured on 14k rows.
const VAGUE_QUALIFIER = /(?<![\wÀ-ɏ])(?:quickly|easy|easily|intuitive(?:ly)?|user[- ]friendly|seamless(?:ly)?|smooth(?:ly)?|properly|correctly|appropriate(?:ly)?|adequate(?:ly)?|efficient(?:ly)?|robust|reasonabl[ey]|acceptabl[ey]|as\s+needed|if\s+necessary|rapidamente|f[aá]cil|facilmente|intuitiv[oa]s?|amig[aá]vel|flu[ií]d[oa]s?|corretamente|correctamente|adequad[oa]s?|adequadamente|adecuad[oa]s?|apropriad[oa]s?|eficientes?|eficientemente|robust[oa]s?|razo[aá]vel|razonable|aceit[aá]vel|aceptable|quando\s+necess[aá]rio|se\s+necess[aá]rio|cuando\s+sea\s+necesario|etc)(?![\wÀ-ɏ])/i;

const MATERIAL_STATES = [
  { state: 'loading', re: /\bloading\b|\bcarregando\b|\bcarregamento\b|skeleton|spinner/i },
  { state: 'empty', re: /\bempty\b|\bvazio\b|\bvazia\b|no.results|nenhum|sem.resultados/i },
  { state: 'error', re: /\berror\b|\berro\b|\bfalha\b|\bfailure\b/i },
  { state: 'permission-denied', re: /permission|permiss[aã]o|sem.acesso|acesso.negado|denied|forbidden|unauthorized/i }
];

/** Data rows of the first markdown table in a section body (header and separator dropped). */
function tableRows(body) {
  const rows = [];
  let seenHeader = false;
  for (const line of String(body || '').split(/\r?\n/)) {
    if (!/^\s*\|/.test(line)) {
      if (seenHeader && rows.length > 0) break;
      continue;
    }
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
    if (cells.every((cell) => /^:?-{3,}:?$/.test(cell))) continue;
    if (!seenHeader) { seenHeader = true; continue; }
    rows.push(cells);
  }
  return rows;
}

function idsIn(text, prefix) {
  return [...new Set(String(text || '').match(new RegExp(`${prefix}-[A-Za-z0-9][\\w-]*`, 'g')) || [])];
}

// Quoted text in a criterion is a UI label ("Nome amigável") or a message:
// its words are not the criterion's judgment. Double, curly and back quotes
// anywhere; a single quote only around a phrase, so an apostrophe (user's,
// don't) opens nothing.
const QUOTED_TEXT = /"[^"\n]+"|“[^”\n]+”|`[^`\n]+`|(?<![\wÀ-ɏ])'[^'\n]+'(?![\wÀ-ɏ])/g;
// The exact message shown is the observable outcome the warning itself asks
// for: a show verb followed by the quoted text. It states what a quality
// means (a password "robusta"), never how fast or how well the system acts.
const SHOWN_MESSAGE = /(?<![\wÀ-ɏ])(?:shows?|displays?|prints?|says|reads|renders?|returns?|messages?|mostra[rm]?|exibe[m]?|exibir|apresenta[rm]?|imprime[m]?|retorna[rm]?|mensagem|aviso)(?![\wÀ-ɏ])[^"“`\n]{0,30}(?:"[^"\n]+"|“[^”\n]+”|`[^`\n]+`)/i;
// Compound names where the qualifier is the term, not a verdict: a friendly URL
// is a slug, a friendly name is a label ("URL amigável", "nome amigável").
const QUALIFIER_TERMS = /(?<![\wÀ-ɏ])(?:urls?|nomes?|names?|links?|endere[cç]os?)\s+amig[aá]vel(?![\wÀ-ɏ])|(?<![\wÀ-ɏ])(?:user[- ])?friendly\s+(?:urls?|names?)(?![\wÀ-ɏ])/gi;

// A manner word (quickly, corretamente, as needed) judges how the system acts:
// no shown message, label or name makes it observable. "friendly" is not one.
function isManner(word) {
  return /(?<!friend)ly$|mente$/i.test(word) || /\s/.test(word);
}

// Words before a capitalized qualifier that make it a name ("the Easy
// difficulty", "o Plano Robusto"), as a neighbour that is capitalized too does
// ("Acceptable Use Policy").
const NAME_DETERMINER = /(?<![\wÀ-ɏ])(?:the|a|an|this|that|o|os|as|um|uma|el|la|los|las|un|una)$/i;

// A capitalized qualifier inside a sentence is a proper noun or a label
// ("Acceptable Use Policy", the Easy difficulty), not a judgment. Never a
// manner word ("saved Correctly"), never the first word of a sentence or a
// list item, and only with a name's evidence: a capitalized neighbour or an
// article before it.
function isNameInSentence(text, match) {
  if (!/^[A-ZÀ-Ý]/.test(match[0]) || isManner(match[0])) return false;
  const prior = text.slice(0, match.index).replace(/[\s\-*•·–—(["'“‘]+$/, '');
  if (prior.length === 0 || /[.!?:;]$/.test(prior)) return false;
  const next = text.slice(match.index + match[0].length);
  return /^\s+[A-ZÀ-Ý]/.test(next) || /(?<![\wÀ-ɏ])[A-ZÀ-Ý][\wÀ-ɏ]*$/.test(prior) || NAME_DETERMINER.test(prior);
}

// The qualifier is a piece of a path only when its token looks like one: a
// root, a relative or drive prefix, two separators, or a file extension.
// "easy/intuitive" is two judgments, not a path.
function isInPath(text, match) {
  const before = text.slice(0, match.index).match(/\S*$/)[0];
  const after = text.slice(match.index + match[0].length).match(/^\S*/)[0];
  const token = `${before}${match[0]}${after}`.replace(/^[("'`]+|[)"'`,.;:!?]+$/g, '');
  if (!/[/\\]/.test(token)) return false;
  return /^(?:[/\\~]|\.{1,2}[/\\]|[A-Za-z]:[/\\])/.test(token) || (token.match(/[/\\]/g) || []).length >= 2 || /\.[A-Za-z0-9]{1,6}$/.test(token);
}

// Quoted labels and messages leave the criterion; a criterion that is wholly
// in quotes is the criterion itself, not a label inside it.
function withoutQuotedText(behavior) {
  const outside = behavior.replace(QUOTED_TEXT, ' ');
  return /[\wÀ-ɏ]{2,}/.test(outside) ? outside : behavior.replace(/["“”`]/g, ' ');
}

/**
 * The qualifier in a behavior that names a judgment, or null. Not one: a
 * quoted label, a QUALIFIER_TERMS compound, a piece of a path (`/etc/hosts`),
 * a capitalized name inside the sentence, and — when the row names the
 * message shown — a quality that message states ("a senha que não for
 * robusta … mostra "Use maiúscula…""); a manner word still judges there.
 */
function vagueQualifierOf(behavior) {
  const shown = SHOWN_MESSAGE.test(behavior);
  const text = withoutQuotedText(behavior).replace(QUALIFIER_TERMS, ' ');
  for (const match of text.matchAll(new RegExp(VAGUE_QUALIFIER.source, 'gi'))) {
    if (isInPath(text, match) || isNameInSentence(text, match)) continue;
    if (shown && !isManner(match[0])) continue;
    return match[0];
  }
  return null;
}

/**
 * Warns on acceptance rows whose behavior carries a VAGUE_QUALIFIER and no
 * number (vagueQualifierOf says which ones a shown message answers); returns
 * the count and `advisories` — the warning
 * again, for analyzePrd's `advisories`: a reviewer's call, never a defect (a
 * domain term reads like a qualifier), so a gate that promotes warnings
 * (verify:artifact --strict) keeps it a warning.
 */
function warnVagueBehavior(acRows, warnings) {
  const vague = [];
  for (const row of acRows) {
    const behavior = (row[2] || '').trim();
    if (/\d/.test(behavior)) continue;
    const qualifier = vagueQualifierOf(behavior);
    if (qualifier) vague.push(`${row[0]} "${qualifier}"`);
  }
  if (vague.length === 0) return { advisories: [], count: 0 };
  const warning = `${vague.length} acceptance row(s) judge instead of observe (${vague.slice(0, 4).join(', ')}${vague.length > 4 ? ', …' : ''}) — a qualifier with no number cannot fail a test; state the observable threshold or outcome (a time, a count, the exact message shown)`;
  warnings.push(warning);
  return { advisories: [warning], count: vague.length };
}

function normalizeEvidence(cell) {
  return String(cell || '').toLowerCase().replace(/[`*_.!]/g, '').trim();
}

/**
 * Lint one PRD.
 *
 * @param {{prd: string, briefing?: string, targetDir?: string|null}} input
 * @returns {{issues: string[], warnings: string[], metrics: object}}
 */
function analyzePrd({ prd = '', briefing = '', targetDir = null } = {}) {
  const text = String(prd || '');
  const issues = [];
  const warnings = [];
  const frontmatter = readPrdFrontmatter(text);

  // ── capability map ───────────────────────────────────────────────────────
  const capBody = sectionBody(text, /feature capability map/i);
  const capRows = capBody === null ? [] : tableRows(capBody).filter((row) => /^CAP-/.test(row[0] || ''));
  const capIds = capRows.map((row) => (row[0].match(/CAP-[\w-]+/) || [row[0]])[0]);
  const requiredCaps = capRows
    .filter((row) => row.some((cell) => /\brequired\b|\bobrigat[oó]ri[ao]\b/i.test(cell)))
    .map((row) => (row[0].match(/CAP-[\w-]+/) || [row[0]])[0]);

  if (capBody === null) issues.push('missing section: ## Feature Capability Map');
  else if (capRows.length === 0) issues.push('Feature Capability Map has no CAP-* rows');
  else if (requiredCaps.length === 0) issues.push('Feature Capability Map has no required CAP-* — an approvable PRD names at least one');

  const duplicateCaps = capIds.filter((id, i) => capIds.indexOf(id) !== i);
  if (duplicateCaps.length > 0) issues.push(`duplicate CAP id(s): ${[...new Set(duplicateCaps)].join(', ')}`);

  // ── current system fit ───────────────────────────────────────────────────
  const fitBody = sectionBody(text, /current system fit/i);
  const fitRows = fitBody === null ? [] : tableRows(fitBody).filter((row) => /^CAP-/.test(row[0] || ''));
  const fitCaps = new Set(fitRows.map((row) => (row[0].match(/CAP-[\w-]+/) || [row[0]])[0]));

  if (requiredCaps.length > 0 && fitBody === null) {
    issues.push('missing section: ## Current System Fit — every required CAP needs a repository-backed row');
  } else {
    const uncovered = requiredCaps.filter((id) => !fitCaps.has(id));
    if (uncovered.length > 0) issues.push(`required CAP(s) with no Current System Fit row: ${uncovered.join(', ')}`);
  }

  let fitRowsWithoutPath = 0;
  const missingPaths = [];
  for (const row of fitRows) {
    const evidence = row[1] || '';
    const tokens = evidence.match(PATH_TOKEN) || [];
    if (tokens.length === 0) fitRowsWithoutPath += 1;
    else if (targetDir) {
      for (const token of tokens) {
        const cleaned = token.replace(/[`)*,;:]+$/, '');
        if (!fs.existsSync(path.join(targetDir, cleaned))) missingPaths.push(cleaned);
      }
    }
  }
  if (fitRowsWithoutPath > 0) {
    warnings.push(`${fitRowsWithoutPath} Current System Fit row(s) cite no repository path — evidence should point at the inspected files`);
  }
  if (missingPaths.length > 0) {
    const sample = [...new Set(missingPaths)].slice(0, 4).join(', ');
    warnings.push(`${missingPaths.length} cited path(s) not found in the repository (${sample}${missingPaths.length > 4 ? ', …' : ''}) — stale or guessed evidence`);
  }

  // ── acceptance criteria ──────────────────────────────────────────────────
  const acBody = sectionBody(text, /acceptance criteria/i);
  const acRows = acBody === null ? [] : tableRows(acBody).filter((row) => /^AC-/.test(row[0] || ''));
  const acIds = acRows.map((row) => (row[0].match(/AC-[\w-]+/) || [row[0]])[0]);

  if (acBody === null) issues.push('missing section: ## Acceptance Criteria');
  else if (acRows.length === 0) issues.push('Acceptance Criteria table has no AC-* rows');

  const duplicateAcs = acIds.filter((id, i) => acIds.indexOf(id) !== i);
  if (duplicateAcs.length > 0) issues.push(`duplicate AC id(s): ${[...new Set(duplicateAcs)].join(', ')}`);

  const citedCaps = new Set();
  let shortBehavior = 0;
  let weakEvidence = 0;
  const knownCaps = new Set(capIds);
  for (const row of acRows) {
    const rowCaps = idsIn(row[1] || '', 'CAP');
    for (const id of rowCaps) {
      citedCaps.add(id);
      if (knownCaps.size > 0 && !knownCaps.has(id)) {
        issues.push(`${row[0]} cites unknown capability ${id}`);
      }
    }
    if (rowCaps.length === 0) issues.push(`${row[0]} cites no CAP-* — every criterion belongs to a declared capability`);
    const behavior = (row[2] || '').trim();
    if (behavior.length > 0 && behavior.length < 20) shortBehavior += 1;
    const evidence = normalizeEvidence(row[3]);
    if (evidence.length === 0 || FORBIDDEN_EVIDENCE.has(evidence)) {
      issues.push(`${row[0]} evidence is "${row[3] || ''}" — "works/integrated/done" style assertions are not evidence`);
    } else if (!VERIFICATION_MECHANISM.test(evidence)) {
      weakEvidence += 1;
    }
  }
  const acUncovered = requiredCaps.filter((id) => !citedCaps.has(id));
  if (acRows.length > 0 && acUncovered.length > 0) {
    issues.push(`required CAP(s) with no acceptance criterion: ${acUncovered.join(', ')}`);
  }
  if (shortBehavior > 0) warnings.push(`${shortBehavior} acceptance row(s) with observable behavior under 20 chars — likely not observable`);
  if (weakEvidence > 0) warnings.push(`${weakEvidence} acceptance row(s) whose evidence names no verification mechanism (test, fixture, smoke, inspection, …)`);
  const vague = warnVagueBehavior(acRows, warnings);

  // ── PROM coverage against the briefing ───────────────────────────────────
  const proms = idsIn(briefing, 'PROM');
  const uncoveredProms = proms.filter((id) => !text.includes(id));
  if (uncoveredProms.length > 0) {
    issues.push(`briefing promise(s) with no PRD coverage decision: ${uncoveredProms.join(', ')}`);
  }

  // ── prototype binding coherence ──────────────────────────────────────────
  const proto = (frontmatter.prototype || '').toLowerCase();
  const protoStatus = (frontmatter.prototype_status || '').toLowerCase();
  const protoIsSet = proto && proto !== 'null' && proto !== 'none';
  if (protoStatus === 'current' && !protoIsSet) {
    issues.push('frontmatter: prototype_status is `current` but `prototype` names no file');
  }
  if (protoIsSet && (protoStatus === '' || protoStatus === 'none' || protoStatus === 'null')) {
    issues.push(`frontmatter: prototype is \`${frontmatter.prototype}\` but prototype_status is \`${frontmatter.prototype_status || '(absent)'}\``);
  }
  if (protoStatus === 'current' && protoIsSet && targetDir && !fs.existsSync(path.join(targetDir, frontmatter.prototype))) {
    issues.push(`frontmatter: bound prototype not found on disk: ${frontmatter.prototype}`);
  }

  // Material prototype states: each needs an acceptance criterion or a
  // recorded deferral somewhere in the PRD. Judgment call, so warning tier.
  const statesMissing = [];
  if (protoStatus === 'current') {
    for (const { state, re } of MATERIAL_STATES) {
      if (!re.test(text)) statesMissing.push(state);
    }
    if (statesMissing.length > 0) {
      warnings.push(`current prototype binding but no mention of material state(s): ${statesMissing.join(', ')} — a state the prototype renders and the PRD ignores is a silent loss`);
    }
  }

  const capIdSet = new Set(capIds.map((id) => id.toUpperCase()));
  const acIdSet = new Set(acIds.map((id) => id.toUpperCase()));

  // ── business rules and invariants (optional section, linted when present) ─
  // The PRD is behavior-level by contract, and "what must always / never
  // hold" was only ever prose inside the flows — nothing an AC could cite and
  // nothing Sheldon could grill row by row. The table makes each rule a named
  // object: RULE-* with a statement, a kind (rule | invariant), the CAPs it
  // binds, and where it came from. Absence is measured, not assumed: when the
  // PRD's prose carries rule language and no table holds it, that is a
  // warning; a PRD with no such language owes no table.
  const rulesBody = sectionBody(text, /^(?:business rules?|rules?\s*(?:&|and)\s*invariants?|regras?\s*de\s*neg[oó]cio|regras?\s*(?:e|&)\s*invariantes?)$/i);
  const ruleRows = rulesBody === null ? [] : tableRows(rulesBody).filter((row) => /^RULE-/i.test(row[0] || ''));
  const ruleIds = ruleRows.map((row) => row[0].toUpperCase());
  let rulesWithoutAc = [];
  if (rulesBody !== null) {
    if (ruleRows.length === 0) issues.push('## Business Rules has no RULE-* rows — table the rules or remove the section');
    const duplicateRules = ruleIds.filter((id, index) => ruleIds.indexOf(id) !== index);
    if (duplicateRules.length > 0) issues.push(`duplicate RULE id(s): ${[...new Set(duplicateRules)].join(', ')}`);
    for (const row of ruleRows) {
      const [id, statement = '', kind = '', appliesTo = ''] = row;
      if (statement.trim().length < 15) issues.push(`${id} statement is under 15 chars — a rule states what must hold, in a sentence`);
      if (kind && !/^(?:rule|invariant|regra|invariante)$/i.test(kind.trim())) issues.push(`${id} kind must be rule or invariant, got "${kind}"`);
      const cited = idsIn(appliesTo, 'CAP');
      if (cited.length === 0 && !/feature[- ]wide|toda a feature/i.test(appliesTo)) issues.push(`${id} binds no capability — cite the CAP-* it constrains, or feature-wide`);
      for (const cap of cited) {
        if (!capIdSet.has(cap.toUpperCase())) issues.push(`${id} cites unknown capability ${cap}`);
      }
    }
    // A rule no acceptance criterion cites is prose with an id.
    const acText = acBody || '';
    rulesWithoutAc = ruleIds.filter((id) => !new RegExp(`\\b${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(acText));
    if (rulesWithoutAc.length > 0) warnings.push(`${rulesWithoutAc.length} rule(s) no acceptance criterion cites (${rulesWithoutAc.slice(0, 6).join(', ')}) — a rule no AC proves stays prose; cite it from the criterion that verifies it`);
  } else {
    const ruleLanguage = (text.match(RULE_LANGUAGE) || []).length;
    if (ruleLanguage >= RULE_LANGUAGE_FLOOR) {
      warnings.push(`${ruleLanguage} rule-language occurrences (must / never / always / only if …) and no ## Business Rules table — the rules live in prose where no AC can cite them and no reviewer can grill them one by one; table them as RULE-* rows (statement, kind, applies to, source)`);
    }
  }

  // ── decision branches (optional section, linted when present) ─────────────
  // The "if this, then that" of a feature is where generated code goes wrong
  // first and where no stage enumerated anything before the code existed: the
  // only branch matrix in the framework ran after implementation. BR-* rows
  // (condition, expected behavior, AC) put the enumeration before Planner.
  const branchesBody = sectionBody(text, /^(?:decision branches|branches?\s*(?:&|and)\s*edge cases?|edge cases?|ramos?\s*de\s*decis[aã]o|casos?\s*de\s*borda|casos?\s*limite)$/i);
  const branchRows = branchesBody === null ? [] : tableRows(branchesBody).filter((row) => /^BR-/i.test(row[0] || ''));
  let branchesWithoutAc = 0;
  if (branchesBody !== null) {
    if (branchRows.length === 0) issues.push('## Decision Branches has no BR-* rows — enumerate the branches or remove the section');
    const branchIds = branchRows.map((row) => row[0].toUpperCase());
    const duplicateBranches = branchIds.filter((id, index) => branchIds.indexOf(id) !== index);
    if (duplicateBranches.length > 0) issues.push(`duplicate BR id(s): ${[...new Set(duplicateBranches)].join(', ')}`);
    for (const row of branchRows) {
      const [id, condition = '', behavior = '', ac = ''] = row;
      if (condition.trim().length < 8) issues.push(`${id} has no condition — a branch names when it applies`);
      if (behavior.trim().length < 12) issues.push(`${id} has no expected behavior — a branch names what the user observes`);
      const cites = idsIn(ac, 'AC');
      if (cites.length === 0) branchesWithoutAc += 1;
      for (const cited of cites) {
        if (!acIdSet.has(cited.toUpperCase())) issues.push(`${id} cites unknown acceptance criterion ${cited}`);
      }
    }
    if (branchesWithoutAc > 0) warnings.push(`${branchesWithoutAc} decision branch(es) with no acceptance criterion — a branch no AC covers is a path the tests will not walk`);
  } else {
    const conditionals = (text.match(CONDITIONAL_LANGUAGE) || []).length;
    if (requiredCaps.length > 0 && conditionals >= CONDITIONAL_LANGUAGE_FLOOR) {
      warnings.push(`${conditionals} conditional clauses (if / when / unless / otherwise …) and no ## Decision Branches table — the branches are described in prose where nobody enumerated them before code; table them as BR-* rows (condition, expected behavior, AC)`);
    }
  }

  // ── placeholders ─────────────────────────────────────────────────────────
  if (PLACEHOLDER.test(text)) issues.push('placeholder marker (TODO/FIXME/TBD/Lorem ipsum) still present in the PRD');

  const metrics = {
    caps_total: capIds.length,
    caps_required: requiredCaps.length,
    fit_rows: fitRows.length,
    ac_rows: acRows.length,
    proms_total: proms.length,
    proms_covered: proms.length - uncoveredProms.length,
    fit_rows_without_path: fitRowsWithoutPath,
    cited_paths_missing: missingPaths.length,
    weak_evidence_rows: weakEvidence,
    vague_behavior_rows: vague.count,
    prototype_status: protoStatus || null,
    material_states_missing: statesMissing,
    business_rules: rulesBody === null ? null : { rows: ruleRows.length, without_ac: rulesWithoutAc.length },
    decision_branches: branchesBody === null ? null : { rows: branchRows.length, without_ac: branchesWithoutAc }
  };

  return { issues, warnings, advisories: vague.advisories, metrics };
}

module.exports = {
  analyzePrd,
  // exported for reuse / tests
  tableRows,
  readPrdFrontmatter
};
