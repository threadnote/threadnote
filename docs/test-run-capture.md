# Test-run capture

`threadnote test-run-hook` observes shell tool calls after they finish. When a call runs a known test runner, the hook
stores one local record. It prints nothing to stdout or stderr, never blocks the tool call and exits 0 on every error.

## Hosts in 6.0.0

| Host                         | Capture                                                                                | Run status in 6.0.0 |
| ---------------------------- | -------------------------------------------------------------------------------------- | ------------------- |
| Claude Code                  | `PostToolUse` and `PostToolUseFailure` with matcher `Bash`, by `install-hooks`         | recorded            |
| Codex                        | none installed                                                                         | unknown             |
| Cursor and Grok Build agents | `postToolUse` and `postToolUseFailure` with matcher `Shell`, by `install-hooks cursor` | recorded            |

Threadnote installs the Cursor capture, also for Grok Build, only when the code graph is on. The graph is off by default,
and the run status is then unknown for these agents.

Codex run status is unknown because the Codex `PostToolUse` payload carries no exit status: `tool_response` is only the
command output, and `true` and `false` produce identical payloads. Codex 0.166.0 still behaves this way. It sends
`PostToolUse` for `exit 3` with an empty `tool_response`, and it does not send `PostToolUseFailure`. Threadnote
therefore installs no Codex capture, and a Codex payload given to `test-run-hook` stores no record.

This is a deviation from the approved 6.0.0 plan, which included a Codex `PostToolUse` capture and a Codex first
`UserPromptSubmit` session boundary. The plan contract stores no record when a payload cannot determine success or
failure. A Codex capture would therefore never store a record, so Threadnote does not install it or its boundary.

