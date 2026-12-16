---
description: "Squad runtime agents — executors whose prompts an application sends to a model: driver block, markers, model tier per step, the compiled bundle, and what the application must measure."
agents: [squad]
task_types: [runtime, driver, customer-service]
triggers: [app runtime, driver, chatbot, customer service, atendimento, system prompt]
---

# Squad Runtime Agents

Load when an application — a chat channel, an API, a scheduled job — will send this squad's prompts to a model. The squad owns the definition; the application is the **driver** (`.aioson/rules/squad-driver-pattern.md`). A prompt that runs on every customer message is paid on every message, so its size, its model and its failure modes are design decisions, not leftovers.

## Declare the driver

Add `driver` to `squad.manifest.json`:

```json
"driver": {
  "variables": ["business_name", "opening_hours"],
  "agents": [
    { "executor": "triage", "id": "triage", "audience": "system", "modelTier": "fast" },
    { "executor": "billing-attendant", "id": "billing", "audience": "customer" }
  ]
}
```

- `agents`: only the executors the application runs. Executors that author, review or evaluate inside a session stay out. Omit the list when every LLM executor is a runtime agent.
- `variables`: every `{{marker}}` the application fills at call time. A marker a prompt uses and the list omits is a strict error — it would reach the reader as literal text.
- `audience`: `customer` when a person outside the company reads the answer.
- `modelTier` here overrides the executor's tier for the application.

## Shape the prompt for repetition

1. **Stable text first, per-call text last.** Identity, rules, examples and reference material do not change between calls; the customer's message and the filled markers do. A provider caches a prefix only when it is byte-identical and above a minimum length, so a marker in the first paragraph makes the whole prompt uncacheable.
2. **One job per runtime agent.** Deciding where a message goes and answering it are two prompts: the first is short and runs on the `fast` tier, the second carries the domain.
3. **Examples over adjectives.** Two or three real exchanges in the target voice fix tone better than a paragraph describing it. Keep them free of prices, phone numbers, names and anything else a marker should fill.
4. **Say what the agent never does, and what happens instead.** Every refusal names the next step: who answers, through which channel.
5. **No authoring residue.** Frontmatter and comments are stripped by the bundle; a correction typed mid-sentence, a note to yourself or an unreplaced stub is read by the model as an instruction.

## Customer-facing agents

A `customer` agent's prompt states, in its own words:

- when the conversation leaves the model — the customer asks for a person, the topic is a complaint, a cancellation, a legal or health risk, a payment dispute, or the agent failed twice to resolve it;
- who receives it and what the customer is told meanwhile;
- which facts it may state (the ones the application supplies through markers or retrieved context) and that anything else is "I will confirm", never an invention;
- which decisions belong to a person (prices, exceptions, promises with a date).

Route before answering: a `triage` agent that returns one label from a closed list, with "send to a person" as the answer for anything uncertain, is cheaper and safer than a single agent that does both. Breadth of the answering agents still follows `domain-breadth.md`.

## Model tier per step

- `fast`: routing, triage, classification, extraction, formatting, short summaries — closed output, cheap to verify.
- `balanced`: the answering agent of a known domain.
- `powerful`: only where a wrong answer is expensive and a smaller model was measured failing.

`squad:validate` flags a mechanical step on `powerful` and a squad whose every executor sits there.

## Compile, then let the application load the bundle

```bash
aioson squad:runtime . --squad=<slug>            # writes .aioson/squads/<slug>/runtime/bundle.json
aioson squad:runtime . --squad=<slug> --check    # exit 1 when the bundle no longer matches the package
aioson squad:runtime . --squad=<slug> --no-persist --json   # measure only
```

The bundle holds, per runtime agent: the clean system prompt, its declared skills, the markers it uses, the model tier, the estimated tokens of one call and the tokens of the stable prefix (the text before the first marker). The application joins the skills to the system prompt and fills every marker there before the call (`.aioson/rules/squad-driver-pattern.md`). An agent whose prompt cannot be read, or a skill file that is not text in a `.md`, `.markdown` or `.txt` file inside the squad folder, is refused and nothing is written; prompts and skills are saved as UTF-8. `driver.bundle` moves the bundle to where the application loads it: any project `.json` path — never under `.git/` or `node_modules/`, inside `.aioson/` only the squad's `runtime/` folder, and never over an existing file that is not this squad's bundle. The command also reports whether that prefix clears the cache floor (`--cache-floor=<tokens>`, default 1024); a short prompt is cheap and gets no advice, a long one whose first marker sits early is told to move it. It is deterministic — the same package yields the same bytes — so the application runs `--check` in its own pipeline and never ships prompts older than the package. A stale bundle is a strict `squad:validate` error.

Report to the user, per agent: tokens per call, tier, and whether the prefix is cacheable. Those three numbers are the cost of the squad in production.

## What the application owes back

The squad cannot see production. Record in `docs/design-doc.md` what the driver must measure so the next revision works from numbers: input, output and cached tokens per call and per agent; how often each agent hands off to a person; how often a person corrects or reopens an answer. Treat a prompt change without those numbers as unverified.

A worker of this squad that calls a model returns the provider's usage in its JSON output (`usage: { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, model }`, or the `prompt_tokens`/`completion_tokens` form; an array when it made several calls). Against `budget`, each attempt that reported usage is charged what it measured instead of its dispatch estimate; an attempt that reported nothing, failed or is still running stays charged at its estimate. The measurement is kept per executor in `token-usage.json`.
