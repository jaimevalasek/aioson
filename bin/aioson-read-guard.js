#!/usr/bin/env node
'use strict';

// PreToolUse hook (Claude Code: Read, Bash, PowerShell): refuses a read that
// would print more than 12k chars of a data file under `.aioson/` and answers
// with the file's outline (src/lib/read-guard.js). Its own entry point, not a
// `aioson` subcommand: it runs before every Read, so it loads two modules
// instead of the CLI. Always exits 0 — a hook never breaks the session.

require('../src/lib/read-guard').runReadGuardHook().finally(() => {
  process.exitCode = 0;
});
