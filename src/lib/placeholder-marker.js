'use strict';

// The marker a template leaves behind in text a person or an agent was meant
// to finish. It counts in capitals, or alone as the whole value. In lower case
// it is an ordinary word: "todo" is "every" in Portuguese and Spanish, and it
// ends "método" (`\b` sees a boundary after an accented letter). Read without
// regard to case, QA evidence such as "todo trecho da tela está no texto
// copiado" was refused as unfinished and the delivery could not be handed over.
const MARKER = /(?<![\p{L}\p{N}_])(?:TODO|TBD|tbd)(?![\p{L}\p{N}_])/u;
const WHOLE_VALUE = /^[\s`*_[(<]*todo[\s`*_\])>]*[.:…-]*\s*$/i;

function hasPlaceholderMarker(value) {
  const text = String(value ?? '');
  return MARKER.test(text) || WHOLE_VALUE.test(text);
}

module.exports = { hasPlaceholderMarker };
