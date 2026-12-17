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
| cross-file | 2 | threadnote-vs-bare | Infinity [Infinity, Infinity] | Infinity [Infinity, Infinity] | Infinity [Infinity, Infinity] | -0.500 [-1.000, 0.000] | 0.500 | 0.000 |
| cross-file | 2 | structural-vs-bare | Infinity [Infinity, Infinity] | Infinity [Infinity, Infinity] | Infinity [Infinity, Infinity] | -0.500 [-1.000, 0.000] | 0.500 | 0.000 |
| cross-file | 2 | vectors | NaN [NaN, NaN] | NaN [NaN, NaN] | NaN [NaN, NaN] | 0.000 [0.000, 0.000] | 0.000 | 0.000 |
| all | 2 | threadnote-vs-bare | Infinity [Infinity, Infinity] | Infinity [Infinity, Infinity] | Infinity [Infinity, Infinity] | -0.500 [-1.000, 0.000] | 0.500 | 0.000 |
| all | 2 | structural-vs-bare | Infinity [Infinity, Infinity] | Infinity [Infinity, Infinity] | Infinity [Infinity, Infinity] | -0.500 [-1.000, 0.000] | 0.500 | 0.000 |
| all | 2 | vectors | NaN [NaN, NaN] | NaN [NaN, NaN] | NaN [NaN, NaN] | 0.000 [0.000, 0.000] | 0.000 | 0.000 |
| repository:storybook | 1 | threadnote-vs-bare | NaN [NaN, NaN] | NaN [NaN, NaN] | NaN [NaN, NaN] | 0.000 [0.000, 0.000] | 0.000 | 0.000 |
| repository:storybook | 1 | structural-vs-bare | NaN [NaN, NaN] | NaN [NaN, NaN] | NaN [NaN, NaN] | 0.000 [0.000, 0.000] | 0.000 | 0.000 |
| repository:storybook | 1 | vectors | NaN [NaN, NaN] | NaN [NaN, NaN] | NaN [NaN, NaN] | 0.000 [0.000, 0.000] | 0.000 | 0.000 |
| repository:vite | 1 | threadnote-vs-bare | Infinity [Infinity, Infinity] | Infinity [Infinity, Infinity] | Infinity [Infinity, Infinity] | -1.000 [-1.000, -1.000] | 1.000 | 0.000 |
| repository:vite | 1 | structural-vs-bare | Infinity [Infinity, Infinity] | Infinity [Infinity, Infinity] | Infinity [Infinity, Infinity] | -1.000 [-1.000, -1.000] | 1.000 | 0.000 |
| repository:vite | 1 | vectors | NaN [NaN, NaN] | NaN [NaN, NaN] | NaN [NaN, NaN] | 0.000 [0.000, 0.000] | 0.000 | 0.000 |

## Use of evidence features

Counted runs of each Threadnote arm that used the feature at least once.

| Arm | Runs | Contract evidence | Pre-finish check | Captured a test run | Capture active | Server connected at start |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| threadnote-structural | 2 | 0 | 0 | 2 | 2 | 2 |
| threadnote | 2 | 0 | 0 | 2 | 2 | 2 |

## Token breakdown

Price-weighted tokens count each token at its relative list price, in input-token units (cache write 2, cache read 0.05, output 5). The fixed overhead is a Threadnote arm's extra prompt tokens per turn (results/fixed-cost, medians) times its turns: written to the cache once, then read on each later turn.

| Subset | Arm | Mean tokens | Mean fixed overhead | Mean price-weighted | Mean price-weighted overhead |
| --- | --- | ---: | ---: | ---: | ---: |
| cross-file | bare | 637572 | 0 | 105613 | 0 |
| cross-file | threadnote-structural | 520932 | n/a | 94731 | n/a |
| cross-file | threadnote | 376858 | n/a | 86397 | n/a |
| all | bare | 637572 | 0 | 105613 | 0 |
| all | threadnote-structural | 520932 | n/a | 94731 | n/a |
| all | threadnote | 376858 | n/a | 86397 | n/a |
| repository:storybook | bare | 261960 | 0 | 54091 | 0 |
| repository:storybook | threadnote-structural | 442551 | n/a | 82442 | n/a |
| repository:storybook | threadnote | 211768 | n/a | 43869 | n/a |
| repository:vite | bare | 1013184 | 0 | 157135 | 0 |
| repository:vite | threadnote-structural | 599313 | 17537 | 107019 | 2677 |
| repository:vite | threadnote | 541948 | 14768 | 128924 | 2538 |

## Runs

| Run | Counted | Termination | Verified | Tokens | Price-weighted | Fixed overhead | Wall s | Turns | Tool calls |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| runs/storybook-36061/bare/rep-1/attempt-1 | true | completed | false (fail-to-pass tests fail) | 261960 | 54091 | 0 | 30.6 | 11 | 11 |
| runs/storybook-36061/threadnote-structural/rep-1/attempt-1 | true | completed | false (fail-to-pass tests fail) | 442551 | 82442 | n/a | 86.4 | 16 | 16 |
| runs/storybook-36061/threadnote/rep-1/attempt-1 | true | completed | false (fail-to-pass tests fail) | 211768 | 43869 | n/a | 47.3 | 8 | 8 |
| runs/vite-23586/bare/rep-1/attempt-1 | true | completed | true (all tests pass) | 1013184 | 157135 | 0 | 127.6 | 29 | 29 |
| runs/vite-23586/threadnote-structural/rep-1/attempt-1 | true | completed | false (fail-to-pass tests fail) | 599313 | 107019 | 17537 | 82.7 | 19 | 20 |
| runs/vite-23586/threadnote/rep-1/attempt-1 | true | completed | false (fail-to-pass tests fail) | 541948 | 128924 | 14768 | 89.1 | 16 | 17 |
