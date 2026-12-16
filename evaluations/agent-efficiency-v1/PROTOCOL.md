# Agent Efficiency v1: protocol

Status: **draft**. This protocol is not frozen. No run has started. The protocol is frozen when the tag
`agent-efficiency-v1-protocol` points at a commit that changes this file. After the freeze, every change goes into
[DEVIATIONS.md](DEVIATIONS.md) with its reason and date.

## 1. Question

Does a coding agent with Threadnote 6 installed complete real repository tasks with fewer provider tokens and in less
wall time than the same agent without Threadnote?

This study tests Threadnote 6 as a user installs it, with the agent hooks. The agent can use the code graph, contract
evidence, the pre-finish check, `context_brief` and semantic queries. The agent decides which tools to use. The protocol
does not script tool calls and the prompt does not name Threadnote.

The study isolates one feature: symbol vectors, which are optional in Threadnote 6. A third arm has Threadnote without
them. Memory starts empty and is not tested here (section 11).

## 2. Hypotheses

The hypotheses are fixed before any run. H1 is the only primary hypothesis. H2, H3 and H4 are secondary: each has a pass
rule, with no correction for several tests, so a pass of one of them alone is not a claim of the study. "The Threadnote
arm" is the arm `threadnote` of section 3.

- **H1 (primary):** On cross-file tasks, the verified completion rate of the Threadnote arm is higher than that of the
  bare arm.
- **H2:** On cross-file tasks, the Threadnote arm uses fewer provider tokens per verified completion than the bare arm.
- **H3:** On cross-file tasks, the Threadnote arm uses less wall time per verified completion than the bare arm.
- **H4:** On all tasks, the verified completion rate of the Threadnote arm is not lower than the bare arm by more than
  10 percentage points (non-inferiority).

The result comes first: more tokens for more correct fixes is an acceptable trade. The token and time hypotheses are per
verified completion, so a failed run counts as a cost without a result (pilot change of 2026-12-13, see
`DEVIATIONS.md`).

The arm `threadnote-structural` has no hypothesis. Its difference from each of the other two arms is an estimate with an
interval and has no pass rule, because this sample is too small to show that two similar arms are equal.

Local tasks (section 4.3) are reported for each metric, but the study makes no claim for them. We expect a tie or a
small loss there, because each turn carries the fixed cost of the tool definitions.

## 3. Arms

All arms use the same agent executable, the same model, the same parameters, the same task text, the same repository
checkout and the same step and token budgets. Only the items in the table are different.

| Item               | `bare`                                                       | `threadnote-structural`                                       | `threadnote`                    |
| ------------------ | ------------------------------------------------------------ | ------------------------------------------------------------- | ------------------------------- |
| MCP servers        | None (`--strict-mcp-config` with an empty config)            | Threadnote only, installed by `threadnote mcp-install claude` | Same as `threadnote-structural` |
| Agent instructions | None beyond the agent default and the repository's own files | The instructions and skills that `mcp-install` installs       | Same as `threadnote-structural` |
| Agent hooks        | None                                                         | Installed by `threadnote install-hooks claude`                | Same as `threadnote-structural` |
| Code graph         | Not built                                                    | Built and ready before the timer starts                       | Same as `threadnote-structural` |
| Compiler queries   | Not set up                                                   | Set up before the timer starts                                | Same as `threadnote-structural` |
| Symbol vectors     | None                                                         | None. No embedding model is installed.                        | Ready before the timer starts   |
| Memory             | None                                                         | Empty Threadnote home. No memory is seeded.                   | Same as `threadnote-structural` |
| Built-in tools     | Read, search, edit, shell                                    | The same                                                      | The same                        |

The hooks record test runs. Without them, the pre-finish check cannot know whether a test ran.

## 4. Tasks

### 4.1 Repositories

| Repository              | Cross-file candidates | Local candidates |
| ----------------------- | --------------------: | ---------------: |
| `storybookjs/storybook` |                    76 |               71 |
| `vitejs/vite`           |                    17 |               37 |
| `vuejs/core`            |                     8 |               55 |

The counts come from `build-pool` for pull requests merged from 2026-07-01 to 2026-12-15, before rules 2, 3 and 7 of
section 4.2. Each repository is pinned to one clone URL. Each task pins its own base commit.

