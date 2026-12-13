# Run analysis: vscode#348805

| Arm | Verified | Termination | Tokens | Wall s | Turns | Tool calls | First reference file | Errors | Repeats | Whole-file reads | Search after Threadnote |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| bare | false (fail-to-pass tests fail) | completed | 219.0k | 76 | 8 | 7 | never | 0 | 0 | 0 | 0 |
| threadnote | false (fail-to-pass tests fail) | completed | 236.8k | 81 | 8 | 9 | turn 3, 14 s, Read | 0 | 0 | 0 | 2 |

## bare: tool totals

| Tool | Calls | Result tokens (est.) | Carried tokens (est.) | Latency s | Errors |
| --- | ---: | ---: | ---: | ---: | ---: |
| Bash | 7 | 3.6k | 15.6k | 57.3 | 0 |

## bare: calls

| Turn | Tool | Input | Latency s | Result tokens | Carried | Flags |
| ---: | --- | --- | ---: | ---: | ---: | --- |
| 1 | Bash | `{"command":"cd src/vs/platform/agentHost && grep -rn \"_startSessionPrompt\\\|_startSessionMessage\\\|Evicting idle\\\|_...` | 0.1 | 11 | 77 |  |
| 2 | Bash | `{"command":"grep -rnE \"_startSessionPrompt\|_startSessionMessage\|Evicting idle\|restoreSession\" --include='*.ts' . \| ...` | 0.1 | 1.1k | 6.3k |  |
| 3 | Bash | `{"command":"grep -nE \"_startSessionPrompt\|_startSessionMessage\" node/agentService.ts; sed -n 2385,2440p node/agentS...` | 0.0 | 918 | 4.6k |  |
| 4 | Bash | `{"command":"sed -n 2850,2900p node/agentService.ts; grep -n \"async restoreSession\" node/agentService.ts"}` | 0.0 | 644 | 2.6k |  |
| 5 | Bash | `{"command":"grep -n \"_restoreSessionChat\" node/agentService.ts \| head -4; grep -n \"private async _restoreSessionCh...` | 0.0 | 486 | 1.5k |  |
| 6 | Bash | `{"command":"python3 - <<'E'\np='node/agentService.ts'\ns=open(p).read()\ns=s.replace(\"\"\"\t\tawait this._startSessi...` | 4.6 | 85 | 170 |  |
| 7 | Bash | `{"command":"cd <slot>/repo && (pnpm run transpile-client >/dev/null 2>&1; pnpm run test-node --run src/vs/platform/ag...` | 52.5 | 406 | 406 |  |

## threadnote: tool totals

| Tool | Calls | Result tokens (est.) | Carried tokens (est.) | Latency s | Errors |
| --- | ---: | ---: | ---: | ---: | ---: |
| Bash | 6 | 2.7k | 10.5k | 58.1 | 0 |
| mcp__threadnote__context_brief | 1 | 479 | 3.4k | 4.4 | 0 |
| Read | 1 | 553 | 2.8k | 0.0 | 0 |
| Edit | 1 | 25 | 75 | 0.0 | 0 |

## threadnote: calls

| Turn | Tool | Input | Latency s | Result tokens | Carried | Flags |
| ---: | --- | --- | ---: | ---: | ---: | --- |
| 1 | mcp__threadnote__context_brief | `{"task":"Agent host startPrompt for evicted session fails Unknown chat owner; restore session before starting turn","...` | 4.4 | 479 | 3.4k | used |
| 1 | Bash | `{"command":"grep -rn \"_startSessionPrompt\\\|_startSessionMessage\\\|Evicting idle\\\|restoreSession\" src/vs/platform/...` | 3.8 | 11 | 77 | search-after-tn |
| 2 | Bash | `{"command":"cd src/vs/platform/agentHost/node; grep -n \"_restoreChatOwnerSession\\\|startPrompt\\\|_startSessionPrompt...` | 0.0 | 1.1k | 6.3k | search-after-tn |
| 3 | Read | `{"file_path":"<slot>/repo/src/vs/platform/agentHost/node/agentService.ts","offset":2855,"limit":40}` | 0.0 | 553 | 2.8k |  |
| 4 | Bash | `{"command":"cd <slot>/repo/src/vs/platform/agentHost/node; sed -n 2392,2402p agentService.ts; sed -n 2545,2555p agent...` | 0.0 | 315 | 1.3k |  |
| 5 | Edit | `{"replace_all":false,"file_path":"<slot>/repo/src/vs/platform/agentHost/node/agentService.ts","old_string":"\t\tconst...` | 0.0 | 25 | 75 |  |
| 5 | Bash | `{"command":"cd <slot>/repo/src/vs/platform/agentHost; sed -n 14342,14375p node/agentService.ts; ls test/node \| grep -...` | 0.0 | 487 | 1.5k |  |
| 6 | Bash | `{"command":"cd <slot>/repo/src/vs/platform/agentHost/test; grep -rn \"startPrompt\" . \| head; grep -n \"Evict\\\|evict...` | 0.1 | 601 | 1.2k |  |
| 7 | Bash | `{"command":"cd <slot>/repo; (pnpm run transpile-client >/dev/null 2>&1; pnpm run test-node --run src/vs/platform/agen...` | 54.2 | 220 | 220 |  |
