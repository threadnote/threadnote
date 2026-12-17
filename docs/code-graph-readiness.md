# Code graph readiness

## Turn the code graph on or off

The code graph is optional and off by default, also after an update of a home that has a graph. While it is off,
Threadnote starts no graph build, watcher or code embedding, and agents get no graph tools, skill or instructions.
Memory, Context Brief and the development workflows need no graph; they use Git.

```sh
threadnote graph enable
threadnote graph disable
```

Both commands refresh the connected agents; restart the agents after them. The setting is in
`~/.threadnote/code-graph.json`. `THREADNOTE_CODE_GRAPH=on` or `off` overrides it for one process.

Graph data stays until you delete it. The first command shows its size and the second deletes it:

```sh
threadnote graph purge --all
threadnote graph purge --all --apply
```

The rest of this page applies while the code graph is on.

Threadnote separates useful discovery from claims that require the exact current source.

## Stale discovery and current claims

`query`, `node`, `neighbors`, and `explain` may return an immutable compatible ready snapshot while a durable refresh is
active, queued, or deferred. Treat those cards as bounded discovery evidence: verify exact literals in the checkout
before relying on details. `path`, `impact`, and exact-current citation claims remain strict and must wait for current
evidence. `analyze_code_graph` defaults to strict `freshness: current`; its explicit `ready` and `allow-stale` policies
accept compatible ready evidence from the selected project and disclose its freshness.

A successful stale `inspect_code_graph` discovery read schedules a keyed durable refresh off the response path.
Repeated reads coalesce that maintenance work and keep returning the compatible ready snapshot while refresh is queued,
active, or deferred.

Use `freshness: ready` when a snapshot exists and exact-current refresh is blocked. It may start a bounded refresh on a
cold project. Use `freshness: allow-stale` when the request must not start indexing: a cold project returns
`unavailable` with `reason: no-ready-snapshot`. Historical `projectCoverage` does not establish that a project-ready
snapshot is readable, and selecting a sibling project does not make its evidence applicable.

Whole-graph reads use persisted analysis summaries or bounded paged reads without waiting for summary backfill.
Snapshot protection still applies: writer contention during lease acquisition returns a bounded deferred state instead
of authorizing an unleased read. Check the semantic result type before treating a successful MCP call as analysis.

## Continuity and recovery

Refresh continuity is additive, privacy-safe metadata: `active`, `queued`, `deferred`, or `idle`, with an optional
bounded `retryAfterMilliseconds`. `cgdq_…` queue, current, and latest-demand tokens are opaque correlation values only;
they are never paths, capabilities, or inputs for selecting work. Shared targets converge on the same tokens.

The durable reducer is latest-wins before publication. Once a snapshot is published, publication is irrevocable; a
newer demand may follow it, but cannot rewrite the published result. After a crash, persisted demand and published
snapshots are reconciled so recovery converges without treating the sidecar as graph or publication authority.

Agents should keep making bounded progress with stale cards and exact source verification. Retry once before a strict
current or relationship claim, or when no usable cards survive; do not tight-poll an active, queued, or deferred state.
Use `threadnote graph status` or diagnostics for bounded inspection.

## Symbol vectors in large repositories

Structural indexing does not change: graph queries work when the snapshot is promoted. At 100,000 symbols or more,
`threadnote setup` and `threadnote graph index` then print the symbol count, an estimated embedding time and an
estimated disk cost, and ask before they build symbol vectors. Without an interactive terminal (or with `--json`), they
skip the vectors.

A skip is recorded for the worktree view, so background refresh does not build the vectors. Graph index and status
then say that symbol vectors are absent, and Context Brief reports the `symbol-vectors-absent` gap. Run
`threadnote graph index --wait-vectors` to build them; this also clears the recorded skip. `--no-vectors` skips without
asking and records nothing. Smaller repositories keep the previous behavior.

## Memory writes

An active private cited memory can store now, anchor privately, and finalize after a current graph is ready. Pending
anchors are not evidence or shared backlinks. Shared and inactive writes remain strict and require current citations.

For the supported agent catalog, see [/agents/](https://threadnote.io/agents/); this article intentionally does not
duplicate that list.

## Stage 3 release gate

The release runner creates three disposable linked worktrees, seeds real graph snapshots, and starts two independent
stdio MCP hosts against one private `THREADNOTE_HOME`. It holds the production database writer lock and a real SQLite
WAL writer transaction while checking stale discovery and strict-current boundaries. It then drives f1 → f2 → f3,
checks durable demand and build history, kills an MCP claimant while the production spawn lock is held, and kills a
host after its real graph child has adopted the demand. Recovery must converge through the surviving host.

Run from an exact clean candidate checkout after installing that candidate with `bun run dev:install-global` and
resolving any global-runtime ownership handoff. Supply the canonical managed executable and its verified SHA-256;
the runner revalidates the complete managed payload, dependency manifests, runtime, and source commit before and
after execution. It does not install or switch runtimes. It currently requires a POSIX runner, Git, Bun, and private
temporary storage; subprocesses use an isolated process home and disabled inherited Git configuration.

```sh
bun run gate:code-graph:stage3 -- --mode plan
```

Use `--mode execute` only when intentionally running the final candidate gate:

```sh
bun run gate:code-graph:stage3 -- \
  --mode execute \
  --candidate-ref <reviewed-ref> \
  --candidate-commit <exact-40-hex-commit> \
  --candidate-executable <absolute-canonical-managed-threadnote> \
  --candidate-executable-sha256 <exact-64-hex-sha256> \
  --output <absolute-new-json-file-outside-any-git-checkout>
```

Plan mode performs no candidate execution and cannot produce passing evidence. Execute mode accepts no observation
imports or replay files. Any missing phase, ambiguous ownership, failed cleanup, changed runtime, or privacy failure
refuses the run. The output parent must already exist, and an existing output file is never overwritten.

The retained artifact contains candidate provenance, opaque continuity tokens, observed states, and bounded retry
guidance. Paths, source text, process IDs, request fingerprints, and native errors stay out of the observation
projection. The runner makes no latency or performance claim. A timeout is a failed gate, not evidence of successful
continuity; investigate the failure and run a fresh complete gate. Temporary fixtures are removed after their owned
processes stop; an ownership or cleanup failure retains the temporary directory for local investigation.