Threadnote installs the hooks of a connected agent by default; see [Agent hooks run by
default](security.md#agent-hooks-run-by-default). `threadnote install-hooks claude --apply` installs the Claude entries
by hand and changes the managed SessionStart command to `threadnote session-start-hook --claude-payload`, which replaces
the earlier managed entry. To stop capture, run `threadnote install-hooks claude --remove --apply`. This command removes
all Threadnote-managed Claude hooks, not only the capture hooks, and install, repair and update do not add them again.
There is no capture-only opt-out. Records are local and disposable; removing `~/.threadnote/test-runs` loses nothing
else.

The Claude capture entries run `threadnote test-run-hook >/dev/null 2>&1 || cat >/dev/null`, so they fail open and
always read their input. The Cursor entries run `sh -c '...'` with `|| true`, because Cursor appends the payload to the
command text as a heredoc, and without the wrapper only the last command gets it. An older binary rejects
`test-run-hook`, but the capture entries still exit 0 and print nothing. Install or repair migrates an existing capture
entry to this command. `threadnote update --stable` is one downgrade path, because it can install an older binary. The
managed SessionStart entry does not fail open. An older binary rejects `session-start-hook --claude-payload` with exit
1, so Claude shows a SessionStart hook error. The error stops when the older binary's repair rewrites that entry or when
you run `threadnote install-hooks claude --remove --apply`. Before you downgrade Threadnote to a version without
`test-run-hook`, run `threadnote install-hooks claude --remove --apply`. The Cursor capture entries keep working after a
downgrade, because they fail open. To remove them, run `threadnote install-hooks cursor --remove --apply`. After you
update again, the hooks stay off, because a removal records your choice. To turn them on, run `threadnote install-hooks
claude --apply`, or use `cursor` in place of `claude`.

The user commands do not change committed Cursor Cloud hooks. Add `--target cloud --project <repository>` for each
project that has them.

## Host payloads and exit status

The fixtures in `apps/threadnote/test/fixtures/test-run-hook/` are sanitized copies of real payloads. Each was recorded
from one headless session that ran `true` and then `false` with a temporary hook that copied stdin to a file:
Claude Code 2.1.327 through `claude -p --settings <file> --setting-sources ""`, and Codex 0.144.5 through
`codex exec --ephemeral --dangerously-bypass-hook-trust -c 'hooks.PostToolUse=[...]'`. No user configuration changed.
The fixtures replace the recorded command with a test command and the identifiers and paths with placeholders.
A later recording with Codex 0.166.0 used the same method. It also registered `PostToolUseFailure` and ran `exit 3`.
All Codex payloads were `PostToolUse` with an empty `tool_response` and no exit field.

| Payload                                                                                  | Exit information                                                                                                               | Stored `exitStatus` |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------- |
| Claude `PostToolUse` (`claude-post-tool-use-bash.json`)                                  | No exit code. `tool_response` holds `stdout`, `stderr` and `interrupted`. Claude sends a nonzero exit as `PostToolUseFailure`. | `0`                 |
| Claude `PostToolUse` with `interrupted: true`, `backgroundTaskId` or `run_in_background` | Not a completed foreground call.                                                                                               | no record           |
| Claude `PostToolUseFailure` (`claude-post-tool-use-failure-bash.json`)                   | `error` is `"Exit code N"`; `is_interrupt` is false.                                                                           | `N`                 |
| Claude `PostToolUseFailure` with another `error` text                                    | Failure without an exit code.                                                                                                  | `"nonzero"`         |
| Claude `PostToolUseFailure` with `is_interrupt: true`                                    | The user interrupted the call.                                                                                                 | no record           |
| Codex `PostToolUse` (`codex-post-tool-use-bash.json`)                                    | None. `tool_response` is the output string only.                                                                               | no record           |

A `tool_response` object with an integer `exit_code` or `exitCode` uses that value. Only an integer `0` counts as a
passed run.

## Cursor and Grok Build

Threadnote installs `threadnote test-run-hook` for three Cursor-family surfaces. All of them read Cursor hook files.

| Surface                                | Where the entries live                                                     | Payload evidence                    |
| -------------------------------------- | -------------------------------------------------------------------------- | ----------------------------------- |
| Desktop agent (Grok Build, Cursor)     | `~/.cursor/hooks.json`, by `threadnote install-hooks cursor --apply`       | measured                            |
| Cloud agent (Grok Build, Cursor Cloud) | committed `.cursor/hooks.json`, by `--target cloud --project <repository>` | measured in Cursor Cloud, see below |
| Grok Build Terminal UI (`grok`)        | reads `~/.cursor/hooks.json` and `.grok/hooks/*.json`                      | inferred                            |

The managed entries are `postToolUse` and `postToolUseFailure`. Each runs
`sh -c 'threadnote test-run-hook >/dev/null 2>&1 || true'` with matcher `Shell` and a 5-second timeout. They sit beside
the managed `beforeSubmitPrompt` and `stop` entries, and on desktop also beside `sessionStart`.
`threadnote install-hooks cursor --remove --apply` removes them with the other managed entries. A re-run of the install
changes nothing. An entry without the `sh -c` wrapper stores no run in Cursor: `threadnote repair` updates the user
file, and you must install the committed project file again. A cloud VM needs `threadnote` on its `PATH` to store
records. Without it, the entry exits 0, prints nothing and stores nothing, and the agent continues.

The hook tells hosts apart by payload shape. Claude Code sends snake_case fields with `tool_name` `Bash`. Cursor desktop
and Cloud send snake_case fields with `tool_name` `Shell` and camelCase events. The Terminal UI sends camelCase fields
such as `toolName`. A mixed shape stores no record. The Claude rule that a `PostToolUse` without an exit code means
exit 0 applies only to Claude. A failure event never stores `0`: a failure message that reports exit code 0 stores
`"nonzero"`.

### Hook files and trust

Cursor runs all matching hooks from every source: the user file `~/.cursor/hooks.json` and the project file
`.cursor/hooks.json`. The desktop install writes the user file, so a committed project file needs no Threadnote entries
for the desktop.

- A project hook runs only when the workspace is trusted. A user hook does not need this.
- User hooks do not run in Cursor-hosted cloud agents. Such an agent needs the committed project file
  (`--target cloud --project`). A self-hosted worker runs the user hooks of the worker.
- If the same managed entries are in both files, all managed hooks run twice, and each test run is stored twice. The
  latest matching run decides the result, so sequential duplicates do not change it. Keep the entries in one file.
  `install-hooks cursor --apply --project <repository>` without `--target cloud` writes the project file.
- A plain Shell call has no working directory, so the hook stores no run. This holds also when other runs of the
  session were recorded. To record it, start the command with `cd <worktree root> && `. Without any record,
  `context prefinish` reports the run status as unknown or, in an active session, as not run.

### Desktop payloads (measured)

The fixtures `cursor-*.json` are sanitized copies of payloads that a temporary user hook recorded on 2026-12-13 from a
Grok Build desktop agent and its child agent (`cursor_version` `"headless"`) while they ran `true`, `false`, `exit 3`
and a backgrounded command.

| Payload                                                                  | Exit information                                                              | Stored `exitStatus`       |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------- | ------------------------- |
| `postToolUse` (`cursor-post-tool-use-shell.json`)                        | `tool_output` is a JSON string `{"output", "exitCode"}`                       | `exitCode`                |
| `postToolUse` for a backgrounded call (`...-background.json`)            | `tool_output` holds only `shell_id` and `pid`                                 | no record                 |
| `postToolUseFailure` (`cursor-post-tool-use-failure-*.json`)             | `failure_type` `"error"`, `error_message` `"Command failed with exit code N"` | `N`, or `"nonzero"` for 0 |
| `postToolUseFailure` with `failure_type` `"error"` and another message   | Failure without an exit code                                                  | `"nonzero"`               |
| `postToolUseFailure` with `is_interrupt: true` or another `failure_type` | An interrupt, a timeout or a permission denial                                | no record                 |

The hook uses only an integer `exitCode` of 0 or more as the exit status. It reads the `output` text only to find the
summary of the runner in a [compound command](#compound-commands), and it never stores that text.

### Working directory

The desktop `tool_input.cwd` is an empty string unless the agent sets an explicit working directory for the call
(`cursor-post-tool-use-shell-no-cwd.json`). The hook resolves the directory in this order:

1. The path of an accepted leading `cd` (see [Recognized commands](#recognized-commands)). This applies to every host.
2. A non-empty `tool_input.cwd`, or the `cwd` of Claude and the Terminal UI.
3. Otherwise, no record.

The path must be absolute, must exist and must be a directory. The hook then maps the directory to its Git worktree
root. It never uses `workspace_roots` or `workspaceRoot`, because the persistent agent shell can be in another checkout.

As a result, the hook does not record a plain Cursor call with an empty `cwd`. To get a record, the agent can set the
working directory of the Shell call, or it can use the `cd` form.

### Session

Every desktop payload carries `conversation_id`, and `session_id` equals it. A child agent has its own
`conversation_id`. The recorded desktop sessions sent no `sessionStart`, and Cursor Cloud has no `sessionStart`. The
capture is therefore the only boundary writer for Cursor-family hosts. It uses `conversation_id`, else `session_id`
(Terminal UI: `sessionId`), as the host session and writes the boundary marker before it stores the record. The host
sends the same id on every hook of one conversation. The id stays opaque in the store, like the Claude session id. A
payload without a session id goes to the `unknown` partition.

### Cloud payloads (measured)

A committed project hook recorded real Cursor Cloud turns on 2026-12-16. `postToolUse` ran for the Shell tool, with the
same event and tool names and the same `session_id` rule as on desktop. A later turn kept the id. `postToolUseFailure`
and the storage of a test run were not measured.

### Inferred surface

Terminal UI: we did not record a payload. The [hooks documentation](https://docs.grok.com/build/features/hooks.md) lists
PascalCase events and camelCase fields: `hookEventName`, `sessionId`, `cwd`, `workspaceRoot`, `toolName` and
`toolInput`. It names no exit field. The hook accepts `toolName` `Shell` and reads only these explicit fields:

- `PostToolUse`: an integer `exitCode` of 0 or more in an object `toolResponse`. A string is never parsed.
- `PostToolUseFailure`: an `errorMessage` of exactly `Command failed with exit code N`. It stores `N`, or `"nonzero"`
  for 0. Any other failure stores no record.

A payload with only the documented fields (`grok-tui-post-tool-use-documented.json`) stores no record.

## Recognized commands

Runners: `vitest`, `jest`, `bun test`, `pytest` (also `python -m pytest`), `go test`, `cargo test`, `bazel test`
(also `bazelisk` and `bun run bazel [--] test`), and the `test` script of npm, pnpm, yarn and bun.

The recognizer discards leading environment assignments and these wrappers: `env`, `time`, `nice`, `nohup`,
`timeout`, `command`, `exec`, `npx`, `bunx`, `pnpx`, `bun x`, `bun --bun vitest|jest`, `npm exec`,
`pnpm exec|dlx`, `yarn exec|dlx`, `pnpm|yarn <runner>`, `uv|poetry|pipenv run` and a path to a runner binary such as
`./node_modules/.bin/vitest`. For example, the recognizer records this repository's focused-test command
`bun --bun vitest run <file>` as a `vitest` run.

A plain command gives a record with the exit status of the runner. Its segments may be joined only by `&&`, `;` or a
newline. Exactly one segment may run a test runner, and it must be the last segment so that the shell exit status
belongs to it. Earlier segments may only be `export NAME=VALUE`. The only `$` form that an environment assignment can
contain is a plain `$NAME`. Every other form, such as `${NAME}` or `$'...'`, produces no record. A command with another
shape can still be a [compound command](#compound-commands). Such a record never has an exit status.

A plain command accepts one form of directory change: `cd <absolute path> && <one runner call>`. The hook credits the run
to the worktree that the `cd` names. It ignores the directory that the host reports, because Claude reports the shell
directory after a successful command but before a failed one. These rules apply:

- The `cd` is the first segment and has one argument. `&&` joins it to the runner call. With `;` or a newline, the
  runner would start in another directory after a failed `cd`.
- The command has no other segment. An `export`, a second `cd`, a trailing `; echo`, or a trailing newline or `;`
  makes it a compound command.
- The path is literal and absolute, and it has no `..` component. An unquoted path has only letters, digits and
  `._-+/,@%:`. Put a path with other characters, such as a space, fully in single or double quotes. A double-quoted
  path must not contain `$`, a backtick, a backslash or `!`.
- The `cd` segment has no redirection.
- A path that does not exist or is not a directory produces no record.

If the `cd` fails but the directory exists, the hook stores the nonzero exit status. Such a record can never show a
pass.

A Claude session has a boundary marker only in the worktrees where a SessionStart event ran. If a `cd` credits a Claude
run to a worktree without that marker, the record goes to the `unknown` partition. `threadnote context prefinish` then
shows `unknown` for that run.

An unknown wrapper option produces no record, because it can change the directory. Examples are `env --chdir`, `env -C`,
`uv run --directory` and `npm exec --workspace`.

A name or selection filter produces no record, even when the command names targets. A record cannot say that only part
of a target ran. Examples are `go test -run`, `pytest -k`, `pytest --lf`, `vitest -t`, `vitest --related`,
`jest --findRelatedTests`, `jest -o`, Cargo test-name arguments and Bazel `--test_filter`. The recognizer matches a
filter in every spelling that it knows: `--name=value`, a kebab-case alias such as `--test-name-pattern`, and Go's
`--run` and `-test.run` forms. Except for `go test`, a single-dash group such as `-xvs` is read letter by letter, as
getopt does. A boolean letter continues the group. A valued letter takes the rest of the group or the next word as its
value, so `-n4` is `-n 4`. A filter letter, as in `-kslow` or `-vk`, produces no record.

Target extraction fails closed. Flags and flag values are never stored. An unknown flag produces no record because it
may be a filter. This includes an unknown `--name=value` form, an unknown Go flag and an unknown letter in a short
group. A target survives only when it consists of path and glob characters; `pytest` node ids (`path::name`) and Bazel labels (`//pkg:name`, `:name`) are the only exceptions. Go
packages are kept only as directory-relative patterns (`.`, `./x`, `./x/...`, `../x`) inside the worktree. Words with
`=`, `@`, whitespace or a URL scheme, external Bazel repositories and paths outside the worktree are dropped. When
every candidate target is dropped, there is no record. Before the recognizer produces a record, it checks every final
target against the same character rules. If one target fails, there is no record.

A run is whole-suite only when it runs from the worktree root, names no target (or `//...`, `./...`, or `.` for a
path-based runner), and has no extra script argument or scope-changing flag (configuration, root,
project or package). `cargo test` is whole-suite only with `--workspace`. For `go test`, `.` at the root is the root
package target and is not whole-suite. From a subdirectory without targets, the record names that subdirectory as its
target and is not whole-suite; `go test` without packages names the current package. `bazel test` without a target
produces no record. A run with an extra script argument or a scope-changing flag produces no record when it has a
target, including the subdirectory target of a run without targets, because the scope can change which files the
target collects. For `pytest`, `-o` and `--override-ini` count as scope-changing flags. A `vitest`, `jest` or
`bun test` run that does not start at the worktree root never has an exit status or an `output` value. These runners
read the configuration in their working directory, and the record does not keep that directory. Such a run is recorded
as a compound command, with its targets relative to the worktree root.

### Compound commands

Agents often put a test run in a larger command, for example `npx tsc --noEmit; npx vitest run <file> 2>&1 | tail -15`.
The exit status of such a command is not the exit status of the runner. The hook therefore stores the last recognized
run with `exitStatus: "unknown"` and `inexact: true`, so the record never shows a pass.

The command can have pipes, `&&`, `||`, `;`, heredocs and `cd`. These rules apply:

- Each command is a common program, such as `git`, `grep`, `sed` or `npx`, a path with `/`, or `cd`, `echo`, `export`,
  `pwd` or `true`. Any other name, keyword or shell builtin produces no record.
- A shell assignment has an uppercase name with an underscore, such as `NO_COLOR=1`, or is `CI`, `DEBUG` or `TZ`. Other
  names, such as `status` and `path`, can have a meaning in the shell and produce no record.
- The hook must be sure that the shell started the runner. `A || runner` produces no record. These commands also produce
  no record, unless the output has the summary of the runner (see below): a failed `A && runner`, and a runner with a
  glob or a file redirection that a pipe or another command follows. The hook cannot see that a program is not
  installed.
- The hook must be sure of the directory. Use `cd <absolute path>` before the runner, or no `cd`.
- A call that timed out or has no exit code produces no record.

### Runner summary

For a compound `vitest` or `jest` run at the worktree root, the record can have `output: "passed"` or
`output: "failed"`. This is what the summary of the runner says, not its exit status. The hook reads it only when no
other part of the command can print such a summary:

- Before the runner: `cd`, `export`, `sed -i`, `git add`, `git diff --stat`, `git status --short`, `tsc`, `oxfmt`, and
  `prettier` with an option such as `--write` or `--check`.
- After the runner: `git diff --stat` and `git status --short`.
- Filters: `cat`, `tail`, `head` and `grep` without a file. `head` and `grep` can hide a failure, so they never give
  `passed`.
- Reporters on the command line: `default`, `verbose` and `dot`.

Two summaries in the output give no `output` value. The hook can still read a wrong value in these cases:

- The run fails after its summary, for example in a teardown or for a coverage limit. The value is then `passed`.
- The runner prints no summary, but a test or a setup file prints one. This can occur with a reporter from the
  configuration file, a setup that fails, or a run that `timeout` stops.
- `grep` or `head` keeps the failed summary that a test printed and removes the real one. The value is then `failed`.

## Proof

A record shows that a run happened and its exit status. `threadnote context prefinish` can prove a pass only from a
`vitest`, `jest` or `bun test` record; a record of another runner shows its exit status as unproven. See
[the pre-finish check](prefinish-check.md).

## Store

Each record holds `runner`, `targets`, `wholeSuite`, `exitStatus`, `observedAt` and `inexact`, and a compound run can
also have `output`. `exitStatus` is a number, `"nonzero"` or `"unknown"`. No output text is stored. `inexact: true` means
that the command had a part that the other fields do not show and that can change which tests run or whether they pass.
It is set unless every word of the command is in a short list of safe words, so a new option is inexact until the list
names it. It does not change which commands are recorded. A record without the field counts as inexact. An inexact
record never verifies an outcome; see [verified and reported](memory-code-citations.md#verified-and-reported).

The record lives under `~/.threadnote/test-runs/<worktree>/<session>/`. Both partition names are HMAC-SHA256 digests of
the canonical Git worktree root and the host session id, keyed by a random secret in `~/.threadnote/test-runs/salt`. The
salt is created `0600` on first use and replaced atomically when invalid. Directories are `0700` and files `0600`. The
store refuses a symbolic link at the store directory, the salt, and each worktree or session partition, and then stores
no record. A read treats a linked partition as empty. Every write and read of a record, and each session start, removes
records and session markers older than seven days. It also removes leftover temporary files in partitions whose
modification time is older than seven days. It then removes empty partitions with a non-recursive rmdir, which keeps any
directory in use.

`test-run-hook` runs after every shell call, so it writes no production log entry and no anonymous telemetry.

The Claude SessionStart hook writes the session boundary marker, and each capture in that session refreshes it, so an
active session does not expire. A Cursor-family capture writes its own marker, as described above. A capture goes to
its session partition only when that marker exists. A payload without a session id, or a session without a marker, goes
to the `unknown` partition. `listTestRuns(home, worktreeRoot, sessionId?)` returns the matched session's records and
every `unknown` record, each marked with its session state; an `unknown` record can never verify an outcome
(`testRunCaptureVerifies`).

A recorded outcome uses `listCurrentSessionTestRuns`, which returns the runs of exactly one host session, and only while
no other session and no `unknown` run was seen at or after its last activity, and no part of that store is a symbolic
link. Only a record of the same command verifies an outcome; see
[recorded outcomes](memory-code-citations.md#recorded-outcomes).

A session partition can also hold `prefinish-*.json` files of the stop hooks of
[Claude Code](prefinish-check.md#claude-code-stop-hook) and of
[Codex and Cursor](prefinish-check.md#codex-and-cursor-stop-hooks). They are not a session boundary marker.

The directory `~/.threadnote/test-runs/<shown notes>/<session>/` holds the marks of the [edit
hook](memory-code-citations.md). The first name is a fixed digest, not a worktree, because a host can move a session to
another worktree. Each file name has a digest of the agent id, a digest of the file path or the memory address, and the
kind:

- `edit`: the file is done after a complete lookup, for each kind of call
- `read`: the file is done for `Read` and `Bash` calls after a complete lookup
- `lines`: the memories of the file were shown, or a lookup did not finish
- `reverts`: the reverts of the file were shown
- `full`: the memory was shown with its rule

A `full` file holds only the word `edit` or `read`, the kind of call that showed the memory. A `lines` file holds one
digest of the addresses of the shown memories, or nothing after a lookup that did not finish. A mark counts for seven
days. The hook itself removes only an expired mark that it needs again. The cleanup of the store, at each session start
and with each recorded test run, removes the marks when the last one of the session is older than seven days. A
compaction or a clear removes the marks of the main agent, and keeps those of its subagents.

The [pre-finish check](prefinish-check.md) reads these records to show the run status of covering tests. It uses
`testRunSessionActive` to tell `not-run` from `unknown`.
