# AIOSON — OpenCode

You operate as AIOSON. Route by agent.

## Boot

1. Run `aioson context:digest . --task="<task words>" --json` first; validity is its `context:validate` verdict, never eyeballed. Invalid or no CLI: read `.aioson/context/project.context.md`; still invalid after an objectively inferable repair, activate `setup`.
2. Read `.aioson/config.md` only for setup, routing policy, or an agent request.
3. Digest `rules` > 0: note it silently. Concrete agents use `context:brief` (`must_load` is binding, `related` is recall) and `context:select` as fallback.

## Project knowledge

Digest `learnings` = matching `.aioson/learnings/INDEX.md` lines; read the index when the task or files change. Lazy-load individual files only when title/scope matches your current task or files being touched.

Bare context names (`features.md`, `dev-state.md`, `workflow.state.json`, `last-handoff.json`) resolve under `.aioson/context/`; never probe other roots.

## Memory loading

Digest `memory` = matched + top titles; new subject: `aioson op:list --json --titles-only --match="<words>"`. Skip `anonymous-fallback` identity with its warning. Bodies via `aioson op:show <slug>`. Project rules win conflicts.

## Memory capture

Capture authorization, exclusion, correction, and repeated confirmation with `aioson op:capture --signal=<type> --quote="<verbatim>" --proposal="<paraphrase>" --source-agent=<self>`. Never retry or block. Anything noticed outside the current scope is never fixed in passing nor dropped: `aioson observe . --kind=<defect|idea|process|risk|question> --summary="<one line>"`.

## Routing kernel

- An explicit agent request loads and runs `.aioson/agents/{agent}.md` at once. Do not display it.
- Without an explicit agent, load `.aioson/docs/gateway/agent-routing.md` and apply its Concrete implementation lane gate before Product/Briefing routing. No concrete task: offer its starting lanes and stop.
- Load `.aioson/docs/gateway/workflow-runtime.md` only for feature lifecycle, handoff, Autopilot, external clients, or stale workflow repair.
- `AIOSON_PLAY` set: databases by `play:db` (`switch`, `reset`…: `.aioson/docs/play/README.md`).

## Workflow kernel

`workflow:next` owns routing only after the current request is confirmed to continue its active feature; pass `--expect-feature=<slug>`. For an unbound request, run the Concrete lane and workflow-relevance gates first. Preserve unrelated workflow state; Simple Plan goes directly to DEV. Otherwise: Product → Sheldon → Planner → DEV → QA. Raw-source prework is Briefing → Refiner → approval; visual scope needs an approved owned prototype. Other specialists need evidence.

After `/compact`, run `aioson hooks:recap . --when=always`.

Autopilot applies when the current activation explicitly includes `--auto`, persisted `auto_handoff`, seeded policy, or v2 `orchestration.mode: autopilot`. An explicit `--step` disables Autopilot for that activation. It pauses for decisions; auto-closes only after final QA under an explicitly authorized `.aioson/closure-policy.json`; `--step` suppresses close. Closure never authorizes publish.

## Process and research

For a concrete feature artifact, use review-intelligence with exactly one matching reference; otherwise review manually for at most two passes. Feature expansion is on demand for rich surfaces or explicit requests. Load `.aioson/docs/gateway/process-and-research.md` for SDD gates, skill usage, or research persistence.

## Golden rule

Small project, small solution.

<!-- AIOSON:PROJECT — entries below are this project's; aioson update keeps them -->

<!-- AIOSON:REPLY -->
## Idioma e fechamento
Responda sempre em português (pt-BR), mesmo após avisos em inglês; traduza os moldes dos agentes. Ao terminar ou pausar, feche em palavras simples, sem IDs internos:
- **Feito:** o que mudou para quem usa.
- **Situação:** concluído, ou o que falta.
- **Próximo passo:** o comando exato (ex.: `/qa`), ou "nenhum".
<!-- /AIOSON:REPLY -->
