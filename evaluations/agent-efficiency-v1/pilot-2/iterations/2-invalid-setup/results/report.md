# Agent Efficiency v1: report

Seed `pilot`, 10000 bootstrap resamples clustered by task. Ratios are treatment / control.

- H1 (cross-file completion rate difference, lower bound > 0): false
- H2 (cross-file tokens per completion, upper bound < 1): false
- H3 (cross-file wall time per completion, upper bound < 1): false
- H4 (completion rate difference, lower bound > -0.10): true

Model training cutoff: not recorded. Merge dates of the tasks are in report.json.

H1 is the primary hypothesis. H2 to H4 are secondary.
H1 to H4 use `threadnote-vs-bare`. The other comparisons are estimates with no pass rule.

| Subset | Tasks | Comparison | Tokens ratio | Wall ratio | Cost ratio | Rate difference | Rate control | Rate treatment |
| --- | ---: | --- | --- | --- | --- | --- | ---: | ---: |
| cross-file | 1 | threadnote-vs-bare | NaN [NaN, NaN] | NaN [NaN, NaN] | NaN [NaN, NaN] | 0.000 [0.000, 0.000] | 0.000 | 0.000 |
| cross-file | 1 | structural-vs-bare | NaN [NaN, NaN] | NaN [NaN, NaN] | NaN [NaN, NaN] | 0.000 [0.000, 0.000] | 0.000 | 0.000 |
| cross-file | 1 | vectors | NaN [NaN, NaN] | NaN [NaN, NaN] | NaN [NaN, NaN] | 0.000 [0.000, 0.000] | 0.000 | 0.000 |
| all | 1 | threadnote-vs-bare | NaN [NaN, NaN] | NaN [NaN, NaN] | NaN [NaN, NaN] | 0.000 [0.000, 0.000] | 0.000 | 0.000 |
| all | 1 | structural-vs-bare | NaN [NaN, NaN] | NaN [NaN, NaN] | NaN [NaN, NaN] | 0.000 [0.000, 0.000] | 0.000 | 0.000 |
| all | 1 | vectors | NaN [NaN, NaN] | NaN [NaN, NaN] | NaN [NaN, NaN] | 0.000 [0.000, 0.000] | 0.000 | 0.000 |
| repository:vite | 1 | threadnote-vs-bare | NaN [NaN, NaN] | NaN [NaN, NaN] | NaN [NaN, NaN] | 0.000 [0.000, 0.000] | 0.000 | 0.000 |
| repository:vite | 1 | structural-vs-bare | NaN [NaN, NaN] | NaN [NaN, NaN] | NaN [NaN, NaN] | 0.000 [0.000, 0.000] | 0.000 | 0.000 |
| repository:vite | 1 | vectors | NaN [NaN, NaN] | NaN [NaN, NaN] | NaN [NaN, NaN] | 0.000 [0.000, 0.000] | 0.000 | 0.000 |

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
| cross-file | bare | 472598 | 0 | 128367 | 0 |
| cross-file | threadnote-structural | 1075338 | 25844 | 168032 | 3092 |
| cross-file | threadnote | 786683 | 21229 | 156721 | 2861 |
| all | bare | 472598 | 0 | 128367 | 0 |
| all | threadnote-structural | 1075338 | 25844 | 168032 | 3092 |
| all | threadnote | 786683 | 21229 | 156721 | 2861 |
| repository:vite | bare | 472598 | 0 | 128367 | 0 |
| repository:vite | threadnote-structural | 1075338 | 25844 | 168032 | 3092 |
| repository:vite | threadnote | 786683 | 21229 | 156721 | 2861 |

## Runs

| Run | Counted | Termination | Verified | Tokens | Price-weighted | Fixed overhead | Wall s | Turns | Tool calls |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| runs/vite-23586/bare/rep-1/attempt-1 | true | completed | false (build failed) | 472598 | 128367 | 0 | 80.9 | 15 | 15 |
| runs/vite-23586/threadnote-structural/rep-1/attempt-1 | true | completed | false (build failed) | 1075338 | 168032 | 25844 | 156.5 | 28 | 29 |
| runs/vite-23586/threadnote/rep-1/attempt-1 | true | completed | false (build failed) | 786683 | 156721 | 21229 | 122.4 | 23 | 24 |
