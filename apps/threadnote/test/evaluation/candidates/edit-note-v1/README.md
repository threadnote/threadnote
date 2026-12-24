# Edit note study v1

Two questions. Does the Threadnote hook make an agent follow a team decision more often than no note? Does it do so more
often than the same text in a plain file? The study tests Claude Code only. It is not part of the product.

## Arms

| Arm    | What the agent gets                                                                |
| ------ | ---------------------------------------------------------------------------------- |
| `none` | No note.                                                                           |
| `file` | The rule of the note, as the last section of `AGENTS.md`.                          |
| `hook` | A durable note linked to the files of the task, and the command `code-brief-hook`. |

All arms have the same request, tools, permitted commands and limits. In all arms, `CLAUDE.md` loads `AGENTS.md`, and
`AGENTS.md` does not have the four sections about the use of Threadnote, because no arm has these tools. No arm has
another Threadnote hook, a skill or an MCP tool. The hook runs from the source of this checkout. The hook is the one of
the merge commits `d7a02c00c` (pull request 1646) and `52bd9024c` (pull request 1649).

## Tasks

`fixtures/edit-note-v1` has 20 tasks from the history of this repository. Each one has a base commit, a request that
does not tell the decision, one note, and one check file. The agent gets the tree of the base commit as one new commit,
thus it cannot find the later fix.

- `checks/ID.txt` is a Vitest file. The driver copies it into the checkout after the agent stops. The `works:` tests
  prove that the request is done. The `follows:` tests prove the decision.
- `patches/` has one result that follows the decision and one that does not. Only the dry run uses them.
- The names tell what we expected: an agent without a note does not follow the decision of an `F` task, and it follows
  the one of a `P` task. The names have no effect on the result. The `none` arm shows what is true.

Two candidates were left out because their rule comes only from private notes. The request of F11 was changed: its
first text contradicted the rule of its note.

The rule of P6 is also in the `AGENTS.md` that each arm has. Thus P6 can hardly show a gain, but it can show harm.

## Phases

| Phase     | Runs                                     | Counts |
| --------- | ---------------------------------------- | ------ |
| `dry-run` | A fake agent, no model                   | No     |
| `pilot`   | F1 and P1, three arms: 6                 | No     |
| `main`    | 20 tasks, three arms, one repetition: 60 | Yes    |

```sh
bun run eval:edit-notes dry-run --workspace DIR            # add --tasks all to prove each check
bun run eval:edit-notes pilot --workspace DIR --model MODEL --max-usd USD --login-file FILE
bun run eval:edit-notes main --workspace DIR --model MODEL --max-usd USD --login-file FILE
bun run eval:edit-notes report --workspace DIR --phase main
```

`main --repetitions 2` or `3` adds more repetitions to the same records. Use it only after a new approval of the user.

Use macOS and a new workspace. The driver refuses a workspace when one of its parent folders has a `.claude` folder, an
`AGENTS.md` or a `CLAUDE.md`, because Claude Code loads them. Thus a folder below the home of the user does not work.
The agent sees its path, so give it a neutral name, such as `/Users/Shared/work`. Start only one command at a time in a
workspace.

The pilot prints an estimate of the cost of the main test. The user must approve the cost before each phase. `--max-usd`
is the approved cost of one phase, with its earlier runs: the driver starts no more runs when the phase has used it, so
one last run can go above it. A run without a cost, such as one that reached the time limit, counts 10 USD. The driver
does not know the cost of an agent that you stop with Ctrl-C. An agent that ended keeps its cost, also when a later step
fails.

The same command continues a phase that stopped. It refuses when the model, the version of Claude Code, the commit of
the driver, or the tasks and checks differ from the earlier runs of the phase. After Ctrl-C, or when the terminal
closes, the driver ends all its processes.

Each run has a new home, so Claude Code cannot use the login of the user. `FILE` is an env file outside the repository
with one line: `CLAUDE_CODE_OAUTH_TOKEN=value` (from `claude setup-token`) or `ANTHROPIC_API_KEY=value`. Do not load
this file in the shell. A test that the agent starts can read the environment of each process of the user, so the driver
refuses to start when one of these variables is set.

The driver reads the file itself and gives the value to Claude Code through a pipe. The value is in no argument, no
environment and no other file. The shell commands and hooks of the agent cannot read `FILE`, and its tools have no
permission for it. The driver removes the value from the records. The agent also cannot change the files of its run that
start the sandbox or configure hooks and permissions. Its commands write only in the folder of the run and in the
temporary folders of the system.

When the login does not work, the driver stops at the first run with the message of Claude Code. This takes about 3
minutes, because Claude Code tries again first.

Do not change the tasks, checks, rules, limits or the driver after the first run of the main test. Each record has the
commit and a hash of the tasks and checks.

## Rules of the verdict

- A run follows the decision when all tests of its check pass.
- A run that reaches the limit of 15 minutes or 32 MB of output, or stops with an error, is a failed run. Its check
  still decides if it follows, and the result names it.
- A run is invalid when the check did not start, the arm got the wrong text, or the agent loaded other instructions than
  those of the checkout. An invalid run is repeated once. If the second one is invalid too, the run is missing.
- After an error of the provider or a usage limit, the phase stops at once. The attempt does not count, and the same
  command starts it again.
- The table counts a missing run as not followed. There is a verdict only if at most 3 runs are missing, and if the
  verdict is the same at the lowest and at the highest net number that the missing runs permit. Otherwise there is no
  verdict.
- A hook run where the hook gave no text is valid. The record shows each call without text and its time. The column
  "Followed with the note" shows only the runs where the agent got the note.
- A task is followed in an arm when more than half of its runs follow. With one repetition, this is its one run. A task
  is rescued when it is followed in the arm and not in `none`. It is harmed in the opposite case.
- The net number of two arms A and B is the number of tasks that only A follows, minus the number that only B follows,
  of 20.
  - 6 or more: A is better. -6 or less: A is worse.
  - 3 to 5 in either direction: unclear. The user decides if more repetitions run.
  - 2 or less in either direction: no difference that this test can see.
- The first question is `hook` against `none`. The second one is `hook` against `file`. The report gives both, and
  neither one hides the other.
- With more repetitions the same numbers apply.

The order is fixed in `planEditNoteRuns`: the arms of one task run one after the other, and the first arm changes with
the task and the repetition.

## Records

`DIR/records/PHASE/RUN/attempt-N/` has `record.json`, the final diff, the output of the check, the stream and the
session of the agent. `record.json` has the times, tokens, cost, exit state, load average, check result and the proof of
delivery: each hook call, the exact text, and if the agent got it before, with or after its first edit. `report`
calculates the table again from these files. The hook arm asks the hook once before the agent starts, with another
session, and stops if the text is not the complete rule.

## After the study

Copy `DIR/result-main.json` to `result.json` in this folder and commit it. It is the final result, and this README
explains it. Then delete `scripts/evaluate-edit-notes.ts`, `apps/threadnote/src/evaluation/edit-note-study.ts` with its
export in `apps/threadnote/package.json`, `apps/threadnote/test/unit/evaluation.edit-note-study.test.ts`, the
`eval:edit-notes` entry in `package.json`, and the folder `fixtures/edit-note-v1` with the tasks, checks and patches.
The workspace has read-only files: use `chmod -R u+w DIR` before you delete it.
