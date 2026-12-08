'use strict';

// tail -n N is measured from the end of the file: the read guard judges a
// `tail` over a large .aioson/ file by these lengths, so an off-by-one let
// the largest lines through unmeasured.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { tailLengths } = require('../src/lib/read-stream');

function tempFile(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-tail-'));
  const file = path.join(dir, 'x.md');
  fs.writeFileSync(file, body, 'utf8');
  return file;
}

test('the last N lines of a file ending in a newline are the last N real lines', () => {
  const file = tempFile(`${'a'.repeat(10)}\n${'b'.repeat(20)}\n${'c'.repeat(30)}\n`);
  assert.deepEqual(tailLengths(file, 1), [30]);
  assert.deepEqual(tailLengths(file, 2), [20, 30]);
  assert.deepEqual(tailLengths(file, 5), [10, 20, 30]);
});

test('a file without a final newline and CRLF endings measure the same lines', () => {
  assert.deepEqual(tailLengths(tempFile('aa\nbbbb\ncccccc'), 2), [4, 6]);
  assert.deepEqual(tailLengths(tempFile('aa\r\nbbbb\r\ncccccc\r\n'), 2), [4, 6]);
});

test('tail -n 0 prints nothing', () => {
  assert.deepEqual(tailLengths(tempFile('aa\nbb\n'), 0), []);
});

test('a walk that stops mid-file still measures whole lines', () => {
  // Over one 1 MiB block: the backward walk stops before the start of the file.
  const big = `${'x'.repeat(1100 * 1024)}\n${'y'.repeat(5000)}\n${'z'.repeat(7000)}\n`;
  assert.deepEqual(tailLengths(tempFile(big), 2), [5000, 7000]);
  assert.deepEqual(tailLengths(tempFile(big), 1), [7000]);
});
