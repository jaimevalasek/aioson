---
description: "QA verdict file shape — the qa-report-{slug}.md frontmatter and the machine-checkable evidence Gate D parses (CAP/AC table, commands, labeled production smoke)."
agents: [qa]
task_types: [qa-report, verification, output-contract]
triggers: [qa report, qa-report, writing the QA report, evidence table, verdict file]
---

# QA verdict evidence shape

Load this immediately before writing `.aioson/context/qa-report-{slug}.md`. The kernel's Output contract lists the required sections and when the verdict is `fail`; this file is the exact shape `gate:check --gate=D` and `ac:test-audit` read.

## Frontmatter

```yaml
---
feature: {slug}
verdict: pass
verified_at: {iso-timestamp}
production_entry: exact command/window/route
---
```

`verdict` is `pass`, `fail`, `blocked`, `awaiting_validation` or `accepted_with_followups`. Read `.aioson/docs/delivery-followups.md` for eligibility, external evidence and handoff. Only a reproducible bounded implementation defect should return to DEV.

## Minimal machine-checkable evidence shape

```markdown
## CAP/AC evidence table
| CAP | AC | Result | Evidence |
|---|---|---|---|
| CAP-example | AC-example-01 | PASS | `exact focused command` plus observed production behavior |

## Commands executed and results
- `exact command`: PASS (exit code 0)

## Production-path smoke
- Entry: exact normal command/window/route
- Trigger: exact user/system action
- Real boundary: real handler/API/IPC/persistence boundary reached
- State change: concrete persisted or externally observable change
- Visible result: concrete result observed by the user/operator
```

One concrete `PASS` row for every required AC; a row whose evidence is only a planned path, a file's presence, or a test count is not evidence. A browser walkthrough's report path is valid smoke evidence when its steps carry the AC ids and a `boundary`.

## Correction packet (FAIL)

A FAIL caused by a bounded implementation defect carries one entry per finding in the QA report — the mirror of tester's correction-packet shape, and exactly what `workflow:next --complete=qa` forwards to Dev:

- the `AC-*` id;
- on a repeated round, the `Origin`: `open` (an earlier finding that still reproduces), `regression` (the last correction caused it) or `new` (it was already there and is seen only now);
- the `Severity`;
- the exact reproduction command;
- expected vs observed behavior;
- the suspected paths;
- what was `Missing`: the information that would have prevented the defect, as `<place>:<short-name>`. The place is where it should have been written: `briefing`, `prd`, `plan` or `rule` (a convention of the project nobody wrote down). `none` when it was written and the code just got it wrong, the usual case. Name the gap, not this defect (`rule:double-submit`, `plan:second-test-account`), and reuse a name the review lines list when it is the same gap: the second feature with it makes the closing ask the owner for a rule.

```markdown
## Correction packet
| # | AC | Origin | Severity | Reproduction | Expected | Observed | Suspected paths | Missing |
|---|---|---|---|---|---|---|---|---|
| 1 | AC-example-01 | regression | High | `exact command` | the saved value | the previous value | src/example.js | none |
| 2 | AC-example-02 | new | Medium | `exact command` | one order | two orders | src/form.js | rule:double-submit |
```

The packet of the current round comes first in the report; earlier ones stay below it. `workflow:next` reads this table: a repeated round whose findings are all `new` and none Critical/High starts no correction. Before calling something `new` a defect, reproduce it by the product's own path and check your probe: a probe that cuts a word, a stale build or another base measures itself.

When the same `AC-*` fails again, one more example will not close it. The packet names the class (every case of the rule) and the source of truth to compare with, DEV covers it with a test that enumerates the cases, and QA replays that sweep.

Prose-only findings are not a valid FAIL report.
