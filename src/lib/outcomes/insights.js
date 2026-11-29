'use strict';

/**
 * What the records say, shown where the person already looks: one line in
 * the close summary of a delivery and a panel on its review screen. The
 * person never has to know `outcome:report` exists.
 *
 * Only strong comparisons (report.js), never a guess, and nothing when
 * there is no evidence yet. The project's own records come first; the
 * person's other aioson projects on this machine are the fallback.
 */

const { readRecords } = require('./ledger');
const { analyze, analyzePortfolio, describeComparison, MIN_SIDE } = require('./report');

function isPt(locale) {
  return String(locale || '').toLowerCase().startsWith('pt');
}

/**
 * The portfolio as one list of records per project. An injected array is
 * either that (record[][]) or one flat list (a single project's worth).
 */
function portfolioLists(targetDir, portfolio, home) {
  if (Array.isArray(portfolio)) return portfolio.every(Array.isArray) ? portfolio : [portfolio];
  return require('./record').portfolioRecords(targetDir, { home }).lists;
}

/** The portfolio's strong "better" comparisons, compared inside each project; never against `own`. */
function portfolioBest(targetDir, { own, portfolio, home }) {
  let lists;
  try { lists = portfolioLists(targetDir, portfolio, home); } catch { lists = []; }
  return analyzePortfolio(lists, { local: own }).best;
}

/**
 * bestInsights(targetDir, { locale, limit, records, portfolio, home })
 * → { total, scope: 'project'|'portfolio'|null, lines: string[] }
 * `portfolio: false` reads only this project; an array injects the records
 * (one list per project, or a flat list).
 */
function bestInsights(targetDir, { locale = 'en', limit = 2, records, portfolio, home } = {}) {
  const own = Array.isArray(records) ? records : readRecords(targetDir);
  let scope = 'project';
  let best = analyze(own).best;
  if (best.length === 0 && portfolio !== false) {
    best = portfolioBest(targetDir, { own, portfolio, home });
    scope = 'portfolio';
  }
  return {
    total: own.length,
    scope: best.length > 0 ? scope : null,
    lines: best.slice(0, limit).map((p) => describeComparison(p, locale))
  };
}

/** The close-summary line from an analysis the close already computed; null without strong evidence. */
function closeInsightLine(analysis, locale = 'en') {
  const best = analysis && Array.isArray(analysis.best) ? analysis.best[0] : null;
  if (!best) return null;
  const body = describeComparison(best, locale);
  return isPt(locale)
    ? `outcome: o que mais tem funcionado neste projeto — ${body} (.aioson/outcomes/REPORT.md)`
    : `outcome: what has worked best in this project — ${body} (.aioson/outcomes/REPORT.md)`;
}

/** The review screen's hint while there is nothing to compare yet. */
function waitingHint(total, locale = 'en') {
  return isPt(locale)
    ? `${total} entrega(s) registrada(s) neste projeto. O aioson compara uma prática quando há ${MIN_SIDE} entregas com ela e ${MIN_SIDE} sem, no mesmo tipo de feature.`
    : `${total} deliver${total === 1 ? 'y' : 'ies'} recorded in this project. aioson compares a practice once ${MIN_SIDE} deliveries used it and ${MIN_SIDE} did not, within the same kind of feature.`;
}

module.exports = { bestInsights, portfolioBest, closeInsightLine, waitingHint };
