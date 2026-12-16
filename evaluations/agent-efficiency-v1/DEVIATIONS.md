# Agent Efficiency v1: deviations

Record each change to the frozen protocol here: the date, the section, the change and the reason.

The protocol is not frozen yet. The entries below are pilot changes.

## 2026-12-12, section 4.4 (pilot): task vscode#350545 replaced by vscode#350666

- Change: the pilot adds a selection check (decision H3 of pilot iteration 1). Before a task is used, its fail-to-pass
  test must agree with the issue text: the test checks behavior that the issue asks for, through code that exists at the
  parent commit or that the issue names. Issues that describe behavior and do not name files or identifiers are
  preferred. The check is a manual reading of the issue and the reference test diff.
- Reason: the fail-to-pass test of vscode#350545 expects the new color to have no default. The issue asks for a fallback
  to `textLink.foreground`. Both arms followed the issue and failed (pilot iteration 1).
- Tasks checked in sampled order and rejected:
  - `vscode#350545`: the test contradicts the issue (see above).
  - `vscode#349891`: the tests call a new `commit(uri, message, {all, signCommit})` method that the issue does not name.
  - `vscode#349275`: the tests check new parser fields (`pubkeyAuthentication`, `preferredAuthentications`) and
    `PreferredAuthentications` behavior that the issue does not ask for.
  - `vscode#349302`: the tests check internal session plumbing (`rpc.agent.getCurrent`, parsed-agent fields).
  - `vscode#351264`: the runnable test checks worktree ownership and concurrent removals, not the host label in the
    issue.
- Selected: `vscode#350666` (remote indicator color in the 2026 themes). The test uses existing color identifiers and
  checks behavior: the remote indicator background is the theme accent (the badge color), the hover is darker with the
  same hue, and both states have a contrast of 4.5 or more. Caveat: in the dark theme the badge accent (`#307E9F`) and
  the button color (`#297AA0`) differ, and "the blue/cyan used by other elements" can mean either.

## 2026-12-12, section 4.4 (pilot): task vscode#350666 replaced by vscode#349930

- Change: a stricter selection check (decision H6 of pilot iteration 2). The issue must describe the defect that the
  fail-to-pass test checks, and the issue must allow only one correct behavior. A task whose test fixes one design among
  several reasonable ones is rejected. A task whose only behavior tests cannot run with the named test command (browser
  or electron tests) is also rejected.
- Reason: in vscode#350666 the issue allows several blue accents and does not describe the hover defect. Both arms chose
  a reasonable blue other than the badge accent and failed (pilot iteration 2).
- Tasks checked in sampled order and rejected:
  - `vscode#350666`: see above.
  - `vscode#350385`: several designs can separate the debug console colors from editor customizations; the tests check
    one new color resolution API.
  - `vscode#350776`: several fixes are possible (do not start the agent host, or do not pre-warm a session); the tests
    check one warming design.
  - `vscode#349909`: the issue describes a frozen window; the test checks a text buffer change that the issue does not
    describe.
  - `vscode#349354`: the behavior tests are browser and electron-browser tests.
  - `vscode#349732`: several ways to warn about an unknown routed model are possible; the tests check one catalog and
    picker design.
- Selected: `vscode#349930` (a sandboxed canvas extension cannot write its private state). The issue states one expected
  behavior: the extension can write its own private state, and only that. The node test checks that the launcher creates
  the granted `extension-data` directory before the session starts, so a first save works, and that it does not create
  it when the sandbox does not grant it.

## 2026-12-12, section 4.4 (pilot): vscode#349930 is invalid; replaced by vscode#348805

- Change: the pilot results on vscode#349930 (iteration 3) are recorded as invalid for effect claims, and the task is
  not run again.
- Reason (pilot H8): vscode#348961 has the same issue as vscode#349930 and was merged before the parent commit of
  vscode#349930. It added the `extension-data` write grant, which is most of what the issue asks. What was left (the
  launcher must create the folder, because the sandbox cannot create it in a protected parent) is not in the issue text.
  Neither arm could find it from the issue.
- The iteration 3 records stay as product evidence (`context_brief` as the first call, P10, P11, P7).
- Candidates checked after vscode#349930 in sampled order: see `pilot/iteration-3.md`, section "After the decisions".
- Selected: `vscode#348805` ("send_message to a session evicted as idle fails with 'Unknown chat owner' instead of
  restoring it"). The fail-to-pass node tests check that `send_message` restores an evicted session before the turn.
  Caveat: the issue also accepts a fallback, "say the target is evicted and must be reopened", if restoring is not
  possible. An arm that takes the fallback fails the test. The analysis of the run records whether an arm takes the
  fallback, and why.

## 2026-12-13, section 6 (pilot): vscode#348805 results are reported on 5 fair tests as well

- Change: for vscode#348805 the pilot reports two results: the full fail-to-pass result (8 tests that failed in some
  run), and the result on the 5 tests that the issue describes (H13 of pilot iteration 4). The full result stays the
  primary record.
