'use strict';

/**
 * Commit-message checks shared by `verify:artifact --kind=commit-message`
 * (advisory, after the fact) and `commit:apply` (before the commit, where a
 * finding sends the draft back to the agent instead of into an amend).
 * Every check reads the text alone, so none of them needs a human to judge.
 */

/**
 * The text of a message file as editors and shells write it: UTF-8 with or
 * without a byte-order mark, or UTF-16 with its mark (Windows PowerShell 5.1
 * `Out-File` and `>` write UTF-16LE). Returns { text } or { error } — a NUL
 * byte left after decoding (UTF-16 without a mark, a binary file) is refused
 * here, because git cannot store it in a commit message.
 */
function decodeCommitMessageFile(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer || ''), 'utf8');
  let text;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    text = bytes.subarray(2).toString('utf16le');
  } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    const body = Buffer.from(bytes.subarray(2, 2 + ((bytes.length - 2) & ~1)));
    text = body.swap16().toString('utf16le');
  } else {
    text = bytes.toString('utf8');
  }
  text = text.replace(/^\uFEFF/, '');
  if (text.includes('\u0000')) {
    return { error: 'the message file has NUL bytes (UTF-16 without a byte-order mark, or not text) — save it as UTF-8' };
  }
  return { text };
}

/** The message as git will store it: no byte-order mark, LF line ends, no trailing blanks, one final newline. */
function normalizeCommitMessage(raw) {
  const lines = String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n').map((line) => line.replace(/\s+$/, ''));
  while (lines.length > 0 && !lines[0]) lines.shift();
  while (lines.length > 0 && !lines[lines.length - 1]) lines.pop();
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

// Git's subject is the whole first paragraph, its lines joined by a space; the
// body starts after the first blank line.
function splitParagraphs(message) {
  const text = String(message || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/^\s+/, '');
  const [first = '', ...rest] = text.split(/\n[ \t]*\n/);
  return { lines: first.split('\n').map((line) => line.trim()).filter(Boolean), body: rest.join('\n\n').trim() };
}

function commitSubject(message) {
  return splitParagraphs(message).lines.join(' ');
}

const FENCE_LINE = /^[ \t]*(?:`{3,}|~{3,})/m;
const CONVENTIONAL_PREFIX = /^[a-z]+(?:\([^)]*\))?!?:\s*/i;
const VAGUE_WORD = /^(?:wip|stuff|misc|various|things|update|updates|changes|tweaks?|minor|ajustes?|corre[çc](?:[ãa]o|[õo]es)|melhorias?|atualiza[çc](?:[ãa]o|[õo]es)|mudan[çc]as?|altera[çc](?:[ãa]o|[õo]es)|coisas|v[áa]rios|diversos)$/iu;
const VAGUE_PHRASE = [
  /^(?:fix|update|change|tweak|adjust)\s+(?:it|this|that|stuff|things?|bugs?|code|tests?)$/i,
  /^(?:corrig[ei]r?|ajustar?|atualizar?|mudar?|alterar?|arrumar?)\s+(?:isso|isto|aquilo|coisas|bugs?|c[óo]digo|testes?|erros?)$/iu,
  /^(?:(?:pequen[oa]s|v[áa]ri[oa]s|divers[oa]s|algum[ae]s)\s+)?(?:ajustes|corre[çc][õo]es|melhorias|atualiza[çc][õo]es|mudan[çc]as|altera[çc][õo]es)(?:\s+(?:gerais|divers[oa]s|v[áa]ri[oa]s|pequen[oa]s|menores))?$/iu
];

// A subject (or the description after `type(scope):`) that names no change.
function vaguenessIssue(subject) {
  for (const candidate of new Set([subject, subject.replace(CONVENTIONAL_PREFIX, '')])) {
    if (VAGUE_WORD.test(candidate)) return `subject is a single vague word: "${subject}"`;
    if (VAGUE_PHRASE.some((pattern) => pattern.test(candidate))) return `subject is vague: "${subject}" — say what changed and why`;
  }
  return null;
}

// What wraps the message instead of being it: a Markdown fence, or a preamble
// line ("Commit message:") in front of the real text.
function wrapperIssue(message, subject) {
  if (/^(`{3,}|~{3,})/.test(subject)) return 'the message is wrapped in a Markdown fence — write the bare message';
  if (!/:$/.test(subject)) return null;
  return FENCE_LINE.test(message)
    ? `the subject "${subject}" is a preamble and the message sits in a Markdown fence below it — write the bare message`
    : `subject ends with a colon ("${subject}") — it reads as a preamble; write the subject itself`;
}

/** Conservative, low-false-positive commit-subject checks. Returns issue list. */
function evaluateCommitMessage(message) {
  const text = String(message || '');
  if (text.includes('\u0000')) return ['the message has NUL bytes (UTF-16 without a byte-order mark?) — save it as UTF-8'];
  const { lines } = splitParagraphs(text);
  const subject = lines.join(' ');
  if (!subject) return ['empty commit subject'];
  const wrapper = wrapperIssue(text, subject);
  if (wrapper) return [wrapper];
  const issues = [];
  if (lines.length > 1) {
    issues.push(`the subject runs over ${lines.length} lines with no blank line after the first — git joins them into one subject; put a blank line before the body`);
  }
  if (subject.length > 72) issues.push(`subject is ${subject.length} chars — keep it <= 72 (ideally <= 50)`);
  if (/[.]$/.test(subject)) issues.push('subject ends with a period — drop it');
  const vague = vaguenessIssue(subject);
  if (vague) issues.push(vague);
  return issues;
}

/**
 * Advice that needs context to be right (a project may follow another
 * convention; a mass rename needs no body), so it never blocks.
 */
function adviseCommitMessage(message, { fileCount = 0 } = {}) {
  const advice = [];
  const { lines, body } = splitParagraphs(message);
  const subject = lines.join(' ');
  if (subject && !/^[a-z]+(?:\([^)]+\))?!?: \S/.test(subject)) {
    advice.push('subject is not in Conventional Commits form (type(scope): description)');
  }
  if (!body && fileCount > 2) advice.push(`${fileCount} files change and the message has no body`);
  return advice;
}

module.exports = { decodeCommitMessageFile, normalizeCommitMessage, commitSubject, evaluateCommitMessage, adviseCommitMessage };
