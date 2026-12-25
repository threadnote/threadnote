# Pre-finish check

This check needs the code graph, which is off by default. To turn it on, run `threadnote graph enable`.

The pre-finish check shows what a change in the worktree touches before you finish it. It compares the worktree with
a base and lists the unchanged files that use the changed symbols, the changed symbols, the test files that cover them with the run status that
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
changed files selected it, the file that decided. When they are in several projects, the error lists the projects and
the changed files outside their roots. Without changed files the check succeeds and reads no graph.

The check always lists every changed file of the worktree and marks the files outside the roots of the project:

- `[not covered]` (`notCovered` in the JSON): the project graph does not hold the file. The check lists its changed
  symbols from Git, but finds no users, linked declarations or tests for them.
- `[dependency]` (`dependencies`): the project graph holds the file, but shows only its users and tests in this project.

When the repository has other configured projects, one line names them (`otherProjects` in the JSON). The check does not
read them, and they can use any of the changed files, also a file inside the roots of the selected project. Run the
check again for each one. A project for the whole repository covers the others, so the line is absent.

## Changed symbols

The check reads each changed file at the base commit and in the worktree, and takes the declarations of both with the
extractor that the index uses. A declaration is a changed symbol when the full source lines of its span differ between
the two. Kind and qualified name connect the two sides. A declaration that only the current file has is changed too. A
declaration that only the base has is listed with the word `removed` and its base line. A declaration that moved with
equal text is not changed, and neither is one that differs only in line endings or a byte-order mark. In TypeScript and
JavaScript, a declaration that differs only in its [formatting](#formatting) is not changed either. A file whose
worktree text equals the base gives no changed symbols, also after `git rm --cached`.

### Formatting

In a TypeScript or JavaScript file, these differences are only formatting: white space and line breaks, the quotes of a
string, optional semicolons, trailing commas, a leading `|` or `&` of a type, and the parentheses around the parameters
of an arrow function. The text of a string, a template, a regular expression and JSX stays exact, and a comment counts
with its place and the line breaks around it, but not its indentation. Every other difference counts as a change, also
when a formatter made it: for example other added or removed parentheses, quotes around a property name, or declarations
that shared a line and now have their own. In other languages white space can have a meaning, so there each difference
counts. When a side does not parse or reaches a limit of the extractor, the source lines decide.

When a whole file differs only in its formatting, the note about text outside the declarations is absent too. When the
file also has a real change, formatted text outside the declarations gives the note.

### Rules and limits

The graph does not decide what changed, so the age of the index does not change the list. The graph gives only the
callers and users of these symbols. A changed symbol that the graph does not have is listed without users, and a note
gives the count.

- Declarations of one file with the same kind and qualified name, such as overloads, count as one symbol.
- Declarations that share a source line count as changed together.
- When the text outside the declarations of a source file changed, for example an export list, a decorator or
  other module code, a note gives the number of such files, because the users of that code are not listed. Test files
  are not counted. A change of only import statements gives no note, because it usually does not affect other files; a re-export or
  an import in `__init__.py` gives the note. The note can be missing when the file passes an imported name on in a
  separate `export {…}`, for a side-effect import such as `import './setup'`, for code on the same line as an import,
  and for directives that look like comments, such as Go `//go:build`. A change of only blank lines or lines that hold only a `//`, `#` or block comment gives no note. The
  check does not parse other comments, such as one after code on a line or a documentation string, so these give the
  note.
- Locals inside a function or value are not listed. Class and namespace members are listed.
- A deleted file gives all its base declarations as removed. An added or untracked file and a mode change give none.
- When the current file has syntax errors, a base declaration is changed when its lines are nowhere in the current text,
  and none is called removed. A note says that the list can be incomplete.
- When the extractor reaches a limit in a file, a declaration that only one side has counts only when its lines are not
  in the other side.
- All indexed declarations of a file count as changed when its content cannot be compared: it is binary, over 1 MiB,
  past the first 64 compared files or the first 4 MiB of a side, not a regular file, or cannot be extracted. A note
  gives the reason, also for a source file without indexed declarations. Images and documents without them give no note.

The check compares the first 256 changed files, and at most 500 declarations of one file on each side. It gets call
sites and tests for the first 200 graph declarations of the changed symbols. In files with 500 or more indexed
declarations, it looks up at most 200 symbols one by one. It says so when it reaches any of these
limits.

## Users in unchanged files

The output starts with the files that the diff does not change but that call or use a changed symbol, because these are
the easiest to miss. Each line gives the place, the symbol and the source text. The calls come first, then the value
uses. Each of these two lists shows the first place of every file before a second place. Calls inside the changed files
are not listed. The places come from [contract evidence](contract-evidence.md) for the changed symbols, with its
limits. When none is found, the output says that this does not prove that there is none.

### Declarations that share a literal

A changed function can write text that an unchanged pattern in the same file reads, with no reference between them. For
example, a function writes `__APP_ASSET__` into code, and `assetMarkerRE` matches it. The check links a changed
declaration with an unchanged, exported, top-level declaration of the same TypeScript or JavaScript file when all of these are true:

- Both hold the same distinctive text: at least 6 letters, digits, `_` or `-`, with a separator or an inner capital.
- One holds it in a regular expression and the other in a string. Equal strings on both sides are most often a shared
  tag or error code, so they are no link.
- At most 3 top-level declarations of the file hold the text.
- An unchanged file calls or uses the linked declaration.

The output then names these users first, for each linked declaration with its own file count, the text and both
declarations. The equal text is the whole evidence: it
does not prove that one declaration reads what the other writes. The linked declaration is not a changed symbol. The
check shows at most 3 links. It reads regular expression literals, `RegExp` calls, strings and templates, at most 5,000
distinctive words of one file. It does not link declarations in other languages.

## Covering tests

Covering tests come from contract evidence for the changed symbols. They are structural: a test file covers a symbol
when it calls or references it. A changed test file is also listed. Covering test files are grouped by path.

When no test references a changed symbol, the output names at most 3 test files that reach a changed file through
imports, with the file that each imports. It stops at the first distance that has tests, up to 3 import steps, and
prefers tests of the unchanged users. These tests are `indirect`: they may not run the changed code, and they have no
run status. A test that the diff changes or deletes is not offered here. Only imports that the graph resolved count. A
relative import resolves across a nested `package.json`; a package import needs a declared dependency.

## Run status

| Status         | Meaning                                                                                            |
| -------------- | -------------------------------------------------------------------------------------------------- |
| `run`          | A captured run in this session named the test file, a directory that holds it, or a matching glob. |
| `run-in-suite` | A captured whole-suite run in this session used a runner whose test files include this file.       |
| `not-run`      | Capture is active for this session and no captured run includes the file.                          |
| `unknown`      | The session id has no capture marker in this worktree, or the host gave no session id.             |

`run` and `run-in-suite` show the runner and the exit status. A test file is `passed` only when its latest matching run
comes from this session, exited 0, finished after the last change to a changed file, and proves that it collected the
file (see below). A run in a [compound command](test-run-capture.md#compound-commands) shows `exit unknown`. If the
runner printed its summary, the text adds `output says passed` or `output says failed`, and the JSON adds `output`. Such
a run is never `passed`; run the plain test command to prove a pass. A run that finished before that change shows
`before the last change` and is not `passed`. The check never reports `passed` for `unknown`.

The last change is the latest modification time of the changed files and, when capture is active, of the runner
configuration files that the check read. A deleted or renamed file counts with the modification time of its nearest
existing directory. A symbolic link counts with the later of its own time and its target's time. Two changes are not
seen:

- A capture records when the run finished, not when it started, so an edit made while the run was in progress counts
  as covered.
- A file that was reverted to the base content leaves the diff and adds no time.

The session is the host session id. MCP reads `CLAUDE_CODE_SESSION_ID`, which Claude Code gives to the MCP server
process. The CLI uses `--session`, else `CLAUDE_CODE_SESSION_ID`, else `CURSOR_CONVERSATION_ID`, and skips blank values.
Capture is active for a session only when the capture store holds an unexpired boundary marker for that session and worktree.
A missing marker does not mean that no test ran: another session can have done the work. Pass the id of the session that
ran the tests with `--session`. Runs stored without a session never
count; the output gives their number.

Codex captures nothing, so its run status is `unknown`. Cursor and Grok Build agents store runs under the
conversation id, but their MCP server process does not receive that id, so their run status through MCP is `unknown`.
Their agent shells export the same id as `CURSOR_CONVERSATION_ID`, so `threadnote context prefinish` in that shell
uses those runs; `--session <id>` names the id directly.
Threadnote installs capture for a connected Claude Code by default. For Cursor, it does this only while the code graph is
on. If you turned hooks off, run
`threadnote install-hooks claude --apply`, or use `cursor` in place of `claude`. In Cursor, start the test command with
`cd <worktree root> &&`; see [test-run capture](test-run-capture.md).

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
A `vitest`, `jest` or `bun test` run that starts in a subdirectory has an unknown exit status, because these runners read
the configuration in their working directory.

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

The output keeps totals and counts what it omits. It shows at most 20 changed files, 20 changed symbols, 20 test files,
5 other project names and 5 memories, with at most 8 call sites and 6 value uses, and 4 of each for every linked declaration. Then it removes entries from the longest list until
the output fits `budgetTokens`. The text leaves out empty parts, such as the run status when no test is listed; the
JSON keeps them and also states whether symbol vectors are present. The check notes a graph snapshot that is not
`HEAD` or is stale, and marks repository text as untrusted evidence.

## Claude Code Stop hook

Threadnote installs a `Stop` hook for a connected Claude Code [by default](security.md#agent-hooks-run-by-default). When
Claude ends a turn, the hook reads what changed in the worktree since the session started. It can give Claude one short
message: unchanged files use an unchanged declaration that [shares a literal](#declarations-that-share-a-literal) with a
changed one. The message has the places, the shared text and both declarations, at most 1,000 bytes and no source lines.
It asks Claude if the problem that Claude fixed also exists at these places, or if the change breaks them. If so, Claude
must fix them now and not only report it. If not, Claude must leave them unchanged. It is not a full check: for the
changed symbols, the tests and the memories, use one of the routes above.

The hook reads only TypeScript and JavaScript sources that are not tests, up to 256 KB each and 1 MB in total. It speaks
for a shared literal only when all of these are true:

- The value of the unchanged declaration is a regular expression, so it only matches the text.
- The changed declaration has at most 100 lines, before and after the change.
- No other changed source spells the name of the unchanged declaration. A change that also edits a user knows the link.

The hook speaks at most once per session and worktree. In every other case it prints nothing, so silence is no proof that
no other code uses the change. For example, it is silent when a Stop hook already continued the turn, when no compatible
ready graph exists, when the directory selects none of several [graph projects](#graph-project) and the changes are in
more than one, and after an error. It never starts indexing or a model. When the state is the same as at the last check,
it reads Git only. An unchanged state is not checked again, also after a new index run.

The check itself stops after 8 seconds. The start of the process comes on top, so Claude Code ends the whole hook after
12 seconds. One Git call can take 2 seconds, and the Git reads that find the change 4 seconds. After the
first of these timeouts the hook is silent for this turn, and after the second one for the rest of the session.

At `SessionStart`, Threadnote stores a baseline: the HEAD commit, the time, and the paths that were dirty or untracked.
The hook uses it to find the changes:

- It compares with the start commit, or with the merge base of `HEAD` and the default branch when that is newer, for
  example after a pull. It is silent when neither is certain: after a merge of the default branch into a feature branch,
  and when a compared commit is older than the session.
- After a switch to another branch it is silent when the new `HEAD` does not contain the start commit. When it does, the
  commits made since the start count as changes, also commits from that branch.
- The hook cannot see who made a change. An edit or a commit that another person or session makes in the worktree after
  the start counts, and so do a stash that is applied and a commit that a pull adds to a feature branch.
- A file that was dirty at the start is never a source of changed symbols, also when the session edits it again. It is
  also never named as an unchanged place. The same is true for a file that differs from the start commit or from the
  merge base with the default branch.
- Git finds the changed files by their size and the second of their modification time, so a copied checkout that keeps
  the times needs no read of all files. An edited or replaced file with the same size and the same second stays unseen.
- Without a baseline the hook is silent. This is so in a worktree where the session did not start, with more than 2,000
  dirty paths at the start, after a Git timeout at the start, and when the baseline needs more than 3 seconds. Threadnote
  does not try again in that session.
- In Claude Code and Codex, the [production log](troubleshooting.md) has the phase `hook.session-baseline` for each try.
  The outcome is `success` for a stored baseline, `timed-out` for one of the time limits, and `unavailable` for another
  reason, such as too many dirty paths or no commit yet, and `interrupted` when the host stopped the try. The Cursor
  hook command writes no production log.
- The message leaves out a path that is not plain, because a file name can hold instructions for the agent. A plain path
  has only letters and digits of any script and the characters `/ . _ - @ + ~ $ ( ) [ ] # = ,`, but not `$(`. A path with
  a space is left out too. A name or a shared text with an invisible character, or with one that looks like a space, is
  also left out, with its places. When no place is left, the hook is silent.

`threadnote install-hooks claude --remove --apply` removes the hook together with the other managed Claude hooks. Your
own `Stop` hooks stay. [Security](security.md) describes the stored files and the Git commands.

## Codex and Cursor stop hooks

Threadnote installs the same check for a connected Codex or Cursor [by
default](security.md#agent-hooks-run-by-default). The rules, the limits, the time limits and the message are the same as
for [Claude Code](#claude-code-stop-hook). The entries are in `~/.codex/hooks.json` and `~/.cursor/hooks.json`.

| Host and surface                                          | Support       | Evidence                                         |
| --------------------------------------------------------- | ------------- | ------------------------------------------------ |
| Codex CLI, `codex exec`                                   | supported     | measured with 0.144.5 and 0.177.4                |
| Codex CLI, interactive                                    | supported     | inferred                                         |
| Codex in the ChatGPT app window                           | supported     | inferred                                         |
| Cursor desktop                                            | supported     | measured with 3.32.25                            |
| Cursor CLI, interactive                                   | supported     | measured with 2026.12.15 only, see below         |
| Cursor CLI, headless (`-p`)                               | not supported | measured with 2026.10.22: it runs no `stop` hook |
| Grok Build CLI (`grok`, also installed as `cursor-agent`) | not proven    | no real run                                      |
| Cursor Cloud                                              | supported     | measured on 2026-12-16                           |

Measured means that a temporary hook recorded real payloads and that the host used the hook output. The built Threadnote
command also ran in real sessions. In `codex exec` with both versions it gave one message, and in 0.177.4 it was silent
in a later turn. In Cursor desktop 3.32.25 it gave one message, and it was silent at the stop after the agent's answer;
a later turn was not tested there.

Cursor appends the payload to the command text as a heredoc, so the commands are wrapped in `sh -c '...'`. Cursor shows
the message as Markdown, so a name such as `__NAME__` can appear in the chat without its underscores. The agent gets the
exact text. Version 2026.12.15 of the Cursor CLI is no longer available: its command now starts the Grok Build CLI.

The commands of this check need a POSIX `sh`. They are not tested on Windows.

**Codex.** The entry is `Stop` in `~/.codex/hooks.json`. The hook returns a `block` decision with the message as the
reason, so Codex continues the turn once. Codex skips a new or changed hook until you review it, and `codex exec` gives
no warning. Review it with `/hooks` in the Codex CLI, or in Settings > Hooks in the app. An install or a repair does not
move your own hooks. `threadnote install-hooks codex --remove --apply` removes the managed entries and keeps your own
hooks. The hooks after a removed entry move, so Codex can ask you to review them again.

**Cursor.** The entries are `beforeSubmitPrompt` and `stop` in `~/.cursor/hooks.json`, or in the project file with
`--project`. Cursor sends the message as the next user prompt. On desktop you see it in the chat as a prompt that you
did not write. The Cursor Cloud page shows only the agent's answer. The `stop` entry has `loop_limit: 1`, so Cursor does
not run it again for the turn that the message starts. Add `--remove` to the install command to remove the entries.

**Cursor Cloud.** `threadnote install-hooks cursor --target cloud --project <repository> --apply` writes the entries to
the project file. Commit this file. `threadnote repair` and an update do not change it, so run the command again and
commit the result to get new entries.

The committed file is not only for cloud agents. Cursor desktop also runs project hooks in a trusted workspace, so each
teammate with `threadnote` on the `PATH` gets the managed hooks from it, and
`threadnote install-hooks cursor --remove --apply` does not stop them, because it changes only the user file. When both
files have the entries, the check still gives at most one message per session.

The cloud environment needs `threadnote` on the `PATH` before the first prompt, in a version newer than 6.0.0-beta.3,
because that prompt stores the baseline. It also needs a code graph, built with `threadnote graph index --no-vectors`
before the agent edits. Without them the check is silent. The default machine has no `threadnote`. Make sure that your
setup ran: in one measured environment, the `install` command of `.cursor/environment.json` had not run.

In a real cloud session, the installed command gave its message once, and later turns were silent. Cursor loads the hook
file when the chat starts and can reuse an older checkout of the environment, so start a new agent after you commit the
file, and check that it has the new commit.

Both hosts store the baseline at the first prompt of a session, not at the session start. Codex uses the existing
`UserPromptSubmit` entry, whose command does not change, also when `THREADNOTE_CODEX_RESUME_PRELOAD=off`. The first
prompt waits for the Git reads of the baseline, at most 3 seconds and the start of the process. Codex makes the baseline
beside the preload. At a later prompt Threadnote runs no Git for the baseline, also when the first try failed. It tries
again only in a repository without a commit, or when the first try was interrupted. The hook process still starts at each
prompt.

In a session that was already open when you installed the hooks, the first prompt after the installation stores the
baseline. Earlier edits of that session count as old work, and the hook does not report them.

The baseline is not a capture marker. The Codex [run status](#run-status) stays `unknown`.
