import {Array as EffectArray, Clock, Effect} from 'effect';
import * as EffectString from 'effect/String';
import {CommandExecutor} from '@threadnote/platform/command';
import {resolveHookSession} from '../test_runs/hook.js';
import {openTestRunSessionFiles, type TestRunSessionFiles} from '../test_runs/store.js';
import {resolvePrefinishBase} from './prefinish.js';

/**
 * What the worktree looked like when an agent session started: the HEAD commit, the time, and a keyed digest of each
 * path that was already dirty or untracked. The stop check compares against it, so it does not call older work a change of
 * the session. The file lives in the session partition of the test-run store and expires with it.
 */
interface SessionBaseline {
  readonly head: string;
  readonly startedAt: number;
  readonly dirty: ReadonlySet<string>;
}

const BASELINE_TIMEOUT = '2 seconds';
/** With more dirty paths there is no baseline, so the stop check stays silent. */
const DIRTY_PATH_LIMIT = 2_000;
const GIT_OUTPUT_BYTES = 1_048_576;
const GIT_TIMEOUT_MILLISECONDS = 8_000;
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
const DIGEST = /^[0-9a-f]{32}$/u;

const runGit = Effect.fn('sessionBaseline.git')(function* (root: string, args: readonly string[]) {
  const command = yield* CommandExecutor;
  // The hook runs beside the agent, so it must not take the index lock.
  const result = yield* command.execute('git', ['--no-optional-locks', ...args], {
    cwd: root,
    maxOutputBytes: GIT_OUTPUT_BYTES,
    timeoutMs: GIT_TIMEOUT_MILLISECONDS,
  });
  return result.stdout;
});

const headCommit = Effect.fn('sessionBaseline.head')(function* (root: string) {
  const head = EffectString.trim(yield* runGit(root, ['rev-parse', '--verify', 'HEAD^{commit}']));
  return COMMIT.test(head) ? head : yield* Effect.fail('invalid-head');
});

