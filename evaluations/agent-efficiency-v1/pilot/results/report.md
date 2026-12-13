# Agent Efficiency v1: report

Seed `20992fa9e7547aaab21132da2fa57d9821ad0a88290d3fbf006190ac72fe512c`, 10000 bootstrap resamples clustered by task. Ratios are Threadnote / bare.

- H1 (cross-file tokens per completion, upper bound < 1): false
- H2 (cross-file wall time per completion, upper bound < 1): false
- H3 (completion rate difference, lower bound > -0.10): true

| Subset | Tasks | Tokens ratio | Wall ratio | Cost ratio | Rate difference | Rate bare | Rate Threadnote |
| --- | ---: | --- | --- | --- | --- | ---: | ---: |
| cross-file | 1 | NaN [NaN, NaN] | NaN [NaN, NaN] | n/a | 0.000 [0.000, 0.000] | 0.000 | 0.000 |
| all | 1 | NaN [NaN, NaN] | NaN [NaN, NaN] | n/a | 0.000 [0.000, 0.000] | 0.000 | 0.000 |
| repository:vscode | 1 | NaN [NaN, NaN] | NaN [NaN, NaN] | n/a | 0.000 [0.000, 0.000] | 0.000 | 0.000 |

## Runs

| Run | Counted | Termination | Verified | Tokens | Wall s | Turns | Tool calls |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: |
| runs/vscode-348805/bare/rep-1/attempt-1 | true | completed | false (fail-to-pass tests fail) | 219027 | 76.2 | 8 | 7 |
| runs/vscode-348805/bare/rep-2/attempt-1 | true | completed | false (fail-to-pass tests fail) | 224348 | 93.8 | 8 | 7 |
| runs/vscode-348805/bare/rep-3/attempt-1 | true | completed | false (fail-to-pass tests fail) | 247453 | 82.0 | 9 | 8 |
| runs/vscode-348805/bare/rep-4/attempt-1 | true | completed | false (fail-to-pass tests fail) | 217932 | 32.0 | 8 | 7 |
| runs/vscode-348805/threadnote/rep-1/attempt-1 | true | completed | false (fail-to-pass tests fail) | 236779 | 80.8 | 8 | 9 |
| runs/vscode-348805/threadnote/rep-2/attempt-1 | true | completed | false (fail-to-pass tests fail) | 170402 | 81.5 | 6 | 8 |
| runs/vscode-348805/threadnote/rep-3/attempt-1 | true | completed | false (fail-to-pass tests fail) | 177911 | 75.9 | 6 | 8 |
| runs/vscode-348805/threadnote/rep-4/attempt-1 | true | completed | false (fail-to-pass tests fail) | 461246 | 109.9 | 14 | 14 |
