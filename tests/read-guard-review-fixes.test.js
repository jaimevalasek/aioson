'use strict';

// A final newline ends the last line; it opens no new one. Counted as a line,
// the empty piece after it shifted every window taken from the end: `tail -n 1`
// of a guarded file (12 KB to 8 MB) whose last line is huge measured that
// empty piece, and the guard let the whole line through. The fix for files
// past 8 MB (read-stream tailLengths) never reached this path. Measured here
// through judgeRead, on every host spelling of "the last line".

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { judgeRead } = require('../src/lib/read-guard');

const REL = '.aioson/context/big-notes.md';
const nobody = async () => null;

function project(t, body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-read-guard-tail-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.aioson', 'context'), { recursive: true });
  fs.writeFileSync(path.join(root, REL), body);
  return root;
}

const judge = (root, tool, command) => judgeRead({ tool_name: tool, cwd: root, tool_input: { command } }, { resolveAgent: nobody, host: 'claude', env: {} });

const LAST_LINE_READS = [
  ['Bash', `tail -n 1 ${REL}`],
  ['Bash', `cat ${REL} | tail -n 1`],
  ['PowerShell', `Get-Content ${REL} -Tail 1`]
];

test('the last line of a mid-size guarded file is measured as that line, final newline or not', async (t) => {
  for (const ending of ['\n', '\r\n', '']) {
    const root = project(t, `# notes${ending || '\n'}small line${ending || '\n'}${'x'.repeat(50000)}${ending}`);
    for (const [tool, command] of LAST_LINE_READS) {
      const verdict = await judge(root, tool, command);
      assert.ok(verdict, `${tool} ${command} with ${JSON.stringify(ending)} ending passed`);
      assert.ok(verdict.returned >= 50000, `${command}: returned ${verdict.returned}`);
    }
  }
});

test('a small last line after a huge one still passes, final newline or not', async (t) => {
  for (const ending of ['\n', '']) {
    const root = project(t, `# notes\n${'x'.repeat(50000)}\nshort tail line${ending}`);
    for (const [tool, command] of LAST_LINE_READS) {
      assert.equal(await judge(root, tool, command), null, `${tool} ${command} with ${JSON.stringify(ending)} ending`);
    }
  }
});
