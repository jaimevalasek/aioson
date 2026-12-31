'use strict';

// What information was missing when QA had to refuse a delivery.
//
// A defect is corrected and forgotten; the gap that let it through stays, and
// the next feature falls into it again. QA names the gap in the `Missing`
// column of the correction packet, by the place that should have said it and a
// short name (`plan:second-account`), and the round record keeps it with the
// feature. The same name in a second feature is no accident: closing it asks
// the owner whether it becomes a rule for the agent that writes that place.
//
// The question is an observation, so it waits for an owner who is not there
// (Autopilot) and is never asked again after a no.
const fs = require('node:fs');
const path = require('node:path');
const { recordedRounds } = require('./qa-rounds');

// Who reads the rule: the agents that write the place where it was missing.
const WRITERS = { briefing: ['briefing', 'refiner'], prd: ['product', 'sheldon'], plan: ['planner'], rule: ['dev', 'qa'] };
const FEATURE_FOLDERS = [['context', 'done'], ['context', 'features'], ['runtime', 'review-cycles']];
const MOST_NAMES = 12;
// The record is a file anyone can edit, and the name ends up in a command.
const NAME = /^(?:briefing|prd|plan|rule):[a-z0-9]+(?:-[a-z0-9]+)*$/;

function foldersIn(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
  } catch {
    return [];
  }
}

function featuresOf(root) {
  return [...new Set(FEATURE_FOLDERS.flatMap(folder => foldersIn(path.join(root, '.aioson', ...folder))))].sort();
}

// The gaps of one feature: name → the criteria it cost and when it was last seen.
function gapsOf(root, feature) {
  const gaps = new Map();
  for (const { at, findings } of recordedRounds(root, feature)) {
    for (const { missing, acs = [] } of findings) {
      if (!NAME.test(missing)) continue;
      const before = gaps.get(missing) || { feature, acs: [], at: '' };
      gaps.set(missing, { feature, acs: [...new Set([...before.acs, ...acs])], at: String(at || before.at) });
    }
  }
  return gaps;
}

/** Every gap on record in the project: name → one entry per feature that had it. */
function gapsByName(root) {
  const byName = new Map();
  for (const feature of featuresOf(root)) {
    for (const [name, gap] of gapsOf(root, feature)) byName.set(name, [...(byName.get(name) || []), gap]);
  }
  return byName;
}

/** What QA has to know to name a gap: the column, and the names already in use, latest first. */
function missingLine(root) {
  const latest = gaps => gaps.map(gap => gap.at).sort().at(-1);
  const names = [...gapsByName(root)].sort(([, a], [, b]) => latest(b).localeCompare(latest(a))).map(([name]) => name);
  const known = names.length ? ` Names already used here, reuse one when it is the same gap: ${names.slice(0, MOST_NAMES).join(', ')}.` : '';
  return `Each row of a correction packet says in Missing what information would have prevented the defect (.aioson/docs/qa/evidence-shape.md).${known}`;
}

function questionFor(name, features, id) {
  const [place, gap] = name.split(':');
  const rule = `.aioson/rules/${gap}.md`;
  return `learned: ${name} was missing in ${features.length} features (${features.join(', ')}), ${id}. Ask the owner now, in plain words, whether it becomes a rule of this project. `
    + `Yes: aioson rule:new . --name=${gap} --agents=${WRITERS[place].join(',')} --triggers="${gap.replace(/-/g, ' ')}" --description="<the rule in one sentence>", write its statements, `
    + `then aioson observation:resolve . --id=${id} --as=promoted --ref=${rule}. `
    + `No: aioson observation:resolve . --id=${id} --as=dismissed --why="<the owner's words>".`;
}

/**
 * The gaps of the feature that just closed that another feature had too, each
 * on record as an observation. One the owner already settled is left out.
 */
async function repeatedGaps(root, slug) {
  const { addObservation } = require('./observations');
  const repeated = [];
  for (const [name, gaps] of gapsByName(root)) {
    const features = gaps.map(gap => gap.feature);
    if (features.length < 2 || !features.includes(slug)) continue;
    const detail = gaps.map(gap => `${gap.feature}: ${gap.acs.join(', ') || 'no criterion named'}`).join('; ');
    const { item, settled } = await addObservation(root, { kind: 'process', summary: `The same information was missing again: ${name}`, detail, agent: 'qa' });
    if (!settled) repeated.push({ missing: name, features, observation: item.id, question: questionFor(name, features, item.id) });
  }
  return repeated;
}

module.exports = { missingLine, repeatedGaps };
