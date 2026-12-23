# Local decision study v1

This study measures the two local decisions of the installed Gemma model on the product path:

- the relevance decision of weak recall in the MCP `recall_context` tool;
- the comparison of a new session candidate with a stored memory in `review_session_context`.

The gates and the threshold selection rules were fixed before the first real run. The runner is
`scripts/evaluate-local-decisions.ts` (`bun run eval:local-decisions`), and its code is
`apps/threadnote/src/evaluation/local-decision-study.ts`.

## Result

Both gates **fail**. `decision.json` holds each gate part with its numbers.

| Gate                   | Result | Failed part                                                                                    |
| ---------------------- | ------ | ---------------------------------------------------------------------------------------------- |
| Recall (holdout)       | fail   | Non-inferiority: lifecycle Recall@1 drops by 0.083 (1 of 12 queries); per-category margin 0.05 |
| Comparison (test half) | fail   | Duplicate recall 0.43 (21 of 49); the gate needs 0.8                                           |

All other gate parts pass:

- Recall, holdout set, decisions off versus on:
  - Answerable MRR: 0.935 against 0.988. Paired bootstrap difference: mean 0.054, 95 % interval 0.006 to 0.113.
  - No-answer F1: 0.481 against 0.531.
  - Forbidden and stale hit rates: 0 in both arms.
  - 96 of 96 weak recalls completed their decisions.
  - Added time of a weak recall: p50 1.89 s, p95 1.97 s, max 1.99 s.
- Comparison, test half, rule path versus model path:
  - Pairs with another expected value that received `duplicate`: 24 on the rule path, 0 on the model path.
  - Contradiction recall: 0.27 against 0.92. Paired bootstrap difference: mean 0.65, 95 % interval 0.50 to 0.77.
  - Accuracy: 0.447 against 0.660.

The recall regression is one query, `winter-ferry-timetable-lifecycle`: the correct document moved from rank 1 to
rank 2, below the supporting document of the same scenario. On the 84 answerable holdout queries, 5 queries improved
(all semantic, from no hit to rank 1), 1 got worse, and 78 did not change. The lifecycle category has 12 queries, so
one changed query is enough to pass the margin of 0.05.

The model missed 28 of 49 duplicates in the test half: 27 became `replacement` and 1 became `contradiction`. The model
gave 0 false `duplicate` verdicts, and the rules gave 24.

42 of 49 `possible_duplicate` pairs became `new`. For 40 of these 42 the product made no model call: the token
similarity of the two texts was below 0.3 (the highest was 0.29), and `planComparison` in
`packages/memory/src/candidate_comparison.ts` asks the model for another target only from 0.3 to below 0.82. The other
2 had a model answer that did not reach the threshold (`same` at 0.50, `updated` at 0.57). So the duplicate threshold
has almost no effect on this value.

### Open decision

The plan says that a failed gate changes no default. The acceptance item `decision-and-thresholds` says that the
thresholds in source equal the selected thresholds in `decision.json`. With both gates failed, these two statements
conflict. The source on this branch holds the selected values, 0.3 and 0.7. They must not reach `main` before the user
decides what to do about the failed gates.

## Selected thresholds

The development data selected both values. The source on this branch uses them (see "Open decision").

- Relevance threshold **0.3** (it was 0.5). Rule: the highest answerable MRR among the thresholds whose no-answer F1
  is at least the value of the off arm and whose forbidden and stale rates are not higher. Grid on the 250
  development queries:

  | Threshold | MRR   | No-answer F1 |
  | --------- | ----- | ------------ |
  | 0.3       | 0.720 | 0.595        |
  | 0.4       | 0.719 | 0.595        |
  | 0.5       | 0.717 | 0.588        |
  | 0.6       | 0.706 | 0.588        |
  | 0.7       | 0.696 | 0.581        |
  | 0.8       | 0.650 | 0.581        |

  Off arm: MRR 0.694, no-answer F1 0.532. Each threshold had forbidden and stale rates of 0.

- The cap of 8 offered candidates is confirmed on the development set: 147 of 147 weak recalls completed their
  decisions, and the added p95 time was 2.75 s. The timed pass ran at the threshold 0.5. The selected
  value 0.3 was timed only on the holdout set.