/** Tracked paths that differ from a commit, and untracked paths. A failed or too large read fails. */
const changedPathsSince = Effect.fn('sessionBaseline.changedPaths')(function* (root: string, commit: string) {
  const [tracked, untracked] = yield* Effect.all(
    [
      runGit(root, ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', commit, '--']),
      runGit(root, ['ls-files', '--others', '--exclude-standard', '-z']),
    ],
    {concurrency: 2},
  );
  return [
    ...new Set(EffectArray.filter(EffectString.split('\0')(`${tracked}\0${untracked}`), EffectString.isNonEmpty)),
  ].sort();
});

/** Store the baseline of a session once. Resume and compact keep the existing one. */
const storeSessionBaseline = Effect.fn('sessionBaseline.store')(function* (
  home: string,
  input: {readonly cwd?: string; readonly sessionId?: string},
) {
  const session = yield* resolveHookSession(input);
  if (session === undefined) return;
  const files = yield* openTestRunSessionFiles(home, session.worktreeRoot, session.sessionId, 'create');
  if (yield* files.has('baseline')) return;
  const startedAt = yield* Clock.currentTimeMillis;
  const head = yield* headCommit(session.worktreeRoot);
  const dirty = yield* changedPathsSince(session.worktreeRoot, head);
  if (dirty.length > DIRTY_PATH_LIMIT) return;
  yield* files.write('baseline', {
    version: 1,
    head,
    startedAt,
    dirty: EffectArray.map(dirty, path => files.digest('path', path)),
  });
});

/** The step at session start: bounded, prints nothing and never fails. */
export const markSessionBaseline = (home: string, input: {readonly cwd?: string; readonly sessionId?: string}) =>
  storeSessionBaseline(home, input).pipe(
    Effect.timeoutOrElse({duration: BASELINE_TIMEOUT, orElse: () => Effect.void}),
    Effect.ignoreCause,
  );

export const readSessionBaseline = Effect.fn('sessionBaseline.read')(function* (files: TestRunSessionFiles) {
  const value = yield* files.read('baseline');
  if (
    value?.version !== 1 ||
    typeof value.head !== 'string' ||
    !COMMIT.test(value.head) ||
    typeof value.startedAt !== 'number' ||
    !Number.isSafeInteger(value.startedAt) ||
    !EffectArray.isArray(value.dirty) ||
    !EffectArray.every(value.dirty, (digest): digest is string => typeof digest === 'string' && DIGEST.test(digest))
  )
    return undefined;
  return {head: value.head, startedAt: value.startedAt, dirty: new Set(value.dirty)} satisfies SessionBaseline;
});

/**
 * The commit that separates the work of the session from other work, or `undefined` when Git cannot show it. After a
 * pull, a new branch from the default branch or a merge of it, the start commit is in the default branch and its merge
 * base with HEAD is the newer point. On a feature branch the start commit is the newer one, but only while HEAD still
 * contains it: after a switch to another branch the difference is not the work of the session.
 */
export function selectSessionBase(history: {
  readonly start: string;
  readonly head: string;
  readonly mergeBase: string | undefined;
  readonly mergeBaseHasStart: boolean;
  readonly startHasMergeBase: boolean;
  readonly headHasStart: boolean;
}): string | undefined {
  if (history.head === history.start) return history.start;
  if (history.mergeBase === undefined) return undefined;
  if (history.mergeBaseHasStart) return history.mergeBase;
  return history.startHasMergeBase && history.headHasStart ? history.start : undefined;
}

export interface SessionChange {
  readonly base: string;
  readonly head: string;
  /** Changed paths that were clean at the start; only these can be a source of changed symbols. */
  readonly paths: readonly string[];
  readonly mergeBase: string | undefined;
}

/** What the session changed, from Git only; `undefined` when nothing changed or the base is not clear. */
export const readSessionChange = Effect.fn('sessionBaseline.change')(function* (
  root: string,
  baseline: SessionBaseline,
  digest: TestRunSessionFiles['digest'],
) {
  const head = yield* headCommit(root);
  const contains = (commit: string, ancestor: string) =>
    runGit(root, ['merge-base', '--is-ancestor', ancestor, commit]).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  const start = baseline.head;
  const mergeBase = head === start ? undefined : yield* readMergeBase(root);
  const moved = head !== start && mergeBase !== undefined;
  const base = selectSessionBase({
    start,
    head,
    mergeBase,
    mergeBaseHasStart: moved && (yield* contains(mergeBase, start)),
    startHasMergeBase: moved && (yield* contains(start, mergeBase)),
    headHasStart: moved && (yield* contains(head, start)),
  });
  if (base === undefined) return undefined;
  if (base !== head) {
    // A commit from before the start is not work of the session, for example on a branch that it checked out.
    const before = Math.floor(baseline.startedAt / 1_000) - 1;
    const older = yield* runGit(root, ['rev-list', '--max-count=1', `--min-age=${before}`, `${base}..${head}`]);
    if (EffectString.trim(older) !== '') return undefined;
  }
  const paths = EffectArray.filter(
    yield* changedPathsSince(root, base),
    path => !baseline.dirty.has(digest('path', path)),
  );
  return paths.length === 0 ? undefined : ({base, head, paths, mergeBase} satisfies SessionChange);
});

const readMergeBase = Effect.fn('sessionBaseline.mergeBase')(function* (root: string) {
  const base = yield* resolvePrefinishBase(root, undefined);
  return 'unavailable' in base ? undefined : base.commit;
});

/**
 * Every path that counts as changed when users are looked up: also work on the branch from before the session, which the
 * user can have adapted already.
 */
export const readBranchPaths = Effect.fn('sessionBaseline.branchPaths')(function* (
  root: string,
  change: SessionChange,
) {
  const mergeBase = change.mergeBase ?? (yield* readMergeBase(root));
  return new Set([
    ...change.paths,
    ...(yield* changedPathsSince(root, change.base)),
    ...(mergeBase === undefined || mergeBase === change.base ? [] : yield* changedPathsSince(root, mergeBase)),
  ]);
});
