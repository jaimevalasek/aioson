'use strict';

/**
 * What the outcome records show: which practices go with better deliveries.
 *
 * Deterministic and model-free. Records are compared only inside the same
 * classification (a MICRO and a MEDIUM feature are different work). For each
 * practice, the deliveries WITH it are compared to the ones WITHOUT it on one
 * measured result, in this order of preference:
 *   1. first-pass QA rate (the delivery passed QA the first time);
 *   2. the person's rating (1–5), when enough deliveries were rated.
 * A practice is reported only with MIN_SIDE deliveries on each side; the gap
 * decides the strength (STRONG / WEAK thresholds). Everything else is "not
 * enough data" — a claim from three deliveries against one is noise.
 *
 * The wording is "associated with", never "causes": the owner proves a cause
 * by promoting the practice and measuring the next version.
 */

const { practiceLabel, shapeLabel } = require('./practices');

const MIN_SIDE = 3;
const THRESHOLDS = {
  first_pass: { strong: 0.4, weak: 0.2 },
  rating: { strong: 1.0, weak: 0.5 }
};

function mean(values) {
  if (values.length === 0) return null;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

function sideStats(records) {
  const passes = records.map((r) => r.outcome && r.outcome.first_pass).filter((v) => typeof v === 'boolean');
  const ratings = records.map((r) => r.feedback && r.feedback.rating).filter((v) => Number.isInteger(v));
  const cycles = records.map((r) => r.outcome && r.outcome.fail_cycles).filter((v) => Number.isInteger(v));
  return {
    n: records.length,
    first_pass_known: passes.length,
    first_pass: passes.filter(Boolean).length,
    first_pass_rate: passes.length ? passes.filter(Boolean).length / passes.length : null,
    rated: ratings.length,
    rating_mean: mean(ratings),
    fail_cycles_mean: mean(cycles)
  };
}

function strengthOf(metric, gap) {
  const t = THRESHOLDS[metric];
  const size = Math.abs(gap);
  if (size >= t.strong) return 'strong';
  if (size >= t.weak) return 'weak';
  return 'none';
}

/** The comparison of one practice inside one group, or null without enough data. */
function compare(id, withRecords, withoutRecords) {
  const a = sideStats(withRecords);
  const b = sideStats(withoutRecords);
  let metric = null;
  let gap = null;
  if (a.first_pass_known >= MIN_SIDE && b.first_pass_known >= MIN_SIDE) {
    metric = 'first_pass';
    gap = a.first_pass_rate - b.first_pass_rate;
  } else if (a.rated >= MIN_SIDE && b.rated >= MIN_SIDE) {
    metric = 'rating';
    gap = a.rating_mean - b.rating_mean;
  }
  if (!metric) return { id, with: a, without: b, metric: null, gap: null, strength: 'insufficient', direction: null };
  const strength = strengthOf(metric, gap);
  return { id, with: a, without: b, metric, gap, strength, direction: gap > 0 ? 'better' : gap < 0 ? 'worse' : 'even' };
}

/** practice id → boolean for one record; the execution shape becomes `shape:<value>`. */
function booleanFacts(record) {
  const facts = {};
  for (const [id, value] of Object.entries(record.practices || {})) {
    if (typeof value === 'boolean') facts[id] = value;
  }
  if (typeof record.shape === 'string') facts[`shape:${record.shape}`] = true;
  return facts;
}

function analyzeGroup(classification, records) {
  const facts = records.map(booleanFacts);
  const ids = new Set();
  for (const f of facts) for (const id of Object.keys(f)) ids.add(id);
  const practices = [];
  for (const id of [...ids].sort()) {
    const withR = [];
    const withoutR = [];
    records.forEach((record, i) => {
      const value = id.startsWith('shape:')
        ? (typeof record.shape === 'string' ? facts[i][id] === true : undefined)
        : facts[i][id];
      if (value === true) withR.push(record);
      else if (value === false) withoutR.push(record);
    });
    practices.push(compare(id, withR, withoutR));
  }
  return { classification, n: records.length, practices };
}

/**
 * analyze(records) → { total, rated, rating_mean, groups, best, weak }
 *   best: strong comparisons where the practice goes with better results,
 *         largest gap first.
 */
function analyze(records) {
  const byClass = new Map();
  for (const record of records) {
    const key = record.classification || (record.kind === 'simple-plan' ? 'SIMPLE-PLAN' : 'UNKNOWN');
    if (!byClass.has(key)) byClass.set(key, []);
    byClass.get(key).push(record);
  }
  const groups = [...byClass.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([c, list]) => analyzeGroup(c, list));
  // Unclassified features are not one kind of work: counted, never compared.
  const flat = groups.filter((g) => g.classification !== 'UNKNOWN')
    .flatMap((g) => g.practices.map((p) => ({ ...p, classification: g.classification })));
  return summarize(records, groups, flat);
}

/** The shape analyze() returns: the strong comparisons by direction and the weak ones, largest gap first. */
function summarize(records, groups, flat) {
  const ratings = records.map((r) => r.feedback && r.feedback.rating).filter((v) => Number.isInteger(v));
  const byGap = (a, b) => Math.abs(b.gap) - Math.abs(a.gap) || a.id.localeCompare(b.id);
  return {
    total: records.length,
    rated: ratings.length,
    rating_mean: mean(ratings),
    groups,
    best: flat.filter((p) => p.strength === 'strong' && p.direction === 'better').sort(byGap),
    worse: flat.filter((p) => p.strength === 'strong' && p.direction === 'worse').sort(byGap),
    weak: flat.filter((p) => p.strength === 'weak').sort(byGap)
  };
}

/** Side stats of several strata, summed (counts) and weighted (rating mean). */
function poolSides(sides) {
  const sum = (key) => sides.reduce((total, s) => total + (s[key] || 0), 0);
  const known = sum('first_pass_known');
  const passes = sum('first_pass');
  const rated = sum('rated');
  const weighted = sides.reduce((total, s) => total + (s.rating_mean === null ? 0 : s.rating_mean * s.rated), 0);
  return {
    n: sum('n'),
    first_pass_known: known,
    first_pass: passes,
    first_pass_rate: known ? passes / known : null,
    rated,
    rating_mean: rated ? weighted / rated : null,
    fail_cycles_mean: null
  };
}

/**
 * The portfolio — several projects — compared WITHOUT pooling them first.
 * Pooling projects that differ in how often they use a practice inverts the
 * result (Simpson): 18/20 vs 3/3 in one project and 0/3 vs 2/20 in another,
 * worse in both, read 18/23 vs 5/23 together. So each practice is compared
 * inside each project (and classification); only projects with evidence on
 * both sides count; a practice is reported only when every such project
 * points the same way and the summed numbers do too. `local` (this
 * project's records) vetoes: where the project itself has evidence that
 * disagrees, the portfolio does not suggest otherwise.
 *
 * analyzePortfolio(projects: record[][], { local }) → the shape of analyze().
 */
function analyzePortfolio(projects, { local = null } = {}) {
  const lists = (projects || []).filter((list) => Array.isArray(list) && list.length > 0);
  const all = lists.flat();
  const strata = new Map();
  for (const list of lists) {
    for (const group of analyze(list).groups) {
      if (group.classification !== 'UNKNOWN') addStrata(strata, group);
    }
  }
  const localDirection = localDirections(local);
  const flat = [];
  for (const s of strata.values()) {
    const pooled = poolStratum(s, localDirection);
    if (pooled) flat.push(pooled);
  }
  return summarize(all, [], flat);
}

/** Files one project's measured comparisons by classification, practice and metric. */
function addStrata(strata, group) {
  for (const p of group.practices) {
    if (!p.metric) continue;
    const key = `${group.classification}\u0000${p.id}\u0000${p.metric}`;
    if (!strata.has(key)) strata.set(key, { id: p.id, classification: group.classification, metric: p.metric, parts: [] });
    strata.get(key).parts.push(p);
  }
}

/** Where this project's own evidence points, per classification and practice. */
function localDirections(local) {
  const localDirection = new Map();
  if (!(local && local.length > 0)) return localDirection;
  for (const group of analyze(local).groups) {
    for (const p of group.practices) if (p.metric) localDirection.set(`${group.classification}\u0000${p.id}`, p.direction);
  }
  return localDirection;
}

/** One practice across the projects that measured it, or null when they, their sum or this project disagree. */
function poolStratum(s, localDirection) {
  const directions = new Set(s.parts.map((p) => p.direction));
  if (directions.size !== 1) return null;
  const [direction] = [...directions];
  if (direction === 'even') return null;
  const withSide = poolSides(s.parts.map((p) => p.with));
  const withoutSide = poolSides(s.parts.map((p) => p.without));
  const gap = s.metric === 'first_pass'
    ? withSide.first_pass_rate - withoutSide.first_pass_rate
    : withSide.rating_mean - withoutSide.rating_mean;
  // The summed numbers the line shows must point the same way as each project.
  if ((direction === 'better' && !(gap > 0)) || (direction === 'worse' && !(gap < 0))) return null;
  const here = localDirection.get(`${s.classification}\u0000${s.id}`);
  if (here && here !== direction) return null;
  return { id: s.id, classification: s.classification, with: withSide, without: withoutSide, metric: s.metric, gap, strength: strengthOf(s.metric, gap), direction, projects: s.parts.length };
}

function labelOf(id, locale) {
  return id.startsWith('shape:') ? shapeLabel(id.slice('shape:'.length), locale) : practiceLabel(id, locale);
}

/** One sentence with the numbers of a comparison, in `locale`. */
function describeComparison(p, locale = 'en') {
  const pt = String(locale).toLowerCase().startsWith('pt');
  const label = labelOf(p.id, locale);
  if (p.metric === 'first_pass') {
    return pt
      ? `${label}: QA de primeira em ${p.with.first_pass}/${p.with.first_pass_known} com a prática vs ${p.without.first_pass}/${p.without.first_pass_known} sem (features ${p.classification})`
      : `${label}: first-pass QA in ${p.with.first_pass}/${p.with.first_pass_known} with it vs ${p.without.first_pass}/${p.without.first_pass_known} without (${p.classification} features)`;
  }
  const a = p.with.rating_mean.toFixed(1);
  const b = p.without.rating_mean.toFixed(1);
  return pt
    ? `${label}: nota média ${a} com a prática (${p.with.rated}) vs ${b} sem (${p.without.rated}) (features ${p.classification})`
    : `${label}: average rating ${a} with it (${p.with.rated}) vs ${b} without (${p.without.rated}) (${p.classification} features)`;
}

module.exports = { analyze, analyzePortfolio, describeComparison, MIN_SIDE };
