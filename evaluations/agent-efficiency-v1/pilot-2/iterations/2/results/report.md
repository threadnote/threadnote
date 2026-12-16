# Agent Efficiency v1: report

Seed `pilot`, 10000 bootstrap resamples clustered by task. Ratios are treatment / control.

- H1 (cross-file completion rate difference, lower bound > 0): false
- H2 (cross-file tokens per completion, upper bound < 1): true
- H3 (cross-file wall time per completion, upper bound < 1): true
- H4 (completion rate difference, lower bound > -0.10): true

Model training cutoff: not recorded. Merge dates of the tasks are in report.json.

H1 is the primary hypothesis. H2 to H4 are secondary.
H1 to H4 use `threadnote-vs-bare`. The other comparisons are estimates with no pass rule.

| Subset | Tasks | Comparison | Tokens ratio | Wall ratio | Cost ratio | Rate difference | Rate control | Rate treatment |
| --- | ---: | --- | --- | --- | --- | --- | ---: | ---: |
| cross-file | 1 | threadnote-vs-bare | 0.935 [0.935, 0.935] | 0.996 [0.996, 0.996] | 0.891 [0.891, 0.891] | 0.000 [0.000, 0.000] | 1.000 | 1.000 |
| cross-file | 1 | structural-vs-bare | 1.104 [1.104, 1.104] | 1.270 [1.270, 1.270] | 1.024 [1.024, 1.024] | 0.000 [0.000, 0.000] | 1.000 | 1.000 |
| cross-file | 1 | vectors | 0.847 [0.847, 0.847] | 0.784 [0.784, 0.784] | 0.870 [0.870, 0.870] | 0.000 [0.000, 0.000] | 1.000 | 1.000 |
| all | 1 | threadnote-vs-bare | 0.935 [0.935, 0.935] | 0.996 [0.996, 0.996] | 0.891 [0.891, 0.891] | 0.000 [0.000, 0.000] | 1.000 | 1.000 |
| all | 1 | structural-vs-bare | 1.104 [1.104, 1.104] | 1.270 [1.270, 1.270] | 1.024 [1.024, 1.024] | 0.000 [0.000, 0.000] | 1.000 | 1.000 |
| all | 1 | vectors | 0.847 [0.847, 0.847] | 0.784 [0.784, 0.784] | 0.870 [0.870, 0.870] | 0.000 [0.000, 0.000] | 1.000 | 1.000 |
| repository:vite | 1 | threadnote-vs-bare | 0.935 [0.935, 0.935] | 0.996 [0.996, 0.996] | 0.891 [0.891, 0.891] | 0.000 [0.000, 0.000] | 1.000 | 1.000 |
| repository:vite | 1 | structural-vs-bare | 1.104 [1.104, 1.104] | 1.270 [1.270, 1.270] | 1.024 [1.024, 1.024] | 0.000 [0.000, 0.000] | 1.000 | 1.000 |
| repository:vite | 1 | vectors | 0.847 [0.847, 0.847] | 0.784 [0.784, 0.784] | 0.870 [0.870, 0.870] | 0.000 [0.000, 0.000] | 1.000 | 1.000 |

## Use of evidence features

Counted runs of each Threadnote arm that used the feature at least once.

| Arm | Runs | Contract evidence | Pre-finish check | Captured a test run | Capture active | Server connected at start |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| threadnote-structural | 1 | 0 | 0 | 1 | 1 | 1 |
| threadnote | 1 | 0 | 0 | 1 | 1 | 1 |

## Token breakdown

Price-weighted tokens count each token at its relative list price, in input-token units (cache write 2, cache read 0.05, output 5). The fixed overhead is a Threadnote arm's extra prompt tokens per turn (results/fixed-cost, medians) times its turns: written to the cache once, then read on each later turn.

| Subset | Arm | Mean tokens | Mean fixed overhead | Mean price-weighted | Mean price-weighted overhead |
| --- | --- | ---: | ---: | ---: | ---: |
| cross-file | bare | 1151672 | 0 | 194379 | 0 |
| cross-file | threadnote-structural | 1270901 | 28613 | 199055 | 3231 |
| cross-file | threadnote | 1076974 | 25844 | 173227 | 3092 |
| all | bare | 1151672 | 0 | 194379 | 0 |
| all | threadnote-structural | 1270901 | 28613 | 199055 | 3231 |
| all | threadnote | 1076974 | 25844 | 173227 | 3092 |
| repository:vite | bare | 1151672 | 0 | 194379 | 0 |
| repository:vite | threadnote-structural | 1270901 | 28613 | 199055 | 3231 |
| repository:vite | threadnote | 1076974 | 25844 | 173227 | 3092 |

## Runs

| Run | Counted | Termination | Verified | Tokens | Price-weighted | Fixed overhead | Wall s | Turns | Tool calls |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| runs/vite-23586/bare/rep-1/attempt-1 | true | completed | true (all tests pass) | 1151672 | 194379 | 0 | 124.9 | 30 | 42 |
| runs/vite-23586/threadnote-structural/rep-1/attempt-1 | true | completed | true (all tests pass) | 1270901 | 199055 | 28613 | 158.7 | 31 | 32 |
| runs/vite-23586/threadnote/rep-1/attempt-1 | true | completed | true (all tests pass) | 1076974 | 173227 | 25844 | 124.4 | 28 | 30 |