The repositories use TypeScript and Vitest, run one test file from the repository root with `npx vitest run <file>`, and
need no browser or network for these tests. Test-run capture records that command.

`microsoft/vscode`, the only repository of the first draft, is not used. Its test command is a package script that
test-run capture does not recognize, so the pre-finish check could not see a test run there. Its graph and vectors took
about 26 minutes to build and 35 GB of disk for each prepared home. Few of its issues describe the behavior that the
hidden tests check (see `DEVIATIONS.md`).

**Known product limit:** the pre-finish check reports a test file as `passed` only when it can read the root Vitest
configuration. It cannot read the root configuration of any of these three repositories. The check still shows the
changed symbols, their callers, the tests that cover them, and which tests ran with which exit status.

### 4.2 Candidate pool

A script builds the candidate pool from merged pull requests. A pull request is a candidate only when all these
conditions are true:

1. It is merged into the default branch and links an issue that describes the defect or change.
2. It adds or changes at least one test that fails on the parent commit and passes on the merge commit (fail-to-pass).
3. The verifier for the task runs in less than 10 minutes on the reference machine (section 7).
4. Its non-test change has between 5 and 400 changed lines.
5. It does not change only documentation, generated files, dependencies or build configuration.
6. The issue text does not contain the patch or name the exact lines to change.
7. The hidden tests match the issue text (see below).

The pool, the commit of the selection script and the query date are committed to `tasks/pool.json` before sampling.

The rules are mechanical. `study.json` gives the patterns of test files, runnable tests and excluded files for the
repository.

- Rule 1: the pull request has a GitHub closing issue reference. When there are more, the issue with the lowest number
  is used. The issue text must have at least 40 characters after the clean-up of section 4.5.
- Rules 2 and 3 need a real test run. `build-pool` only checks that the pull request changes a runnable test file.
  `prepare` runs the tests in the sampled order (section 4.4). A task that fails rule 2, 3 or 7 is not a pool task, and
  the next task in the order takes its place. The qualification record of each task is committed.
- Rule 4 counts the added and deleted lines of all non-test files.
- Rule 6 rejects an issue that contains a diff, or that names a changed file with a line number (`path:12` or
  `path#L12`).
- Rule 7 is the only rule that needs a judgment. A reviewer reads the issue and the test diff of the pull request before
  any run of the task. The reviewer accepts the task only when all of these are true: each test that fails on the parent
  commit checks behavior that the issue describes; the issue allows only one correct behavior for these tests; the tests
  use only names that exist at the parent commit or that the issue gives.
- The reviewer writes `tasks/issue-match/<task>.json` with the fields `taskId`, `decision` (`accepted` or `rejected`),
  `reason`, `reviewer` (a person, or the model ID) and `namesCode` (whether the issue names the code to change).
  `namesCode` is not a reason to reject. `sample --finalize` stops until each task that it selects has an accepted
  review. All reviews are committed, also the rejected ones.

### 4.3 Categories

The category of a task comes from the source files of its reference patch, not from a judgment. Tests, documentation,
stories, package manifests and other excluded files do not count:

- **cross-file:** the change touches 3 or more source files, or source files in 2 or more top-level source directories.
  A top-level source directory is a source root from `study.json` and the next path segment (for example
  `code/core/src/csf` or `packages/runtime-core`), or the first path segment when no root matches.
- **local:** all other tasks.

### 4.4 Sampling

The draft sample is 36 cross-file tasks and 12 local tasks:

| Repository              | Cross-file | Local |
| ----------------------- | ---------: | ----: |
| `storybookjs/storybook` |         24 |     4 |
| `vitejs/vite`           |          8 |     4 |
| `vuejs/core`            |          4 |     4 |

Before the freeze, every cross-file candidate is qualified (rules 2 and 3) and reviewed (rule 7), so the number of
accepted tasks is known. A quota is never larger than that number. The sampler is deterministic. Its seed is the SHA-256
of the frozen protocol commit ID, as lowercase hexadecimal text. In each repository and category, the tasks are sorted
by the SHA-256 of the seed, a line feed and the task ID. The sampler takes the first tasks in this order that qualify
and have an accepted review, and records each task that it skips with the rule. A different seed, or a change of the
selected tasks after the first run, is a deviation.

