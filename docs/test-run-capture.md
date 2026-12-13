# Test-run capture

`threadnote test-run-hook` observes Bash tool calls after they finish. When a call runs a known test runner, the hook
stores one local record. It prints nothing to stdout or stderr, never blocks the tool call and exits 0 on every error.

## Hosts in 6.0.0

| Host        | Capture                                                                        | Run status in 6.0.0 |
| ----------- | ------------------------------------------------------------------------------ | ------------------- |
| Claude Code | `PostToolUse` and `PostToolUseFailure` with matcher `Bash`, by `install-hooks` | recorded            |
| Codex       | none installed                                                                 | unknown             |
| Cursor      | none installed                                                                 | unknown             |

Codex run status is unknown because the Codex `PostToolUse` payload carries no exit status: `tool_response` is only the
command output, and `true` and `false` produce identical payloads. Codex 0.166.0 still behaves this way. It sends
`PostToolUse` for `exit 3` with an empty `tool_response`, and it does not send `PostToolUseFailure`. Cursor has no
post-tool hook. Threadnote therefore installs no capture for either host, and a Codex payload given to `test-run-hook`
stores no record.

This is a deviation from the approved 6.0.0 plan, which included a Codex `PostToolUse` capture and a Codex first
`UserPromptSubmit` session boundary. The plan contract stores no record when a payload cannot determine success or
failure. A Codex capture would therefore never store a record, so Threadnote does not install it or its boundary.

`threadnote install-hooks claude --apply` installs the Claude entries and changes the managed SessionStart command to
`threadnote session-start-hook --claude-payload`, which replaces the earlier managed entry. To stop capture, run
`threadnote install-hooks claude --remove --apply`. This command removes all Threadnote-managed Claude hooks, not only
the capture hooks. There is no capture-only opt-out. Records are local and disposable; removing
`~/.threadnote/test-runs` loses nothing else.

The two capture entries run `threadnote test-run-hook >/dev/null 2>&1 || true`, so they fail open. An older binary
rejects `test-run-hook`, but the capture entries still exit 0 and print nothing. Install or repair migrates an existing
capture entry to this command. `threadnote update --stable` is one downgrade path, because it can install an older
binary. The managed SessionStart entry does not fail open. An older binary rejects
`session-start-hook --claude-payload` with exit 1, so Claude shows a SessionStart hook error. The error stops when the
older binary's repair rewrites that entry or when you run `threadnote install-hooks claude --remove --apply`. Before
you downgrade Threadnote to a version without `test-run-hook`, run `threadnote install-hooks claude --remove --apply`.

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

## Recognized commands

Runners: `vitest`, `jest`, `bun test`, `pytest` (also `python -m pytest`), `go test`, `cargo test`, `bazel test`
(also `bazelisk` and `bun run bazel [--] test`), and the `test` script of npm, pnpm, yarn and bun.

The recognizer discards leading environment assignments and these wrappers: `env`, `time`, `nice`, `nohup`,
`timeout`, `command`, `exec`, `npx`, `bunx`, `pnpx`, `bun x`, `bun --bun vitest|jest`, `npm exec`,
`pnpm exec|dlx`, `yarn exec|dlx`, `pnpm|yarn <runner>`, `uv|poetry|pipenv run` and a path to a runner binary such as
`./node_modules/.bin/vitest`. For example, the recognizer records this repository's focused-test command
`bun --bun vitest run <file>` as a `vitest` run.

Compound commands are conservative. Segments may be joined only by `&&`, `;` or a newline. Exactly one segment may run
a test runner, and it must be the last segment so that the shell exit status belongs to it. Earlier segments may only
be `export NAME=VALUE`. A command with a `cd` or `pushd` segment produces no record. Claude reports the shell directory
after a successful command but before a failed one, so the recognizer cannot know where the runner started. A pipe,
`||`, a background job, a subshell, command substitution, a heredoc or an unresolved variable also produces no record.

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
produces no record.

## Store

Each record holds exactly `runner`, `targets`, `wholeSuite`, `exitStatus` and `observedAt`. The record lives under
`~/.threadnote/test-runs/<worktree>/<session>/`. Both partition names are HMAC-SHA256 digests of the canonical Git
worktree root and the host session id, keyed by a random secret in `~/.threadnote/test-runs/salt`. The salt is created
`0600` on first use and replaced atomically when invalid. Directories are `0700` and files `0600`. The store refuses a
symbolic link at the store directory, the salt, and each worktree or session partition, and then stores no record. A
read treats a linked partition as empty. Every write and read removes records and session markers older than seven
days. It also removes leftover temporary files in partitions whose modification time is older than seven days. It
then removes empty partitions with a non-recursive rmdir,
which keeps any directory in use.

`test-run-hook` runs after every Bash call, so it writes no production log entry and no anonymous telemetry.

The Claude SessionStart hook writes the session boundary marker, and each capture in that session refreshes it, so an
active session does not expire. A capture goes to its session partition only when that marker exists. A payload without
a session id, or a session without a marker, goes to the `unknown` partition. `listTestRuns(home, worktreeRoot,
sessionId?)` returns the matched session's records and every `unknown` record, each marked with its session state; an
`unknown` record can never verify an outcome (`testRunCaptureVerifies`).
