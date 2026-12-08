'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const tools = require('../src/lib/read-tools');
const { sectionOf } = require('../src/lib/read-section');
const { refusalText } = require('../src/lib/read-refusal');

const CLI = path.join(__dirname, '..', 'bin', 'aioson.js');

function paragraph(words) {
  return Array.from({ length: words }, (_, i) => `palavra${i % 37}`).join(' ');
}

// A PRD-shaped document: preamble, a few H2/H3 parts, an AC table, one H2 too
// large for a single read with #### parts inside it.
function prd() {
  const lines = ['---', 'status: approved', '---', '# PRD — exemplo', '', 'Intro.', ''];
  lines.push('## Vision', '', paragraph(80), '');
  lines.push('## Acceptance Criteria', '', '| AC | CAP | Behavior |', '|---|---|---|');
  for (let i = 1; i <= 12; i += 1) lines.push(`| AC-x-${String(i).padStart(2, '0')} | CAP-x | Comportamento ${i} do histórico |`);
  lines.push('');
  lines.push('## Business Rules', '', 'RULE-1 o toggle de branches mostra todas as branches do histórico.', '');
  lines.push('### Ramificar a partir do histórico', '', 'Seleciona um commit e cria uma branch.', '');
  lines.push('## Appendix', '');
  for (let part = 1; part <= 3; part += 1) {
    lines.push(`#### Raw research ${part}`, '');
    for (let i = 0; i < 30; i += 1) lines.push(paragraph(30));
    lines.push('');
  }
  return lines.join('\n');
}

test('a markdown outline gives every part its line range, and a part too large for one read is mapped one level deeper', () => {
  const text = prd();
  const entries = tools.outlineOf(text, 'markdown');
  const lines = tools.splitLines(text);
  const vision = entries.find((entry) => entry.title === 'Vision');
  assert.equal(lines[vision.start - 1], '## Vision');
  const ac = entries.find((entry) => entry.title === 'Acceptance Criteria');
  assert.match(lines[ac.end - 1] + lines[ac.end - 2], /AC-x-12|^$/);
  const appendix = entries.find((entry) => entry.title === 'Appendix');
  assert.ok(appendix.chars > tools.RANGE_LIMIT, `appendix ${appendix.chars} chars`);
  const deeper = entries.filter((entry) => entry.level === 4);
  assert.deepEqual(deeper.map((entry) => entry.title), ['Raw research 1', 'Raw research 2', 'Raw research 3']);
  assert.ok(deeper.every((entry) => entry.start > appendix.start && entry.end <= appendix.end));
  assert.equal(entries.find((entry) => entry.title === 'Ramificar a partir do histórico').level, 3);
});

test('a JSON outline names each top-level key, and an array of objects is mapped object by object', () => {
  const store = { schema_version: 'x/v1', items: Array.from({ length: 40 }, (_, i) => ({ id: `OBS-${100 + i}`, summary: paragraph(20), status: 'open' })) };
  const text = JSON.stringify(store, null, 2);
  const entries = tools.outlineOf(text, 'json');
  assert.ok(entries.some((entry) => entry.title === 'items [40 entries]'));
  const one = entries.find((entry) => entry.title === 'OBS-117');
  assert.ok(one && one.level === 3);
  const lines = tools.splitLines(text);
  assert.match(lines.slice(one.start - 1, one.end).join('\n'), /"id": "OBS-117"/);
  const section = sectionOf(text, 'json', { id: 'OBS-117' });
  assert.deepEqual(section.ranges, [[one.start, one.end]], 'an id lands on its one object');
});

test('an HTML outline maps the head, the landmarks named by data-screen or id, and the script and style blocks', () => {
  const text = [
    '<!doctype html>', '<html><head>', '<style>', '.a{}', '</style>', '</head><body>',
    '<section data-screen="Commits">', '<h2>Commits</h2>', '</section>',
    '<aside id="files">', '</aside>',
    '<script>', 'const x = 1;', '</script>', '</body></html>'
  ].join('\n');
  const titles = tools.outlineOf(text, 'html').map((entry) => entry.title);
  assert.deepEqual(titles.slice(0, 3), ['<head>', '<style>', '<section> Commits']);
  assert.ok(titles.includes('<h2> Commits'));
  assert.ok(titles.includes('<aside> files'));
  assert.ok(titles.includes('<script>'));
});

