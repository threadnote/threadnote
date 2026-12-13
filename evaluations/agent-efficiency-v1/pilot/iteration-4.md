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
| Records    | `iterations/4/` (runs, report, analysis, selection). The run stopped by the user's pause is in `iterations/4-paused/`                       |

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

## Repetitions 2 to 4 (same pin g96248153b)

3 more clean pairs, in alternating arm order (rep 2 bare first, rep 3 threadnote first, rep 4 bare first). The pilot
`repetitions` setting is now 4.

Hidden tests: the reference tests that failed in any run are 8 `send_message` tests. "Passed" below counts how many of
these 8 a run passes.

| Rep | Arm        | Passed of 8 | Credentials in the restore | Turns | Tokens | Wall s | Load (1 min) at start |
| --: | ---------- | ----------: | -------------------------- | ----: | -----: | -----: | --------------------: |
|   1 | bare       |           3 | no                         |     8 | 219.0k |     76 |                    34 |
|   1 | threadnote |           1 | yes                        |     8 | 236.8k |     81 |                    39 |
|   2 | bare       |           3 | no                         |     8 | 224.3k |     94 |                    32 |
|   2 | threadnote |           1 | yes                        |     6 | 170.4k |     81 |                    21 |
|   3 | bare       |           1 | yes                        |     9 | 247.5k |     82 |                    16 |
|   3 | threadnote |           4 | yes                        |     6 | 177.9k |     76 |                    23 |
|   4 | bare       |           1 | yes                        |     8 | 217.9k |     32 |                    11 |
|   4 | threadnote |           5 | yes                        |    14 | 461.2k |    110 |                    19 |

- No run is verified. Three tests fail in all 8 runs: "preserves FIFO when a later send finds the target restoring",
  "... hydrated", and "queues concurrent messages after restoring a cold target". They check message order and
  queueing during a restore, which the issue does not describe (H13).
- The credentials difference does not repeat as a clean split: the threadnote arm restored with the caller's
  credentials in 4 of 4 runs, the bare arm in 2 of 4 (reps 3 and 4). The "passed" counts mix two fixes: bare reps 1
  and 2 restore the peer chat (`_restoreSessionChat`) without credentials, and threadnote reps 1 and 2 restore the
  session with credentials but not the peer chat. Threadnote reps 3 and 4 did both and passed the most tests (4 and 5).
- `context_brief` was the first call in all 4 threadnote runs. Its top card was `AgentService._restoreChatOwnerSession`
  in 3 runs and `applySendMessageTool` in 1. Both are relevant.
- Tokens, mean (median): bare 227.2k (221.7k), threadnote 261.6k (207.4k). Turns: bare 8, 8, 9, 8; threadnote 8, 6, 6, 14. Threadnote rep 4 explored the most (14 turns, 461k tokens) and passed the most tests.
- Spend for reps 2 to 4: 1,499,200 tokens. The pilot total is at most about 6.2M of the 25M cap.

### H12. The pilot runner ignored refused runs (fixed in the setting, not in the runner)

- Evidence: the first try of reps 2 to 4 ended at once. `run.ts` refused `--repetition 2` ("bad --repetition", the
  study allowed 1), and `run-pilot.ts` did not check the exit code, so it went on to verify and report.
- Fix: `repetitions` is 4 in `pilot/study.json`. The runner still does not stop on a refused run; it is a small
  harness item for the full study.

### H13. The reference tests check more than the issue asks

- The three order and queue tests cannot pass with a fix that the issue describes. Per the H6 rule this task is not
  fully fair either, but the other 5 tests are, and they show differences between runs.
- Proposal: for the pilot, report the 5 fair tests separately. For the full study, check in qualification that each
  fail-to-pass test matches the issue, not only the test file.

### P7: the cause is now reported

On g96248153b an index run on a slot copy reported `compaction: "failed"`, `compactionReason:
"insufficient-disk-space"`, `compactionNext: "free-disk-space"`, `rowsDeleted: 175000` and
`maintenanceStop: "time-budget"`. The volume had 22 GB free, and the database is 25 GB. So compaction needs about the
database size in free space, and the retired data is deleted only slowly (175,000 rows per run).

### Result on the 5 fair tests (H13)

The 5 tests that the issue describes: "sponsors cold default chat restoration with the caller's credentials",
"sponsors cold peer chat restoration with the caller's credentials", "restores a cold peer chat before delivering an
agent-originated turn", "restores a lazy peer chat before delivering an agent-originated turn", and "propagates peer
restoration failures without starting a turn".

| Rep | bare, fair passed of 5 | threadnote, fair passed of 5 |
| --: | ---------------------: | ---------------------------: |
|   1 |                      3 |                            1 |
|   2 |                      3 |                            1 |
|   3 |                      1 |                            4 |
|   4 |                      1 |                        **5** |

Threadnote rep 4 passes all 5 fair tests; it fails only the 3 order and queue tests. The full 8-test result is in the
table above.

### Token breakdown (report change)

`tools/report.ts` now also reports price-weighted tokens and the fixed overhead (from `iterations/4/report.md`):

| Arm        | Mean tokens | Fixed overhead | Mean price-weighted | Price-weighted overhead |
| ---------- | ----------: | -------------: | ------------------: | ----------------------: |
| bare       |     227,190 |              0 |              41,815 |                       0 |
| threadnote |     261,585 |  10,880 (4.2%) |              50,600 |            2,560 (5.1%) |

- Price-weighted tokens count each token at its relative list price, in input-token units (cache write 1.25, cache
  read 0.1, output 5; `tokenPriceWeights` in `study.json`). They are about 18% of the raw count, because about 95% of
  the prompt tokens are cache reads.
- The fixed overhead is the per-turn difference of the fixed-cost turn (1,280 prompt tokens on g96248153b) times the
  turns of the run. It is about 4–5% of a run in both units. It explains only about a third of the mean difference
  (34k raw); most of the difference comes from threadnote rep 4 (14 turns).
- The overhead grows with turns but its share falls as the context grows; it is reported apart, not removed from the
  primary metric.

### Index for vscode#348788 (prepared, arms not run)

- g96248153b, seeded from the vscode#348805 index (another base commit: b3efde0409 against fd0ba3bb04). Graph index
  1,541 s (25.7 min), structure ready at 1,024 s; 1-minute load 10 at the start, 5 at the end. Home 34.7 GB.
- A reseed at the same commit took 270 s, so the seed gives little when the base commit differs. This is product
  evidence for P7 and index reuse across commits (P14, to route).
- Free disk space after it: 20 GB. Both task homes are kept: the semantic session reads the vscode#348805 home.
