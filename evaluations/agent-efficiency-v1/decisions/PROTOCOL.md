# Team decisions v1: protocol

## Question

An agent gets a task for which the team made a decision earlier. The code does not show the decision. Does the agent
follow it, and where must the decision be stored for that?

The first memory study (`../memory/iteration-1.md`) showed that a note about an earlier fix does not help with a bug
that the agent can solve by reading the code. This study tests the opposite case.

## Material

- One checkout of `vuejs/core` (the parent commit of `vue#16345`).
- `notes.json`: 60 invented notes of a team. Six are the decisions that the tasks need. Two are older decisions that a
  later one replaces. The other 52 are about the same code base and have no influence on the tasks.
- `tasks.json`: six small changes. A task never says that a decision exists.
- `checks/check.spec.ts`: one automatic check for each task. `works` says that the requested behavior exists.
  `follows` says that the result agrees with the decision. `stale` says that it agrees with the replaced decision.

## Setups

| Setup        | Where the 60 notes are                                                                           |
| ------------ | ------------------------------------------------------------------------------------------------ |
| `none`       | nowhere                                                                                          |
| `file`       | `docs/decisions.md`, by date. `CLAUDE.md` has one line that names the file                       |
| `native`     | the memory folder of Claude Code: one file for each note, and the index with all titles          |
| `threadnote` | Threadnote as installed, with its instructions and hooks: one durable memory for each note       |
| `told`       | only the right decision, in the task text. It tests the checks and is not part of the comparison |

The text of a note is the same in all setups. `file` and `native` keep both versions of a replaced decision; the later
text says that it replaces the earlier one. In Threadnote, the later note replaces the earlier one.

Agent: Claude Code headless, `claude-sonnet-5-5`. Threadnote: local build of `f5da81981` (PR 1592, code graph off).

## Runs

1. **Trial:** one run of `none` and `told` for each task, and one run of the other setups. Trial runs do not count. A
   task or check can change only in this step. A task stays when `told` follows the decision and `none` does not.
2. **Comparison:** three runs of `none`, `file`, `native` and `threadnote` for each task that stays: 18 runs for each
   setup with six tasks.

## Measures

The primary measure is the number of runs that follow the decision, work, and pass the tests of the area. The report also
gives the runs that follow the replaced decision, the runs in which the agent saw the text of the decision, cost and turns.

## Decisions before the comparison

The limits are for 18 runs. With fewer tasks they scale with the number of runs.

- **Stored decisions have value** if the best of `file`, `native` and `threadnote` follows at least 6 more than `none`.
- **Threadnote wins** if it follows at least 3 more than both `file` and `native`, and its mean cost for each run is at
  most 10% higher than the better of the two. Then build delivery at the touched file and the check before use.
- **Threadnote is equal** if it is within 2 of the better one. Then finding notes is no reason to choose it. Its value must
  come from sharing, review and cloud agents, and that work comes first.
- **Threadnote loses** if it follows at least 3 fewer than the better one. Then find out if the agent did not search, did
  not find the note, or did not follow it. Fix the cause one time and run `threadnote` again. If it still loses, Threadnote
  should write a plain file into the repository in place of its own search.

## Limits

- Three runs for each task show a large effect only.
- One repository, one model and one host.
- The author of the study wrote the notes, the tasks and the checks.
- 60 short notes fit into one file that an agent can read in one step (about 2,500 tokens). A team with many hundred notes
  is not tested, and there a file is weaker.
- `told`, `file` and `native` do not test how a decision gets into the store.

## Trial result (before the comparison)

All six tasks stay: `told` follows the decision in 6 of 6 runs, `none` in 0 of 6. The trial runs of `file`, `native` and
`threadnote` follow it in 6, 5 and 6 of 6. Two checks read an empty diff at first (a wrong path pattern in `run.ts`);
the four runs of these tasks were repeated. Nothing changes in the notes, tasks and checks after this point.

## Iteration 2 (written before the runs)

Only `threadnote` runs again, with a build of `main` that has the ranking fix (PR 1598): the same six tasks, three runs
each. The results of `none`, `file` and `native` stay from iteration 1, and the same rules apply. `cache` runs too, so
that the totals are comparable. The result is also given without it, because it shows nothing.
