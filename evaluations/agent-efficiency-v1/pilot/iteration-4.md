# Pilot iteration 4

Quick try 4 on task `vscode#348805`, with 1 run per arm. This is not an effect estimate.

## Set-up

| Item       | Value                                                                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Task       | `vscode#348805`: "send_message to a session evicted as idle fails with 'Unknown chat owner' instead of restoring it"                        |
| Model      | `claude-sonnet-5-5`, headless `-p`, `bypassPermissions`                                                                                     |
| Threadnote | `v6.0.0-beta.2.local.g96248153b6bded324ca131d9a0597dc719dd7b18`, SHA-256 `02a464164e72c2c50a524fac86e34cd03fb114de5e17d8b93cf4de3130ab6ae3` |
| Index      | Updated from the g8027ebff home: 4.5 min wall, structure ready at 16 s. Load average about 26 on 10 cores                                   |
| Prompt     | Requires the test run, and names `pnpm run test-node --run <file>` (H11). The same text in both arms                                        |
| Records    | `runs/vscode-348805/`, `results/`. The run stopped by the user's pause is in `iterations/4-paused/`                                         |

Spend: 594,162 tokens for the two runs, 45,886 for the fixed-cost turns, and up to about 0.53M for the paused run
and its fixed-cost turns on g8027ebff. The pilot total is at most about 4.7M of the 25M cap.

Another vscode dogfood session was indexing during the runs. Load average (1, 5, 15 min) at the start and end of each
run: bare 34 / 32 / 29 → 31 / 32 / 30; threadnote 39 / 31 / 28 → 35 / 32 / 29. Wall times are therefore slower than
on an idle machine, and about equally slower in both arms.

## Results

| Arm        | Verified                           | Turns | Tool calls                            | Tokens | Wall s | Tests run                                                  |
| ---------- | ---------------------------------- | ----: | ------------------------------------- | -----: | -----: | ---------------------------------------------------------- |
| bare       | no: 2 of 2 restoration tests fail  |     8 | 7 Bash                                | 219.0k |     76 | `agentService.test.ts`: pass                               |
| threadnote | no: 1 of 2 restoration tests fails |     8 | 1 `context_brief`, 6 Bash, Read, Edit | 236.8k |     81 | `sessionServerTools.test.ts`, `agentService.test.ts`: pass |

- Both arms found the right place at once (`AgentService._startSessionPrompt` in `agentService.ts`), from names in
  the issue text (`_startSessionPrompt`, `_startSessionMessage`, `startPrompt`). Both added a restore call before the
  turn. Both ran the tests they chose, and the tests passed.
- **bare** called `_restoreSessionChat(session, chat, 'Starting a turn')` with no credentials. The hidden tests fail
  with "An isolated session requires an authenticated sponsor": the evicted session's own credentials were released.
- **threadnote** called `restoreSession(session, undefined, credentials)`, with the caller's credentials. The
  default-chat test passes. The peer-chat test fails: the test expects the peer chat history to be loaded with the
  caller's credentials as well (`historyCredentials: ['caller', 'caller']`, actual `['caller']`).
- **The fallback:** neither arm took it. Both read the issue's first expectation ("startPrompt should restore an
  evicted session before it starts the turn") and found a restore function, so the fallback ("say the target is
  evicted") was not needed. Neither text mentions it.

## The questions from the coordinator

1. **Was `context_brief` the first call?** Yes, in turn 1, in parallel with a grep. The agent's task text was "Agent
   host startPrompt for evicted session fails Unknown chat owner; restore session before starting turn".
2. **Its cost against what it saved.** Cost: 479 result tokens, 3.4k carried, 4.4 s, and the fixed cost of +1,280
   prompt tokens per turn (about 10k over 8 turns). In total the threadnote arm used 17.8k more tokens (+8.1 %) and
   5 s more. Saving: no turns were saved, because the issue names the function, and both arms found it with grep in
   turn 1. The top card, `AgentService._restoreChatOwnerSession` (0.26), was relevant, and the agent grepped for
   it next. The record does not show whether the brief led to the use of credentials, which made the threadnote arm
   pass one more test.
3. **Test pass or fail.** Both arms fail the hidden tests (bare 2 of 2 restoration cases, threadnote 1 of 2).
4. **Home size after P7.** No change. The home is 28 GB, and the database is 25.1 GB with 1 ready and 3 retired
   snapshots. 3.1 GB is reclaimable (12.5 %, below the 20 % threshold). On g8027ebff, an index run on a copy reported
   `storage.compaction: "failed"` with no reason, `reclaimedBytes: 0`, `rowsDeleted: 160000` and
   `maintenanceRemaining: true`. After 130 s nothing more was reclaimed.

## Probe deltas (`results/brief-probe/`)

| Task, text                                | g7757867a (before P10)                              | g8027ebff (P10)                                                                                          | g96248153b |
| ----------------------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ---------- |
| vscode#349930, issue title                | `McpServer._removePotentialSandboxBlocks` 0.13      | the same                                                                                                 | not run    |
| vscode#349930, the iteration-3 agent text | `LocalExtensionsProvider.updateExtensionState` 0.19 | **`getExtensionSandboxDefaults` 0.60** (`sandboxConfigForSdk.ts:266`), and the `extension-data` text hit | not run    |
| vscode#348805, issue title                | `applySendMessageTool` 0.235                        | the same                                                                                                 | the same   |
| vscode#348805, restore text               | `AgentService._startSessionPrompt` 0.23             | the same                                                                                                 | the same   |

- P10 works when the task text has a distinctive literal (`extension-data`). It does not change briefs for texts
  without one.
- No brief says "no strong match", also not the vscode#349930 title brief, whose best score is 0.13.

## Product friction (Threadnote)

### P7 (still open). The space of retired snapshots does not come back

See question 4. Three builds (g7757867a, g8027ebff, g96248153b) did not reclaim it. Compaction reports "failed"
without a reason.

### P12. Lexical hits from grammar files

- Evidence: the run's brief had 2 text hits in `extensions/objective-c/syntaxes/*.tmLanguage.json` ("BeforeStarting"),
  from the words "before starting" in the task text.
- Proposed change: give generated and data files (grammars, fixtures) a low weight for lexical hits, and do not match
  common words joined across word boundaries.

### P13. "No strong match" does not show

- Evidence: see the probe table. A brief with a best score of 0.13 is shown as `State: partial` like a good one.

## Harness and protocol

- H5 and H11 work: both arms built and ran tests with the named script.
- The task now gives a fair test: both arms reached the right code, and the difference between them is real (the
  credentials). One run per arm cannot say whether Threadnote caused it.

## Next step (needs agreement)

1. This is the first task where the result differs between the arms. A few more runs on vscode#348805 would show
   whether the difference repeats. That costs about 0.3M tokens per run pair.
2. P7, P12 and P13 are product items.
