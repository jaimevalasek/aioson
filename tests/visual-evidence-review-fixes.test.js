'use strict';

// Re-measuring the same screen must leave the tracked feature evidence alone.
// Stamping measured_at was fixed earlier; what still dirtied it was the rest
// of the run in the report: the clone's absolute `root`, --advisory flipping
// mode/blocking/exitCode, the machine-wide design registry (the cross-project
// repetition hint, palette_repeat), and a clone checked out with CRLF line
// endings, whose prototype bytes differ from the committed ones.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeVisualReport, computeVisualInputFingerprint } = require('../src/lib/visual-evidence');

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const REPETITION = 'cross-project palette repetition / visual fingerprint: accent hue ~293° on a dark ground resembles recent project "other" (Δ0°, same hue family on the same ground pole) — a review hint';

function report(overrides = {}, metrics = {}) {
  return {
    generator: 'verify-artifact',
    kind: 'visual',
    slug: 'catalog',
    root: '/work/clone-a',
    mode: 'advisory',
    ok: true,
    blocking: false,
    verdict: 'pass',
    issues: [],
    warnings: ['origination without a draw: the palette came from the prior'],
    checks: [],
    metrics: { craft: { measured: true, active_levers: 4 }, fingerprint_recorded: true, ...metrics },
    input_fingerprint: { algorithm: 'sha256', digest: 'abc', files: [] },
    exitCode: 0,
    ...overrides
  };
}

test('the same measurement from another clone, mode or machine registry leaves the file as it was', (t) => {
  const file = path.join(tempDir(t, 'aioson-visual-evidence-'), 'visual-evidence.json');
  assert.equal(writeVisualReport(file, report()), true);
  const committed = fs.readFileSync(file, 'utf8');
  const sameScreen = [
    report({ root: '/work/clone-b' }),
    report({ mode: 'blocking', blocking: false, exitCode: 0 }),
    report({ warnings: [...report().warnings, REPETITION] }, { palette_repeat: { project: 'other', delta_deg: 0 }, fingerprint_recorded: false })
  ];
  for (const next of sameScreen) {
    assert.equal(writeVisualReport(file, next), false, JSON.stringify(next).slice(0, 200));
    assert.equal(fs.readFileSync(file, 'utf8'), committed);
  }
});

test('a changed measurement is written, with its own date', (t) => {
  const file = path.join(tempDir(t, 'aioson-visual-evidence-'), 'visual-evidence.json');
  writeVisualReport(file, report(), new Date('2026-01-01T00:00:00Z'));
  assert.equal(writeVisualReport(file, report({}, { craft: { measured: true, active_levers: 5 } }), new Date('2026-02-01T00:00:00Z')), true);
  const written = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(written.metrics.craft.active_levers, 5);
  assert.equal(written.measured_at, '2026-02-01T00:00:00.000Z');
  assert.equal(writeVisualReport(file, report({ warnings: [] })), true, 'a finding of the screen itself is the measurement');
});

test('a prototype checked out with CRLF endings has the fingerprint of its LF bytes', (t) => {
  const make = (eol) => {
    const root = tempDir(t, 'aioson-visual-fingerprint-');
    const owned = path.join(root, '.aioson', 'briefings', 'catalog');
    fs.mkdirSync(owned, { recursive: true });
    const lines = ['<!doctype html>', '<html><head><link rel="stylesheet" href="site.css"></head>', '<body><h1>Catalog</h1><img src="logo.png" alt="logo"></body></html>', ''];
    fs.writeFileSync(path.join(owned, 'prototype.html'), lines.join(eol));
    fs.writeFileSync(path.join(owned, 'site.css'), ['h1 { color: red; }', ''].join(eol));
    fs.writeFileSync(path.join(owned, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    return computeVisualInputFingerprint(root, 'catalog');
  };
  const lf = make('\n');
  const crlf = make('\r\n');
  assert.equal(crlf.digest, lf.digest);
  assert.deepEqual(crlf.files.map((file) => file.path), lf.files.map((file) => file.path));
  assert.ok(lf.files.some((file) => file.path.endsWith('site.css')), 'the linked stylesheet is an input');
  assert.ok(lf.files.some((file) => file.path.endsWith('logo.png')), 'a binary input is hashed as is');
});