- Reason: three fail-to-pass tests check message order and queueing while a target restores ("preserves FIFO when a
  later send finds the target restoring", "... hydrated", "queues concurrent messages after restoring a cold target").
  The issue does not describe that behavior, and no run passed them (0 of 8).
- For the full study: qualification checks each fail-to-pass test against the issue, not only each test file.

## 2026-12-13, section 4.4 (pilot): next task vscode#348788, an issue that names no code

- Change: a further selection rule for the pilot. The issue must describe behavior and must not name the code to change:
  no identifiers, no file names of the reference fix. A task whose issue names the function cannot show navigation value
  (vscode#348805: both arms found `_startSessionPrompt` by grep in turn 1).
- Checked in sampled order after vscode#348805, with the same rules (H3, H6, H13):
  - names code: 348714, 350297, 350703, 349137, 350499, 348932;
  - several valid designs or a feature request: 350366, 351040, 350377, 350390, 348574 (theme colors), 350350 (error
    text), 328867;
  - tests need new names: 350254 (`getSubmoduleRoot`, `getBranchDiffFingerprint`);
  - other: 348433 (the issue names a setting and a code path), 350423 and 349474 (the behavior tests are browser tests),
    350425 and 349050 (large, mostly browser tests).
- Selected: `vscode#348788`, "Automations: Create with Agent omits the /automate argument placeholder". The issue
  describes one expected behavior (both entry points show the same placeholder) and names no code. The fail-to-pass
  common test checks that resolving a slash command keeps its `argumentHint`. Qualified; verifier 13 s.

## 2026-12-13, sections 2, 6 and 8 (before the freeze): the completion rate is the primary hypothesis

- Change: the user decided that more tokens for more correct fixes is an acceptable trade. The primary hypothesis is now
  a higher verified completion rate on cross-file tasks (new H1). Tokens and wall time per verified completion become H2
  and H3. The non-inferiority test on all tasks becomes H4. Two secondary metrics are added: price-weighted tokens, and
  the fail-to-pass fraction (the share of fail-to-pass tests that pass, for partial fixes). The fixed overhead of each
  Threadnote run is shown apart, but stays in the token metrics.
- Reason: in pilot iteration 4 the Threadnote arm made better partial fixes (fair tests passed 1, 1, 4, 5 of 5 against
  3, 3, 1, 1) at about 15% more mean tokens. A token-only primary metric hides that trade.
- Not done yet: the fail-to-pass fraction needs a per-test result from the verifier and a per-test match to the issue in
  qualification (H13). `tools/report.ts` already reports price-weighted tokens and the new hypothesis numbers.
- Risk: a superiority test on the completion rate needs more tasks than a token ratio. Section 9 and the sample size
  must be checked before the freeze.

## 2026-12-16, all sections (before the freeze): the study is revised for Threadnote 6.0.0

- Change, repositories (4.1): `storybookjs/storybook`, `vitejs/vite` and `vuejs/core` replace `microsoft/vscode`.
  Reason: test-run capture does not recognize `pnpm run test-node`, so the pre-finish check could not see a test run in
  vscode. vscode also cost about 26 minutes and 35 GB for each index, and most of its sampled issues did not match their
  hidden tests.
- Change, arms (3): a third arm, `threadnote-structural`, has Threadnote without symbol vectors. Reason: vectors are
  optional in 6.0.0, so a user needs to know what they add. Both Threadnote arms now have the agent hooks, because
  test-run capture needs them.
- Change, tasks (4.2, rule 7): the review that compares the hidden tests with the issue is now a rule with a committed
  record, and `sample --finalize` enforces it. Reason: no run of vscode#348805 passed, partly because hidden tests
  checked behavior that the issue does not describe (pilot H13). The pilot rule that an issue must not name code is not
  a rule of the study: the review records it. Reason: the pool is too small to reject these tasks.
- Change, sample (4.4): 36 cross-file and 12 local tasks with a quota for each repository, in place of 12 and 6. Reason:
  H1 is a completion-rate hypothesis. With 12 tasks, the simulated chance to show a real effect of 15 points is 0.35.
- Change, measurements (6.2): the report counts the runs that used contract evidence, the pre-finish check and test-run
  capture. Reason: a result without use of these features says nothing about them.
- Change, verification (6.4): the pass-to-pass tests also come from `__tests__/` folders and from files beside the
  changed file. Reason: the new repositories keep their tests there.
- Change, pilot (5.1): a new pilot of 18 runs comes before the freeze. The earlier pilot results do not apply to the new
  arms, repositories and release.
- Change, memory (11): memory is a separate study with a follow-up session. Reason: memory starts empty here, so this
  study cannot measure it.
- Change, results (2, 5, 8): H1 is the only primary hypothesis. A run that reaches a budget cannot be a completion, and
  a Threadnote server that does not connect counts against its arm. The report gives no result before all runs are
  recorded. Reason: the review of this revision found that the tools or the text allowed the opposite.
- Change, categories (4.3): only source files decide the category. Reason: one source file and one documentation file
  counted as a cross-file task.
- Change, task input (4.5): the clean-up of the issue keeps code and tags such as `<template>`, and the folders with the
  reference tests are locked during a run. Reason: the old clean-up deleted code from issues, and an agent could find
  the reference tests beside its checkout.
- Change, prices (8): a cache write now has weight 2 and a cache read 0.05, in place of 1.25 and 0.1, and `study.json`
  has the price table. Reason: Claude Code uses the 1-hour cache, and the old read weight was not the list price. The
  table gives the same cost as Claude Code for both completed runs of the first 6.0.0 quick try.
- Not changed: the statements and pass rules of H1 to H4, the budgets and the number of repetitions.
