'use strict';

// system:install records the files it wrote, beside the package folder
// (`.aioson/system-packages/<slug>.install.json`, outside the app's own folder).
// A later `--force` install of a version that no longer ships some of them moves
// those out of the folder, into `.aioson/backups/<stamp>/` where the owner can
// restore them, so the old version's files do not linger among the new ones.
// What the record does not name (local data, uploads, the owner's own files) is
// never touched.

const fs = require('node:fs/promises');
const path = require('node:path');
const { nowStamp } = require('../../utils');
const { installTarget } = require('./install-containment');

const recordPath = (pkgDir) => `${pkgDir}.install.json`;

// No record (an install made before records existed) or an unreadable one: no
// list, so nothing is moved — the folder is overlaid as before.
async function readRecordedFiles(pkgDir) {
  try {
    const record = JSON.parse(await fs.readFile(recordPath(pkgDir), 'utf8'));
    return Array.isArray(record?.files) ? record.files.filter((name) => typeof name === 'string') : [];
  } catch {
    return [];
  }
}

async function writeInstallRecord(pkgDir, { slug, version, files }) {
  const file = recordPath(pkgDir);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify({ slug, version, files: Object.keys(files).sort() }, null, 2)}\n`, 'utf8');
}

// A recorded file still in the folder, or null. The record sits on disk and may
// have been edited: its path is checked inside the folder like a server path.
async function recordedFile(pkgDir, relPath, t) {
  let target;
  try {
    target = installTarget(pkgDir, relPath, t);
  } catch {
    return null;
  }
  const stat = await fs.lstat(target).catch(() => null);
  return stat && stat.isFile() ? target : null;
}

// Moves the files the previous install recorded and `files` (the new version)
// no longer has: a copy under .aioson/backups/<stamp>/system-packages/<slug>/
// first, then the original is removed.
async function setAsideDroppedFiles({ projectDir, pkgDir, slug, files, t }) {
  const dropped = (await readRecordedFiles(pkgDir)).filter((name) => !Object.hasOwn(files, name)).sort();
  const backupDir = path.join(projectDir, '.aioson', 'backups', nowStamp(), 'system-packages', slug);
  const moved = [];
  for (const relPath of dropped) {
    const source = await recordedFile(pkgDir, relPath, t);
    if (!source) continue;
    const copy = path.join(backupDir, path.relative(pkgDir, source));
    await fs.mkdir(path.dirname(copy), { recursive: true });
    await fs.copyFile(source, copy);
    await fs.rm(source);
    moved.push(relPath);
  }
  return { files: moved, backupDir: moved.length > 0 ? backupDir : null };
}

module.exports = { writeInstallRecord, setAsideDroppedFiles };
