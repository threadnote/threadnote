# Agent memory v1: protocol (draft)

## Question

Does the memory of an earlier session make a later session in the same code better or cheaper? Is Threadnote memory
better than the memory that Claude Code has itself?

In 21 task runs of `agent-efficiency-v1` with Threadnote, no agent stored a memory, although the installed instructions
ask for a note at the end. A comparison of "memory that the agent wrote" with "no memory" would compare two empty
stores. Thus the study has two steps, and step 2 starts only after step 1 passes.

1. **Value:** a good note is given to the follow-up session. Does it help?
2. **Capture:** the product stores the note without help. Does the follow-up session still get the benefit?

## Items

An item is a pair of merged pull requests of one repository. Both fix an issue in the same source file, at least one
week apart. Each has its own issue and unit test. Session 1 solves the first issue. The follow-up session solves the
second issue on the parent commit of the second pull request, which contains the merged first fix.

A pair is used only when its issue describes the main behavior that the tests check. A run is solved when it passes the
tests for behavior that the issue describes. `scored-tests.json` names the tests that are left out, with the reason.

| Pair          | First       | Follow-up   | Shared file                                                  |
| ------------- | ----------- | ----------- | ------------------------------------------------------------ |
| `suspense`    | `vue#16109` | `vue#16345` | `packages/runtime-core/src/components/Suspense.ts`           |
| `destructure` | `vue#16101` | `vue#16195` | `packages/compiler-sfc/src/script/definePropsDestructure.ts` |

## The note

Session 1 runs without Threadnote. If its own regression test fails without the fix and passes with it, the same session gets `note-prompt.md` and writes a note of
at most 300 words. If not, session 1 runs again. The author of the study does not edit the note. A note that names
the second issue or its fix is a reason to reject the pair.

## Setups of the follow-up session

| Setup              | Threadnote | Note                                                                |
| ------------------ | ---------- | ------------------------------------------------------------------- |
| `none`             | no         | none                                                                |
| `native`           | no         | in the memory folder of Claude Code, with its index                 |
| `prompt`           | no         | at the end of the task text, so the agent certainly sees it         |
| `threadnote-empty` | yes        | none                                                                |
| `threadnote-note`  | yes        | the same text, a durable memory with the changed files as code refs |

The task text, model, budgets and verification are those of `agent-efficiency-v1`. Only the setup
`prompt` shows the note in the task. It gives the highest value that better delivery can reach.

## Measures

The primary measure is provider cost per solved task: the cost of all runs of a setup, divided by its solved runs. The
report also gives the solved runs, turns, time, and whether the session read the note.

## Decisions before the runs

Five runs for each setup and pair.

- **The note has value** if, over the pairs, `native` or `threadnote-note` costs at least 15% less per solved task than
  the same setup without a note, or solves at least 2 more runs of 10. If neither does, do not build capture.
- **Threadnote memory is justified** if `threadnote-note` is not more than 5% more expensive per solved task than
  `native` and solves at least as many runs. If it is worse, find out if the note did not arrive or if the fixed cost of
  Threadnote is the cause. Fix that one time and run again. If it is still worse, Threadnote memory is off by default.
- Ten runs for each setup show a large effect only. A result near a limit needs more pairs, not a claim.

## Limits

- The same repository, language and model in both pairs.
- The note comes from a run without Threadnote, so step 1 does not test what Threadnote captures.
- One note for each pair: a weak note lowers the result of both stores.
- A shared team memory and long projects are not tested.
