---
name: harness-validate
description: Harness contract — @dev proves each criterion with its command, and the Validator (@validator) is called only for a criterion no command answers. Use only when the feature's approved plan already declares a harness contract; never create one by project size.
agents: [dev, validator]
task_types: [harness-validation]
triggers: [harness, harness-contract, validator review, validacao por contrato]
---

# Skill: Harness contract

> **Use:** features whose approved plan declares a harness contract.
> **Agents:** @dev, @validator.

## Who answers each criterion

| Criterion | Who answers | When |
|---|---|---|
| has a `verification` command, or `must_match` / `must_not_match` | the command, run by `aioson harness:check` | at every gate, on the code as it is |
| has neither | the Validator, in a fresh context | once, when QA approves |

With every criterion answered by a command, nobody calls the Validator: the gates close the contract from the checks. `workflow:next --complete=qa` and `feature:close` name the criteria that need it when some do. A refusal the Validator gave about something no command covers (`contract-integrity`) stands until the contract is repaired and the Validator answers again.

## @dev workflow

1. When the approved plan declares a harness and `.aioson/plans/<slug>/harness-contract.json` is missing: `aioson harness:init . --slug=<slug>`.
2. Give every criterion a command. One without it costs a run of the Validator in each delivery.
3. After a slice, run what it touched: `aioson harness:check . --slug=<slug> --changed`. Fix what is red and run it again.
4. Never mark the feature `done` by hand in `features.md`.

## When the Validator is needed

```bash
aioson harness:validate . --slug=<slug>
```

It writes the prompt; run it in a fresh, isolated context (a sub-agent or another session), never in the one that implemented. The verdict goes to `progress.json`. After repeated failures (`error_streak_limit`) the circuit opens and the work waits for the owner. Never explain your code to the Validator in comments: it judges the files and the contract.

## References

- Doc: `.aioson/docs/integrations/harness-engineering.md`
- CLI: `harness:init`, `harness:check`, `harness:validate`
