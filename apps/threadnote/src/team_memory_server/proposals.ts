import {Array as EffectArray, Effect, Option, Predicate, String as EffectString} from 'effect';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {GIT_RAW_CHANGES} from '../share/git.js';
import {
  classifyPushFailure,
  type Lane,
  lines,
  OWNED_MEMORY_PATH,
  parseGitCount,
  parseGitSha,
  type PushFailureClass,
  type ShareGitRunner,
} from './lane.js';
import {classifyPurgePush, PurgeGitError} from './purge_git.js';

/** Every branch of a share remote under this name belongs to the server. */
export const TEAM_MEMORY_PROPOSAL_PREFIX = 'threadnote/proposal/';
const REMOTE_REFS = `refs/heads/${TEAM_MEMORY_PROPOSAL_PREFIX}`;
/** Where the clone of the writer keeps the proposal branches of the remote. */
const TRACKING_REFS = `refs/remotes/origin/${TEAM_MEMORY_PROPOSAL_PREFIX}`;
const PROPOSAL_REFSPEC = `+${REMOTE_REFS}*:${TRACKING_REFS}*`;
/** The import of a proposal commit needs a ref; it exists only during the import. */
const BUILD_REF = 'refs/threadnote/proposal-build';
const BRANCH_HASH_CHARACTERS = 32;

/** What one proposal changes in a share. */
export interface TeamMemoryProposal {
  readonly content: string;
  /** The caller content hash of the proposed memory. */
  readonly contentHash: string;
  readonly relativePath: string;
  /** The caller content hash of the version that the proposal replaces. */
  readonly replaces?: string;
}

/**
 * The branch of a proposal. The name has only a hash of the path, the content and the replaced version, so the same
 * proposal always has the same branch, and the name tells nothing about the memory or its author.
 */
export const teamMemoryProposalBranch = (
  proposal: Pick<TeamMemoryProposal, 'contentHash' | 'relativePath' | 'replaces'>,
) =>
  `${TEAM_MEMORY_PROPOSAL_PREFIX}${EffectString.slice(
    0,
    BRANCH_HASH_CHARACTERS,
  )(sha256HexSync(JSON.stringify([proposal.relativePath, proposal.contentHash, proposal.replaces ?? null])))}`;

/** One proposal branch of the remote, as the last fetch read it. */
interface ProposalBranch {
  /** The branch name, such as `threadnote/proposal/<hash>`. */
  readonly name: string;
  readonly tip: string;
}

interface ProposalChange {
  readonly blob: string;
  readonly mode: string;
  readonly path: string;
  readonly previousMode: string;
}

/** What a purge needs to know to decide about each proposal branch. */
export interface ProposalPurge {
  /** The heads of the share branch that the purge found before its pushes. A proposal starts at one of them or later. */
  readonly bases: readonly string[];
  /** True when the history of a branch, without the new share history, still holds the purged text. */
  readonly holdsPurged: (ref: string) => Effect.Effect<boolean, unknown>;
  /** True when a file of a proposal is a purged memory: its path or its content. */
  readonly isPurged: (file: {readonly blob: string; readonly path: string}) => Effect.Effect<boolean, unknown>;
  /** False when the share history itself still holds the text: then only a proposal of a purged memory goes. */
  readonly rewritten: boolean;
  /** Records a branch before its deletion, and removes it again (`false`) when the deletion failed. */
  readonly note: (branch: string, deleted: boolean) => Effect.Effect<unknown, unknown>;
}

const NO_FILE_MODE = '000000';
const PLAIN_FILE_MODE = '100644';
const RAW_CHANGE = /:(\d+) (\d+) [0-9a-f]+ ([0-9a-f]+) [A-Z]\d*\0([^\0]+)\0/gu;

/**
 * The proposal branches of a share. Every function uses only the refs and the objects of the writer clone and never
 * HEAD, the index or the worktree. The caller holds `Lane.network`, so no fetch, push or purge cleanup runs beside it.
 */
