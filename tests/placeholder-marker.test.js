'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { hasPlaceholderMarker } = require('../src/lib/placeholder-marker');

test('a marker left by a template is found', () => {
  for (const text of ['TODO: write the proof', 'evidence (TODO)', 'TBD', 'tbd after the deploy', 'todo', '`todo`', '- todo:'.slice(2), 'Todo...']) {
    assert.equal(hasPlaceholderMarker(text), true, text);
  }
});

test('the word for "every" in Portuguese and Spanish, and words that end in it, are not markers', () => {
  for (const text of [
    'todo trecho da tela está no texto copiado', 'Todo marco tem data, descrição e marca', 'todos os 61 critérios', 'O método salva o valor',
    'MÉTODO de pagamento', 'todo: cada item aparece uma vez', 'todo el contenido se guarda', '', null, undefined
  ]) assert.equal(hasPlaceholderMarker(text), false, String(text));
});
