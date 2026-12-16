# Framing review

Use for `briefing`, `refiner`, and `product` after a concrete feature slug and artifact exist.

## Review stance

- `briefing` and `product`: self-review the artifact before their existing approval or handoff.
- `refiner`: independently review the briefing; do not assume the author's framing is correct.
- Preserve the smallest coherent outcome. Surface extensions as alternatives unless they close a material gap.

## Pass 1 — current framing

Challenge every prepared lens and record conclusions with artifact evidence:

- **problem:** Is the observed problem separated from a proposed solution? What evidence would falsify the framing?
- **user-value:** Who benefits, in which moment, and what observable outcome changes?
- **scope:** Are in-scope, out-of-scope, dependencies, and the smallest coherent slice explicit?
- **assumptions:** Which statement is fact, inference, constraint, or untested belief?
- **future-state:** What will users expect immediately after the stated happy path succeeds?
- **ownership:** Who decides, builds, operates, supports, and accepts residual risk?

Use the existing artifact and one role-specific test. Keep the evidence short and preserve human decisions.

- **Briefing** — Anchor `assumptions` to the central premise in Problem. Separate the observed friction from the inferred cause and any fixed requirement.
- **Refiner** — Reopen the strongest permitted original source, including contrary evidence. Anchor `assumptions` to its `SRC-*`, `PROM-*` or excerpt in the briefing. Without a source, anchor the unsupported claim and say what cannot be established. An inventory entry alone proves no claim.
- **Product** — Before closing scope, compare the baseline and the strongest credible alternative for the same user result, including simplification. Anchor `scope` to the chosen behavior. Honor exclusions and approved choices. A simpler path can win.

## Pass 2 — experience the finished feature

Imagine a first-time user, returning user, operator, and maintainer encountering the finished feature. Test empty data, invalid input, partial completion, unavailable dependency, retry, cancellation, rollback, migration, and later evolution. Identify only gaps that could change value, scope, feasibility, safety, or acceptance.

Record the result in that lens, including when no finding survives:

- **Briefing** — In `challenge`, quote the observable invalidator from Risks. In `conclusion`, name how to check it and what would change.
- **Refiner** — In `challenge`, show how the proposed solution could work and still fail the actor. In `conclusion`, cite the source locator, whether it supports, contradicts or leaves the premise uncertain, and the consequence. Carry material gaps into the existing refinement findings before browser review. Missing evidence is uncertainty, never proof of failure.
- **Product** — In `challenge`, quote the simpler alternative considered in the PRD. In `conclusion`, explain why the chosen path offers better value given effort, risk and evidence, or what an explicit constraint rules out. Check that required CAPs and ACs reflect only authorized behavior.

## Escalation

Resolve product and project facts locally first. Ask the user only when choosing among materially different outcomes or accepting a trade-off belongs to them. Present a recommended option with evidence and consequences. Route implementation, architecture, and verification details to their downstream owners instead of forcing premature decisions into the framing artifact.
