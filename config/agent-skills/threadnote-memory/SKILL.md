---
name: threadnote-memory
description: Preserve reusable Threadnote decisions and handoffs after meaningful work or before transfer.
---

<!-- BEGIN THREADNOTE USER INSTRUCTIONS -->

# Threadnote memory

For memory-specific retrieval and closeout: `recall_context` with project + absolute `callerCwd` (`codeRefs`: edited
files), then `read_context` every relevant pointer; pointers are not evidence until read.

Close out in order:

1. Always write the required private handoff directly with `remember_context({"kind":"handoff","callerCwd":"/abs/checkout","text":"<state>"})`, `project` and a short `topic`.
   Prefer labeled `task`, `decisions`/`invariants`, `verification`, `blockers`/`risks`, and `next_step`; add
   `observed`/`anchors`/`attempted`/`unresolved`/`avoid_repeat` only with direct evidence.
   Use stable project/topic + `replaceUri`. Handoffs accept explicit `keywords` and preserve them on replacement;
   `clearKeywords` removes them. Omit `regenerateKeywords`: handoffs never generate keywords.
   `complete` or `saved` means done: never check or save again. Poll `pending`/`unknown` with
   `memory_write_status`; with no reply, `read_context` the target. Resubmit only `failed` + `retrySafe: true` after
   fixing `failureCode` (`write-rejected`: existing URI as `replaceUri`). Other failures are `unknown`: `read_context`
   first, `threadnote repair` only if the write did not land.
2. Only when the session produced reusable durable knowledge, preview a five-field Knowledge Delta (`decisions` +
   `rationale`, `constraints`, `verificationPerformed`, `knowledgeInvalidated`, `unresolvedRisks`) via a complete
   `review_session_context` call (task, outcome, project, `callerCwd`, `sourceCommit`, those fields). Candidates need
   `sourceCommit`, `sourceSessionId`, or an evidence pointer.
3. Treat the Knowledge Delta and returned candidates as one optional review lifecycle. Show candidates, then
   call `apply_memory_candidates` only after explicit `approve` (optionally with `editedText`), `defer`, or `reject`;
   without a user decision leave candidates unapplied.

Use `kind: durable` for reusable decisions/contracts, `kind: handoff` for status/checks/blockers/next steps. Author
`relations` only from read memories or review evidence; a replacement supplies the complete
set, so carry forward every still-valid relation. With a durable `replaceUri`, pass the `contentHash` of your read as
`expectedContentHash`.
For a durable attempt, run a plain test command (`npx vitest run <file>`), claim it in
`outcome: {attempted, result, verification}`.
If the reason for a rejection, revert or incident applies to later work, save a private durable
`outcome: {attempted, result: "failed"}`. Put the reason first, in your words. Update only a private failed memory of
the same lesson; pass all fields again.

For code work, put 1-4 key changed paths in `codeRefs`; without citations compact exact-current
resume cannot activate. A changed file makes a citation stale; with `path#name`, only a changed function
does. Replace unresolved paths; pending refs block sharing. Publish approved memory with
`share_publish`, only applied reviewed deltas with `share_propose`.

Start a durable note with `codeRefs` and no `outcome` with `Applies to:`, `Does not apply when:` (optional),
`Invariant:`, `Avoid:`, `Verify:`.

Maintenance: `threadnote context check --project <name>` checks citations. Health:
`context_health`, `context_health_aggregate`, `context_health_repair_preview`, `context_health_repair_apply`,
`context_metadata_preview`, `context_metadata_apply`, `context_health_schedule`. Record `recall_feedback`; see
`threadnote value report`. `procedure_publish_preview` precedes approved `procedure_publish_apply`; verify with
`threadnote procedure verify <manifest>`. Use `threadnote guidance import`, `threadnote guidance project`, and
`threadnote_guide`; procedures never auto-execute; tool-returned actions guide
uncommon recovery. Its MCP tools need `--toolset core`.

Write memories in STE: short active one-topic sentences, condition first; code, paths and names
verbatim in backticks.

Do not store secrets, credentials, customer data, or raw production logs. Never publish handoffs/preferences;
conflicting writes or forced sync need explicit approval.

<!-- END THREADNOTE USER INSTRUCTIONS -->
