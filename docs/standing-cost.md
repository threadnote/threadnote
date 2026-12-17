# Standing cost

Standing cost is what an agent host pays in every session before the agent asks Threadnote for anything: tool schemas
loaded up front, the installed instruction block, the MCP server instructions, skill descriptions, and
SessionStart-class hook output. Threadnote keeps each piece within a fixed budget so that a default install stays cheap.

## Budgets

The budgets are constants in `apps/threadnote/src/agent_integration/standing_cost.ts`.

| Piece                   | Hosts            | Budget                            |
| ----------------------- | ---------------- | --------------------------------- |
| `upfront-tools`         | claude           | 0 tools, 0 bytes                  |
| `toolset-schema`        | codex, cursor    | 12,288 bytes (trim target 11,264) |
| `instruction-block`     | all, per profile | 750 characters                    |
| `server-instructions`   | all, per profile | 600 characters                    |
| `skill-descriptions`    | all, per profile | 1,536 characters in total         |
| `skill-description-max` | all, per profile | 300 characters for each skill     |
| `session-start`         | claude, cursor   | 1,024 bytes worst case            |
| `resume-context`        | codex            | 2,400 bytes (800 tokens)          |

- The toolset schema is the compact JSON of `name`, `description` and `inputSchema` for every tool in the default
  `coding` toolset, as `tools/list` advertises it. The check registers the toolset into an in-memory registry; it
  does not start a server.
- `toolset-schema[activation-pending]` measures the same toolset while an activation challenge is pending, which adds
  `complete_activation_retrieval_proof`. It must stay within 12,288 bytes.
- A `+dev-skills` profile adds the workflow skills that `--dev-skills` installs (read from `config/dev-skills.json`) to
  the skill-description pieces. `--dev-skills` also selects the `core` toolset, which is much larger than `coding`.
  The `core` toolset is outside this budget: the check measures only the default `coding` toolset.
- The instruction block names the exact first calls with their arguments because Claude Code defers tool schemas, so an
  agent cannot read the argument names before its first call. This is why the block budget is 750 characters.
- Claude Code loads a tool schema up front only when the tool has the `anthropic/alwaysLoad` meta. No Threadnote tool
  has it, so every tool stays behind ToolSearch.
- The SessionStart worst case is the update banner with oversized versions, followed by the unread-context queue with
  an oversized project name, the longest titles, and addresses of every length. The queue renders at most three
  pointers, each with a title of at most 80 bytes, and adds a pointer only while it fits.
- The Codex resume preload runs on `UserPromptSubmit`, once for each evidence generation. Its existing cap is 800
  estimated tokens at 3 bytes per token. It is measured as its own piece.

## Run the check

```bash
bun run check:standing-cost
```

The check prints one line for each host and piece, with the measured size and the budget. It exits non-zero and names
each piece that is over budget. `bun run check:repo` runs it too.
