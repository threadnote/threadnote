# Edit note study v1

This is the record of a finished study. The driver, the 20 tasks, their checks and the example patches are deleted. Find
them in commit `eba7e61e2` of pull request #1647. `result.json` is the result that the driver calculated.

## Question

1. Does the Threadnote hook make an agent follow a team decision more often than no note?
2. Does it do so more often than the same text in a plain file?

## Method

- 20 tasks from the history of this repository. Each one has a base commit, a request that does not tell the decision,
  and one note with the decision.
- Three arms with the same request, tools and limits: `none` (no note), `file` (the rule of the note in `AGENTS.md`) and
  `hook` (a durable note that is linked to the files of the task, and only the edit note hook).
- One run for each task and arm: 60 runs, all valid. Model `claude-sonnet-5-6`, Claude Code 2.1.327, on 24 December 2026.
- After each run, a hidden test file decided the result. Its `works` tests prove that the request is done. Its `follows`
  tests prove the decision. A run follows the decision only when all these tests pass.

## Rules of the verdict

The rules were fixed before the first run. The net number of two arms A and B is the number of tasks that only A
follows, minus the number that only B follows, of 20.

- 6 or more: A is better. -6 or less: A is worse.
- 3 to 5 in either direction: unclear.
- 2 or less in either direction: no difference that this test can see.

## Result

| Arm    | Followed tasks | Rescued | Harmed | Cost     |
| ------ | -------------- | ------- | ------ | -------- |
| `none` | 9 of 20        | -       | -      | 7.63 USD |
| `file` | 19 of 20       | 10      | 0      | 8.33 USD |
| `hook` | 19 of 20       | 10      | 0      | 7.59 USD |

- **Hook against no note: better.** Net 10.
- **Hook against the plain file: no difference that this test can see.** Net 0. The two arms follow the same 19 tasks.
- In all 20 runs of the `hook` arm, the agent got the complete note before its first edit.

A rescued task is followed in the arm and not in `none`. A harmed task is the opposite.

## Errors of the checks

No check was changed after the start. After the study we read the changes of the five runs with a
failed `works` test and found this:

- **F4:** one `works` test looks for the raw `lstat(` and thus also rejects `fs.lstat(` of the Effect `FileSystem`, which
  is correct. All three arms failed it. With a correct test, `file` and `hook` follow F4 and `none` does not. Then
  `file` and `hook` follow 20 of 20, and the net number of the first question is 11.
- **F5 without a note:** the agent wrote a syntax error (`classCursorHooksConfigError`), so the tests could not run. The
  run counts as not followed. The change also removes the old command that the decision keeps, so it does not follow the
  decision apart from the syntax error. Without F5, the net number is one lower: 9, or 10 with the correct F4.
- **F10 without a note:** a `works` test also failed, because it expects a load of 75 percent to have the middle level.
  This depends on the decision. The result is the same without that test, because the agent used the limits 25 and 75
  in place of 50 and 100.

A second reading on 24 December 2026 covered the ten tasks that only `hook` follows, and found one more doubtful check:

- **F8 without a note:** the agent wrote one rule for every URL scheme, as the decision says. The run failed only because
  an older rule still hid the port in `http://localhost:8080/a@b`. The note names the port and the request does not. If
  this run counts as followed, the net number is one lower. With F8 as followed and without F5, it is 8.

Each reading is above the limit of 6.

`runs.json` has the tests, the cost and the final report of each run. `changes/` has the code changes of the runs that
this section and the study article discuss.

## Limits

- One run for each task, so chance can change a single task.
- One model, one agent program and one repository.
- 14 of the 20 tasks (`F1` to `F14`) were chosen because we expected an agent without the note to miss the decision.
  Without a note, the agent followed 3 of these 14, and all 6 others. So the result tells the effect when a fitting
  note exists. It does not tell the mean gain over all work.
- The rule of P6 was also in the `AGENTS.md` of all arms, so P6 could hardly show a gain.
- The load of the computer changed during the study. Do not compare the times in `result.json`.
