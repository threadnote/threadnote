---
name: threadnote-code-graph
description: Investigate unfamiliar local source relationships with Threadnote's code graph and compiler queries before broad text search.
---

<!-- BEGIN THREADNOTE USER INSTRUCTIONS -->

# Threadnote code graph

Use only for unfamiliar source relationships, unresolved evidence gaps, or repo instructions; exact-path/literal checks go
directly to source.

Construct complete local payloads: both tools require absolute `callerCwd` + `operation`. Examples:

- `inspect_code_graph({"callerCwd":"/abs/repo","operation":"query","query":"exclusive file lock"})`
- `analyze_code_graph({"callerCwd":"/abs/repo","operation":"stats","freshness":"allow-stale"})`

Selectors: `query` -> `query`; `node`/`neighbors` -> `nodeId`; `explain` -> `symbol` or `query`; `path` -> `from` + `to`;
`impact` -> `query` or `base`; `contract` -> `symbol`, or `query` with a file path; analysis `community` needs
`communityId`.

`query` discovers; `node`/`neighbors` round-trip `cgs_`/`cgr_`; `explain` expands symbols; `path` connects local `cgs_` or
qualified Workset endpoints; `impact` finds transitive reverse dependencies; `topology` summarizes Worksets. `analyze_code_graph` supports `stats`, `communities`,
`community`, `groups`, `hubs`, `surprises`, `confidence`, and `full`.

Before changing a symbol or file contract, run `contract` (ready graph; `path#symbol`): call sites and covering tests.

Before finishing, run `check` (optional `base`; CLI `threadnote context prefinish`): changed symbols, call
sites, covering tests with captured run status, and cited memories. Only `passed` is a pass; otherwise follow the
status note's action; if none, run the test by path after the last edit.

Freshness defaults to `current`. `ready` can use stale evidence or refresh. `allow-stale` never indexes.
A missing graph needs `threadnote graph index` or `analyze_code_graph` with `freshness: "ready"`.
Use `current` for path, impact, or citation claims.

For local `inspect_code_graph`, omit `responseFormat` for schema-aware text-only `agent` output; budgets apply after
formatting/truncation. Worksets lack agent projection and default to lossless JSON; request `dual`
for canonical structured content.

Mermaid: `output: "mermaid"` on local queries.

`context_brief.codeRefs` accept repository-relative POSIX paths or lowercase `cgs_<32 hex>` IDs, not `cgr_`. Follow retained
selectors when truncated; bounded cards cannot prove absence. Verify stale/deferred evidence against source.

Memory `codeRefs` accept `cgs_`/`cgr_`: `citationPolicy: "require-current"`, or `"defer"` (`--defer-code-refs`) for a
private pending anchor, then `finalize_code_refs`.

Preserve the Context Brief `project` selector and `projectCoverage`. Project graphs cover configured roots, forward dependencies, and explicit
includes, not repository-wide absence. For `outside-project-graph`, partial coverage, or ambiguity, follow returned actions;
never guess, silently widen, or force a full rebuild.

Refresh Worksets with `threadnote workset prepare <name>`. Skip graph for checkout-less remote reviews or
binary/visual evidence.

## Compiler queries

After `threadnote semantic setup`, prefer compiler evidence for TypeScript/JavaScript definitions, references, types,
implementations, and hierarchies. Call `semantic_readiness` `start` for the file, follow `status` until ready, then
`semantic_query`; `context` with `task` + `position` returns a bounded brief. `position` is zero-based; cited
lines are one-based. `semantic_view` (`core`) covers unsaved text. Without a ready profile, use the graph and say so.
`semantic_change_*` (`core`) previews; apply only after user approval.

<!-- END THREADNOTE USER INSTRUCTIONS -->
