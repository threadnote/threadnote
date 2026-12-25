# Memory-to-code citations

Threadnote can bind a durable memory or handoff to a file. The stored citation records the path, the commit and the Git
blob of the file at write time. A Context Brief later compares the cited file with the working tree and returns a
disposable validation receipt: `exact`, `changed` or `deleted`.

This works from Git alone. A citation can also name [one function](#link-a-memory-to-one-function). While the optional
[code graph](code-graph-readiness.md) is on, a citation names a symbol by its graph ID, and validation can find a symbol
that moved to another file. The parts of this page about graph IDs, graph readiness, deferred capture, relocation and
Worksets apply to that mode. With the graph off, name repository-relative paths; a path that is not a regular file in
the checkout is refused, and a missing file counts as deleted. A private save with `remember_context` is an exception:
by default it leaves such a reference out, and its answer names the reference and the reason. `path:line`,
`path:line:column` and `path:line-line` cite the whole file, unless a file has exactly that name.

Code citations are optional. Existing uncited memories remain recallable after upgrading.

## The project of a note

`remember_context` and `threadnote remember` use the project that you give. Without one, a durable note, an incident or
a handoff gets the name of the caller's repository. So the notes of repositories with different names stay apart. Two
repositories with one name share the project. A preference applies to all repositories, so it gets no project. A save
outside a repository also gets none. A team memory server cannot read your checkout, so give the project there.

A replacement keeps the project of the note that it replaces. A durable note or an incident without a project stays
without one.

Earlier versions stored a durable note without a project when the save named none. Its address has the folder `general`.
These notes stay there, and Threadnote still finds them in each repository. When you save a new note with the topic of
such a note, the answer names the old one. To move an old note into a project, replace it and name the project:

```sh
threadnote remember --replace <address> --project payments --topic retry-contract --text "<the full text>"
```

Threadnote refuses a save when:

- The address already has a note. The message tells you to read it first.
- The address has a note with another topic, for example `C++ build` and `C# build`. Use another topic.
- The code links of the note that you want to replace all name other repositories. Use another topic, or name the project
  of that note if you want to change it. This also occurs when your repository moved to a new remote address. Then
  replace the note and name its project, and give the code references again.

A topic in a script such as Japanese or Cyrillic gets a short hash in its file name. A note that an earlier version
stored without the hash keeps its address. A computer that verifies a Git proposal with such a name must have this
version or a later one.

## Link a memory to one function

A link to a file becomes stale when any part of the file changes. If a memory is about one function, link it to that
function. Write the path, `#` and the name. For a method, write the class and the method:

```sh
threadnote remember \
  --project payments \
  --topic retry-contract \
  --code-ref "src/payments/retry.ts#RetryPolicy.next" \
  --text "Retries preserve the original idempotency key."
```

`remember_context`, `threadnote remember` and `threadnote handoff` accept this form while the code graph is off.
Threadnote parses this one file, finds the declaration, and stores its name, its lines and a hash of its text. A file
whose real name contains `#` stays a link to that file.

The link is `exact` while the file contains the same text, on any lines. An edit above, below or in another function
does not change it. A new indentation or an edit in the function makes it `changed`. Code that continues the function
after its old end, such as a new last line in Python, also makes it `changed`.

Decorators and attributes above a function, for example in Python and Rust, are not part of the link.

If you turn on the code graph later, the status of this link is `unknown`, because the graph did not write it.

Threadnote refuses the save, and writes no memory, when the name does not identify one text:

- The file has no such declaration, or more than one.
- The same text is in the file more than once.
- Threadnote cannot parse the file: it has a syntax error, it is larger than 4 MiB, its language has no parser here, or
  the parser does not finish in 10 seconds.
- The end of the function is not clear: other code follows it on the same line, the next line continues it, or the
  parser gives only its signature, for example for Dart.
- The file changes during the save.
- The code graph is on, or the save cites a delivered commit.

The message names the reference and the reason. Cite the file path instead.

A check does not parse. It compares hashes, first at the stored lines and then at the other lines of the file. The work
has a limit: about 64 MiB of text for one link and 256 MiB for one Context Brief. A large file or a file with many lines
reaches the limit sooner. After the limit, or when the file is not readable text of at most 4 MiB, the status is
`unknown`.

`context_brief`, `recall_context` and `threadnote context brief` also accept `path#name`. They use the path, so they
find the memories of the whole file.

## Automatic memory care

Existing and new ordinary memories are assessed automatically. There is no per-memory enrollment step and no
Obsidian requirement. Citations, reviewed consolidation evidence and memory references help identify support;
an uncited memory can also be assessed, with missing or partial evidence kept visible.

Ordinary use advances bounded background preparation. When accessible current evidence supports a change and the
selected generation provider is available, Threadnote prepares a private draft within its background budget.
Library shows assessment and support; Context Health lists prepared updates. Waiting for a model, budget or source
access does not mean the memory has been verified. **Generate now** is an optional explicit action.

Review the complete proposed body and support metadata before confirming Apply. Applying closes the review and removes
its ready item only after a verified canonical write. An independent unsaved Library edit stays available for reconciliation.
Editing already reviewed content also requires an exact preview and marks affected support unresolved; initial approval
history remains intact. Policy and historical paragraphs are protected from automatic replacement.

Automatic drafts have bounded input and output. Targets beyond 64 paragraphs or the automatic body limit remain
available for manual review without spending generation quota. Source checks cover only inspected evidence;
approved support is not a claim that every project source or every statement is current. Shared and read-only memories
retain their owner and publication permissions.

Inspect or pause background drafting without changing the separate all-maintenance pause:

```sh
threadnote context maintain --action background-status --json
threadnote context maintain --action background-pause --json
threadnote context maintain --action background-resume --json
```

The default local background budget is four generation units per rolling hour. Existing explicit provider/model
choices are preserved; remote background use requires a separate finite grant. Pausing, deferring or rejecting work
does not apply a proposal or reset its quota history. Advanced enrolled-topic workflows remain compatible.

## Consolidation in Manager

Consolidation reviews evidence against the final draft, one paragraph at a time. Choose direct support, context only,
or explicitly unsupported for each paragraph. For supported paragraphs, select the source fragments and the individual
code citations or relations that apply. Editing the draft clears its reviews, and unresolved reviews block Apply.

Only selected direct support becomes active citations and relations. The result also stores the source revision hashes,
captured fragments, and review decisions as derivation history. Those retained fragments remain inspectable after source
cleanup. More than eight selected citations, sixteen selected relations, or the bounded provenance budget blocks Apply;
split the consolidation or revise its evidence selection explicitly.

Apply saves and verifies the result before cleaning up sources. A changed source revision produces a conflict. Cleanup
retries reuse the saved result and its deterministic archives; select the result and use **Resume saved source cleanup**
after a Manager restart. An active relation to an input keeps that input available. Shared sources require explicit
cleanup approval.

Consolidation provenance uses memory schema v6. Older writers refuse to rewrite these results; use an upgraded writer
to preserve the reviewed evidence.

Derivation history is personal workflow provenance and is excluded from shared publication, ingest, and replacement
payloads. Shared copies keep the approved prose, portable active citations, and stable memory relations allowed by
the existing sharing policy. Citation refreshes and relation removals on a private consolidated result require a new
evidence review; health repair cannot change those active bindings while retaining the original receipt.

## Capture citations

The CLI accepts repeatable `--code-ref` flags on `remember` and `handoff`. Run the command from the checkout whose
current graph should be used:

```sh
threadnote remember \
  --kind durable \
  --project payments \
  --topic retry-contract \
  --code-ref src/payments/retry.ts \
  --code-ref cgs_… \
  --text "Retries preserve the original idempotency key."

threadnote handoff \
  --project payments \
  --topic retry-rollout \
  --code-ref cgr_… \
  --task "Roll out the retry contract" \
  --tests "bun test payments" \
  --next-step "Review the remaining caller"
```

The MCP tools `remember_context` and `review_session_context` accept `codeRefs`. An absolute `callerCwd` is required
when references are present:

```json
{
  "kind": "durable",
  "project": "payments",
  "topic": "retry-contract",
  "callerCwd": "/workspace/payments",
  "codeRefs": ["src/payments/retry.ts", "cgs_…"],
  "text": "Retries preserve the original idempotency key."
}
```

Pass that payload to `remember_context`. Supported references are:

- a safe repository-relative POSIX path present in the exact-current graph, which creates a file citation;
- a local `cgs_` graph handle, which normally creates a symbol citation;
- a repository-qualified `cgr_` handle, which selects its bound repository and symbol.

Callers supply locators, not hashes, status, snapshot data, or raw citation JSON. Threadnote first tries to resolve every
reference against an exact-current ready graph and derives citations internally. Capture is deduplicated and atomic.
Invalid, absent, ambiguous, or racing references fail a strict write; a retryable graph-readiness failure follows the
private store-now/anchor-later policy below. That policy applies one rule whether it captures now or finalizes later:
it cites the references present in the exact-current graph and leaves absent paths and local handles uncited. The
receipt reports the number in `uncitedCodePaths` and the references in `uncitedCodeRefs` when it leaves a path uncited.

Path references are graph locators, not arbitrary tracked-file readers. A tracked file that is outside the graph
inventory cannot be cited by path; choose a path or stable handle that is present in the exact-current graph.

Capture never starts or refreshes indexing. Check the graph first and prepare it explicitly when needed:

```sh
threadnote graph status
threadnote graph index --no-vectors
```

In a repository with several graph projects, run the command that the output shows. It names the project, for example
`threadnote graph index --no-vectors --project payments-api`. The memory project does not have to be a graph project;
see [how Threadnote selects the graph for a citation](code-graph-scopes.md#select-for-a-memory-citation).

Private active writes with `codeRefs` default to store-now/anchor-later. Exact capture is still attempted first. Only
a retryable missing, stale, deferred, or racing graph-admission failure stores the active memory without citations and
stages the requested locators in the private outbox. This matches the common agent closeout path: memory storage does
not wait for graph preparation.

`--defer-code-refs` and MCP `citationPolicy: "defer"` remain accepted as explicit compatibility spellings.
For `remember_context`, explicit `defer` requires at least one `codeRef` and `status: "active"` (the default).
It rejects `archived`, `expired`, and `superseded` before writing, even when the references can be captured immediately.
Use strict capture for an inactive memory.

```sh
threadnote remember \
  --kind durable \
  --project payments \
  --topic retry-contract \
  --code-ref src/payments/retry.ts \
  --defer-code-refs \
  --text "Retries preserve the original idempotency key."
```

```json
{
  "kind": "durable",
  "project": "payments",
  "topic": "retry-contract",
  "callerCwd": "/workspace/payments",
  "codeRefs": ["src/payments/retry.ts"],
  "citationPolicy": "defer",
  "text": "Retries preserve the original idempotency key."
}
```

Threadnote still attempts exact capture first. Only a retryable missing/stale/deferred-graph failure activates the
deferred path. The canonical active personal memory is stored immediately without citations, while the requested
locators and the caller's explicit code-reference authorization enter a private 0600 local outbox outside recall and sharing. The MCP
receipt reports `memoryStored: true`, `citationsFinalized: false`, a bounded pending count, and graph-preparation
guidance; it never exposes the locators, checkout path, or repository identity.

Use `--require-current-code-refs` or MCP `citationPolicy: "require-current"` when the memory must fail before writing
unless every locator has exact-current evidence. That strict policy also remains the default for shared writes, because
pending locators are private-only. A strict MCP failure returns a `memory-code-citation-write-recovery` receipt with
`writeApplied: false` and `indexingStarted: false`; it never starts graph preparation itself.
Inactive memories cannot own pending anchors, so they also use strict capture unless made active first.

After explicit graph preparation, Threadnote opportunistically retries matching private intents in a small,
repository/worktree-scoped batch. A successful `graph index` retries local intents, a successful `workset prepare`
retries matching Workset intents, and the next repository-local Context Brief with `codeRefs` performs a bounded
same-request retry before reading backlinks. These recovery paths never start or request indexing and never allow an
automatic failure to fail graph publication or a fail-soft Context Brief.

If an intent remains pending, call `remember_context` with the same content and the receipt's `memoryUri` as
`replaceUri`, or run the explicit repair finalizer:

```sh
threadnote graph index --no-vectors
threadnote finalize-code-refs --uri threadnote://user/me/memories/durable/projects/payments/retry-contract.md
```

The core MCP toolset also exposes `finalize_code_refs`. Automatic and explicit finalization share the same engine: it
recaptures only from an already-ready exact-current graph, verifies the original repository/worktree identity, and
uses a memory-content compare-and-swap before adding citations. The body, memory identity, creation/update timestamps,
and lifecycle remain unchanged; `source_observed_at` records the later citation-capture time. Until finalization
succeeds, Context Brief may still find the memory through ordinary task recall, but it cannot return a code-to-memory
backlink or describe the pending locator as citation evidence.

Finalization distinguishes retryable graph readiness from a locator that is absent from an exact-current graph. A
readiness result carries `recoveryAction: "prepare-current-graph"` and `retryable: true`. An absent path or symbol
carries privacy-safe `code: "code-reference-unresolved"`, `recoveryAction: "replace-memory-code-refs"`, and
`retryable: false`; replace the same memory with corrected graph-indexed `codeRefs`. The receipt never echoes the
private locator or checkout path, and the original pending intent remains available for that correction.

Replacement without code references, archive, expiration, deletion, and an explicit uncited publish cancel the
pending intent. A changed memory or repository identity becomes a bounded conflict rather than an overwrite. Deferred
anchors are supported only for active personal memories; shared and remote writes remain strict.

A newly written memory accepts at most eight citations. Each canonical citation line is limited to 8 KiB and total
citation metadata to 64 KiB.

## Capture and validation are different records

The citation persisted in schema-v4 memory is immutable capture-time evidence. It includes the repository identity,
source commit and snapshot, dirty state, extractor identity, repository-relative path, and file hash. A symbol citation
also includes its indexed locator, span, and a hash of the canonical source fragment. Threadnote derives a stable
`tncc_` identity from those fields.

Current status is deliberately not persisted in the memory. Each Context Brief computes a validation receipt for the
selected snapshot. The receipt may name the observed path and snapshot, but it is disposable and is recomputed for a
later brief. Finding a relocation never edits the original citation.

This distinction matters: a citation says which code evidence was captured. Even an `exact` receipt does not prove
that a natural-language memory is a correct interpretation of that code.

## Recorded outcomes

A durable memory can record what an agent attempted and how it ended. Pass `outcome` to `remember_context`:

```json
{
  "kind": "durable",
  "project": "payments",
  "topic": "session-lease-retry",
  "callerCwd": "/workspace/payments",
  "codeRefs": ["src/session.ts"],
  "outcome": {
    "attempted": "Retry the session lease once after a fence conflict",
    "result": "succeeded",
    "verification": "bunx vitest run src/session.test.ts"
  },
  "text": "One retry after a fence conflict is safe, because the fence rejects the stale writer."
}
```

`result` is `succeeded`, `failed` or `partial`. `verification` is the test command that ran in the same session. Other
memory kinds refuse `outcome`. A replacement without `outcome` drops the old one, as it does with citations. Rewrites
that keep the body, such as a deferred citation finalization or a share publish, keep the outcome.

The memory stores one header line, `outcome: <JSON>`. Readers of an older version ignore it, but an older remote
importer that accepts only known headers refuses the document. A malformed, duplicate, oversized or non-durable line
counts as no outcome.

### Verified and reported

**Claim the same test command that you ran.** Threadnote looks for that command in the runs that
[test-run capture](test-run-capture.md) stored. It does not guess what another command ran. The outcome is `verified`
only when all of these are true:

- The MCP client is Claude Code over stdio, and its process has `CLAUDE_CODE_SESSION_ID`. Only runs of exactly that
  session count.
- `callerCwd` is in a Git worktree, and that session is the last one seen there. When another session was seen, or a
  run without a session was captured, at or after the last activity of that session, the id can be out of date. The
  outcome is then `reported`.
- A captured run has the same runner and the same targets, or both are the whole suite. Neither command has a part
  from the list below.
- That run supports the claim: exit 0 for `succeeded`, a nonzero exit for `failed`, any exit for `partial`.
- No newer related run contradicts the claim. A related run is another run of the same runner that may have run some of
  the same tests. A [piped run](test-run-capture.md#compound-commands) whose output shows a failure counts as related,
  whatever it names.

A related run never proves the command. For example, a whole-suite pass does not verify `vitest run src/a.test.ts`. But
after `vitest run src/a.test.ts` passes, a passing suite leaves that claim `verified` and a failing suite makes it
`reported`.

A command with one of these parts never verifies, because the record does not show the part:

- An environment assignment or an `export`, such as `CI=1 npm test`.
- An option that is not in the short list of options that only change the output. The spelling must be exactly the one
  below; `--name value` and `--name=value` are equal. The list for each runner is:
  - `vitest`: `--run`, `--no-color`, and `--reporter` with `default`, `verbose`, `dot` or `json`
  - `jest`: `--verbose`, `--silent`, `--colors`
  - `bun test`: none
  - `pytest`: `-q`, `-qq`, `-v`, `-vv`, `-vvv`, `-ra`, `-rA`, `--no-header`, and `--tb` with a built-in style
  - `go test`: `-v`
  - `cargo test`: `-q`, `--quiet`, `-v`, `--verbose`, `--color` with `auto`, `always` or `never`, and `--workspace` or
    `--all`
  - `bazel test`: `--verbose_failures`, and `--test_output` with `summary`, `errors` or `all`
- A `--` among the arguments of the runner. For example, `vitest run -- a.test.ts` runs the whole suite.
- In `go test`, a package after an option that follows a package. `go test ./a -v ./b` runs only `./a`.
- A launcher other than `npx`, `bunx`, `bun x`, `pnpm exec` and `npm exec --` without options. So `yarn exec`,
  `npm exec` without `--`, `uv run pytest`, `python -m pytest`, `timeout 60 pytest`, `yarn jest`, `bazelisk`,
  `bun run bazel` and a binary with a path do not verify.
- A quote, a backslash, a comment, a second command, or a redirection other than `2>&1` and `> /dev/null`. A leading
  `cd <absolute path> &&` to the worktree root is allowed.
- `cargo test` without `--workspace`, and extra arguments for a package script.
- A subdirectory as the working directory, except for a package script such as `npm test`.
- A glob or a `[parameter]`, a path that is not in its short form from the worktree root (`.`, `./src`, `src/`), a Bazel
  label without `//`, and a target outside the worktree. Go packages keep their usual form, such as `./src` and `./...`.

Otherwise the outcome is `reported`, and the receipt gives the reason. If a related run exists, the header keeps the
exit status of the run that decided. A failure to read the captures never fails the write. The team memory server does
not read the caller's checkout, so it always stores `reported`, without a command.

Only Claude Code outcomes can be `verified`. Cursor, Grok Build, Codex and Cursor Cloud do not give the session id to
the MCP process, so their outcomes are always `reported`. This also applies to another agent that starts from a Claude
Code shell and inherits the variable, because its MCP client has a different name.

### Retrieval

`recall_context` accepts up to eight `codeRefs`: repository-relative paths or `cgs_` IDs, with an absolute `callerCwd`.
Memories cited to that code come first: failed outcomes, then verified outcomes, then reported outcomes, then other
notes. In each group, decisions come before handoffs, and the newest come first. With more than one reference, the
references take turns, but the decisions of all references still come before their handoffs. When many memories cite one
file, Threadnote sorts the first 2,048 links to it. A path needs no ready graph; a `cgs_` ID does, and an unresolved
reference gives a warning. Project, URI scope and lifecycle filters still apply.
[`threadnote context prefinish`](prefinish-check.md) also puts outcomes first, and then sorts by address. The edit hook
also looks at changed files; see its order below.

### Limits

- The command is not stored as you wrote it. The header holds the runner name and the targets that exist in the
  worktree, for example `vitest src/session.test.ts`. Options, option values, environment assignments, wrappers and
  URLs are never stored. A target that does not exist, a glob, or a test name that is not a plain identifier is
  dropped. ` [arguments omitted]` at the end shows a dropped target or a part from the list above.
  When the command is not a recognized test run, or no local worktree is available, no command is stored. The match uses the original command.
- Recognized credentials in `attempted` are redacted before storage. This does not find every secret. Do not put
  secrets in either field.
- The header is not signed. A person or a tool that can edit the memory file can change it by hand. The client name and
  the variable are statements of the local client, not a proof of identity.
- `verified` is evidence from the author's machine. A recipient of a shared memory cannot check it again.
- Environment variables that the shell already had, and changes to the configuration or a package script between the run
  and the claim, are not seen.
- It proves that the same test command ended as claimed. It does not prove that the memory text is correct, or that the
  code did not change after the run.
- The MCP process can keep the old id after `/clear` or a resume. Threadnote sees the change when the new session starts
  in the same worktree with the SessionStart hook installed. If the new session starts in another worktree, an outcome
  with a `callerCwd` in the old worktree can be verified by a run of the old session.

## Recent reverts

The edit hook and `recall_context` with path `codeRefs` also show recent reverts of those files. They come from the local
Git history. Threadnote stores nothing.

A revert is a commit of the last year whose subject is `Revert "<title>"` or has the conventional `revert` type. A later
`Reapply "<title>"`, or a revert of the revert, hides it. One call shows at most two reverts, newest first. A line has the
short commit, the date and at most 200 characters of the subject. It is untrusted evidence. A subject of more than 2,000
characters is ignored.

The hook shows the reverts of a file once for each agent, together with its memories. It shows them also without a cited
memory, and when the memory lookup fails or times out. The `--diagnostic` status describes the memory lookup only, so
reverts can be printed with any lookup status, for example `timed-out`.

Recall tries all revert lines, then one, then none. It takes the first choice that fits the response budget and shows at
most two results fewer than the response without reverts, but never all of them. When Git fails or does not finish in 900 ms, no revert is
shown.

Known misses:

- history before a rename;
- a revert made by hand;
- a conventional revert that was applied again with another subject;
- a deleted file that is created again, because the hook reads only existing files.

A revert that a merge discarded (for example with `-s ours`) can still be listed.

Only the newest 100 matching commits of the paths are read.

## Freshness states

Each citation receives one status:

| Status      | Meaning                                                                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exact`     | The same file bytes or symbol fragment remain at the captured locator. While the graph is off, a function link is exact on any lines of its file. |
| `relocated` | One deterministic, unique match contains the same evidence at a different path, node, or span.                                                    |
| `changed`   | The captured locator or unique successor contains different cited evidence.                                                                       |
| `deleted`   | Complete exact-current coverage finds neither the original evidence nor one deterministic relocation.                                             |
| `unknown`   | Validation cannot make an authoritative claim because evidence is unavailable, ambiguous, invalid, or bounded.                                    |

Memory freshness is aggregated conservatively:

1. Any `changed` or `deleted` citation makes the memory `stale`.
2. Otherwise, any `unknown` citation makes freshness `unknown`.
3. Otherwise, `exact` and `relocated` citations make the memory `fresh`.

`relocated` therefore means the evidence survived but its stored locator is stale. Context Brief returns a
`stale-link` issue while keeping the memory fresh. Review the current locator and recapture the citation when you next
replace the memory.

Precise current evidence supersedes commit-only freshness. A memory captured at an older commit can remain fresh when
its cited bytes are still exact or uniquely relocated. Conversely, Threadnote refuses to infer `exact` or `deleted`
from a missing, stale, deferred, failed, racing, incomplete, or ambiguous graph; those cases are `unknown`.

## Context Brief v3

Run a small repository-scoped code-anchored request:

```sh
threadnote context brief \
  --task "Trace checkout retries and check the remembered contract" \
  --code-ref src/checkout/retries.ts \
  --budget-tokens 1250 \
  --json
```

The equivalent MCP input is:

```json
{
  "task": "Trace checkout retries and check the remembered contract",
  "callerCwd": "/workspace/checkout-api",
  "codeRefs": ["src/checkout/retries.ts"],
  "budgetTokens": 1250
}
```

For a prepared Workset, omit `codeRefs` in this milestone:

```sh
threadnote workset prepare checkout
threadnote context brief \
  --task "Trace checkout retries across services" \
  --workset checkout \
  --mode trace \
  --json
```

After an agent discovers code, repeat `--code-ref` up to eight times with a canonical graph-indexed
repository-relative path (no `./`, `..`, empty segment, or backslash) or an exact local `cgs_<32 lowercase hex>`
symbol. The MCP `codeRefs` input accepts one string or an array with the same eight-occurrence limit. Exact duplicates
are deduplicated; noncanonical equivalents, malformed handles, absolute paths, and `cgr_` handles fail as actionable
argument errors before graph or memory retrieval starts. Context Brief retrieves memories whose immutable citations
explicitly link to those anchors alongside the ordinary task-text recall lane. It does not infer semantic links from
nearby code. Combining otherwise valid `codeRefs` with a Workset scope remains an explicit unsupported coverage gap.
Requests with nonempty `codeRefs` emit Context Brief v3; task-only requests retain the v2 output contract.
Durable memories can optionally include five single-line fields near the start of the body:

```text
Applies to: edits to the checkout retry path
Does not apply when: the customer starts a new checkout
Invariant: a retry must preserve the original request identity
Avoid: replacing the identity when scheduling the next attempt
Verify: run the focused retry-state test after editing
```

When a requested code anchor directly matches an exact, current citation, Context Brief can show these as a bounded
`actionCard` alongside the memory URI and citation receipts. The card is author-supplied evidence, never an executable
instruction. Stale, relocated, unknown, and merely topical memories do not get a promoted card. Under a tight response
budget, Threadnote drops the optional card before sacrificing graph cards, memory links, coverage, or recovery steps;
read the URI for the full decision.

`Does not apply when` is optional. Context Brief does not show this line, also not in the action card. Only the Claude
Code hook below shows it. When `remember_context` stores a durable note with `codeRefs` that has no `Applies to` or no
`Invariant` line, the save succeeds and its result names the missing lines. Do not save the note again only for these
lines: add them at its next update. A note with an `outcome` gets no such text.

### Related notes in the answer of a save

After `remember_context` stored a durable note, its answer names at most three other active durable notes that you can
read and that cite the same file or have the same project and topic. Notes on the same file come first, then the newest.
The answer has only the title and the address of each note. Threadnote does not compare the texts, so the agent must read
the notes and check if they still agree:

- If one is wrong, replace it.
- If both are correct, save the new note again with a relation to each such note.

In both cases, give the project, the topic, the `codeRefs` and the relations of the note that you replace. Without them,
the new version gets another address or loses its citations or relations. Only a `supersedes` relation stays: the new
version keeps it, unless you give another one.

A saved note that has a relation gets no names, and a note with a relation to the saved note is not named.

Ask the user before you change a shared note. The answer for a shared note names only notes of the same team. A team
memory server and `threadnote remember` name no related notes.

### Replaced memories

A memory with a `supersedes` relation replaces the memory that it names. The session start list, the edit hook,
`context_brief` and recall do not show the replaced memory. `list_context` and `read_context` still show it. The recall
index holds these relations. While no index is ready, or when its answer takes too long, the session start list can show
a replaced memory.

- The memory stays replaced when you archive the newer memory, or when a third memory supersedes the newer one.
- An expired newer memory, or one after its `valid_to` time, does not replace anything. It was right for a limited time.
- If you delete the newer memory with `forget`, its relation is gone too, and the older memory is current again. To retire
  a rule and keep its predecessor replaced, archive it.
- To restore the older memory, archive the newer one and then save the older one again.

### The edit hook of Claude Code, Codex, Cursor and Grok Build

A connected Claude Code gets, [by default](security.md#agent-hooks-run-by-default), a selective `PreToolUse` hook for
`Read`, `Edit`, `Write` and `Bash`. A connected Codex, Cursor and Grok Build get the same hook with a few
[differences](#differences-in-codex-cursor-and-grok-build). When a call first names an existing file, it shows the memories
that cite this file. It uses only these links. It does no general search. A memory shows only when its project is the
name of the repository in the Git remote address, or when it has no project. Without a Git remote, the name of the
repository folder counts. The file can be in any worktree of the
session's repository. A file of another repository shows nothing. A submodule, and a main checkout with
`--separate-git-dir`, work only when the session is in them. The hook looks for the current path of the file. After a
move, it does not find the memories that cite the old path, also when the code graph is on.

For a `Bash` call, the hook reads the command as text. It does not run it and expands nothing in it. It finds paths in
arguments, in redirections, with a line number (`src/a.ts:12`) and in quotes, also in an inline script. A relative path
starts at the folder of the call, or at the folder of a `cd` at the start of the command. The hook reads the first 64
KiB of the command and checks at most 64 paths. It ignores URLs, folders, patterns and paths with a variable. One call
shows the memories of at most three files. The next call that names the other files shows theirs. The text gives the
name of each file in quotes, without the secrets that Threadnote recognizes. On Windows, the hook ignores paths on
another network share. A call with more than 512 KiB of data, for example a large `Write`, shows nothing.

The first memory shows its rule:

- the complete lines `Applies to`, `Does not apply when`, `Invariant`, `Avoid` and `Verify`, when the note has
  `Applies to` and `Invariant`. `Does not apply when` comes directly after `Applies to`;
- otherwise the first paragraph, and the next ones while the text is shorter than 300 characters.

The rule has at most 1,200 characters and ends at a line end. When a part of the note is left out, the text says so and
gives the address for `read_context`. A handoff, and a memory with topic maintenance, show only the short excerpt or the
action card. The second memory is one line with its title and address. The text for one file has at most 2,000
characters. When it is longer, the hook drops the second memory first, then the reverts.

Each agent of a session sees the text for a file once. A memory that the agent saw for another file is one line. After
ten full rules from `Read` and `Bash` calls, these calls show one line for each memory. An edit of the file then still
shows the full rule. After a compaction or a clear, the main agent of Claude Code can see each text again. A subagent
has its own record. The hook shows the text at each call when the host sends no session id or the record cannot be
written.

Only `Edit`, `Write` and `apply_patch` show recent reverts of the file. An edit after a read does not repeat the
memories that the read showed. It shows the reverts, and it shows the memories again when they are not the same ones.

A file counts as done only after a complete lookup: the index is current, and each cited file and each shown memory
could be read. For an edit, Git must also give the history. A file that is done for a read can still show text at an
edit. After an incomplete lookup, the file stays open and the next call tries again. The hook shows the reverts of a file
once. The record holds no path and no text; see [the store](test-run-capture.md#store).

The hook shows memories in this order:

1. Failed outcomes.
2. Current memories. All their cited files are the same, or the cited code only moved.
3. Decisions where another cited file changed or was deleted. The hook says so.
4. Decisions where the edited file changed. The hook says so.

In each group, the order is: verified outcomes, reported outcomes, notes with `Applies to` and `Invariant`, other notes.
Newer notes come first. The report of a finished workflow is not a rule. It is always one line, after the other shown
memory. The hook hides a [replaced memory](#replaced-memories). For a changed decision, check that it still applies. The
hook hides a decision when it cannot verify all its citations, or when the cited code in the edited file was deleted. It
hides a handoff when any cited file changed.

A `failed` outcome stays visible when the hook can verify its link to the edited file. The hook says when the edited
file changed. It does not say so when only another cited file changed. A change to a cited file does not create a
`citation-changed` health finding for a failed outcome. A deleted file still creates a finding.

`threadnote code-brief-hook --diagnostic` reports only a closed delivery status on stderr for troubleshooting; it never
logs file paths or memory content. A lookup that takes longer than eight seconds gives up, and the call continues
without the memory. The status is then `timed-out`. The lookup also has shorter limits of its own; when one of them ends
it, the status is `lookup-unavailable`. A volume that does not answer cannot hold the call: when the first check of the
paths takes longer than one second, the hook ends without text. The host stops the hook after 12 seconds. The hook
writes no production log entry and no anonymous telemetry. It never gives a permission decision. A call that names no
file of the repository, or only files that are done, ends without a start of the full program.
`threadnote install-hooks <agent> --apply` installs the hook by hand. In Claude Code, Threadnote also installs local
test-run capture after Bash calls; see [Test-run capture](test-run-capture.md).

#### Differences in Codex, Cursor and Grok Build

| Point                   | Codex                                                                                                                                                      | Cursor and Grok Build (`install-hooks cursor`)                                                                                    |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Start                   | Codex skips the hook until you review it: use `/hooks` in the CLI, or Settings > Hooks in the app                                                          | No extra step for the user file                                                                                                   |
| Read rules              | The shell tool. Codex also reads files with it                                                                                                             | `Read` and `Shell`                                                                                                                |
| Edit rules              | `apply_patch`, for each file that a line `*** Add File:`, `Update File:`, `Delete File:` or `Move to:` names                                               | `Write`                                                                                                                           |
| When the agent reads it | With the result of the tool. So the text comes before a patch only when a shell command named the file first                                               | With the result of the tool. A first edit without a read gets the text after the edit, and the text can say that the file changed |
| Folder of a command     | The folder of the session. When the agent selects another one, a relative path can show the notes of a wrong file with the same path in the session folder | The folder that the agent selects, then the folder in the payload, then the first workspace root                                  |
| Failed call             | Shows the text                                                                                                                                             | Shows nothing. The next call can show it                                                                                          |

In these agents, and in a cloud session, a text does not show again after a compaction.

With more than one workspace root, the hook uses only the first one and its worktrees.

Cursor and Grok Build read the same file, `~/.cursor/hooks.json`. The edit hook works in the Grok Build desktop app.
There is no recorded test of the edit hook in the Cursor app. The terminal program of Grok Build documents no field for
text to the model, so the hook shows nothing there and the file stays open.

Grok Build also runs the Claude Code hooks. The Claude Code entry shows nothing there, so the agent gets the text once.

#### Cloud agents

Cloud agents of Claude Code and Grok Build run the hooks that a repository commits. Write the file, review it and commit
it:

```sh
threadnote install-hooks claude --target cloud --project <repository> --apply
threadnote install-hooks cursor --target cloud --project <repository> --apply
```

The first command writes only this hook to `.claude/settings.json`. The second command writes it to `.cursor/hooks.json`.
With the code graph on, it also adds the hooks of the [pre-finish check](prefinish-check.md). Both commands keep your own
hooks, and `--remove` removes only the entries of Threadnote. On a computer that also has the user hook, the agent gets
the text once. On a machine without Threadnote, the hook shows nothing and gives no error.

The cloud machine needs Threadnote on the `PATH` and a copy of the share. For Grok Build, use
`threadnote cloud cursor bootstrap` in the `install` command of `.cursor/environment.json`. For Claude Code, use this
setup script:

```sh
curl -fsSL https://raw.githubusercontent.com/threadnote/threadnote/main/scripts/install.sh |
  THREADNOTE_BIN_DIR=/usr/local/bin sh -s -- --beta --no-start
/usr/local/bin/threadnote share init https://github.com/<org>/<memories>.git --team <team> --read-only
```

This hook needs Threadnote 6.0.0 or later. Until the release of 6.0.0, the installer gets a version with this hook only
with `--beta`. After the release, remove `--beta`.

A cloud product can keep the disk of an earlier setup. Then the copy is old until `threadnote share sync` runs.

- **Tested in December 2026:** the hook works in the cloud agents of both products with a private GitHub repository.
- **Not verified:** a private share, other Git hosts, and a cloud machine where the origin address of the repository is
  not the address of the Git host. The origin address must have the same host and path as on the computer that saved the
  memory. With another address, for example of a proxy, the hook finds no memory.
- **From the documents of the products:** Claude Code runs the hooks of a repository only in a cloud session with one
  repository, and not in the threads of a project. So do not add the share as a second repository. Grok Build runs no
  hooks while the environment is read-only.

In all other cases, also in Codex cloud, an agent can ask the team memory server for the
[memories of a file](team-memory-server.md#memories-of-a-file). This needs no Threadnote on the machine.

### Limits and link coverage of the Context Brief

The public task is limited to 4,096 UTF-8 bytes, repository `callerCwd` to 4,096 bytes, and project and Workset names
to 256 bytes each; MCP schema descriptions, CLI help, and validation failures expose the same exact bounds.
The v3 projection summarizes direct-link coverage as `coverage.memory.codeAnchors` with `requested`, `resolved`,
`matchedMemories`, and `complete`. When resolution is partial, `unresolvedOrdinals` identifies every failed zero-based
position in the deduplicated request without echoing its private selector; correct or remove those positions and
rerun. A directly selected memory carries `selectionBasis: "code-citation"` and may expose
bounded `codeRelations` entries with only the anchor ordinal, citation ID, file-or-symbol kind, and validation status.
The ordinary compact projection keeps the strongest relation. When multiple memories share requested anchors,
Threadnote may expose the overlap-connected current relations needed to prove that the cohort was admitted atomically;
the public array remains capped at the eight-request anchor limit.
Coverage describes explicit citations in the authorized indexed corpus, not semantic completeness; raw selectors,
repository IDs, paths, hashes, commits, and snapshots stay private.

The combined MCP text-plus-structured response and CLI projection accept `budgetTokens` or `--budget-tokens` from 800
through 1,500, defaulting to 1,250. Values below 800 are rejected before any evidence dependency runs. When graph
cards are omitted and continuation becomes `rerun-required`, both MCP result channels retain the same exact
`inspect-node` follow-up so an agent always has a bounded narrowing action instead of an unusable truncation notice.
With repository `codeRefs`, `locate` resolves the exact selected source nodes instead of allowing a task-semantic
metadata match to displace them. For `trace` and `impact`, direct imports, exports, re-exports, and tests are protected
before the graph edge limit and the first retained contract is co-ranked with that selector. Under maximum-budget
code-linked pressure, Threadnote
keeps memory, the incident direct contract, and the selector as one protected bundle when the memory has a valid stable
identity; it may omit the redundant graph card. Projected contract evidence paths are bounded to 48 UTF-8 bytes and
carry `pathTruncated: true` when shortened, so a valid long repository path cannot consume the recovery budget
silently. Modern v3 memory pointers use the bounded `threadnote://memory/<memory_id>` selector. `read_context`, CLI
`read`, MCP `resources/read`, and Manager resolve that selector only inside the caller-authorized active corpus and
recheck the live document's `memory_id` after relocation before returning bytes. The canonical storage URI therefore
does not have to fit in or survive beyond the brief. A legacy cited memory without a valid identity retains its
canonical URI when it fits; otherwise the protected bundle fails soft to a
`stable-memory-identity-unavailable` gap plus the exact graph selector. Task-only v2 output keeps canonical URIs.
When detailed citation receipts, summary, and relations are elided to guarantee the protected v3 bundle, both channels
report `citationDetailsOmitted: true`.
Coverage gaps participate in the deterministic projection too: the first gap remains visible and
`coverage.omissions.coverageGaps` reports how many additional gap codes did not fit.
Ready-graph reads use one shared two-retry budget for the whole brief and retry only storage failures explicitly marked
retryable. If the ready snapshot remains unreadable, its known ready coverage and citation fence survive and both MCP
channels retain a bounded `graph-status` diagnostic instead of returning an actionless empty graph.

Inverse citation lookup has an independent bounded selector scan. It reads up to 2,048 links of a selector. When a
selector has more links, or when closer matches of another selector fill its window, and the corresponding result lane
remains unfilled, Context Brief adds `code-anchor-recall-truncated` to `gaps`. This is an abstention receipt: deeper
eligible links may have been omitted, so it is not evidence that no cited memory exists. A true no-memory result requires
resolved anchor coverage and no truncation gap. If
`code-anchor-recall-no-active-memory` appears alongside `code-anchor-recall-truncated`, it means no active match was
found in the examined candidates; the truncation still governs any conclusion about the unexamined prefix.
`coverage.memory.codeAnchors.complete` describes anchor resolution, so always inspect `gaps` separately for recall
completeness.

Context Brief retrieves bounded graph and memory evidence first, then validates citations for the selected
memories. Returned durable decisions and handoffs keep `freshness` beside the memory excerpt and may include
`preciseStatus`, `citationReceipts`, and related entries in `stalenessAndConflicts`. MCP `structuredContent` and
`threadnote context brief --json` retain the full v2/v3 audit projection. MCP text content and the plain CLI return
parseable `context-brief-agent-view` v1 JSON: a compact, decision-equivalent view with selected graph identities,
memory excerpts and authority/trust, citation actions, coverage gaps, issues, follow-ups, and continuation. This dual
contract supports clients that expose only one MCP result channel; consumers must not assume both channels reach the
model. The combined MCP text-plus-structured UTF-8 size is still charged to the requested response budget.
When MCP selects `responseFormat: "agent"`, the view also starts with a bounded `answer` derived only from evidence
retained in that response. A task-only `locate` brief returns a fixed useful core: two source cards when available, the
matching recovery action, and required coverage receipts. It does not spend a larger caller budget on extra cards or
optional memory and relationship metadata; the answer names at most the two retained paths. If no source card fits,
the answer explicitly says that direct evidence was not retained and mentions recovery only when a recovery action is
present. Explicit `dual` responses and the plain CLI keep their prior audit projection without this synthetic answer,
preserving compatibility for structured consumers.

Validation reads only already-ready exact-current repository snapshots. A Workset brief checks citations only in its
configured member paths and does not fan out cold builds. Missing or stale members remain explicit unknown coverage;
run `threadnote workset prepare <name>` yourself when current evidence is required.

The hard bounds are:

- 24 selected memory candidates;
- eight citations per memory;
- 96 citation validations per brief;
- 32 cited repositories;
- validation concurrency of four;
- 1,250 estimated output tokens by default and 1,500 maximum.

Work beyond a bound becomes an explicit `unknown` receipt or output omission, never a repository-wide scan or a
silent freshness claim.

## Existing v1 and uncited memories

Threadnote does not require a citation migration. Schema-v1, schema-v2, schema-v3, and unversioned memories continue
through the normal recall ranking and can appear in Context Brief. They do not receive fabricated precise receipts.

When an uncited memory has a valid `sourceCommit` and exactly one repository snapshot resolves, Context Brief retains
the existing coarse commit comparison. Otherwise its freshness is `unknown`. The memory is still returned; an upgrade
does not turn legacy recall into an empty result.

New and rewritten records use schema v4. Upgrade every writer that may replace a shared cited memory before publishing
schema-v4 citations: an older writer does not understand the repeated `code_citation` header and may drop it while
reformatting the record.

## Replacement and candidate review

Citation evidence is bound to the prose that was reviewed:

- replacement with `codeRefs` or `--code-ref` captures new evidence;
- replacement without code references clears old citations and reports `clearedCodeCitations` or a CLI message;
- citations are never silently inherited across edited prose, with one exception: the
  [team memory server](team-memory-server.md) keeps the citations of a memory that it edits, because it cannot capture
  new ones. Its file search calls each link not checked;
- `review_session_context` captures optional `codeRefs` at review time;
- an approved candidate keeps those reviewed immutable citations rather than recapturing them during approval.

Read the old memory and current source before replacing a stale claim. Threadnote does not automatically repair a
relocated link or rewrite natural-language memory.

## Sharing restrictions

Code citations are preserved across a supported sharing boundary; Threadnote never silently strips them. A cited
memory is publishable only when all citations:

- were captured from clean committed source;
- use a portable remote repository identity; and
- contain valid canonical metadata.

Dirty-worktree, local-only, or malformed citations block publishing. Commit the cited source and recapture before
sharing. The ordinary content scrubber, preview, confirmation, and active-durable-only rules still apply. See
[Team sharing](share.md).

A memory with a private pending anchor is also blocked from publication. Prepare and finalize it first. The CLI may
instead pass `--allow-uncited-pending-code-refs` as an explicit decision to publish the currently uncited canonical
memory and discard the private intent; MCP callers can make the same decision by replacing the memory without
`codeRefs` before publication. Pending locators never cross the sharing boundary.

## Optional telemetry

Anonymous telemetry remains disabled by default and requires explicit consent for schema v6. A successful Context
Brief may report only closed local/workset scope, task-only-v2/code-anchored-v3 contract, phase timings including the
code-linked-memory lane, returned lane, bounded code-anchor coverage/gap/recovery classes, citation validation
coverage/result classes, a closed unknown reason, output truncation, and power-of-two count buckets. Deferred citation
finalization may report only its closed trigger/result and power-of-two latency/work buckets. It never exports memory
text or identity, citation IDs, tasks, paths, symbols, selectors, repository or Workset identity, commits, snapshots,
hashes, exact private counts, or raw errors. Failed and interrupted briefs or finalization passes do not emit
result-derived classifications.

Telemetry can diagnose latency, coverage, abstention, and warning trends; it cannot prove citation correctness or the
absence of stale memory. See [Optional anonymous telemetry](telemetry.md).