- Duplicate threshold **0.7** (it was 0.9). Rule: among the thresholds where no pair with another expected value
  receives `duplicate`, the highest accuracy on the development half. 0.5 and 0.6 had 1 false duplicate each. 0.7
  had accuracy 0.706, and accuracy decreases above 0.7. Duplicate recall on the development half was 0.63 at 0.7,
  so the duplicate-recall part of the gate was at risk before the test run.

## Times and counts

| Value                                                                         | Value measured                                                                                                                      |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Model load (recall warm-up, from the first decision call to the first answer) | 5.1 s on the development set, 4.7 s on the holdout set                                                                              |
| Model load (comparison warm-up)                                               | 3.0 s on the development half, 3.0 s on the test half                                                                               |
| Recall time on a loaded model, all holdout queries, on arm                    | p50 1.93 s, p95 2.04 s; off arm p50 78 ms, p95 87 ms                                                                                |
| Comparison time on a loaded model, test half, pairs that asked the model      | p50 174 ms, p95 439 ms, max 444 ms                                                                                                  |
| `loading` results                                                             | 0 in every run                                                                                                                      |
| `timeout` results                                                             | 0 in every run that this record uses                                                                                                |
| Lexical-only recalls                                                          | 0 in every run that this record uses                                                                                                |
| Load average at start (1, 5, 15 min)                                          | holdout off 2.7/4.4/9.1, holdout on 3.2/4.3/8.9, test half 1.6/3.1/7.5, development off 6.9/17.5/16.5, development on 4.7/15.3/15.7 |
| Doctor                                                                        | 0 failures, 2 warnings (telemetry consent, Codex MCP receipt), with the `native:bootstrap` reader of commit `3ad0211ef`             |

Machine: Apple M1 Max, 10 cores, 64 GiB, macOS (darwin 27.3.0). Commit of every run: `3ad0211ef`. The run files
mark the checkout as dirty, because the untracked run output folder was present.
Models: `gemma-4-e4b-it-q4` (sha256 `a555b900…97f2`) and `bge-small-en-v1.5-q8` (sha256 `f046db1d…4804`).
These are the catalog hashes, which are also the file names. The runner did not hash the files again.

Fixture hashes (`decision.json`): development (recall-v2 identity) `3967acf3…9348`, holdout `8b9b383a…26db`,
pairs `655a4427…9f08`.

## Comparison by stratum (test half)

| Stratum                  | Path  | Accuracy | False `duplicate` |
| ------------------------ | ----- | -------- | ----------------- |
| short (182 pairs)        | rule  | 0.434    | 8                 |
| short                    | model | 0.648    | 0                 |
| memory-shaped (62 pairs) | rule  | 0.484    | 16                |
| memory-shaped            | model | 0.694    | **0**             |

`memory-comparison-results.json` holds the confusion matrix of each path for each stratum and half. Most model
errors are `duplicate` pairs that the model labels `replacement`, and `possible_duplicate` pairs that stay `new`.
`possible_duplicate` recall on the test half is 0.14.

## Method

- Recall arms: the MCP `recall_context` tool, registered and called in process, with `THREADNOTE_LOCAL_DECISIONS=off`
  and with the default. Each arm uses one process and one temporary home. The result limit is 10, with
  `THREADNOTE_MODEL_SETUP=off`. The installed model files are linked by reference. The runner waits for semantic
  retrieval before it measures, and it warms up the model first.
- Development set: the 250 queries of the frozen recall-v2 fixture. Holdout set:
  `fixtures/recall-decision-holdout-v1` has 12 new synthetic scenarios and 120 queries: 36 semantic, 36 no-answer,
  and no shared document or query text with recall-v2. It was committed before its only run.
- Pairs: `fixtures/memory-comparison-pairs-v1` has 499 synthetic pairs, split into a development half and a test
  half by pair group. Each kept pair passed two independent blind label passes that agreed with the expected value.
  Short stratum: 374 of 375 authored pairs kept. Memory-shaped stratum (300 to 1500 characters): 125 of 125 kept.
  Each half ran through `buildCandidateReview` with the product adapter (model path) and without it (rule path).