**Sample size.** H1 compares completion rates, which needs many tasks. `tools/power.ts` simulates the chance that H1
passes when the effect is real. With 3 repetitions, a completion rate of 50% in the bare arm, and assumed differences
between tasks (standard deviation of 1.5 logits for difficulty and 0.5 for the effect):

| Cross-file tasks | Real effect 10 points | 15 points | 20 points |
| ---------------: | --------------------: | --------: | --------: |
|               12 |                  0.20 |      0.35 |      0.54 |
|               24 |                  0.29 |      0.56 |      0.81 |
|               36 |                  0.40 |      0.73 |      0.93 |
|               48 |                  0.50 |      0.84 |      0.97 |
|               72 |                  0.66 |      0.95 |      1.00 |

So 36 tasks can show an effect of about 20 points, and probably not one of 10 points. The final size is set one time,
before the freeze: as many accepted cross-file tasks as the budget allows. The pilot is too small to estimate the
completion rate or the spread between tasks, so it does not set the size. If there are fewer than 36 accepted cross-file
tasks, the merge window or the list of repositories is made larger before the freeze. The size is not changed after the
freeze.

H4 has little power: with 48 tasks and no real difference, it passes in about 50% of the simulated studies, and with a
real gain of 5 points in about 83%. A failed H4 does not show harm.

### 4.5 Task input

The agent gets the issue title and body, with links, images, comments and formatting tags removed. Code keeps its text,
with each address replaced by `[URL]`. `tasks/pool.json` has this text in `issue.agentText`, and the review of rule 7
reads it. The agent gets no file names, no test names and no patch hints from the pull request. The checkout is the
parent commit with the fail-to-pass tests removed. The verifier adds those tests again after the run.

- The prompt is `agent.promptTemplate` in `study.json` with the issue title and body.
- The checkout is a repository with one commit: the tree of the parent commit. It has no git history, so it does not
  contain the merge commit. The folders that hold the merge commit and the reference tests are unreadable while an agent
  runs. The agent runs as the same user, so this stops a search, not an agent that changes the permissions. A test file
  that the reference pull request changes keeps its parent content; the verifier replaces it with the merge-commit
  content.
- The repository setup commands (the package install and, for Storybook and Vite, the package build that their tests
  load) run in the checkout before the run. What they change is part of the one commit, so the final diff has only
  changes of the agent.
- The prompt names the command that runs one test file and says where test files are (`testInstructions` of the
  repository), and it requires the agent to run the tests that cover its change. The text is the same in all arms. It
  names no test file of the task. Without it, the agents of the first pilot iterations ran no test, so the runs measured
  the first edit only.

## 5. Runs

- 48 tasks × 3 arms × 3 repetitions = 432 runs. At the mean of the vscode pilot (about 245,000 tokens for each run),
  this is about 106 million provider tokens.
- The run order is a random permutation from the same seed. Arms of the same task run next to each other in random
  order, so changes in provider latency affect all arms equally. A block is one task and one repetition. Blocks are
  sorted by the SHA-256 of the seed and the block. In a block, the arms are sorted by the SHA-256 of the seed, the block
  and the arm.
- All runs use the same checkout path and the same home path, so the prompts of the arms are equal.
- All arms run with `--dangerously-skip-permissions` and without the `WebFetch` and `WebSearch` tools, so the agent
  cannot read the pull request on the web. The shell can still reach the network; this is a known limit.
- Each run uses a fresh agent configuration directory, a fresh Threadnote home (Threadnote arms) and a fresh checkout.
  The only shared state is the package-manager cache and the temporary directory of the system.
- Budgets for each run: 150 agent steps, 5,000,000 provider tokens and 45 minutes wall time. A run that reaches a
  budget, or that ends with an agent error, is a failure, also when its diff is correct. Its usage counts.
- The step budget is `--max-turns`. The harness stops the agent when the counted tokens pass the token budget or when
  the wall time passes the time budget.
- An infrastructure failure (provider error before the first agent turn, or a crash of the harness) is run again one
  time. Every run again is logged. A second infrastructure failure is a failed run. The harness records a provider error
  before the first agent turn when the stream has no assistant message and the agent exits with an error. A bare run
  that starts with an MCP server is also an infrastructure failure. A Threadnote server that is not connected at the
  start is not: the run counts, because a user would have the same failure. The report shows the number.

### 5.1 Pilot

