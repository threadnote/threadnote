# Pilot 2, iteration 4

Quick try on tasks `vite#23586` and `storybook#36061` with a local release build of `main` at `410bae35c`,
`claude-sonnet-5-5` and Claude Code 2.1.327. One run per arm and task, so the differences between the arms are not an
effect. The aim is to find product gaps. The machine was under heavy load, so wall times are not comparable.

**The arms were not clean.** See "Harness" below: each run of every iteration, also `bare`, got the global Threadnote
instructions of the host user.

## Results

| Task      | Arm                   | Hidden tests | Turns |  Tokens | Wall s | Cost USD | Threadnote calls                   |
| --------- | --------------------- | ------------ | ----: | ------: | -----: | -------: | ---------------------------------- |
| vite      | bare                  | pass         |    29 | 1013.2k |    128 |    0.314 | none                               |
| vite      | threadnote            | fail         |    16 |  541.9k |     89 |    0.258 | 1 `context_brief`, the hook silent |
| vite      | threadnote-structural | fail         |    19 |  599.3k |     83 |    0.214 | 1 `context_brief`, the hook silent |
| storybook | bare                  | fail         |    11 |  262.0k |     31 |    0.108 | none                               |
| storybook | threadnote            | fail         |     8 |  211.8k |     47 |    0.088 | none, the hook silent              |
| storybook | threadnote-structural | fail         |    16 |  442.6k |     86 |    0.165 | 1 `context_brief`, the hook silent |

On `vite#23586` over four iterations, bare passed 4 of 4, threadnote 2 of 4 and threadnote-structural 1 of 4. The product
changed between the iterations and the numbers are small. It stays a warning: no iteration shows a benefit in solved
tasks.

## Gaps of iteration 3

1. **Hook message: not tested.** The hook was silent in all four runs, so its new closing question was never shown.
2. **Missed caller in a changed file:** no rule was added, by decision.
3. **Test guidance: works on vite.** Both briefs name `build.spec.ts`. Both agents added a test to it and ran it. In
   iteration 3 one agent never ran this file. The line did not prevent the failure.
4. **Weak cards:** `config.ts:1` is still the third card.

## Why the runs failed

- **vite, both Threadnote arms:** The agents fixed JavaScript assets and not `css.ts` and `html.ts`. Both reported the two
  files as "not covered" in the last message and stopped. In the structural run this is a new defect: it changed the
  placeholder format, and the CSS and HTML replacers now drop the query.
- **storybook, all arms:** The three agents made the same change in `Source.tsx`. It makes the call of a React hook depend
  on a value that changes between renders, so the component fails when the snippet arrives later. The 40 existing tests
  pass, and no agent added a test. A code graph does not show this defect.

## New gaps

1. **Reformatting hides a finding.** The threadnote run on vite formatted the whole file with another style. The check
   compares source lines, so it counted the linked `assetUrlRE` as changed and gave no message. A replay confirms it: the
   hook is silent on the diff of the run, and it names `css.ts:754` and `html.ts:1077` when the same change has the format
   of the repository.
2. **A slow session start turns the check off for the session.** The baseline has 3 seconds. At the limit the session is
   marked as silent, and nothing tells the user. This occurred in one of the four Threadnote runs (storybook) and in one
   of the two fixed-cost measurements.
3. **The hook has no rule for users of a changed declaration.** In the structural run on vite the agent changed
   `assetUrlRE` itself. The check has the unchanged users in `css.ts` and `html.ts`, but the hook does not speak for them.
4. **The brief misses the storybook file.** For "Source code transform applied twice on docs pages", the first cards are a
   variable of the CSF plugin and three stories. `Source.tsx` and `emitTransformCode.ts`, the two places of the double
   transform, are not in it. The agent did not use the brief.
5. **One agent of four skipped the brief** and said so in its last message.

## Harness

The default work directory is in the home of the user. Claude Code reads `.claude/CLAUDE.md` in each parent of the
checkout, so each run got the global instructions of the host user as project instructions. They ask for
`context_brief`. In `bare` this cost one useless tool search in each run; in the Threadnote arms the same text was there
twice. All runs of iterations 1 to 4 and of the first pilot that used this directory have the defect. They stay useful to
find gaps, but they are no evidence for a comparison. The tools now refuse such a directory.
