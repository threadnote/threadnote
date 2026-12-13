# Agent Efficiency v1: report

Seed `20992fa9e7547aaab21132da2fa57d9821ad0a88290d3fbf006190ac72fe512c`, 10000 bootstrap resamples clustered by task. Ratios are Threadnote / bare.

- H1 (cross-file completion rate difference, lower bound > 0): false
- H2 (cross-file tokens per completion, upper bound < 1): false
- H3 (cross-file wall time per completion, upper bound < 1): false
- H4 (completion rate difference, lower bound > -0.10): true

| Subset | Tasks | Tokens ratio | Wall ratio | Cost ratio | Rate difference | Rate bare | Rate Threadnote |
| --- | ---: | --- | --- | --- | --- | ---: | ---: |
| cross-file | 1 | NaN [NaN, NaN] | NaN [NaN, NaN] | n/a | 0.000 [0.000, 0.000] | 0.000 | 0.000 |
| all | 1 | NaN [NaN, NaN] | NaN [NaN, NaN] | n/a | 0.000 [0.000, 0.000] | 0.000 | 0.000 |
| repository:vscode | 1 | NaN [NaN, NaN] | NaN [NaN, NaN] | n/a | 0.000 [0.000, 0.000] | 0.000 | 0.000 |

## Token breakdown

Price-weighted tokens count each token at its relative list price, in input-token units (cache write 1.25, cache read 0.1, output 5). The fixed overhead is the Threadnote arm's extra prompt tokens per turn (results/fixed-cost, medians) times its turns: written to the cache once, then read on each later turn.

| Subset | Arm | Mean tokens | Mean fixed overhead | Mean price-weighted | Mean price-weighted overhead |
| --- | --- | ---: | ---: | ---: | ---: |
| cross-file | bare | 227190 | 0 | 41815 | 0 |
| cross-file | threadnote | 261585 | 10880 | 50600 | 2560 |
| all | bare | 227190 | 0 | 41815 | 0 |
| all | threadnote | 261585 | 10880 | 50600 | 2560 |
| repository:vscode | bare | 227190 | 0 | 41815 | 0 |
| repository:vscode | threadnote | 261585 | 10880 | 50600 | 2560 |

## Runs

| Run | Counted | Termination | Verified | Tokens | Price-weighted | Fixed overhead | Wall s | Turns | Tool calls |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| iterations/4/runs/vscode-348805/bare/rep-1/attempt-1 | true | completed | false (fail-to-pass tests fail) | 219027 | 49284 | 0 | 76.2 | 8 | 7 |
| iterations/4/runs/vscode-348805/bare/rep-2/attempt-1 | true | completed | false (fail-to-pass tests fail) | 224348 | 39186 | 0 | 93.8 | 8 | 7 |
| iterations/4/runs/vscode-348805/bare/rep-3/attempt-1 | true | completed | false (fail-to-pass tests fail) | 247453 | 40661 | 0 | 82.0 | 9 | 8 |
| iterations/4/runs/vscode-348805/bare/rep-4/attempt-1 | true | completed | false (fail-to-pass tests fail) | 217932 | 38130 | 0 | 32.0 | 8 | 7 |
| iterations/4/runs/vscode-348805/threadnote/rep-1/attempt-1 | true | completed | false (fail-to-pass tests fail) | 236779 | 57018 | 10240 | 80.8 | 8 | 9 |
| iterations/4/runs/vscode-348805/threadnote/rep-2/attempt-1 | true | completed | false (fail-to-pass tests fail) | 170402 | 31955 | 7680 | 81.5 | 6 | 8 |
| iterations/4/runs/vscode-348805/threadnote/rep-3/attempt-1 | true | completed | false (fail-to-pass tests fail) | 177911 | 35249 | 7680 | 75.9 | 6 | 8 |
| iterations/4/runs/vscode-348805/threadnote/rep-4/attempt-1 | true | completed | false (fail-to-pass tests fail) | 461246 | 78178 | 17920 | 109.9 | 14 | 14 |
