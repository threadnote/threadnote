Resolve the issue below in the repository in the current directory. Change the code so that the issue is fixed, and check your change as you would before you open a pull request. Do not commit.

To run unit tests, first build with `pnpm run transpile-client`, then run one test file with `pnpm run test-node --run <path of a .test.ts file under src/>`. Only tests under `test/common/` and `test/node/` folders run this way.
Before you finish, run the unit tests that cover your change this way and make them pass.

# Agent host: send_message to a session evicted as idle fails with "Unknown chat owner" instead of restoring it

### Environment
- Agent host: VS Code 1.145.1 (commit 6bab64e2d12b04d04c0d99c27ff166023efd1dda) on a Linux x64 server, used over Remote-SSH.
- `@github/copilot-sdk-linux-x64` 1.0.27-unstable.41379698026.g3219c66

### Steps
1. Session A is idle, and the host evicts it:
   `22:51:55.362 [AgentService] Evicting idle session: ahp-session:/b3d0673a-… (triggered by unsubscribe of ahp-session:/b3d0673a-…)`
2. From agent-host session B, call the `send_message` tool with session A as the target.

### Actual
The tool call fails and no turn starts in A. A's SDK `events.jsonl` is unchanged. Host log:

```
23:18:31.145 [Copilot:2192990e-…] Tool started: send_message
23:18:31.169 [warning] [AgentHostStateManager] Action for unknown chat: ahp-chat:/aa71d0a0-c6b9-4d7a-b535-8832aca9de16, type=chat/turnStarted
23:18:31.169 [error] Error: Unknown chat owner: ahp-chat:/aa71d0a0-c6b9-4d7a-b535-8832aca9de16
    at cb.requireChatOwner (agentHostMain.js:93:14304)
    at fR.requireChatOwner (agentHostMain.js:1053:6097)
    at nk.handleTurnStarted (agentHostMain.js:1442:26579)
    at nk.startTurnMessage (agentHostMain.js:1442:25128)
    at Bk._startSessionMessage (agentHostMain.js:1458:46176)
    at Bk._startSessionPrompt (agentHostMain.js:1458:45989)
    at Object.startPrompt (agentHostMain.js:1458:35488)
```

`ahp-chat:/aa71d0a0-…` is A's chat. Earlier the host logged `Resumed chat backing ahp-chat:/aa71d0a0-… for configuration ahp-session:/b3d0673a-…` (22:36:02).

### Expected
`startPrompt` should restore an evicted session before it starts the turn. Evicted sessions can be restored: on the same host, `ahp-session:/59a8386a-…` was evicted at 22:36:31 and restored at 22:51:55. If restoring isn't possible, `send_message` should say the target is evicted and must be reopened, rather than report an internal ownership error.

Possibly related: the target session in this report is the one described in #346413.
