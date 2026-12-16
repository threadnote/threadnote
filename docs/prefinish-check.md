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

## Graph project

At the root of a repository with several scopes, the changed files select the project. The
[selection rules](code-graph-scopes.md#select-from-the-request) apply. The output names the project and, when the
changed files selected it, the file that decided. Without changed files the check succeeds and reads no graph.

The check always lists every changed file of the worktree. Two more lists show the files outside the roots of the
project:

- `Not covered by project <name>` (`notCovered` in the JSON): the check found no symbols, call sites or tests for them.
- `Outside the roots of project <name>, covered as dependencies` (`dependencies`): the check includes them, but only
  with the call sites in this project.

Other projects can use these files too. The output gives the command that checks each other project (`otherProjects`).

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

A matching run proves that it ran the file, and so can be `passed`, only for `vitest`, `jest` or `bun test`, and only
when the runner patterns collect the file. These patterns come from a readable configuration at the worktree root, or
from the runner defaults when no configuration file exists.

| Runner                        | Proves a run                                                                                                   |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `vitest`, `jest`, `bun test`  | A whole-suite run, a directory target or a named file, when the patterns collect the file.                     |
| `pytest`                      | Never. `PYTEST_ADDOPTS`, `addopts` in an ini file and plugins can filter a run, and the check cannot see them. |
| `go test`, `cargo test`       | Never. Build tags, `testdata`, nested modules and workspace members decide what runs.                          |
| `bazel test`, package scripts | Never. The real command is unknown.                                                                            |

A JavaScript runner filters even a named file through its patterns, so a named file needs readable patterns too. A
glob target never proves a JavaScript run, and neither does a `jest` target with a regular-expression character (`[`,
`]`, `(`, `)`, `+`, `?`, `*`, `{`, `}`, `|`, `^`, `$` or `\`), because Jest reads a target as a regular expression.
Test-run capture records a `vitest`, `jest` or `bun test` run only when it starts at the worktree root, because these
runners read the configuration in their working directory.

A run that does not prove that it ran the file still shows `run` or `run-in-suite` with the runner and the exit status.
The JSON adds `unproven` with the reason, and the text adds a short note:

| `unproven` | Reason                                                                                              | Next action                                                                        |
| ---------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `config`   | A `vitest`, `jest` or `bun test` configuration exists but is not in the readable shape (see below). | Report the exit status as unproven.                                                |
| `collect`  | The readable runner patterns do not show that the file is collected.                                | Report the exit status as unproven.                                                |
| `target`   | A glob target, or a `jest` target with a regular-expression character.                              | Run the file by path, or for `jest` a path with such a character, the whole suite. |
| `runner`   | `pytest`, `go test`, `cargo test`, `bazel test` or a package script.                                | Report the exit status as unproven.                                                |

These cases give `config`:

- The configuration file is not a regular file (a symbolic link or a FIFO), is over 256 KiB, or is not read in one
  second.
- A `vitest.workspace.*` or `vitest.projects.*` file exists.
- A project, `~/.bunfig.toml` or `$XDG_CONFIG_HOME/.bunfig.toml` bunfig contains the word `test` or a backslash.
- The configuration is not in the shape below, has a key that is not on the allowlist, or has a pattern over a glob
  limit.

The check reads the test-file patterns of `vitest`, `jest` and `bun test` without running any configuration. It reads
a file only when `lstat` reports a regular file, the file opens without following a symbolic link as a regular file of
at most 256 KiB, and the check reads it in full within one second. Any other file makes the patterns unread. The last-change time uses the modification time from
the open file.

- `vitest`: the first `vitest.config.*`, else `vite.config.*` (`ts`, `mts`, `cts`, `js`, `mjs` or `cjs`), at the worktree
  root. A `vitest.workspace.*` or `vitest.projects.*` file makes the patterns unread. This repository keeps its root
  `vitest.config.ts` in the readable shape; the CI long groups live in `tools/ci/vitest-ci.config.ts`.
- `jest`: the first `jest.config.*` (the same extensions or `json`), else the `jest` key of `package.json`. The check
  reads the top-level `testMatch`; each pattern must start with `**/`, because Jest matches it against absolute paths.
  JSON files are parsed as JSON.
- `bun test`: a `bunfig.toml` at the worktree root, `~/.bunfig.toml` or `$XDG_CONFIG_HOME/.bunfig.toml` that contains
  the word `test` or a backslash makes the patterns unread. TOML can set the test table in many forms, such as
  `[test]`, `["test"]`, `test.root = …` and a quoted key with a `\u` escape.

A JavaScript or TypeScript configuration is readable only in this shape: after comments, the file holds only `import`
statements and then one export of an object literal, with an optional `;`. The export is `export default {…}`,
`module.exports = {…}` or, for `vitest`, `export default defineConfig({…})` or `defineProject({…})` imported from
`vitest/config` or `vite`. Any other statement or expression makes the configuration unreadable, for example an
assignment, `Object.assign`, a variable or a function. In the object, a key is a name or a string with a value, or a
shorthand name; a computed key, a spread, a method or a repeated key makes the configuration unreadable. Anywhere in
the object, `=`, `=>`, a call or a `__proto__` key makes the configuration unreadable, also in a key the check does not
read.

The check reads the `vitest` patterns only at `test.include` and `test.exclude` of the exported object, and the `jest`
patterns only at the top-level `testMatch`. Each must be a literal array of string literals. Without `test.exclude`,
`vitest` uses its default excludes (below).

A readable configuration holds only keys from an allowlist: keys that the check accepts as not changing pattern-based
file selection. Setup files, transforms and environments run code that the check does not read, as a test file can.
Any other key makes the configuration unreadable, also a key that a later runner version adds. A `jest` pattern proves
only `.js`, `.jsx`, `.ts` and `.tsx` files, because jest crawls only its module file extensions. The lists are
`VITEST_TOP_LEVEL_KEYS`, `VITEST_TEST_KEYS` and `JEST_KEYS` in `apps/threadnote/src/test_runs/runner_patterns.ts`:

- `vitest`, at the top level: `test`, `resolve`, `define`, `esbuild`, `server`, `css`, `optimizeDeps`, `ssr`,
  `cacheDir`, `envDir`, `envPrefix`, `json`, `assetsInclude`, `logLevel` and `clearScreen`.
- `vitest`, in `test`: `include`, `exclude`, `environment`, `environmentOptions`, `globals`, `setupFiles`,
  `testTimeout`, `hookTimeout`, `teardownTimeout`, `coverage`, `poolOptions`, `alias`, `deps`, `server`, `css`,
  `clearMocks`, `mockReset`, `restoreMocks`, `unstubEnvs`, `unstubGlobals`, `isolate`, `fileParallelism`,
  `maxWorkers`, `minWorkers`, `maxConcurrency`, `retry`, `silent`, `logHeapUsage`, `snapshotFormat`,
  `snapshotSerializers`, `env`, `chaiConfig`, `diff` and `fakeTimers`.
- `jest`, at the top level of a JavaScript, JSON or `package.json` configuration: `testMatch`, `testEnvironment`,
  `testEnvironmentOptions`, `transform`, `transformIgnorePatterns`, `moduleNameMapper`, `moduleDirectories`,
  `modulePaths`, `setupFiles`, `setupFilesAfterEnv`, `testTimeout`, `globals`, `clearMocks`, `resetMocks`,
  `restoreMocks`, `resetModules`, `injectGlobals`, `fakeTimers`, `verbose`, `silent`, `collectCoverage`,
  `collectCoverageFrom`, `coverageDirectory`, `coveragePathIgnorePatterns`, `coverageProvider`, `coverageReporters`,
  `coverageThreshold`, `maxWorkers`, `displayName`, `cacheDirectory`, `cache`, `errorOnDeprecated`,
  `snapshotSerializers`, `snapshotFormat`, `extensionsToTreatAsEsm` and `slowTestThreshold`.

Supported glob syntax is `*`, `**`, `?`, a leading `./` and `{a,b}` groups that do not nest. These limits apply, and a
pattern over a limit makes the configuration unreadable:

- A pattern has at most 256 characters and at most 8 brace groups.
- The include and exclude globs after brace expansion are at most 256 globs and 16 KiB in total.

Without a configuration file, a runner collects files by its default convention: `.test.` and `.spec.` JavaScript and
TypeScript files for `vitest`; for `jest`, the defaults that every version shares: `.test.` and `.spec.` files and files
directly in `__tests__`, with the extensions `js`, `jsx`, `ts` and `tsx` only; `*.test.*`, `*_test.*`, `*.spec.*`
and `*_spec.*` JavaScript and TypeScript files for `bun test`. The `vitest` default excludes are the union of the
defaults of `vitest` 3 and later: `node_modules`, `dist`, `cypress`, `.idea`, `.git`, `.cache`, `.output` and `.temp`
directories, and the configuration files of common tools (`vite.config.*`, `jest.config.*` and others). `jest` and
`bun test` do not collect files under `node_modules`. To show a run, `pytest` uses `test_*.py` and `*_test.py`,
`go test` uses `*_test.go`, `cargo test` uses Rust test sources, and an unread configuration, `bazel test` and package
scripts use any test source. Helpers and fixtures in a test directory are not collected.

## Cited memories

The check lists active memories of the project whose code citations name a changed file of this repository. The
project is the repository name and, when a scope is selected, also the scope name. A selected project without a scope
limits the list to that project. The list shows at most 5 memories and the total. Memories with a
[verified outcome](memory-code-citations.md#recorded-outcomes) come first, then reported outcomes, then other memories.

## Bounds

The output keeps totals and counts what it omits. It shows at most 20 entries of each file list, 20 changed symbols, 5
commands for other projects and 5 memories, and the call sites that contract evidence shows. Then it removes entries
from the longest list until the output fits `budgetTokens`. It states whether symbol vectors are present, notes a graph
snapshot that is not `HEAD` or is stale, and marks repository text as untrusted evidence.
