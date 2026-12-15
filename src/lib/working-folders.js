'use strict';

// Folders at the app's root that hold the author's working material, never part of what a
// store package delivers. The package (code mode and build mode) and the build inputs leave
// every file there out, and the report names each one with the folder's reason.
//
// - `docs/deck/`: the documents the AIOSON Deck keeps in a project (deck-work-breadth,
//   RULE-deck-work-breadth-05): team agreements, manuals and minutes the session's AI reads.
// - `plans/`: the AIOSON plans folder, where briefings take their sources and attachments
//   (notes, screenshots, PDFs). Like `.aioson/` and `researchs/`, it is tooling, not the app.
//
// Only the folder at the root matches: a `plans/` inside the app's own code still travels.

const fs = require('node:fs/promises');
const path = require('node:path');

const DECK_DOCUMENTS_REASON = 'Deck document (docs/deck/), kept out of the package';
const PLANS_REASON = 'AIOSON plans (plans/), kept out of the package';

const WORKING_FOLDERS = [
  ['docs/deck', DECK_DOCUMENTS_REASON],
  ['plans', PLANS_REASON],
];

/** The reason a root working folder (or anything under it) stays out, or null (any letter case). */
function workingFolderReason(relativePath) {
  const normalized = String(relativePath).replace(/\\/g, '/').toLowerCase();
  const match = WORKING_FOLDERS.find(([dir]) => normalized === dir || normalized.startsWith(`${dir}/`));
  return match ? match[1] : null;
}

/** Every file under `fullPath` (links are listed, never followed), as `relativePath/...`. */
async function filesUnder(fullPath, relativePath) {
  const found = [];
  let entries;
  try {
    entries = await fs.readdir(fullPath, { withFileTypes: true });
  } catch {
    return [relativePath];
  }
  for (const entry of entries) {
    const childRelative = `${relativePath}/${entry.name}`;
    if (entry.isDirectory()) found.push(...(await filesUnder(path.join(fullPath, entry.name), childRelative)));
    else found.push(childRelative);
  }
  return found.length ? found : [relativePath];
}

/** Records a working folder entry as excluded: one report line per file under a folder. */
async function excludeWorkingFolder(entry, fullPath, relativePath, reason, exclude) {
  if (!entry.isDirectory()) { exclude(relativePath, reason); return; }
  for (const file of await filesUnder(fullPath, relativePath)) exclude(file, reason);
}

module.exports = { workingFolderReason, excludeWorkingFolder };
