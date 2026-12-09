'use strict';

/**
 * Commit-message checks shared by `verify:artifact --kind=commit-message`
 * (advisory, after the fact) and `commit:apply` (before the commit, where a
 * finding sends the draft back to the agent instead of into an amend).
 * Every check reads the text alone, so none of them needs a human to judge.
 */

/** The message as git will store it: LF line ends, no trailing blanks, one final newline. */
function normalizeCommitMessage(raw) {
  const lines = String(raw || '').replace(/\r\n?/g, '\n').split('\n').map((line) => line.replace(/\s+$/, ''));
  while (lines.length > 0 && !lines[0]) lines.shift();
  while (lines.length > 0 && !lines[lines.length - 1]) lines.pop();
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

function commitSubject(message) {
  return (String(message || '').replace(/^\s+/, '').split('\n')[0] || '').trim();
}

/** Conservative, low-false-positive commit-subject checks. Returns issue list. */
function evaluateCommitMessage(message) {
  const issues = [];
  const subject = commitSubject(message);
  if (!subject) {
    issues.push('empty commit subject');
    return issues;
  }
  if (/^(`{3,}|~{3,})/.test(subject)) {
    issues.push('the message is wrapped in a Markdown fence — write the bare message');
    return issues;
  }
  if (subject.length > 72) issues.push(`subject is ${subject.length} chars — keep it <= 72 (ideally <= 50)`);
  if (/[.]$/.test(subject)) issues.push('subject ends with a period — drop it');
  if (/^(wip|stuff|misc|various|things|update|updates|changes|tweaks?|minor)$/i.test(subject)) {
    issues.push(`subject is a single vague word: "${subject}"`);
  }
  if (/^(fix|update|change|tweak|adjust)\s+(it|this|that|stuff|things?|bugs?|code|tests?)$/i.test(subject)) {
    issues.push(`subject is vague: "${subject}" — say what changed and why`);
  }
  return issues;
}

/**
 * Advice that needs context to be right (a project may follow another
 * convention; a mass rename needs no body), so it never blocks.
 */
function adviseCommitMessage(message, { fileCount = 0 } = {}) {
  const advice = [];
  const subject = commitSubject(message);
  if (subject && !/^[a-z]+(?:\([^)]+\))?!?: \S/.test(subject)) {
    advice.push('subject is not in Conventional Commits form (type(scope): description)');
  }
  const body = String(message || '').split('\n').slice(1).join('\n').trim();
  if (!body && fileCount > 2) advice.push(`${fileCount} files change and the message has no body`);
  return advice;
}

module.exports = { normalizeCommitMessage, commitSubject, evaluateCommitMessage, adviseCommitMessage };
