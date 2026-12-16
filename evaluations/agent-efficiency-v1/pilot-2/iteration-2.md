# Pilot 2, iteration 2

Quick try on task `vite#23586` with a local release build of `main` at `e2a5f488f`, `claude-sonnet-5-5` and Claude Code
2.1.327. One run per arm, so the differences between the arms are not an effect. The aim is to find product gaps.

## Results

| Arm                   | Hidden tests | Turns |  Tokens | Wall s | Cost USD | Threadnote calls                 |
| --------------------- | ------------ | ----: | ------: | -----: | -------: | -------------------------------- |
| bare                  | pass         |    30 | 1151.7k |    125 |    0.389 | none                             |
| threadnote            | pass         |    28 | 1077.0k |    124 |    0.346 | 1 `context_brief`, after 1 error |
| threadnote-structural | pass         |    31 | 1270.9k |    159 |    0.398 | 1 `context_brief`                |

All three runs changed `asset.ts`, `css.ts` and `html.ts` and added a regression test.

Fixed cost: 923 prompt tokens per turn in both Threadnote arms (846 in iteration 1). The managed instruction is longer.

## Gaps of iteration 1

1. **First call: usable now.** One agent loaded the schema first and its call worked. The other agent still called with
   `{}`, but the error gave the correct call and the next call worked. In iteration 1, one agent gave up.
2. **Contract evidence and the pre-finish check: still not used.** The instruction gives both exact calls, but no agent
   called them. This is the main open gap.
3. **Uses of a shared value: fixed.** `graph contract --symbol packages/vite/src/node/plugins/asset.ts#assetUrlRE` lists
   the uses in `css.ts` and `html.ts`.
4. **Pre-finish check on the failed fix of iteration 1: fixed.** `context prefinish` names `css.ts:754` and `html.ts:1077`
   first and gives the reason. These are the two places that the failed run did not change.
5. **Test-run capture: works.** It recorded 4 and 5 test runs. The exit status is `unknown`, because the agents use pipes.
6. **Brief ranking: fixed.** The first two cards are `build.ts` and `plugins/asset.ts`. No card is from `playground/`.

Items 3 and 4 were checked by hand in the run slot, without an agent.

## New gaps

1. **The check does not reach the agent.** It gives the correct answer, but only if the agent asks.
2. **The brief says that source excerpts are included, but the two best cards have none.** The output omits 2 excerpts and
   shows a single line for the fourth card. Both agents searched the same files again after the brief.

## Harness

The first attempt is in `iterations/2-invalid-setup` and does not count. The task was prepared with `--skip-setup`, so the
checkout had no dependencies: the agents could not run tests and the verification build failed. It used 2.4M tokens.
`run.ts` now refuses such a checkout.
