# Background local model setup

Threadnote prepares Gemma 4 (`gemma-4-e4b-it-q4`) in the background after a normal standalone installation or update. The pinned model is 4,590,807,392 bytes, approximately 4.6 GB. Setup checks available memory and disk space before downloading and verifies the complete file against its pinned SHA-256 before marking it ready. The current minimum effective memory requirement is 8 GiB; space and memory checks may defer setup on a constrained workstation.

Installing or updating Threadnote finishes independently of this download. You can use other features while setup runs. Downloading the model does not start inference, generate a draft, or apply a memory change. Generation starts when you request it, and by default when a weak recall through the MCP server asks for a local decision (see [Local decisions in recall](#local-decisions-in-recall)).

Automatic requests run only from the validated active standalone release. Older Manager or MCP sessions stop requesting their previous model pin after an update. An unmanaged executable or a missing/invalid active-installation pointer defers automatic setup; explicit `threadnote models setup --retry` remains available.

An existing, verified copy is reused. Interrupted transfers can resume. Only one setup worker owns a model job for a data home. Network failures use bounded retries; an eligible Manager or MCP session checks due retries once a minute, and a later session can recover interrupted work.

## Local decisions in recall

When a recall through the MCP server has low or medium confidence, Threadnote asks the ready local generation model a
yes-or-no question for each of the first 8 candidates: is the candidate directly relevant to the query? The answers
select the candidates for grounded query expansion and filter the result after expansion. This is on by default. The
`recall` command of the CLI and recall with high confidence make no decision.

- Memory: the decision model needs about 6.2 GB while it is loaded. The local-model worker unloads it 5 minutes after
  the last decision, also while embedding requests continue.
- Time: all decisions of one recall share a limit of 3 seconds. On an Apple M1 Max with a loaded model, a decision
  for 8 candidates took 1.5 to 2 seconds, and a weak recall took about 2.2 to 2.5 seconds longer than with the
  decisions off. The first decision starts the model load, which takes a few seconds; recall does not wait for it and
  continues without a decision.
- Failure: if the model is not ready, is loading, or a decision fails or reaches its limit, recall returns its
  result without the decision. After the first decision of a recall reaches its limit on a loaded model, the process
  makes no decision for 10 minutes.
- Off switch: add `THREADNOTE_LOCAL_DECISIONS=off` to the `env` (or `environment`) block of the `threadnote` MCP entry
  in the configuration of your agent client, then restart the client. Recall then makes no decision and does not load
  the generation model for a decision. If no generation model is selected explicitly,
  `threadnote models setup --auto off` or `THREADNOTE_MODEL_SETUP=off` also stops the decisions, because they stop the
  Gemma default for all generation, memory enrichment included.

A configured loopback AI endpoint takes precedence over the local decision, and the off switch does not affect it. A
configured remote endpoint does not stop the local decision.

By default, `review_session_context` also uses the local generation model to compare a candidate with a stored memory.
The review can wait up to 10 seconds, because it waits for the model load. If there is no answer, rules decide, and the
reason of each candidate names the source. The loopback AI endpoint does not replace this decision.
`THREADNOTE_LOCAL_DECISIONS=off` turns it off too.

- The review has no cooldown. Each review can wait up to 10 seconds again after the model unloads.
- The model judges only a memory with the same target, or a memory with another topic and a token similarity from 0.3
  to below 0.82. Both texts must be within the size limit of about 6,000 bytes together.
- Other memory requests can wait while a review waits for the model load.

## Your choices stay yours

An explicit generation model or provider selection is preserved, including a provider chosen in Manager. Gemma becomes the effective local generation default only when it is ready and no generation model or provider was explicitly selected. Preparing the local model does not replace an explicit selection or modify the selection file. A previously installed model is retained even when automatic setup is turned off.

Older selection files do not distinguish an explicit disabled generation choice from an unset generation role. If you want to keep generation unconfigured, turn automatic model setup off explicitly.

## Embedding choices

The embedding model of memory recall can be selected on its own. The optional [code graph](code-graph-readiness.md), off by default, has its own selection with the purpose `graph`. The existing shared `embedding` selection remains the fallback for both purposes, including in older selection files:

```sh
threadnote models select qwen3-embedding-0.6b-q8 recall
threadnote models list
threadnote models clear recall
```

`models list` shows the effective model of each purpose and marks when a purpose inherits the shared choice. Selecting a purpose-specific model requires that model to be installed and verified. An unavailable explicit choice remains unavailable until you select another model or clear that purpose override; Threadnote will not silently switch models. Removing a model that is selected for a role or purpose is refused until those selections are changed. Without an installed recall model, recall stays lexical, `threadnote doctor` warns with `threadnote repair` as the next step, and `threadnote index rebuild` prepares the lexical index only. Lexical recall [finds few Chinese and Japanese words](troubleshooting.md#recall-does-not-find-a-chinese-or-japanese-word). Graph vectors are stored per model; run `threadnote graph index` after changing the graph model and `threadnote index rebuild` after changing the recall model.

## Progress and controls

Manager shows local model readiness and offers setup controls. The same controls are available through the CLI:

```sh
threadnote models setup --status
threadnote models setup --status --json
threadnote models setup --auto off
threadnote models setup --auto on
threadnote models setup --retry
```

`--auto off` persists for the selected data home and stops an active setup worker safely. `--retry` does not override that preference: use `--auto on` to re-enable setup. Explicit provider/model selections remain unchanged by either command. Use `--home /path/to/data` with these commands when managing a separate data home.

For one installation or update, skip its automatic setup request:

```sh
threadnote install --no-model-setup
threadnote update --no-model-setup
```

The shell installer forwards `--no-model-setup` to the installed binary. The PowerShell installer accepts `-NoModelSetup`. This skips that invocation; a later eligible Manager or MCP startup can still request setup. To prevent later requests too, persist `--auto off` or set `THREADNOTE_MODEL_SETUP=off` in the environment of every Threadnote process. Binary automatic-update preferences are independent of model setup preferences.

Dry runs never start setup. Automatic setup is excluded from source execution, managed development builds, test/CI processes and cloud toolsets. Developers can still explicitly request model setup with the public CLI.

## If setup needs attention

Check `threadnote models setup --status` or Manager for the current state. Free disk space or memory, restore network access, and use `--retry` when the resource problem is resolved. Permission or unreadable-state errors require restoring access to the selected data home. Automatic setup also requires a stable directory identity; if the filesystem cannot supply one, check the intended home and request setup explicitly with `--retry`. A checksum failure needs investigation before retrying; unverified bytes are never treated as ready. Unsupported runtime platforms report a reason rather than starting native inference.

An older updater may omit a custom `--home` when invoking post-update or repair. These commands do not request Gemma setup. Start the updated Manager or MCP server with the intended `--home`; its eligible startup performs catch-up in that home. A new updater passes the canonical home directly to its new-binary setup coordinator, including when repair and post-update migrations are skipped.

Uninstall stops and drains setup before erasing a data home. Queued requests are bound to the original directory identity and cannot recreate an erased home or initialize a replacement directory at the same path.

## Pilot workstations

Before beginning an RFC756 pilot, verify the installed release, selected data home, setup readiness, and the pinned model identity/hash in that workstation's receipts. A successful download or a manual inference smoke does not admit a pilot case or establish proposal quality. Preserve earlier blocked attempts; capture the human expectations and complete the pilot's evidence/admission checks before generating a proposal.
