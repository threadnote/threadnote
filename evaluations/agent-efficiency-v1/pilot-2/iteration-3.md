# Pilot 2, iteration 3

Quick try on task `vite#23586` with a local release build of `main` at `d854edd5f`, `claude-sonnet-5-5` and Claude Code
2.1.327. One run per arm, so the differences between the arms are not an effect. The aim is to find product gaps. The
machine was under heavy load, so wall times are not comparable.

## Results

| Arm                   | Hidden tests | Turns |  Tokens | Wall s | Cost USD | Threadnote calls                   |
| --------------------- | ------------ | ----: | ------: | -----: | -------: | ---------------------------------- |
| bare                  | pass         |    29 | 1021.1k |    122 |    0.326 | none                               |
| threadnote            | fail         |    20 |  721.8k |     94 |    0.289 | 1 `context_brief`, 1 hook message  |
| threadnote-structural | fail         |    12 |  336.4k |     52 |    0.142 | 1 `context_brief`, the hook silent |

Fixed cost: 923 prompt tokens per turn in both Threadnote arms, as in iteration 2.

Over the three iterations, bare passed 3 of 3, threadnote 2 of 3 and threadnote-structural 1 of 3. The product changed
between the iterations and the numbers are small, so this is not an effect. It is a warning: no iteration shows a benefit
in solved tasks, and the three failed runs are the three with the fewest turns (8, 12 and 20).

## Gaps of iteration 2

1. **The check reaches the agent: fixed.** In the threadnote run, the stop hook named `css.ts:754` and `html.ts:1077`, the
   two places that the fix left out. It spoke once, and then it was silent.
2. **The first call: usable.** Both agents loaded the schema first, and both calls worked.
3. **The brief shows source for its best cards and the uses in other files: works.** It names `asset.ts`, `css.ts` and
   `importAnalysisBuild.ts` for the first card.

## Why the runs failed

- **threadnote:** The agent fixed JavaScript assets only. Its summary said "CSS and HTML are not fixed" before the hook
  spoke. After the hook message it checked both places, explained that the placeholder format still agrees, named the same
  gap again and stopped.
- **threadnote-structural:** The agent changed `asset.ts`, `css.ts` and `html.ts`. It changed `formatBuiltAsset` so that a
  caller must store the query in the metadata, and it updated one of the callers (`fileToBuiltUrl`). It missed the other
  caller in the same file, the `load` hook at `asset.ts:288`, so the query is lost there. It ran only the plugin tests, not
  `build.spec.ts`, and it added no test.

## New gaps

1. **The hook message gives an easy way out.** It asks the agent to check the places "or say why they need no change", and
   its reason is the shared text. The agent answered the question about the text, not the question if the same problem
   exists there.
2. **The hook does not see a missed caller in a changed file.** The signal is strong here: the change touched the function
   and one caller, but not the other caller.
3. **No test guidance.** Neither brief names a test file, although `build.spec.ts` is the only test that spells
   `renderBuiltUrl`. The hook says nothing about tests.
4. **Weak cards stay in the brief:** `config.ts:1` without a source line, and a text match in `playground/`.

## Harness

`prepare.ts` now refuses a Threadnote build that does not install the stop hook.
