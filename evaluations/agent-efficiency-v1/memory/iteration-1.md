# Agent memory v1, iteration 1

Threadnote 6.0.0-beta.4 (local build of `410bae35c`), `claude-sonnet-5-5`, Claude Code headless. The aim was to find out if
a note reaches a follow-up session, and if it helps when it does.

## Result

Follow-up task `vue#16345` (`Suspense`). Every run passed the tests for the behavior that the issue describes.

| Setup                         | Runs | Solved | Mean cost USD | Median cost USD | Turns              | Agent saw the note |
| ----------------------------- | ---: | -----: | ------------: | --------------: | ------------------ | ------------------ |
| `none`                        |    5 |      5 |         0.218 |           0.211 | 21, 21, 27, 20, 19 | -                  |
| `prompt` (note in the task)   |    5 |      5 |         0.267 |           0.208 | 19, 20, 18, 42, 15 | yes                |
| `native` (Claude Code memory) |    1 |      1 |         0.217 |           0.217 | 19                 | title only         |
| `threadnote-empty`            |    1 |      1 |         0.298 |           0.298 | 26                 | -                  |
| `threadnote-note`             |    1 |      1 |         0.253 |           0.253 | 23                 | no                 |

**The note did not help, also when the agent certainly saw it.** The mean cost is 22% higher because of one run with 42
turns. The medians are equal. The limit for a benefit was 15% less cost.

The agent needs two commands to find the code. Most other turns write and repair a regression test. The note describes a
different defect in a related file, and its test advice did not shorten this work.

## Product defects

1. **The session start message says that there is no memory, although a note is stored.** The hook searches for the fixed
   words "current branch latest handoff durable feature memory". A note without these words does not pass the relevance
   limit. Reproduced in a clean home. When a note passes, the message shows its address but no title.
2. **The first `context_brief` call is empty.** Both Threadnote runs called it with `{}`, got an error and did not call it
   again. In 7 of 23 recorded Threadnote runs, no brief reached the agent.

## Mistakes of the harness and the plan

- The first selection said that the tests check only what the issues describe. This was wrong: each task has tests for
  behavior that its issue does not describe. `scored-tests.json` names them.
- All three first sessions of `vue#16109` failed the hidden tests. The note is from the first one, whose own regression
  test failed without the fix and passed with it.
- The pair `destructure` is dropped: the follow-up takes 6 to 8 turns without a note (3 of 3 solved, about USD 0.06).