export const makeTeamMemoryProposals = (git: ShareGitRunner) => {
  const run = (lane: Lane, args: readonly string[], input?: string) =>
    git.run(lane.worktree, args, input).pipe(
      Effect.filterOrFail(
        result => result.exitCode === 0,
        () => 'git-proposal-failed' as const,
      ),
    );
  const trackingRef = (branch: string) => `refs/remotes/origin/${branch}`;

  /** Reads the proposal branches of the remote, and with `branch` also the share branch. */
  const fetch = (lane: Lane, branch?: string): Effect.Effect<'ok' | PushFailureClass> =>
    git
      .run(lane.worktree, [
        'fetch',
        '--quiet',
        '--prune',
        '--no-tags',
        'origin',
        ...(branch === undefined ? [] : [`+refs/heads/${branch}:${trackingRef(branch)}`]),
        PROPOSAL_REFSPEC,
      ])
      .pipe(
        Effect.map(result =>
          result.exitCode === 0 ? ('ok' as const) : classifyPushFailure(`${result.stderr}\n${result.stdout}`),
        ),
        Effect.orElseSucceed(() => 'transient' as const),
      );

  const list = (lane: Lane) =>
    Effect.map(run(lane, ['for-each-ref', '--format=%(objectname) %(refname)', TRACKING_REFS]), result =>
      EffectArray.map(lines(result.stdout), (line): ProposalBranch => {
        const [tip = '', ref = ''] = EffectString.split(' ')(line);
        return {name: EffectString.replace('refs/remotes/origin/', '')(ref), tip};
      }),
    );

  /** The file changes between two commits, at `paths` or everywhere. */
  const changesBetween = (lane: Lane, from: string, to: string, paths: readonly string[] = []) =>
    Effect.map(run(lane, ['diff-tree', '-r', ...GIT_RAW_CHANGES, from, to, '--', ...paths]), result =>
      EffectArray.map(
        [...EffectString.matchAll(RAW_CHANGE)(result.stdout)],
        ([, previousMode = '', mode = '', blob = '', path = '']): ProposalChange => ({blob, mode, path, previousMode}),
      ),
    );

  const contains = (lane: Lane, ancestor: string, commit: string) =>
    Effect.map(
      git.run(lane.worktree, ['merge-base', '--is-ancestor', ancestor, commit]),
      result => result.exitCode === 0,
    );

  /**
   * Makes one commit on `parent` that writes one plain memory file, and returns it. The import reads and writes objects
   * only. The commit has the author of every other server commit. Afterwards the diff proves that no other file changed,
   * for example because a directory of the path is a file or a link in the share.
   */
  const commitFile = (
    lane: Lane,
    parent: string,
    relativePath: string,
    file: {readonly blob: string} | {readonly content: string},
  ) =>
    Effect.gen(function* () {
      if (!OWNED_MEMORY_PATH.test(relativePath) || /\p{Cc}/u.test(relativePath))
        return yield* Effect.fail('proposal-path-refused' as const);
      const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
      const committer = EffectString.trim((yield* run(lane, ['var', 'GIT_COMMITTER_IDENT'])).stdout);
      const stream = EffectArray.join(
        [
          `commit ${BUILD_REF}\nmark :1\ncommitter ${committer}\n`,
          data(`cloud: propose ${relativePath}`),
          `from ${parent}\n`,
          'blob' in file
            ? `M ${PLAIN_FILE_MODE} ${file.blob} ${relativePath}\n`
            : `M ${PLAIN_FILE_MODE} inline ${relativePath}\n${data(file.content)}`,
          '\nget-mark :1\n',
        ],
        '',
      );
      const commit = parseGitSha(
        yield* git
          .run(lane.worktree, ['fast-import', '--quiet', '--force', '--date-format=raw'], stream)
          .pipe(Effect.ensuring(Effect.ignore(git.run(lane.worktree, ['update-ref', '-d', BUILD_REF])))),
      );
      if (commit === undefined) return yield* Effect.fail('git-proposal-failed' as const);
      const [change, ...others] = yield* changesBetween(lane, parent, commit);
      if (
        change === undefined ||
        others.length > 0 ||
        change.path !== relativePath ||
        change.mode !== PLAIN_FILE_MODE ||
        (change.previousMode !== NO_FILE_MODE && change.previousMode !== PLAIN_FILE_MODE)
      )
        return yield* Effect.fail('proposal-path-refused' as const);
      return commit;
    });

  /**
   * Pushes a new proposal branch. The lease says that the branch must not exist. A push whose answer was lost made the
   * branch, so after a failure the remote decides.
   */
  const create = (lane: Lane, name: string, commit: string): Effect.Effect<'ok' | PushFailureClass> =>
    Effect.gen(function* () {
      const ref = `refs/heads/${name}`;
      const pushed = yield* git.run(lane.worktree, [
        'push',
        '--porcelain',
        `--force-with-lease=${ref}:`,
        'origin',
        `${commit}:${ref}`,
      ]);
      if (pushed.exitCode === 0) return 'ok' as const;
      const found = yield* git.run(lane.worktree, ['ls-remote', '--refs', 'origin', ref]);
      if (found.exitCode === 0 && lines(found.stdout).length > 0) return 'ok' as const;
      // Only a rule of the host can refuse a branch that does not exist.
      return classifyPurgePush(pushed) === 'rule'
        ? ('permanent' as const)
        : classifyPushFailure(`${pushed.stderr}\n${pushed.stdout}`);
    }).pipe(Effect.orElseSucceed(() => 'transient' as const));

  /** Replaces or deletes (`commit` is `undefined`) a branch, only while the remote still has the tip that was read. */
  const replace = (lane: Lane, {name, tip}: ProposalBranch, commit: string | undefined) =>
    git
      .run(lane.worktree, [
        'push',
        '--porcelain',
        `--force-with-lease=refs/heads/${name}:${tip}`,
        'origin',
        `${commit ?? ''}:refs/heads/${name}`,
      ])
      .pipe(
        Effect.map(classifyPurgePush),
        Effect.orElseSucceed(() => 'unavailable' as const),
      );

  /**
   * True when the share has what a branch proposes: its last commit, or its only changed file. This also covers a
   * branch that a person edited, and a merge that made a new commit.
   */
  const isSettled = (lane: Lane, share: string, {tip}: ProposalBranch) =>
    Effect.gen(function* () {
      if (yield* contains(lane, tip, share)) return true;
      const base = parseGitSha(yield* git.run(lane.worktree, ['merge-base', share, tip]));
      if (base === undefined) return false;
      const [change, ...others] = yield* changesBetween(lane, base, tip);
      if (change === undefined || others.length > 0) return false;
      return (yield* changesBetween(lane, share, tip, [change.path])).length === 0;
    });

  /** Deletes each fetched proposal branch that the share has already. A failure waits for the next refresh. */
  const removeSettled = (lane: Lane, branch: string) =>
    Effect.gen(function* () {
      const share = parseGitSha(yield* run(lane, ['rev-parse', '--verify', '--quiet', trackingRef(branch)]));
      if (share === undefined) return;
      for (const proposal of yield* list(lane)) {
        if (!(yield* isSettled(lane, share, proposal))) continue;
        const outcome = yield* replace(lane, proposal, undefined);
        yield* outcome === 'ok'
          ? Effect.logInfo(`Team memory share ${lane.share}: ${proposal.name} is merged; the server deleted it.`)
          : Effect.logWarning(
              `Team memory share ${lane.share}: the merged branch ${proposal.name} was not deleted (${outcome}); the next refresh tries again.`,
            );
      }
    });

  /**
   * Where a branch starts: the last commit that it has in common with the share branch, now or before the purge, and
   * the number of its own commits. After a rewrite, only a head from before the purge tells it.
   */
  const startOf = (lane: Lane, tip: string, heads: readonly string[]) =>
    Effect.gen(function* () {
      let start: {readonly commit: string; readonly commits: number} | undefined;
      for (const head of heads) {
        const commit = parseGitSha(yield* git.run(lane.worktree, ['merge-base', head, tip]));
        if (commit === undefined) continue;
        const commits = parseGitCount(yield* git.run(lane.worktree, ['rev-list', '--count', `${commit}..${tip}`]));
        if (commits !== undefined && (start === undefined || commits < start.commits)) start = {commit, commits};
      }
      return start;
    });

  /**
   * The proposal on the new share head, when nothing but its history has to change: one commit that writes one plain
   * memory file, whose replaced version the share still has.
   */
  const rebuilt = (
    lane: Lane,
    share: string,
    start: {readonly commit: string; readonly commits: number} | undefined,
    changes: readonly ProposalChange[],
  ) =>
    Effect.gen(function* () {
      const [change, ...others] = changes;
      if (start?.commits !== 1 || change === undefined || others.length > 0 || change.mode !== PLAIN_FILE_MODE)
        return undefined;
      if ((yield* changesBetween(lane, start.commit, share, [change.path])).length > 0) return undefined;
      return yield* commitFile(lane, share, change.path, {blob: change.blob});
    }).pipe(Effect.orElseSucceed(() => undefined));

  /**
   * Applies a purge to every fetched proposal branch, after the share branch of the remote has its new history. A
   * branch that proposes a purged memory is deleted. Another branch whose history holds the purged text is built again
   * on the new share head when that is safe, and is deleted otherwise. Returns true when a branch changed or moved
   * meanwhile, so the caller fetches and looks again. An unreachable remote fails with the code of a purge step.
   */
  const applyPurge = (lane: Lane, branch: string, purge: ProposalPurge) =>
    Effect.gen(function* () {
      const share = parseGitSha(yield* run(lane, ['rev-parse', '--verify', '--quiet', trackingRef(branch)]));
      if (share === undefined) return yield* Effect.fail('git-proposal-failed' as const);
      let again = false;
      for (const proposal of yield* list(lane)) {
        const start = yield* startOf(lane, proposal.tip, [share, ...purge.bases]);
        // Without a common commit, only the history of the branch decides.
        const changes = yield* start === undefined
          ? Effect.succeed([])
          : changesBetween(lane, start.commit, proposal.tip);
        const isPurged = yield* Effect.findFirst(changes, purge.isPurged).pipe(
          Effect.map(Option.isSome),
          Effect.orElseSucceed(() => true),
        );
        const affected =
          isPurged ||
          (purge.rewritten &&
            (yield* purge.holdsPurged(trackingRef(proposal.name)).pipe(Effect.orElseSucceed(() => true))));
        if (!affected) continue;
        const commit = isPurged ? undefined : yield* rebuilt(lane, share, start, changes);
        if (commit === undefined) yield* purge.note(proposal.name, true);
        const outcome = yield* replace(lane, proposal, commit);
        if (commit === undefined && outcome !== 'ok') yield* purge.note(proposal.name, false);
        if (outcome === 'unavailable') return yield* PurgeGitError.make({message: 'git-remote-unavailable'});
        if (outcome === 'rule')
          yield* Effect.logError(
            `Team memory share ${lane.share}: a rule of the remote refused the change of ${proposal.name} for a purge.`,
          );
        else again = true;
      }
      return again;
    });

  /** The remote has this proposal already, as the last fetch read it. */
  const exists = (lane: Lane, name: string) =>
    Effect.map(list(lane), found => EffectArray.some(found, proposal => proposal.name === name));

  return {applyPurge, commitFile, create, exists, fetch, removeSettled, trackingRef};
};

export type TeamMemoryProposals = ReturnType<typeof makeTeamMemoryProposals>;

/** True for the failure of a proposal whose path the share cannot take. */
export const isProposalPathRefused = (error: unknown) => Predicate.isString(error) && error === 'proposal-path-refused';
