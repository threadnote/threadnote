# Agent Efficiency v1: report

Seed `pilot`, 10000 bootstrap resamples clustered by task. Ratios are treatment / control.

- H1 (cross-file completion rate difference, lower bound > 0): false
- H2 (cross-file tokens per completion, upper bound < 1): false
- H3 (cross-file wall time per completion, upper bound < 1): false
- H4 (completion rate difference, lower bound > -0.10): false

Model training cutoff: not recorded. Merge dates of the tasks are in report.json.

H1 is the primary hypothesis. H2 to H4 are secondary.
H1 to H4 use `threadnote-vs-bare`. The other comparisons are estimates with no pass rule.

| Subset | Tasks | Comparison | Tokens ratio | Wall ratio | Cost ratio | Rate difference | Rate control | Rate treatment |
| --- | ---: | --- | --- | --- | --- | --- | ---: | ---: |
| cross-file | 1 | threadnote-vs-bare | Infinity [Infinity, Infinity] | Infinity [Infinity, Infinity] | Infinity [Infinity, Infinity] | -1.000 [-1.000, -1.000] | 1.000 | 0.000 |
| cross-file | 1 | structural-vs-bare | Infinity [Infinity, Infinity] | Infinity [Infinity, Infinity] | Infinity [Infinity, Infinity] | -1.000 [-1.000, -1.000] | 1.000 | 0.000 |
| cross-file | 1 | vectors | NaN [NaN, NaN] | NaN [NaN, NaN] | NaN [NaN, NaN] | 0.000 [0.000, 0.000] | 0.000 | 0.000 |
| all | 1 | threadnote-vs-bare | Infinity [Infinity, Infinity] | Infinity [Infinity, Infinity] | Infinity [Infinity, Infinity] | -1.000 [-1.000, -1.000] | 1.000 | 0.000 |
| all | 1 | structural-vs-bare | Infinity [Infinity, Infinity] | Infinity [Infinity, Infinity] | Infinity [Infinity, Infinity] | -1.000 [-1.000, -1.000] | 1.000 | 0.000 |
| all | 1 | vectors | NaN [NaN, NaN] | NaN [NaN, NaN] | NaN [NaN, NaN] | 0.000 [0.000, 0.000] | 0.000 | 0.000 |
| repository:vite | 1 | threadnote-vs-bare | Infinity [Infinity, Infinity] | Infinity [Infinity, Infinity] | Infinity [Infinity, Infinity] | -1.000 [-1.000, -1.000] | 1.000 | 0.000 |
| repository:vite | 1 | structural-vs-bare | Infinity [Infinity, Infinity] | Infinity [Infinity, Infinity] | Infinity [Infinity, Infinity] | -1.000 [-1.000, -1.000] | 1.000 | 0.000 |
| repository:vite | 1 | vectors | NaN [NaN, NaN] | NaN [NaN, NaN] | NaN [NaN, NaN] | 0.000 [0.000, 0.000] | 0.000 | 0.000 |

## Use of evidence features

Counted runs of each Threadnote arm that used the feature at least once.

| Arm | Runs | Contract evidence | Pre-finish check | Captured a test run | Capture active | Server connected at start |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| threadnote-structural | 1 | 0 | 0 | 0 | 1 | 1 |
| threadnote | 1 | 0 | 0 | 1 | 1 | 1 |

## Token breakdown

Price-weighted tokens count each token at its relative list price, in input-token units (cache write 2, cache read 0.05, output 5). The fixed overhead is a Threadnote arm's extra prompt tokens per turn (results/fixed-cost, medians) times its turns: written to the cache once, then read on each later turn.

| Subset | Arm | Mean tokens | Mean fixed overhead | Mean price-weighted | Mean price-weighted overhead |
| --- | --- | ---: | ---: | ---: | ---: |
| cross-file | bare | 1021114 | 0 | 163110 | 0 |
| cross-file | threadnote-structural | 336371 | 11076 | 70750 | 2354 |
| cross-file | threadnote | 721759 | 18460 | 144720 | 2723 |
| all | bare | 1021114 | 0 | 163110 | 0 |
| all | threadnote-structural | 336371 | 11076 | 70750 | 2354 |
| all | threadnote | 721759 | 18460 | 144720 | 2723 |
| repository:vite | bare | 1021114 | 0 | 163110 | 0 |
| repository:vite | threadnote-structural | 336371 | 11076 | 70750 | 2354 |
| repository:vite | threadnote | 721759 | 18460 | 144720 | 2723 |

## Runs

| Run | Counted | Termination | Verified | Tokens | Price-weighted | Fixed overhead | Wall s | Turns | Tool calls |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| runs/vite-23586/bare/rep-1/attempt-1 | true | completed | true (all tests pass) | 1021114 | 163110 | 0 | 121.7 | 29 | 28 |
| runs/vite-23586/threadnote-structural/rep-1/attempt-1 | true | completed | false (fail-to-pass tests fail) | 336371 | 70750 | 11076 | 51.5 | 12 | 13 |
| runs/vite-23586/threadnote/rep-1/attempt-1 | true | completed | false (fail-to-pass tests fail) | 721759 | 144720 | 18460 | 93.8 | 20 | 22 |
