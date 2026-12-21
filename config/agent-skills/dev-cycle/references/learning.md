# Learning and handoff

At completion, report the verified outcome, checks actually run, delivery or watch state, and unresolved limitations. Keep the handoff short, actionable, and linked to durable knowledge.

Preserve reusable lessons only when supported by evidence. Do not turn one incident into universal guidance. Durable sharing or policy promotion requires its own approval. Never store secrets, credentials, customer data, or raw production logs.

## Rejections, reverts and incidents

Save the reason for a rejected proposal or review comment, or the cause of a revert or incident, only if it applies to later work.

1. Call `recall_context` with the related files in `codeRefs` and an absolute `callerCwd`. Read each match on the topic with `read_context`.
2. If a private memory with result `failed` records the same lesson, update it with `replaceUri`. A replacement is complete, so pass the full text, `project`, `topic`, `outcome`, `codeRefs` and `relations` again.
3. Otherwise, create a memory with its own `topic`. Do not mark a decision or feature memory as failed. Do not replace a shared memory: that call publishes the change to the team.
4. Call `remember_context` with kind `durable`, `project`, `topic`, `callerCwd`, `outcome: {attempted, result: "failed"}` and one to four related files in `codeRefs`.
5. Put the reason in the first sentence. Use your own words, not a quote.

If a fixed comment teaches a rule, save the rule as a normal durable memory without `outcome`. If a reason no longer applies, replace its private memory with the same fields and `status: "superseded"`. Omit a `codeRefs` path that no longer exists. If that memory is shared, tell the user.

Keep the memory private until the user approves sharing. If this host can save durable memories only to a share, put the lesson in the handoff.
