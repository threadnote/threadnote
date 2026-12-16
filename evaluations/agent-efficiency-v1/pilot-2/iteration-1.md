# Pilot 2, iteration 1

Quick try on task `vite#23586` with Threadnote 6.0.0-beta.3 (CI build of `4c106758f`), `claude-sonnet-5-5` and Claude Code
2.1.327. One run per arm, so the differences between the arms are not an effect. The aim is to find product gaps.

## Results

| Arm                   | Hidden tests | Turns |  Tokens | Wall s | Useful Threadnote calls          |
| --------------------- | ------------ | ----: | ------: | -----: | -------------------------------- |
| bare                  | pass         |    28 |  995.8k |    107 | none                             |
| threadnote            | pass         |    27 | 1005.9k |    129 | 0 (one failed `context_brief`)   |
| threadnote-structural | fail         |     8 |  206.0k |     48 | 1 `context_brief`, after 1 error |

The failed run fixed the JavaScript path only. It said that CSS and HTML are not changed, and it added no test. The other two
runs also changed `css.ts` and `html.ts`, which use the same exported pattern, `assetUrlRE`.

Fixed cost: 846 prompt tokens per turn in both Threadnote arms (1,280 in the last pilot on beta.2).

## Product gaps

1. **The first `context_brief` call has no input.** In both Threadnote runs, the agent called it with `{}` and got an error.
   Claude Code defers the schema, and the managed instruction does not name the arguments. One agent never called
   Threadnote again.
2. **Agents do not find contract evidence and the pre-finish check.** No run called them. Only the `threadnote-code-graph`
   skill names them, and no run loaded it.
3. **Contract evidence misses uses of a shared value.** `graph contract --symbol assetUrlRE` gives 0 call sites. `asset.ts`,
   `css.ts` and `html.ts` use the pattern. The output only says `mayHaveUnresolvedCalls: true (value-reference)`.
4. **The pre-finish check does not help on the failed fix.** With the index from before the change, it lists 36 changed
   symbols (4 after an index run) and shows only call sites inside the changed file. It names 0 covering tests.
5. **Test-run capture recorded nothing.** The agents started Vitest about 20 times, almost always with a pipe to `tail` or
   `grep`. Capture does not accept a pipe.
6. **The brief ranks example projects above the source.** For `renderBuiltUrl`, the first two cards are configuration files
   in `playground/`. `plugins/asset.ts` is not in the brief.

## Not a gap

The MCP server downloads a text model of 4.6 GB in the background at its first start. The user decided on 2026-12-16 to
keep this. The study turns it off (`THREADNOTE_MODEL_SETUP=off`), so that no download runs during a measurement.

## Harness

- The structural arm had the embedding model that `install` adds. `prepare` now removes it.
- The workspace must be on a volume that honors file ownership; `semantic setup` refuses an external disk without it.