A small pilot runs before the freeze, on the Threadnote release that the study pins: one accepted cross-file task from
each repository × 3 arms × 2 repetitions = 18 runs. Its tasks get a `rejected` review with the reason "pilot task", so
the study cannot sample them. The pilot gives no effect claim. The protocol is frozen only when:

- Each run starts with the MCP servers of its arm, and test-run capture is active in each Threadnote run.
- A test run with the command of the prompt is captured in each repository.
- The bare arm completes some runs and fails some runs, so there is room for a difference in both directions.

## 6. Measurements

### 6.1 Primary metric

**Verified completion rate** for each arm: verified completions (section 6.4) divided by runs.

### 6.2 Secondary metrics

- **Provider tokens per verified completion** for each arm: the sum of all tokens of all runs in the arm (input, cache
  read, cache write and output), divided by the number of verified completions. Failed runs count in the numerator. The
  tokens of a run come from the per-model usage in the final `result` event of the stream, which includes background
  models. When a run has no `result` event (a budget stop), the tokens are the sum of the usage of each distinct
  assistant message.
- **Price-weighted tokens** per verified completion: each token counted at its relative list price, in input-token units
  (`tokenPriceWeights` in `study.json`). Cache reads cost a fraction of fresh input, so this is close to the money cost.
  Claude Code writes to the 1-hour cache, which costs twice the input price, and a cache read costs 0.05 of it.
- **Fail-to-pass fraction** for each run: the share of fail-to-pass tests (section 6.4) that pass. It shows partial
  fixes, which the pass or fail result hides. It counts only the tests that qualification matched to the issue text.
- Wall time per verified completion (from the start to the end of the agent process).
- Cache-adjusted cost per verified completion, with the provider's public price table on the freeze date.
- Agent turns and tool calls for each run.
- Turns until the agent first reads a file from the reference patch: the turn of the first tool call whose input names a
  non-test file of the reference patch.
- Threadnote tool calls by tool (Threadnote arms only).
- **Use of evidence features** (Threadnote arms only): the number of runs that asked for contract evidence, that asked
  for the pre-finish check, and that have a captured test run. MCP and CLI requests both count. The report also shows in
  how many runs capture was active. These numbers show whether the agent used the features. They do not show that a
  feature caused a result.

### 6.3 Costs reported apart

These costs are reported apart and are not in the primary metric:

- **Fixed cost for each turn:** the tokens of the system prompt and tool definitions in each arm, measured on one task
  of each repository with a one-turn run that asks for the reply `OK`. The value is the input, cache-write and
  cache-read tokens of that run, median of 3 measurements. The report also shows the estimated fixed overhead of each
  Threadnote run (the difference from the bare arm times the turns of the run, raw and price-weighted). The overhead
  stays in the token metrics; it is shown apart only to explain them.
- **Index cost:** the wall time, CPU time and disk use to build the code graph, with and without symbol vectors,
  measured one time for each base commit and Threadnote arm. The wall time includes the wait until the graph (and its
  vectors, in the arm that has them) is ready. Semantic setup only turns on the compiler-backed analysis (TypeScript
  only in this release); the compiler starts at the first semantic query, so that start is in the run.

### 6.4 Verification

A run is a verified completion only when the verifier passes:

1. Apply the agent's final diff to a clean checkout of the base commit.
2. Add the fail-to-pass tests from the reference pull request, and build the packages again when the repository has a
   build command.
3. Run the fail-to-pass tests. All must pass.
4. Run the pass-to-pass tests recorded for the task. All must pass.

The time limit is 20 minutes, two times the limit of rule 3, because a change of the agent can need a full build. The
verifier runs without the agent and without network access. A model does not judge the result.

- A test unit is one test file that matches `runnableTests` of the repository in `study.json`.
- The fail-to-pass units are the runnable test units that the reference pull request changes.
- The pass-to-pass units are existing test units next to the changed source files that pass on the parent commit and on
  the merge commit: the test files beside a changed file, and those in a `test/` or `__tests__/` folder in its directory
  or up to two levels above it. The nearest files come first. At most 10 units.
- The build and test steps run in a sandbox that blocks all network access except loopback (`sandbox-exec` on macOS, a
  network namespace on Linux).

## 7. Environment

- Agent: Claude Code CLI in headless mode (`claude -p --output-format stream-json`). The stream gives the provider usage
  for each turn. The exact CLI version and its SHA-256 are pinned in `study.json`.
