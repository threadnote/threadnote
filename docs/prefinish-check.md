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
run comes from this session, exited 0, finished after the last change to a changed file, and proves that it collected
the file (see below). A run that finished before that change shows `before the last change` and is not `passed`. The
check never reports `passed` for `unknown`.

The last change is the latest modification time of the changed files and, when capture is active, of the runner
configuration files that the check read. A deleted or renamed file counts with the modification time of its nearest
existing directory. A symbolic link counts with the later of its own time and its target's time. Two changes are not
seen:

- A capture records when the run finished, not when it started, so an edit made while the run was in progress counts
  as covered.
- A file that was reverted to the base content leaves the diff and adds no time.

The session is the host session id. MCP reads `CLAUDE_CODE_SESSION_ID`, which Claude Code gives to the MCP server
process. The CLI uses `--session`, else `CLAUDE_CODE_SESSION_ID`, else `CURSOR_CONVERSATION_ID`, and skips blank values.
Capture is active for a session only when the capture store holds an unexpired boundary marker for that session and worktree. Runs stored without a session never
count; the output gives their number.

Codex captures nothing, so its run status is `unknown`. Cursor and Grok Build agents store runs under the
conversation id, but their MCP server process does not receive that id, so their run status through MCP is `unknown`.
Their agent shells export the same id as `CURSOR_CONVERSATION_ID`, so `threadnote context prefinish` in that shell
uses those runs; `--session <id>` names the id directly. Install capture with
`threadnote install-hooks <claude|cursor> --apply`.

A target matches a test file as follows:

- The target is the file.
- The target is a directory that holds the file, at a path-segment boundary, or a glob that matches it, and the runner
  collects the file as a test (see below). A path that only contains the target, or a sibling directory with the same
  prefix, does not match.
- For `go test`, the target is the package directory of a `_test.go` file, or a parent of it with `/...`.
- A pytest node id (`file::test`) runs part of a file and does not match. A Bazel label names no file and does not
  match.

A matching run proves that it collected the file, and so can be `passed`, only in these cases:

| Runner                        | Proves a run                                                                                         |
| ----------------------------- | ---------------------------------------------------------------------------------------------------- |
| `vitest`, `jest`, `bun test`  | A whole-suite run, a directory target or a named file, when read patterns collect the file.          |
| `pytest`                      | A target that is the file. A directory or whole-suite run depends on configuration it does not read. |
| `go test`, `cargo test`       | Never. Build tags, `testdata`, nested modules and workspace members decide what runs.                |
| `bazel test`, package scripts | Never. The real command is unknown.                                                                  |

A JavaScript runner filters even a named file through its patterns, so a named file needs read patterns too. A glob
target never proves a JavaScript run, and neither does a `jest` target with a regular-expression character (`[`, `]`,
`(`, `)`, `+`, `?`, `*`, `{`, `}`, `|`, `^`, `$` or `\`), because Jest reads a target as a regular expression. Test-run
capture records a `vitest`, `jest` or `bun test` run only when it starts at the worktree root, because these runners
read the configuration in their working directory.

A run that does not prove collection still shows `run` or `run-in-suite` with the runner and the exit status. The text
adds `runner test patterns not read, so not passed; run this test file by path to confirm`, and the JSON adds
`patterns: "inferred"`.

The check reads the test-file patterns of `vitest`, `jest` and `bun test` from the worktree root without running any
configuration. It reads a file only when it is a regular file of at most 256 KiB; a symbolic link or any other file
type makes the patterns unread.

- `vitest`: the first `vitest.config.*`, else `vite.config.*` (`ts`, `mts`, `cts`, `js`, `mjs` or `cjs`). The check reads
  `test.include` and an optional `test.exclude`. A `vitest.workspace.*` or `vitest.projects.*` file makes the patterns
  unread.
- `jest`: the first `jest.config.*` (the same extensions or `json`), else the `jest` key of `package.json`. The check
  reads `testMatch`; each pattern must start with `**/`, because Jest matches it against absolute paths. JSON files are
  parsed as JSON.
- `bun test`: a `bunfig.toml` with a `[test]` table makes the patterns unread.

A JavaScript configuration is readable only when the pattern key appears once, only as a key, with an array of string
literals. Supported glob syntax is `*`, `**`, `?`, a leading `./` and one level of `{a,b}`, with at most 256 include
and exclude globs after expansion. These make a configuration unreadable: any other value or glob syntax, a spread, a
`mergeConfig` call, a variable with the pattern key's name, or a key that moves the root, adds projects or filters
tests. For `vitest` these keys are `root`, `dir`, `projects`, `workspace`, `extends`, `testNamePattern` and `typecheck`;
for Jest they are `rootDir`, `roots`, `projects`, `testRegex`, `testPathIgnorePatterns`, `preset` and
`testNamePattern`.

Without a configuration file, a runner collects files by its default convention: `.test.` and `.spec.` JavaScript and
TypeScript files for `vitest`; those and files directly in `__tests__` for `jest`; `*.test.*`, `*_test.*`, `*.spec.*`
and `*_spec.*` JavaScript and TypeScript files for `bun test`. Files under `node_modules` are not collected. To show a
run, `pytest` uses `test_*.py` and `*_test.py`, `go test` uses `*_test.go`, `cargo test` uses Rust test sources, and an
unread configuration, `bazel test` and package scripts use any test source. Helpers and fixtures in a test directory
are not collected.

## Cited memories

The check lists active memories of the project whose code citations name a changed file of this repository. The
project is `project`, else the repository name. The list shows at most 5 memories and the total.

## Bounds

The output keeps totals and counts what it omits. It shows at most 20 changed files, 20 changed symbols, 20 test files
and 5 memories, and the call sites that contract evidence shows. Then it removes entries from the longest list until
the output fits `budgetTokens`. It states whether symbol vectors are present, notes a graph snapshot that is not
`HEAD` or is stale, and marks repository text as untrusted evidence.
