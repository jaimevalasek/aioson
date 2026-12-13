'use strict';

const { contentHash, readProjectFile } = require('./plan-document');
const { extractSection, parseFirstMarkdownTable } = require('./feature-completeness-format');

function rows(markdown, title) {
  const parsed = parseFirstMarkdownTable(extractSection(markdown, [title]));
  return parsed && !parsed.malformed.length ? parsed.rows : [];
}

// Only stop early on measured repetition. Rewording the verdict or touching
// generated logs is not progress; changing a planned file permits a new try.
async function failureFingerprint(root, slug, report, source, target, maxCycles) {
  if (source !== 'qa' || target !== 'dev' || maxCycles <= 1) return null;
  try {
    const qa = await readProjectFile(root, report);
    const failed = rows(qa, 'CAP/AC evidence table')
      .filter(row => row[2]?.toUpperCase() === 'FAIL')
      .flatMap(row => row[1].toUpperCase().match(/\bAC-[\w-]+/g) || []).sort();
    if (!failed.length) return null;
    const plan = await readProjectFile(root, '.aioson/context/implementation-plan-' + slug + '.md');
    const cells = [
      ...rows(plan, 'Implementation Delta').map(row => row[3]),
      ...rows(plan, 'Capability Delivery Plan').map(row => row[2])
    ];
    const files = new Set(cells.flatMap(cell => cell.replace(/`/g, '').split(/[,;]|<br\s*\/?>/i).map(file => file.trim())));
    if (!files.size) return null;
    const hashes = [];
    for (const file of [...files].sort()) hashes.push([file, contentHash(await readProjectFile(root, file, null))]);
    return contentHash(JSON.stringify([failed, hashes]));
  } catch {
    // Legacy plans and dynamic paths still have the ordinary finite limit.
    return null;
  }
}

module.exports = { failureFingerprint };