- Threshold sweeps change no product code. A study wrapper shifts the model probability, so that the product
  constant is crossed at the swept value. Sweep passes reuse cached model answers. Each timed pass calls the model.
  The holdout on arm and the test half ran once at the selected values, through the same shift.
- Paired bootstrap: 10 000 resamples, seed 20261223, percentile 95 % interval.

## Limits

- **Weak-recall definition changed after the first development run.** First definition: a recall whose final
  confidence is not high. That definition counted 33 recalls with no result and no candidate, and the decisions
  change the final confidence, so the weak set differed between the arms. New definition, from commit `3ad0211ef`,
  before any holdout run: a recall that reached the product decision seam (one or more `RecallDecision.selectCandidates`
  spans). A call with outcome `skipped` still counts as not complete. Completion rate by each definition:
  development 82 of 115 (0.71) old against 147 of 147 (1.0) new; holdout 64 of 64 (1.0) old against 96 of 96 (1.0)
  new. The gate uses the new definition. The 33 recalls (authority and adversarial queries of recall-v2) return no
  result in both arms. Their words ("canonical … guidance", "approved contract") select an authority eligibility
  policy, and the study writes each fixture document as a personal memory with agent-generated authority, so no
  candidate is eligible.
- The development set also guided the design of the decisions and of this study. Only the holdout set and the test
  half are unseen evidence.
- The study writes fixture documents as personal durable memories. Authority, trust and resource kind of the
  fixture are lost, and the tool uses the real clock, not the `now` of the query. The compact recall result has no
  reason codes, so explanation coverage fails the same way in both arms.
- Each recall gets a fresh decision cooldown, so one slow call cannot turn off decisions for later queries. The
  product keeps the cooldown for 10 minutes. No first-call timeout occurred in the runs of this record.
- The holdout set has 120 queries and 12 queries for each non-semantic category. One query changes a category metric
  by 0.083, which is more than the 0.05 per-category margin of the non-inferiority policy.
- The short stratum is easier than product text: one or two everyday sentences. 374 of 375 short draft pairs passed
  both label passes, which shows that those pairs are easy. All pairs are synthetic, and the label passes are model
  agents, not people.
- One machine and one run for each arm. The development arms ran at a 5-minute load average of 15 to 17 (other
  sessions). The holdout and test-half runs started at a 1-minute load average below 4.
- Machine load changes the time result. The first development on arm started at a 1-minute load average of 21.6. Of
  its 266 decision calls, 6 ended at the deadline, and the added time of a weak recall was p95 2.97 s and maximum
  3.14 s. The same set at a load average of 4.7 had no timeout and a p95 of 2.75 s. The holdout time part passed on a
  quiet machine only.
- Runs that this record does not use: the first development arms on commit `093a4a182` used the first weak
  definition; their completion rate by that definition was 79 of 115 (0.69). The second development arms on
  `3ad0211ef` had a stale native vector reader and were lexical-only for all queries. An accidental start of the
  development on arm during the work on the runner was stopped after about 3 minutes and wrote no file. Both were replaced before any holdout or test-half run. The development half ran twice on unchanged
  comparison code, once from a dirty checkout and once from `3ad0211ef`, and the record uses the second run.
- The installed-binary smoke (`installed-smoke`) is not part of this record. The coordinator runs it after the merge.

## Files

- `decision.json`: gate parts, selected thresholds, selection candidates, the holdout queries that changed, and the
  completion rate by both weak-recall definitions.
- `recall-results.json`, `memory-comparison-results.json`: summaries of each arm and half.
- `runs/` is not in the repository, because it holds 3.7 MB of raw output for each query and pair. The commands in
  [the evaluation README](../../README.md#local-decision-study-v1) make it again, with the development runs added:

  ```sh
  THREADNOTE_LOCAL_DECISIONS=off bun run eval:local-decisions recall --arm off --set development
  bun run eval:local-decisions recall --arm on --set development --relevance-thresholds grid
  bun run eval:local-decisions compare --half development --duplicate-thresholds grid
  ```

  A new run measures again: times and values can differ from this record. The timed development passes use the
  product thresholds, which were 0.5 and 0.9 at commit `3ad0211ef`.
