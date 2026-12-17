import {isCodeGraphOn} from '../code_graph/setting.js';
import {Array as EffectArray, Cause, Clock, Effect, Option, Predicate} from 'effect';
import * as EffectString from 'effect/String';
import {CommandExecutor} from '@threadnote/platform/command';
import {SystemInfo} from '@threadnote/platform/system';
import {withProductionPhaseTiming} from '../effect/production_log.js';
import {resolveHookSession} from '../test_runs/hook.js';
import {openTestRunSessionFiles, type TestRunSessionFiles} from '../test_runs/store.js';
import {readChangedPaths} from './commands.js';
import {resolveBaseCommit} from './prefinish.js';

/**
 * What the worktree looked like when an agent session started: the HEAD commit, the time, and a keyed digest of each
 * path that was already dirty or untracked. The stop check compares against it, so it does not call older work a change
 * of the session. The file lives in the session partition of the test-run store and expires with it.
 */
export interface SessionBaseline {
  readonly head: string;
  readonly startedAt: number;
  readonly dirty: ReadonlySet<string>;
}

const BASELINE_TIMEOUT = '3 seconds';
/** With more dirty paths there is no baseline, so the stop check stays silent. */
const DIRTY_PATH_LIMIT = 2_000;
const GIT_OUTPUT_BYTES = 1_048_576;
const GIT_TIMEOUT_MILLISECONDS = 2_000;
/**
 * The last two settings make Git compare only the size of a file and the second of its modification time. In a copied
 * checkout the inode and the change time of each file differ from the index, and Git would read all files. An edited or
 * replaced file with the same size and the same second stays unseen.
 */
const SAFE_CONFIGURATION = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.checkStat=minimal',
  '-c',
  'core.trustctime=false',
];
/** Paths of one text search, so that the argument list stays short on every system. */
const GREP_PATHS = 200;
/** Prints `path\0name` for each match, whatever the configuration asks for, also in a tracked file that is ignored. */
const GREP = [
  ...['grep', '--untracked', '--no-exclude-standard', '--no-recurse-submodules', '--no-textconv'],
  ...['--no-line-number', '--no-column', '--no-color', '-I', '-z', '-o', '-w', '-F'],
];
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
const DIGEST = /^[0-9a-f]{32}$/u;

/** Records a timeout in the session files, or does nothing while the baseline is made. */
type TimeoutMark = ReturnType<TestRunSessionFiles['write']> | Effect.Effect<void>;

/**
 * Git for a hook, which runs without a user request and beside the agent: no file system monitor command, no Git hook of
 * the repository, no fetch of a missing object, and a short limit. A diff still refreshes the index, because without it
 * a file with only a new modification time counts as changed. At the limit the whole hook ends with a defect, so that no
 * caller takes the missing answer for an empty one.
 */
export const makeHookGit = (root: string, onTimeout: TimeoutMark) =>
  Effect.fn('sessionBaseline.git')(function* (args: readonly string[]) {
    const command = yield* CommandExecutor;
    const system = yield* SystemInfo;
    const result = yield* command
      .execute('git', ['--no-optional-locks', ...SAFE_CONFIGURATION, ...args], {
        cwd: root,
        // An older Git ignores GIT_NO_LAZY_FETCH. Without an allowed protocol its fetch fails.
        env: {...system.environment(), GIT_ALLOW_PROTOCOL: '', GIT_LITERAL_PATHSPECS: '1', GIT_NO_LAZY_FETCH: '1'},
        maxOutputBytes: GIT_OUTPUT_BYTES,
        timeoutMs: GIT_TIMEOUT_MILLISECONDS,
      })
      .pipe(Effect.catchTag('CommandTimedOut', () => endHook(onTimeout)));
    return result.stdout;
  });

export type HookGit = ReturnType<typeof makeHookGit>;

const TOO_SLOW = 'hook-too-slow';

export const endHook = (onTimeout: TimeoutMark) => Effect.andThen(Effect.ignore(onTimeout), Effect.die(TOO_SLOW));

const headCommit = Effect.fn('sessionBaseline.head')(function* (git: HookGit) {
  const head = EffectString.trim(yield* git(['rev-parse', '--verify', 'HEAD^{commit}']));
  return COMMIT.test(head) ? head : yield* Effect.fail('invalid-head');
});

/** A submodule counts by its commit, so Git does not run in it. */
const changedPathsSince = (git: HookGit, commit: string) =>
  readChangedPaths(git, commit, ['--ignore-submodules=dirty']);

/**
 * Store the baseline of a session once. Codex and Cursor call this at every prompt, so it is tried once: a later
 * baseline would count the edits of the session as old work, and slow Git would delay each prompt. After a failure the
 * session stays silent, also at the total time limit. An interruption from outside is no failure: the next prompt tries
 * again. A later prompt keeps the files of the session from expiring. The production log of the hook gets the outcome of
 * each try, because the host sees no reason when the session stays silent.
 */