- Model: one model ID and one set of parameters, pinned in `study.json`.
- Threadnote: one release, 6.0.0-beta.3 or later, pinned by version and binary SHA-256 in `study.json`. It must have
  test-run capture, contract evidence and the pre-finish check; `prepare` stops when the release has no capture hook.
  The Threadnote home of the arm `threadnote` is made with `threadnote install --no-start --no-model-setup` (run from a
  copy of the pinned version folder in the home's own installation root), `threadnote models install` and
  `models select` (the bundled embedding model), `threadnote mcp-install claude --apply`,
  `threadnote install-hooks claude --apply`, `threadnote graph index --wait-vectors` and
  `threadnote semantic setup --yes`. The home of `threadnote-structural` has the same steps without the two `models`
  steps, and with `--no-vectors` in place of `--wait-vectors`. The index cost (section 6.3) is the full build, structure
  plus embedding. The time until the structure is ready for queries is recorded as a second number.
- Reference machine: recorded in `study.json` (CPU, memory, OS, disk). Evaluators on other machines report their
  machine. They compare ratios between arms, not absolute times.

## 8. Analysis

- Results are paired by task. For each metric, the effect is the ratio of the treatment arm to the control arm.
- There are three comparisons: `threadnote` to `bare` (H1 to H4), `threadnote-structural` to `bare`, and `threadnote` to
  `threadnote-structural` (the effect of vectors). The last two are estimates with no pass rule.
- Confidence intervals: 95% bootstrap with 10,000 resamples, clustered by task.
- H1 passes when the lower bound of the completion-rate difference for cross-file tasks is above 0.
- H2 and H3 pass when the upper bound of the interval for cross-file tasks is below 1.0.
- H4 passes when the lower bound of the completion-rate difference for all tasks is above −10 percentage points.
- The fail-to-pass fraction is reported as the mean difference between the arms, with the same bootstrap. It has no pass
  rule.
- Results are reported for cross-file tasks, local tasks and all tasks, for each repository, and for each task.
- The report shows every run, including failures and runs again. It gives no result for H1 to H4 until every scheduled
  run is recorded.

## 9. Threats to validity

- **Task leakage:** the model can know a fixed public defect from training data. All arms have the same risk. The report
  gives the date of each merge commit and the training cutoff of the model.
- **Agent choice:** the result applies to the tested agent and model. Other agents can use the tools differently.
- **Prompt caching:** caching can hide the fixed cost of tool definitions. The report gives raw and cache-adjusted
  values.
- **Small sample:** 48 tasks are a small sample, and most cross-file tasks come from one repository. The study is a
  measurement of these tasks, not a general claim. A failed H1 does not show that there is no effect (section 4.4).
- **Repository type:** the tasks come from three TypeScript repositories with Vitest. The result does not apply to other
  languages, or to very large repositories such as `microsoft/vscode`, where navigation costs more.
- **Issue review:** rule 7 of section 4.2 is a judgment. It is made before any run, with a recorded reason. It prefers
  issues that describe behavior clearly, which are easier than the average issue.
- **Unused features:** an agent can ignore contract evidence or the pre-finish check. The study then measures Threadnote
  as it is used, and section 6.2 shows the use.
- **Author bias:** the Threadnote authors wrote this protocol. The study controls this with a pre-registered protocol,
  deterministic sampling, a verifier that does not use a model, and public raw records.

## 10. Reproduction

An external evaluator follows [README.md](README.md). The evaluator needs only the items in this directory, the pinned
releases and a provider API key. The study publishes these records for each run: the task input, the agent stream with
usage, the final diff, the verifier log and the timing. The records contain no credentials and no machine-local secrets.

## 11. Memory is a separate study

Memory cannot help in this study, because each run starts with an empty home and there is one session for each task. A
second study tests it, with its own protocol, hypotheses and freeze:

- Each item is a pair of merged pull requests of one repository that change the same files. The first session solves the
  first issue. The follow-up session solves the second issue in the same code.
- The two arms start the follow-up from the same checkout. One arm keeps the memory that the first session stored. The
  other arm has the same Threadnote with that memory removed.
- The result is the verified completion rate and the tokens of the follow-up session only. The report shows whether a
  stored outcome was `verified` by a captured test run, and whether the follow-up session read it.

The tools in this directory do not run that study.
