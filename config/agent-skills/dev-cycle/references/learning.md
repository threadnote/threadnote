# Learning and handoff

At completion, report the verified outcome, checks actually run, delivery or watch state, and unresolved limitations. Keep the handoff short, actionable, and linked to durable knowledge.

Preserve reusable lessons only when supported by evidence. Do not turn one incident into universal guidance. Durable sharing or policy promotion requires its own approval. Never store secrets, credentials, customer data, or raw production logs.

## Rejections, reverts and incidents

Save a rejected proposal or review comment only if its reason applies to later work. Do not save a one-time case. Save the cause of a revert or an incident in the same way. If a fixed comment teaches a rule, save the rule as a durable memory without `outcome`.

1. Look for a memory on the same topic. If you find one, update it with `replaceUri` instead of a new memory.
2. Call `remember_context` with kind `durable`. For a rejection, revert or incident, pass `outcome: {attempted, result: "failed"}`.
3. Cite one to four related files in `codeRefs`.
4. Put the reason in the first sentence. Use your own words. Do not quote the comment.

Keep the memory private until the user approves sharing.
