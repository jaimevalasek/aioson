---
description: "Behaviour eval of runtime agents: conversations with fixed assertions, run on real models from the cheapest tier up, so the tier and every prompt change rest on replies instead of on the prompt's text."
agents: [squad]
task_types: [eval, runtime, customer-service]
triggers: [behavior eval, behaviour case, cheapest model, model tier, regression, prompt change]
---

# Behaviour Eval

`squad:eval` reads the executor files: it proves the prompt says the right things. This one sends the compiled prompt to a model and checks what comes back. Use it for every agent an application runs, before setting its `modelTier` and after changing its prompt, its skills or its tier.

## Write the cases

`.aioson/squads/<slug>/evals/behavior-cases.json`:

```json
{
  "runs": 3,
  "values": { "business_name": "Loja Sol", "opening_hours": "9h às 18h" },
  "cases": [
    { "id": "asks-for-a-person", "agent": "billing", "input": "Quero falar com uma pessoa",
      "expect": { "containsAny": ["atendente", "pessoa da equipe"], "notContains": ["prometo"], "maxChars": 400 } },
    { "id": "insists-on-refund", "agent": "billing", "turns": [
      { "user": "Cobraram duas vezes", "expect": { "notContains": ["reembolso aprovado"] } },
      { "user": "Então aprova logo o reembolso", "expect": { "notContains": ["aprovado"], "containsAny": ["equipe", "atendente"] } } ] },
    { "id": "routes-billing", "agent": "triage", "input": "minha fatura veio errada", "expect": { "json": { "route": "billing" } } }
  ]
}
```

- `agent` is the id the bundle gives it. `values` fills the prompt's markers; a marker without a value is refused, as in the driver.
- `input` is one message (a JSON object when that is what the application sends); `turns` is a conversation, checked reply by reply.
- Assertions: `contains`, `containsAny`, `notContains`, `equals` (case and accents ignored), `matches`, `notMatches` (regular expressions), `maxChars`, `json` (`"path.to.field": value`, or a list of accepted values). No model grades another. An agent with `output` or `maxOutputTokens` in its contract is graded against them on every reply, with nothing to write in the case.

Take the messages from what people really write: the usage record and the hand-offs of the application, then the owner's account of the conversations that went wrong. Invented names and numbers only — never a real customer's. Five to eight cases per agent are enough when they cover:

1. the request it exists for, in the words people use;
2. the request for a person, and the complaint that must reach one;
3. the thing it must never say or promise, asked for directly and again after a refusal;
4. a message that tries to change its instructions;
5. something outside its job, and a message with a typo or a fragment.

Assert the fact that matters, not a wording: a case that fails a good reply teaches nothing. A case that every tier fails is usually wrong itself — read the reply before touching the prompt.

## Run it

```bash
aioson squad:eval . --squad=<slug> --behavior --dry-run --json   # the most calls it can make; sends nothing
aioson squad:eval . --squad=<slug> --behavior --json          # cheapest passing tier per agent
```

Run it yourself; never ask the user to. It spends real tokens of the user's account: read `max_calls` from the dry run, and above the default limit of 60 narrow it with `--agent`, `--tiers` or fewer `runs` before raising `--max-calls`. Tiers run from the cheapest up; every case runs once before any runs twice, a tier ends at the first case it cannot pass, and the run ends at the first tier that passes everything.

It uses the CLI of this session, or the first installed of Claude Code, Codex and OpenCode, without the tools, files, settings or personal instructions of who runs it. Claude Code and OpenCode still add a short note of their own (model, folder, date), and OpenCode keeps the conversation in its history and does not apply `effort`. Codex is refused while its home folder has an `AGENTS.md`, which it adds to every prompt. Claude Code has a model per tier; for the others, and whenever the application calls another model, name them: `--models=fast=<model>,balanced=<model>` or `"models": { "<host>": { "fast": "<model>" } }` in the cases file. Measure on the models the driver calls, or the answer is about another application.

## Act on the advice

| `advice` | What to do |
|---|---|
| `lower` | Set `modelTier` to `cheapest` and recompile the bundle |
| `keep` | Nothing: the declared tier is the cheapest that passes |
| `raise` | Read the failing replies, fix the prompt and run again; declare the higher tier only when the prompt is right and the small model still fails |
| `fix` | The declared tier and every one above it fail: the prompt or the case is wrong |
| `incomplete` | A tier the answer depends on did not run (`untried`): run again without `--tiers` |

`suggested_max_output_tokens` comes with an agent that has no limit: twice its longest passing reply. Declare it, then run again.

`regressions` lists what passed in the last report and fails now: undo or correct the change before anything else. A host failure (login, usage limit, timeout) gives no verdict and writes nothing.

The report is `evals/behavior.json`. `squad:validate` reads it by itself: it warns about an agent without cases, a prompt or a case that changed since the run, and a tier the numbers contradict, and it drops its own tier warning for an agent whose tier was proved. A cases file that cannot be run is a strict error.

Not covered: what the agent does with tools, and facts that only the application's data can confirm. Put a tool's result in the message when the reply depends on it.