const storeSessionBaseline = Effect.fn('sessionBaseline.store')(function* (
  home: string,
  input: {readonly cwd?: unknown; readonly sessionId?: unknown},
) {
  const session = yield* resolveHookSession(input);
  if (session === undefined) return;
  const files = yield* openTestRunSessionFiles(home, session.worktreeRoot, session.sessionId, 'create');
  for (const file of ['baseline', 'silent'] as const)
    if (yield* files.has(file)) return yield* Effect.ignore(files.refresh(file));
  const git = makeHookGit(session.worktreeRoot, Effect.void);
  const store = Effect.gen(function* () {
    const startedAt = yield* Clock.currentTimeMillis;
    // A new repository has no commit yet. That read is cheap, so the next prompt tries again.
    const head = yield* Effect.option(headCommit(git));
    if (Option.isNone(head)) return 'unavailable' as const;
    const dirty = yield* changedPathsSince(git, head.value);
    if (dirty.length > DIRTY_PATH_LIMIT) return yield* Effect.fail('too-many-dirty-paths');
    yield* files.write('baseline', {
      head: head.value,
      startedAt,
      dirty: EffectArray.map(dirty, path => files.digest('path', path)),
    });
    return 'success' as const;
  }).pipe(
    Effect.timeoutOrElse({duration: BASELINE_TIMEOUT, orElse: () => endHook(Effect.void)}),
    Effect.catchCauseIf(Predicate.not(Cause.hasInterruptsOnly), cause =>
      Effect.ignore(files.write('silent', {})).pipe(
        Effect.as(Cause.squash(cause) === TOO_SLOW ? ('timed-out' as const) : ('unavailable' as const)),
        Effect.uninterruptible,
      ),
    ),
  );
  yield* withProductionPhaseTiming('hook.session-baseline', store, outcome => outcome);
});

/** The step at the session start or at a prompt: its Git work is bounded, it prints nothing and never fails. */
export const markSessionBaseline = (home: string, input: {readonly cwd?: unknown; readonly sessionId?: unknown}) =>
  isCodeGraphOn(home).pipe(
    // Only the finish check reads the baseline, and it is silent while the code graph is off.
    Effect.flatMap(on => (on ? storeSessionBaseline(home, input) : Effect.void)),
    Effect.ignoreCause,
  );

export const readSessionBaseline = Effect.fn('sessionBaseline.read')(function* (files: TestRunSessionFiles) {
  const value = yield* files.read('baseline');
  if (
    typeof value?.head !== 'string' ||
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
  readonly start: string;
  readonly base: string;
  readonly head: string;
  readonly mergeBase: string | undefined;
  /** All paths that differ from the base. */
  readonly changed: readonly string[];
  /** The changed paths that were clean at the start; only these can be a source of changed symbols. */
  readonly paths: readonly string[];
}

/** What changed since the session start, from Git only; `undefined` when nothing did or the base is not clear. */
export const readSessionChange = Effect.fn('sessionBaseline.change')(function* (
  git: HookGit,
  baseline: SessionBaseline,
  digest: TestRunSessionFiles['digest'],
) {
  const head = yield* headCommit(git);
  const contains = (commit: string, ancestor: string) =>
    git(['merge-base', '--is-ancestor', ancestor, commit]).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  const start = baseline.head;
  const mergeBase = head === start ? undefined : yield* readMergeBase(git);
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
    const older = yield* git(['rev-list', '--max-count=1', `--min-age=${before}`, `${base}..${head}`]);
    if (EffectString.trim(older) !== '') return undefined;
  }
  const changed = yield* changedPathsSince(git, base);
  const paths = EffectArray.filter(changed, path => !baseline.dirty.has(digest('path', path)));
  return paths.length === 0 ? undefined : ({start, base, head, mergeBase, changed, paths} satisfies SessionChange);
});

const readMergeBase = Effect.fn('sessionBaseline.mergeBase')(function* (git: HookGit) {
  const base = yield* resolveBaseCommit(git, undefined);
  return 'unavailable' in base ? undefined : base.commit;
});

/**
 * Every path that counts as changed when users are looked up: also commits of the session that are in the default branch
 * now, and work on the branch from before the session, which the user can have adapted already.
 */
export const readUserChangedPaths = Effect.fn('sessionBaseline.userChangedPaths')(function* (
  git: HookGit,
  change: SessionChange,
) {
  const mergeBase = change.mergeBase ?? (yield* readMergeBase(git));
  const others = new Set([change.start, ...(mergeBase === undefined ? [] : [mergeBase])]);
  others.delete(change.base);
  const changed = yield* Effect.forEach([...others], commit => changedPathsSince(git, commit));
  return new Set([...change.changed, ...EffectArray.flatten(changed)]);
});

/**
 * Which of the paths spell which of the names as a whole word in the worktree. The text is enough: a file that has the
 * name only in a comment makes the stop check silent, which is the safe side.
 */
export const readSpelledNames = Effect.fn('sessionBaseline.spelledNames')(function* (
  git: HookGit,
  names: readonly string[],
  paths: readonly string[],
) {
  const patterns = EffectArray.flatMap([...new Set(names)], name => ['-e', name]);
  const outputs = yield* Effect.forEach(patterns.length === 0 ? [] : EffectArray.chunksOf(paths, GREP_PATHS), batch =>
    git([...GREP, ...patterns, '--', ...batch]).pipe(
      // Git ends with 1 when nothing matches.
      Effect.catchTag('CommandFailed', error => (error.exitCode === 1 ? Effect.succeed('') : Effect.fail(error))),
    ),
  );
  return EffectArray.flatMap(EffectString.split('\n')(EffectArray.join(outputs, '')), line => {
    const [path, name] = EffectString.split('\0')(line);
    return path === undefined || name === undefined ? [] : [{path, name}];
  });
});