test('a large file with no headings is mapped in line blocks, so a read still has places to start', () => {
  const text = Array.from({ length: 400 }, (_, i) => `linha ${i} ${paragraph(10)}`).join('\n');
  const entries = tools.outlineOf(text, 'markdown');
  assert.equal(entries.length, 3);
  assert.deepEqual(entries.map((entry) => [entry.start, entry.end]), [[1, 150], [151, 300], [301, 400]]);
});

test('read by id: a table row comes with the table header, prose comes with its enclosing part', () => {
  const text = prd();
  const row = sectionOf(text, 'markdown', { id: 'AC-x-07' });
  assert.equal(row.hits, 1);
  const out = row.text.split('\n');
  assert.match(out[0], /\| AC \| CAP \| Behavior \|/);
  assert.match(out[1], /\|---\|/);
  assert.match(out[out.length - 1], /AC-x-07/);
  assert.ok(row.text.length < 400, `${row.text.length} chars`);
  const prose = sectionOf(text, 'markdown', { id: 'RULE-1' });
  assert.match(prose.text, /## Business Rules/);
  assert.equal(sectionOf(text, 'markdown', { id: 'AC-x-99' }).error, 'no_id');
  assert.equal(sectionOf(text, 'markdown', { id: 'AC-x-1' }).error, 'no_id', 'AC-x-1 is not a prefix match of AC-x-10');
});

// v1.85.0 shipped the escape replacement as a stray fragment of text, so an id
// holding a regex character (a dot, parentheses) never matched anything.
test('read by id: an id with regex characters matches itself literally', () => {
  const text = ['# PRD', '', '| AC | Behavior |', '|---|---|', '| AC-1.2 | saves (draft) |', '| AC-1x2 | other |', ''].join('\n');
  const row = sectionOf(text, 'markdown', { id: 'AC-1.2' });
  assert.equal(row.hits, 1);
  assert.match(row.text, /AC-1\.2 \| saves/);
  assert.doesNotMatch(row.text, /AC-1x2/, 'the dot is literal, not any character');
  assert.equal(tools.idPattern('(draft)').test('saves (draft) now'), true);
});

test('read by heading picks the exact title first, then a prefix, then a part of it; lines read a range numbered', () => {
  const text = prd();
  const exact = sectionOf(text, 'markdown', { heading: '## Vision' });
  assert.equal(exact.heading, '## Vision');
  assert.match(exact.text.split('\n')[0], /^\d+\t## Vision$/);
  const partial = sectionOf(text, 'markdown', { heading: 'ramificar' });
  assert.equal(partial.heading, '### Ramificar a partir do histórico');
  assert.equal(sectionOf(text, 'markdown', { heading: 'nothing like it' }).error, 'no_heading');
  const range = sectionOf(text, 'markdown', { lines: '4-5' });
  assert.equal(range.text, '4\t# PRD — exemplo\n5\t');
  assert.equal(sectionOf(text, 'markdown', { lines: 'x' }).error, 'bad_lines');
});

test('a part larger than one read stops at the limit and says where the rest starts', () => {
  const text = prd();
  const appendix = sectionOf(text, 'markdown', { heading: 'Appendix' });
  assert.equal(appendix.truncated, true);
  assert.ok(appendix.text.length <= tools.RANGE_LIMIT);
  const [from, to] = appendix.next.split('-').map(Number);
  assert.equal(to, appendix.ranges[0][1]);
  assert.ok(from > appendix.ranges[0][0]);
});

test('find ranks the part holding more of the query first and shows the matching lines', () => {
  const text = prd();
  const found = tools.findIn(text, 'markdown', 'ramificar branch histórico', { limit: 3 });
  assert.equal(found.matches[0].title, '### Ramificar a partir do histórico');
  assert.deepEqual(found.matches[0].matched.sort(), ['branch', 'historico', 'ramificar']);
  assert.ok(found.matches[0].hits.length > 0 && found.matches[0].hits.length <= 3);
  assert.equal(tools.findIn(text, 'markdown', 'de a o', {}).error, 'no_terms');
  assert.deepEqual(tools.termsOf('O toggle das branches AC-12'), ['toggle', 'branches', 'ac-12']);
});

test('the refusal names the size, the two ways to read a part and the outline with line ranges', () => {
  const text = prd();
  const message = refusalText({ rel: '.aioson/context/prd-x.md', text, kind: 'markdown' });
  assert.match(message, /\.aioson\/context\/prd-x\.md is a large file/);
  assert.match(message, /Read with offset\/limit/);
  assert.match(message, /aioson read:section \.aioson\/context\/prd-x\.md --heading=/);
  assert.match(message, /aioson read:find \.aioson\/context\/prd-x\.md --query=/);
  assert.match(message, /\n {2}\d+-\d+ · [\d.]+k? · ## Vision/);
  assert.ok(message.length < text.length / 4, `${message.length} vs ${text.length}`);
});

// A prototype the way the design engine writes one: an image embedded as a
// data: URI on one line, a minified style line, markup around them.
function prototype() {
  const lines = ['<!doctype html>', '<html><head><title>P</title>', '<style>'];
  lines.push(`.a{color:red}${'.b{margin:0 auto;padding:1px}'.repeat(900)}`);
  lines.push('</style>', '</head><body>', '<section data-screen="Plates">');
  lines.push(`<img alt="plate" src="data:image/png;base64,${'iVBORw0KGgo'.repeat(5000)}">`);
  lines.push('<h2>Plates</h2>', '</section>', '</body></html>');
  return lines.join('\n');
}

test('a line longer than one read is cut by column and its rest continues by --from-col; nothing is lost or repeated', () => {
  const text = prototype();
  const lines = tools.splitLines(text);
  const raw = sectionOf(text, 'html', { lines: '4', raw: true });
  assert.ok(raw.text.length <= tools.RANGE_LIMIT, `${raw.text.length} chars for one answer`);
  assert.equal(raw.truncated, true);
  assert.equal(raw.next, '4');
  assert.ok(raw.next_col > 1);
  // Following next/next_col rebuilds the line exactly.
  let rebuilt = '';
  let step = raw;
  let guard = 0;
  while (step && guard < 20) {
    rebuilt += step.text.split('\n')[0].replace(/^4\t/, '').replace(/ …\[\+[\d,]+ chars\]$/, '');
    if (!step.truncated) break;
    step = sectionOf(text, 'html', { lines: step.next, fromCol: step.next_col, raw: true });
    guard += 1;
  }
  assert.equal(rebuilt, lines[3]);
});

test('a data: URI is abbreviated by default, so the markup around it fits one read; --raw keeps it', () => {
  const text = prototype();
  const markup = sectionOf(text, 'html', { lines: '7-10' });
  assert.equal(markup.truncated, false);
  assert.match(markup.text, /^8\t<img alt="plate" src="data:image\/png;base64,iVBORw0KGgoiVBOR…\[\+[\d,]+ chars of data: URI\]">$/m);
  assert.match(markup.text, /^9\t<h2>Plates<\/h2>$/m);
  assert.equal(markup.abbreviated, 1);
  const raw = sectionOf(text, 'html', { lines: '7-10', raw: true });
  assert.equal(raw.truncated, true, 'the raw URI does not fit');
});

test('a range that starts past the end of the file is refused, not answered inverted', () => {
  const section = sectionOf('one\ntwo', 'text', { lines: '99' });
  assert.equal(section.error, 'lines_out_of_range');
  assert.equal(section.lines, 2);
  assert.deepEqual(sectionOf('one\ntwo', 'text', { lines: '2-99' }).ranges, [[2, 2]], 'an end past the last line stops at it');
});

test('--id over several parts: next carries every part not yet printed', () => {
  const lines = ['# Doc', ''];
  for (let part = 1; part <= 3; part += 1) {
    lines.push(`## Part ${part}`, '', `AC-big-01 appears in part ${part}.`);
    for (let i = 0; i < 70; i += 1) lines.push(`${paragraph(14)} ${part}-${i}`);
    lines.push('');
    lines.push(`## Spacer ${part}`, '');
    for (let i = 0; i < 40; i += 1) lines.push(`filler ${part}-${i}`);
    lines.push('');
  }
  const text = lines.join('\n');
  const first = sectionOf(text, 'markdown', { id: 'AC-big-01' });
  assert.equal(first.ranges.length, 3);
  assert.equal(first.truncated, true);
  // Following next from the first answer prints every line of every range once.
  const wanted = new Set(first.ranges.flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => a + i)));
  const seen = new Set();
  let step = first;
  for (let i = 0; i < 20 && step; i += 1) {
    for (const row of step.text.split('\n')) { const n = /^(\d+)\t/.exec(row); if (n) seen.add(Number(n[1])); }
    if (!step.truncated) break;
    step = sectionOf(text, 'markdown', { lines: step.next, fromCol: step.next_col || undefined });
  }
  assert.deepEqual([...wanted].filter((n) => !seen.has(n)), [], 'no line of the id\'s parts is left behind');
});

test('an HTML outline never takes the tags inside a script or a style for landmarks, and maps a large script in blocks', () => {
  const body = ['<!doctype html>', '<body>', '<main id="app"></main>', '<script>'];
  for (let i = 0; i < 400; i += 1) body.push(`  html += \`<h2>\${step${i}.title}</h2><section class="s${i}">\${esc(x)}</section>\`; // ${paragraph(4)}`);
  body.push('</script>', '</body>');
  const entries = tools.outlineOf(body.join('\n'), 'html');
  const titles = entries.map((entry) => entry.title);
  assert.ok(titles.includes('<main> app'));
  const script = entries.find((entry) => entry.title === '<script>');
  assert.ok(script, 'the script block itself is a part');
  const landmark = /^<(h[1-3]|section|main|header|footer|nav|aside|article|dialog|template|form|script|style)>/;
  const posing = entries.filter((entry) => entry.start > script.start && entry.start <= script.end && landmark.test(entry.title));
  assert.deepEqual(posing.map((entry) => entry.title), [], 'no tag inside the script is mapped as a landmark of the page');
  const blocks = entries.filter((entry) => entry.level === 3 && entry.start > script.start && entry.end <= script.end);
  assert.ok(blocks.length >= 2 && blocks.every((entry) => entry.chars <= tools.RANGE_LIMIT), 'a script larger than one read has places to start');
  assert.notEqual(titles[0], '<head>', 'a file without <head> does not get one in its map');
});

test('the outline\'s "more parts" line names the real file', () => {
  const entries = Array.from({ length: 60 }, (_, i) => ({ start: i + 1, end: i + 1, level: 3, title: `t${i}`, chars: 10 }));
  const lines = tools.formatOutline(entries, 'markdown', { limit: 10, file: 'C:/w/.aioson/context/prd-x.md' });
  assert.match(lines[lines.length - 1], /aioson read:find C:\/w\/\.aioson\/context\/prd-x\.md --query=/);
  assert.ok(!lines.some((line) => line.includes('<file>')));
});

test('read:find in a folder searches the live files first and leaves archive folders out unless --all, saying how many', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-read-find-'));
  try {
    fs.mkdirSync(path.join(dir, 'done', 'old'), { recursive: true });
    for (let i = 0; i < 450; i += 1) fs.writeFileSync(path.join(dir, 'done', 'old', `prd-${String(i).padStart(3, '0')}.md`), '## Notes\n\narchived note\n');
    fs.mkdirSync(path.join(dir, '_archived'), { recursive: true });
    fs.writeFileSync(path.join(dir, '_archived', 'prd-zzz.md'), '## Trial checkout upgrade\n\ntrial checkout upgrade archived\n');
    fs.writeFileSync(path.join(dir, 'prd-live.md'), '## Trial checkout upgrade\n\nThe trial checkout upgrade flow.\n');
    const walked = tools.folderFiles(dir);
    assert.deepEqual(walked.files.map((file) => path.basename(file)), ['prd-live.md']);
    assert.equal(walked.archived, 451);
    const all = tools.folderFiles(dir, { all: true });
    assert.equal(all.files.length, tools.MAX_FOLDER_FILES);
    assert.equal(path.basename(all.files[0]), 'prd-live.md', 'the files of the folder itself come before any subfolder');
    assert.ok(all.over > 0, 'the files past the cap are counted');
    const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, HOME: dir, USERPROFILE: dir } });
    const found = JSON.parse(run('read:find', '.', '--query=trial checkout upgrade', '--json').stdout);
    assert.equal(found.matches[0].file, 'prd-live.md');
    assert.equal(found.archived, 451);
    const plain = run('read:find', '.', '--query=trial checkout upgrade').stdout;
    assert.match(plain, /451 file\(s\) in archive folders \(done\/, _archived\/, abandoned\/, backups\/\) not searched — --all searches them/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('read:section --lines reads a file past the 20 MB document limit by streaming it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-read-huge-'));
  try {
    const file = path.join(dir, 'huge.jsonl');
    const row = `{"id":"x","pad":"${'y'.repeat(1000)}"}\n`;
    const fd = fs.openSync(file, 'w');
    for (let i = 0; i < 21 * 1024; i += 1) fs.writeSync(fd, i === 2 ? '{"id":"third"}\n' : row);
    fs.closeSync(fd);
    const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, HOME: dir, USERPROFILE: dir } });
    const section = JSON.parse(run('read:section', 'huge.jsonl', '--lines=3-4', '--json').stdout);
    assert.equal(section.ok, true, JSON.stringify(section).slice(0, 300));
    assert.match(section.text, /^3\t\{"id":"third"\}\n4\t\{"id":"x"/);
    // As text, the range is printed without the "larger than 20 MB" refusal before it.
    const plain = run('read:section', 'huge.jsonl', '--lines=3-3');
    assert.equal(plain.status, 0, plain.stderr);
    assert.doesNotMatch(plain.stderr, /larger than 20 MB/);
    assert.match(plain.stdout, /3\t\{"id":"third"\}/);
    const outline = JSON.parse(run('read:outline', 'huge.jsonl', '--json').stdout);
    assert.equal(outline.reason, 'too_large');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('read:outline, read:section and read:find answer through the CLI; a missing file exits 1', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-read-cli-'));
  try {
    fs.mkdirSync(path.join(dir, 'docs'));
    fs.writeFileSync(path.join(dir, 'docs', 'prd.md'), prd());
    fs.writeFileSync(path.join(dir, 'docs', 'other.md'), '## Notes\n\nnada aqui\n');
    const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, HOME: dir, USERPROFILE: dir } });
    const outline = JSON.parse(run('read:outline', 'docs/prd.md', '--json').stdout);
    assert.equal(outline.ok, true);
    assert.equal(outline.large, true);
    assert.ok(outline.entries.some((entry) => entry.title === 'Acceptance Criteria'));
    const section = JSON.parse(run('read:section', 'docs/prd.md', '--id=AC-x-03', '--json').stdout);
    assert.match(section.text, /AC-x-03/);
    const found = JSON.parse(run('read:find', 'docs', '--query=toggle branches', '--json').stdout);
    assert.equal(found.files, 2);
    assert.equal(found.matches[0].file, 'docs/prd.md');
    const text = run('read:section', 'docs/prd.md', '--lines=4-4');
    assert.match(text.stdout, /^# docs\/prd\.md — lines 4\n4\t# PRD — exemplo/);
    const missing = run('read:outline', 'docs/none.md', '--json');
    assert.equal(missing.status, 1);
    assert.equal(JSON.parse(missing.stdout).reason, 'not_found');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a file another process holds is one unreadable document, never a thrown read', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-read-busy-'));
  const file = path.join(dir, 'held.md');
  fs.writeFileSync(file, '# Held\n\nscope words here\n', 'utf8');
  const original = fs.readFileSync;
  fs.readFileSync = (target, ...rest) => {
    if (path.resolve(String(target)) === path.resolve(file)) {
      const error = new Error('resource busy or locked');
      error.code = 'EBUSY';
      throw error;
    }
    return original.call(fs, target, ...rest);
  };
  let doc;
  try { doc = tools.readDocument(file); } finally { fs.readFileSync = original; }
  assert.deepEqual(doc, { error: 'unreadable', code: 'EBUSY' });
});
