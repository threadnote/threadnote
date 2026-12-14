# Pre-finish check

The pre-finish check shows what a change in the worktree touches before you finish it. It compares the worktree with
a base and lists the changed symbols, their call sites, the test files that cover them with the run status that
[test-run capture](test-run-capture.md) recorded, and the memories cited to the changed files.

## How to request it

- MCP: `inspect_code_graph` with `operation: "check"` and `callerCwd`. Add `base` to compare with a named commit or
  ref, and `project` to read a configured project graph. `budgetTokens` sets the output cap, from 800 to 1,500 tokens
  (default 1,500). The operation rejects `query`, `symbol` and the traversal parameters.
- CLI: `threadnote context prefinish`, with optional `--cwd`, `--base`, `--project`, `--session` and `--json`.

The check reads Git, a compatible ready graph, the active memories and the capture store. It writes nothing, except
that the capture store removes expired records when it is read. It never starts indexing and does not use symbol
vectors. Without a compatible ready graph, it fails like [contract evidence](contract-evidence.md) and names the route
that builds the graph.

## Base

Without `base`, the check uses the merge base of `HEAD` with the default branch. The default branch is the target of
`refs/remotes/origin/HEAD`, else `main`, else `master`. With `base`, the check uses that commit directly. The output
names the ref and the commit, and says whether the commit is a merge base. A `base` that is not a commit is an error.

The changed files are the tracked files that differ from the base, including uncommitted changes, plus untracked files
that Git does not ignore. Rename detection is off, so a renamed file is a deleted file and an added file.

## Changed symbols

A changed symbol is a graph declaration in a changed file whose span overlaps a changed line. A whole file counts as
changed, so all its declarations are changed symbols, when one of these is true:

- The file is untracked, deleted or binary, or Git quotes its path in the diff.
- The current file content differs from the indexed content, so the indexed lines no longer match.
- The diff could not be read in full.

Locals inside a changed function or value are not listed. Class and namespace members are listed. A file that is not
in the graph has no changed symbols. The check reads the first 256 changed files from the graph and gets call sites
and tests for the first 200 changed symbols. It reads at most 500 declarations of one file. It says so when it reaches
any of these limits.

## Call sites and covering tests

Call sites and covering tests come from contract evidence for the changed symbols. Covering tests are structural: a
test file covers a symbol when it calls or references it. A changed test file is also listed. Covering test files are
grouped by path.

## Run status

| Status         | Meaning                                                                                            |
| -------------- | -------------------------------------------------------------------------------------------------- |
| `run`          | A captured run in this session named the test file, a directory that holds it, or a matching glob. |
| `run-in-suite` | A captured whole-suite run in this session used a runner whose test files include this file.       |
| `not-run`      | Capture is active for this session and no captured run includes the file.                          |
| `unknown`      | Capture is not active for this session, or the host gave no session id.                            |

`run` and `run-in-suite` show the runner and the exit status. A test file is `passed` only when its latest matching
run comes from this session, exited 0, and finished after the last change to a changed file. A run that finished before
that change shows `before the last change` and is not `passed`. The check never reports `passed` for `unknown`.

The last change is the latest modification time of the changed files. A deleted or renamed file counts with the
modification time of its nearest existing directory. Two changes are not seen:

- A capture records when the run finished, not when it started, so an edit made while the run was in progress counts
  as covered.
- A file that was reverted to the base content leaves the diff and adds no time.

The session is the host session id. MCP reads `CLAUDE_CODE_SESSION_ID`, which Claude Code gives to the MCP server
process. The CLI uses `--session`, else `CLAUDE_CODE_SESSION_ID`. Capture is active for a session only when the
capture store holds an unexpired boundary marker for that session and worktree. Runs stored without a session never
count; the output gives their number.

Codex captures nothing in 6.0.0, so its run status is `unknown`. Cursor and Grok Build agents store runs under the
conversation id, but their MCP server process does not receive that id, so their run status through MCP is `unknown`.
Pass the id with `threadnote context prefinish --session <id>` to use those runs.

A target matches a test file as follows:

- The target is the file.
- The target is a directory that holds the file or a glob that matches it, and the runner collects the file as a test
  (see below).
- For `vitest`, `jest` and `bun test`, the file path contains the target and the runner collects the file, because
  these runners treat a target as a path filter.
- For `go test`, the target is the package directory of a `_test.go` file, or a parent of it with `/...`.
- A pytest node id (`file::test`) runs part of a file and does not match. A Bazel label names no file and does not
  match.

A runner collects a file as a test by its default convention: `.test.` and `.spec.` JavaScript and TypeScript files,
and files directly in `__tests__`, for `vitest`, `jest` and `bun test`; `test_*.py` and `*_test.py` for `pytest`;
`*_test.go` for `go test`; Rust test sources for `cargo test`; any test source for `bazel test` and the package-manager
`test` scripts. A whole-suite run includes the files that its runner collects. Helpers and fixtures in a test directory
are not collected. The check does not read runner configuration, so a file that the configuration excludes can show
`run-in-suite`.

## Cited memories

The check lists active memories of the project whose code citations name a changed file of this repository. The
project is `project`, else the repository name. The list shows at most 5 memories and the total.

## Bounds

The output keeps totals and counts what it omits. It shows at most 20 changed files, 20 changed symbols, 20 test files
and 5 memories, and the call sites that contract evidence shows. Then it removes entries from the longest list until
the output fits `budgetTokens`. It states whether symbol vectors are present, notes a graph snapshot that is not
`HEAD` or is stale, and marks repository text as untrusted evidence.
