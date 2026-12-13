# Test-run capture

`threadnote test-run-hook` observes Bash tool calls after they finish. When a call runs a known test runner, the hook
stores one local record. It prints nothing to stdout or stderr, never blocks the tool call and exits 0 on every error.

## Installation

| Host        | Hook events                                  | Matcher | Installed by                              |
| ----------- | -------------------------------------------- | ------- | ----------------------------------------- |
| Claude Code | `PostToolUse`, `PostToolUseFailure`          | `Bash`  | `threadnote install-hooks claude --apply` |
| Codex       | `PostToolUse` (group beside the resume hook) | `Bash`  | `threadnote install-hooks codex --apply`  |
| Cursor      | none in 6.0.0                                |         |                                           |

`install-hooks <agent> --remove --apply` removes only the Threadnote-managed entries. Records are local and disposable;
removing `~/.threadnote/test-runs` loses nothing else.

## Host payloads and exit status

The fixtures in `apps/threadnote/test/fixtures/test-run-hook/` are sanitized copies of real payloads. Each was recorded
from one headless session that ran `true` and then `false` with a temporary hook that copied stdin to a file:
Claude Code 2.1.327 through `claude -p --settings <file> --setting-sources ""`, and Codex 0.144.5 through
`codex exec --ephemeral --dangerously-bypass-hook-trust -c 'hooks.PostToolUse=[...]'`. No user configuration changed.
The fixtures replace the recorded command with a test command and the identifiers and paths with placeholders.

| Payload                                                                | Exit information                                                                                                                                                  | Stored `exitStatus` |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| Claude `PostToolUse` (`claude-post-tool-use-bash.json`)                | No exit code. `tool_response` holds `stdout`, `stderr` and `interrupted`. Claude sends a nonzero Bash exit as `PostToolUseFailure`, so a completed call exited 0. | `0`                 |
| Claude `PostToolUse` with `interrupted: true` or a `backgroundTaskId`  | Not a completed foreground call.                                                                                                                                  | no record           |
| Claude `PostToolUseFailure` (`claude-post-tool-use-failure-bash.json`) | `error` is `"Exit code N"`; `is_interrupt` is false.                                                                                                              | `N`                 |
| Claude `PostToolUseFailure` with another `error` text                  | Failure without an exit code.                                                                                                                                     | `"nonzero"`         |
| Claude `PostToolUseFailure` with `is_interrupt: true`                  | The user interrupted the call.                                                                                                                                    | no record           |
| Codex `PostToolUse` (`codex-post-tool-use-bash.json`)                  | None. `tool_response` is the output string only; `true` and `false` produce the same payload.                                                                     | no record           |

A `tool_response` object with an integer `exit_code` or `exitCode` uses that value. Only an integer `0` counts as a
passed run. Because Codex 0.144.5 sends no exit information, Codex captures produce no records until the payload carries
one.

## Recognized commands

Runners: `vitest`, `jest`, `bun test`, `pytest` (also `python -m pytest`), `go test`, `cargo test`, `bazel test`
(also `bazelisk` and `bun run bazel [--] test`), and the `test` script of npm, pnpm, yarn and bun.

The recognizer discards leading environment assignments and these wrappers: `env`, `time`, `nice`, `nohup`,
`timeout`, `command`, `exec`, `npx`, `bunx`, `pnpx`, `bun x`, `npm exec`, `pnpm exec|dlx`, `yarn exec|dlx`,
`pnpm|yarn <runner>`, `uv|poetry|pipenv run` and a path to a runner binary such as `./node_modules/.bin/vitest`.

Compound commands are conservative. Segments may be joined only by `&&`, `;` or a newline. Exactly one segment may run
a test runner, and it must be the last segment so that the shell exit status belongs to it. Earlier segments change the
working directory only through a literal `cd <path>`. A pipe, `||`, a background job, a subshell, command substitution,
a heredoc or an unresolved variable produces no record.

Targets are repo-relative POSIX paths or patterns: file paths, `pytest` node ids, Go package patterns and Bazel labels.
Absolute paths outside the worktree are dropped; when every target is dropped, there is no record. A run without
targets is a whole-suite run unless a name filter, project, package, shard or extra script argument narrowed it; then
`wholeSuite` is false and `targets` is empty.

## Store

Each record holds exactly `runner`, `targets`, `wholeSuite`, `exitStatus` and `observedAt`. The record lives under
`~/.threadnote/test-runs/<worktree>/<session>/`. Both partition names are salted SHA-256 digests; the salt is a random
secret in `~/.threadnote/test-runs/salt`, created `0600` on first use. Directories are `0700` and files `0600`. Every
write and read removes records and session markers older than seven days.

The Claude `SessionStart` hook and the first Codex `UserPromptSubmit` of a session write a session boundary marker.
A capture goes to its session partition only when that marker exists. A payload without a session id, or a session
without a marker, goes to the `unknown` partition. `listTestRuns(home, worktreeRoot, sessionId?)` returns the matched
session's records and every `unknown` record, each marked with its session state; an `unknown` record can never verify
an outcome (`testRunCaptureVerifies`).
