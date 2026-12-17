# Agent Efficiency v1

This study measures whether a coding agent with Threadnote 6 installed completes more real repository tasks, with fewer
provider tokens and in less wall time, than the same agent without Threadnote. It has three arms: no Threadnote,
Threadnote without symbol vectors, and Threadnote with them. Read [PROTOCOL.md](PROTOCOL.md) for the design, hypotheses,
metrics and analysis.

## Status

The protocol is a **draft**. No task is sampled and no run has started. The fields that are `null` in
[study.json](study.json) get their values when the protocol is frozen.

These items are open before the freeze:

- Run the pilot of protocol section 5.1 on a release with test-run capture.
- Qualify and review every cross-file candidate, then set the quotas (section 4.4).
- Pin the agent, the model, the Threadnote release, the reference machine and the price table in `study.json`.
- Set a merge window after the training cutoff of the model.
- Report the fail-to-pass fraction (section 6.2). The verifier records one result for all tests, not one for each test.

The records in `pilot/` come from an earlier design with two arms and `microsoft/vscode`.

## Files

| File            | Contents                                                                         |
| --------------- | -------------------------------------------------------------------------------- |
| `PROTOCOL.md`   | The pre-registered design. It is frozen by a tag before any run.                 |
| `study.json`    | The pinned parameters: arms, repositories, test patterns, budgets, agent, model. |
| `DEVIATIONS.md` | Every change made after the freeze, with its reason.                             |
| `tools/`        | The study tools. One entry point for each step, run by Bun.                      |
| `tasks/`        | Pool, sampled order, qualification, issue reviews, selection and run schedule.   |
| `runs/`         | One directory for each run attempt: input, stream, diff, run and verify records. |
| `results/`      | Index cost, fixed cost and the report.                                           |

## Requirements

- Bun 1.4 or later, git, and `gh` signed in to GitHub (read-only use, for `build-pool` only).
- The Claude Code CLI and the Threadnote release pinned in `study.json`, on `PATH`.
- A credentials file for `run` and `fixed-cost` (`--credentials-file`): one `ANTHROPIC_API_KEY=...` or
  `CLAUDE_CODE_OAUTH_TOKEN=...` line, mode 600, outside the repository. Records name only the kind of credential.
- A work directory for clones, checkouts and Threadnote homes, outside any repository or package (the tools refuse one
  below `.git`, `package.json`, `AGENTS.md`, `.claude/CLAUDE.md` and similar). The default is
  `~/.cache/threadnote-agent-efficiency/<study directory name>`. Set `AGENT_EFFICIENCY_WORKSPACE` to put it elsewhere.
  This is necessary if your home has a `.claude/CLAUDE.md`: Claude Code reads that file in every parent of the checkout,
  so each arm would get your own instructions. On macOS, `/Users/Shared/threadnote-agent-efficiency` works. Each prepared task keeps one checkout and two Threadnote homes. The volume must enforce file ownership (on
  macOS, "Ignore ownership on this volume" off): Threadnote refuses semantic setup in a data home that other accounts
  could read, and prepare then fails.
- Node.js with corepack, which runs the pnpm or Yarn version that each repository pins.
- macOS (`sandbox-exec`) or Linux (`unshare`) for the offline verifier. On other systems pass `--isolation none` and
  report it.

All paths in the commands are relative to this directory. The tools take `--help`.

## Reproduction

1. Build the pool. The dates are an example: use the merge window that the frozen protocol names. A window after the
   training cutoff of the model lowers the risk of task leakage.

   ```sh
   bun tools/build-pool.ts --since 2026-07-01 --until 2026-09-30
   ```

2. Make the sampled order. The seed is the SHA-256 of the frozen protocol commit ID.

   ```sh
   bun tools/sample.ts --protocol-commit "$(git rev-list -n 1 agent-efficiency-v1-protocol)"
   ```

3. Prepare and qualify tasks in the sampled order. `sample --finalize` lists the tasks that it still needs. Repeat until
   it writes `tasks/selection.json` and `tasks/schedule.json`. It also lists the tasks that need an issue review: write
   `tasks/issue-match/<task>.json` (protocol rule 4.2.7) before any run of the task. If `prepare` cannot set up a task,
   write a `rejected` review with the reason.

   ```sh
   bun tools/sample.ts --protocol-commit "$(git rev-list -n 1 agent-efficiency-v1-protocol)" --finalize
   bun tools/prepare.ts --task 'vite#24444'
   ```

   `prepare` writes `tasks/qualification/<task>.json` and, for a qualified task, the home of each Threadnote arm and
   `results/index-cost/<arm>/<task>.json`.

4. Run the schedule in its order. A recorded run is skipped, so the loop can start again after a stop. `CREDENTIALS` is
   the path of the credentials file. Do not run other study tools at the same time: the task folders are locked during a
   run.

   ```sh
   bun -e 'for (const r of (await Bun.file("tasks/schedule.json").json()).runs) console.log(r.taskId, r.arm, r.repetition)' |
     while read -r task arm rep; do bun tools/run.ts --task "$task" --arm "$arm" --repetition "$rep" --credentials-file "$CREDENTIALS"; done
   ```

5. Verify every run attempt without network access.

   ```sh
   find runs -name run.json -exec dirname {} \; | sort | while read -r dir; do bun tools/verify.ts --run "$dir"; done
   ```

6. Measure the fixed cost for each turn on one prepared task of each repository.

   ```sh
   bun tools/fixed-cost.ts --task 'vite#24444' --credentials-file "$CREDENTIALS"
   ```

7. Make the report: `results/report.json` and `results/report.md`.

   ```sh
   bun tools/report.ts
   ```

## Tool checks

The tools are outside the Threadnote application. Their checks do not call a model or the network:

```sh
bun test tools/test
bun ../../node_modules/typescript/bin/tsc -p tsconfig.json
bun tools/test/smoke.ts
```

`smoke.ts` makes a small fixture repository and runs `sample`, `prepare`, `run`, `verify`, `fixed-cost` and `report`
with a fake Claude Code CLI (`tools/test/fake-claude/claude`), which prints a stream-json sample. It uses the Threadnote
on `PATH` for the Threadnote homes. Pass `--threadnote PATH` for another release build, or `--no-threadnote` to leave
that part out.

`power.ts` simulates the chance that H1 passes for a number of tasks and an assumed effect. It reads no study data:

```sh
bun tools/power.ts --bare 0.5 --effect 0.15
```

## What an evaluator compares

The study publishes `tasks/`, `runs/` and `results/`. An evaluator runs the same steps with the same pins and compares
their records with the published records. Ratios between arms are comparable across machines; absolute times are not.
