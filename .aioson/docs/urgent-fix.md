---
description: "Urgent correction: usable on this machine after a focused proof and an independent read of the change, published to customers only after the whole contract is green on the final code."
agents: [dev, qa, neo]
task_types: [implementation, verification, debugging, hotfix]
triggers: [urgent, urgente, hotfix, emergency, emergência, correção urgente, correção importante, production down, produção caiu, quick fix now]
---

# Urgent correction

An urgent correction changes the order of the work, never what proves it. The owner gets the fix to use on this machine as soon as it is proven where it matters, and nothing reaches customers before the whole contract is green on the final code.

## Scope

One defect with a reproduction. A change of behavior, a new feature or a migration that deletes data is not urgent work: it goes through the normal route. Auth, payment, ownership and data loss keep the security review they would have had.

## Order

1. **Reproduce.** A focused test that fails for the reported reason. Without it there is nothing to prove.
2. **Fix** the smallest thing that makes it pass, with nothing else on the way.
3. **Prove where it matters:** `aioson harness:check . --slug={slug} --changed` runs the contract checks the fix touches. Red: back to 2.
4. **At the same time:**
   - start the rest in the background: `aioson harness:check . --slug={slug} --detach`;
   - have the change read by an independent reader (a read-only sub-agent of this host, or QA in another chat) with the reproduction and `git diff`; it answers with defects only, as in `.aioson/docs/qa/parallel-readers.md`.
5. **Tell the owner it can be used here** once 3 is green and the reader found nothing Critical or High. Say what is still running and about how long it takes: `aioson harness:check . --slug={slug} --status`.
6. **Publish or close** only after the background run ended green; `workflow:next --complete=qa` and `feature:close` check it again. Red, or a defect from the reader: tell the owner at once that the fix is not ready, and go back to 2.

## Never

- skip the failing test, weaken a check, or waive one to go faster;
- publish, deploy or tag while the background run has not ended green;
- call it done in the chat before step 5.
