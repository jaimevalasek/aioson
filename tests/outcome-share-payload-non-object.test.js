'use strict';

/**
 * lintPayload is the blocking check before a send: a data block that parses
 * to JSON but not to an object (null, a number, a string, an array, a
 * boolean) is a malformed payload like any other — a lint error that says
 * so, never a TypeError out of the check (OBS-f0090b: `null` threw).
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { lintPayload } = require('../src/lib/outcomes/share-payload');

const FENCE_OPEN = '```json aioson-outcomes';

function withBlock(json) {
  return ['# aioson: shared results', '', FENCE_OPEN, json, '```', ''].join('\n');
}

test('a data block that is valid JSON but not an object is a lint error, never a TypeError', () => {
  for (const json of ['null', '42', '"text"', '[]', '[{"format":"aioson-outcomes"}]', 'true']) {
    let result;
    assert.doesNotThrow(() => { result = lintPayload(withBlock(json)); }, json);
    assert.equal(result.ok, false, json);
    assert.equal(result.payload, null, json);
    assert.deepEqual(result.errors, ['the data block is not a JSON object'], json);
  }
});

test('the malformed payloads that already failed keep their errors', () => {
  assert.deepEqual(lintPayload(withBlock('{not json')).errors, ['the data block is not JSON']);
  assert.deepEqual(lintPayload('no block here').errors, ['exactly one aioson-outcomes data block is required']);
  const empty = lintPayload(withBlock('{}'));
  assert.equal(empty.ok, false);
  assert.ok(empty.errors.includes('format/version') && empty.errors.includes('deliveries count'), empty.errors.join());
});
