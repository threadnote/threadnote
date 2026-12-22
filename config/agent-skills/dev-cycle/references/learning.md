# Learning and handoff

At completion, report the verified outcome, checks actually run, delivery or watch state, and unresolved limitations. Keep the handoff short, actionable, and linked to durable knowledge.

Preserve reusable lessons only when supported by evidence. Do not turn one incident into universal guidance. Durable sharing or policy promotion requires its own approval. Never store secrets, credentials, customer data, or raw production logs.

## Rejections, reverts and incidents

Save the reason for a rejected proposal or review comment, or the cause of a revert or incident, only if it applies to later work.

1. Call `recall_context` with a short `query` for the reason, the related files in `codeRefs` and an absolute `callerCwd`. Read each match on the topic with `read_context`.
2. If a private memory with result `failed` records the same lesson, pass its URI as `replaceUri` in step 3. Otherwise, use a new `topic`. Never replace a decision, feature or shared memory: a call on a shared memory publishes the change to the team.
3. Call `remember_context` with kind `durable`, the full text, `project`, `topic`, `callerCwd`, `outcome: {attempted, result: "failed"}`, one to four related files in `codeRefs` and any valid `relations`. In `attempted`, name the rejected proposal, the reverted change or the cause of the incident. A replacement does not keep omitted fields.
4. Put the reason in the first sentence. Use your own words, not a quote.

If a fixed comment teaches a rule, save the rule as a normal durable memory without `outcome`. If a reason no longer applies, replace its private memory with the same fields and `status: "superseded"`. Omit a `codeRefs` path that no longer exists. If that memory is shared, tell the user.

Keep the memory private until the user approves sharing. If this host can save durable memories only to a share, put the lesson in the handoff.
