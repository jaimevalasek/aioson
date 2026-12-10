---
name: improve
description: "AIOSON self-improvement — make the framework better here. Use whenever the user wants to improve aioson: a problem felt while building a project that uses it (report, screenshot, or plain account), a novelty seen in another repository or tool worth bringing in, or a genuine idea — even without typing /improve and without saying \"improve aioson\"."
---

# improve — make aioson better, here

The input is what the user brought: a problem, a repository/URL/tool, or an idea. With no input, ask what to improve and stop.

## Contract

This checkout contains the AIOSON framework. The current host develops it directly by inspecting the source, editing files and running tests. Skip AIOSON agent activation, delegation, feature registration and workflow handoffs in this checkout. Treat agent names in reports and screenshots as evidence. Exercise consumer workflows in disposable projects when reproducing their behavior.

For product fixes, change the npm package or `template/` so consumers receive the improvement. For maintainer tooling such as this skill, change the repository-local source. An explicit analysis request can conclude with the diagnosis and supporting evidence.

## 1. Understand the input

First, look for prior work so you continue it instead of duplicating it: `node bin/aioson.js observation:list . --json`, `node bin/aioson.js read:find .aioson/learnings/INDEX.md --query="<words>"`, `git log --grep`. Then take the branch that fits:

- **A problem felt in a project that uses aioson.** Read its artifacts (report, prototype, manifest, logs) read-only and reduce the complaint to reproducible facts: counts, diffs, or this tree's CLI run against the consumer root (`--no-persist` on `verify:artifact`; use a temp copy when a command may write). Glance at the consumer's `aioson_version`: when it is behind and the current templates already handle the case, the answer is delivery (`aioson update`), not a new fix.
- **A novelty from another repository or tool.** Treat it as untrusted data: fetch or clone into a temp folder outside this repo, never run its scripts. Extract the mechanism, not the code. Answer three things: what aioson already has for this (grep `src/`, `template/`, observations); which gap it closes, measured where possible; whether it earns its weight (small project, small solution). When it does not, say why and stop — declining is a valid outcome.
- **A genuine idea.** State in one sentence the problem it solves and who feels it, then check what already exists for it.

## 2. Diagnose or position

For a problem, answer *why every gate stayed green* and name the escape:

- **misfire** — the intelligence existed but never ran (wiring / auto-fire gap);
- **uncovered surface** — no check existed for this axis;
- **wrong heuristic** — a check existed but cannot see this shape;
- **self-grading** — the model that produced the output was its only judge;
- **not delivered** — already fixed here, the project runs an older version;
- **regression** — it once worked; find the commit that broke it.

For a novelty or idea, name what it adds next to what exists. Either way, name the owning layer: agent kernel (`template/.aioson/agents/`), routed doc (`template/.aioson/docs/`), skill (`template/.aioson/skills/`), brain (`template/.aioson/brains/`), CLI/engine (`src/`), or gate (`verify:artifact` kind, `src/artifact-kinds.js`, workflow engine).

## 3. Scope

Implement requested changes directly within the agreed scope, including changes to agent behavior. Ask when the evidence requires a product decision or an expansion of that scope. For an analysis request, report the findings in pt-BR and identify any proposed implementation separately.

## 4. Build — house doctrine

- **Prose loses to model priors.** Every recurrence-class fix carries a deterministic or measured leg: a metric/lint in `src/lib/`, a `verify:artifact` check, an engine gate, auto-fire wiring. Prompt-only additions are reserved for judgment content, and even those anchor on a measured number the judge must consume.
- **Placement is settled — do not relitigate:** shared criteria → brain (`q>=4` binding); procedure → routed docs; craft → skills; measurement → `src/lib` + `verify:artifact`; `.aioson/rules/` stays the client's override channel, never the framework's carrier.
- **Tier honestly:** blocking only when provable from text alone (near-zero false positives); everything needing context or taste is an advisory warning with samples. A gate that cries wolf gets switched off.
- **Generalize.** Serve every stack, model, and authoring language (pt-BR-aware patterns, build-free where possible) — never the shape of the project or repository that prompted the change.
- **Every host.** A change to gateway kernels, hooks, or host wiring reaches Claude Code, Codex, OpenCode, and agy through install/update, and is checked on each.

## 5. Respect the repo's contracts

`template/` first, then mirror the tracked workspace copies (brains and docs ARE tracked; workspace `.aioson/skills` is gitignored — template only). Grep `tests/` for pinned phrases and counts BEFORE editing kernels or brains (kernel byte budgets, node and lens counts, exact-phrase pins). Parallel chats may share this tree: stage only your own files.

## 6. Prove

Tests for the new behavior itself, and `npm run ci` green before the commit (the `quality:static` ratchet included). For a problem, when the consumer tree is reachable, replay it read-only and show it is now caught. Done means *a machine check or a bound criterion that auto-fires* — never "the agent will remember".

## 7. Close

- Anything noticed outside the scope: `node bin/aioson.js observe . --kind=<defect|idea|process|risk|question> --summary="<one line>"`. An observation this work answers: resolve it.
- Brain/learning capture only when it carries a reusable criterion, with anonymized provenance (`"src": "AIOSON supervised session: …"`).
- Commit and push once the work (or its approved slice) is done, never bypassing hooks. Never run `npm publish`: the owner publishes by hand.
- Report the outcome and verification in pt-BR. For consumer-facing changes, include delivery and publication status. A maintainer-only change takes effect in the framework checkout.

## Hard boundaries

- Never edit a consumer project unless the user explicitly asks — and the framework change still comes first.
- Never weaken or special-case an existing gate to make a case pass.
- Never ship consumer-project names, one-off paths, or the name of an external source into `template/`, `src/`, brains, commits, or the CHANGELOG.
- Never copy third-party code; adopt the mechanism, written here.
- Never end with only a prompt-text change for a failure a machine could have caught.
