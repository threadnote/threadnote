import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {Array as EffectArray, Effect, Option, Predicate, Semaphore, String as EffectString} from 'effect';
import type {MemoryMetadata} from '@threadnote/memory/document';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {uriSegment} from '@threadnote/workspace/manifest';
import {GIT_RAW_CHANGES, isAbsentBlob, parseRawChanges} from '../share/git.js';
import {
  catchLogged,
  classifyPushFailure,
  type Lane,
  lines,
  OWNED_MEMORY_PATH,
  parseGitCount,
  parseGitSha,
  type PushFailureClass,
  type ShareGitRunner,
} from './lane.js';
import {
  classifyPurgePush,
  PROPOSAL_BUILD_REF,
  type PurgeGit,
  PurgeGitError,
  type PurgeHistoryChange,
  type PurgePushOutcome,
  PUSHED_READ_TIMEOUT,
} from './purge_git.js';

/** Every branch of a share remote under this name belongs to the server. */
const PROPOSAL_PREFIX = 'threadnote/proposal/';
const REMOTE_REFS = `refs/heads/${PROPOSAL_PREFIX}`;
/** Where the clone of the writer keeps the proposal branches of the remote. */
const TRACKING_REFS = `refs/remotes/origin/${PROPOSAL_PREFIX}`;
const PROPOSAL_REFSPEC = `+${REMOTE_REFS}*:${TRACKING_REFS}*`;
const BRANCH_HASH_CHARACTERS = 32;
/** A purge does not read a branch with more changed files than this: it is no memory proposal, and it is deleted. */
const MAX_CHANGED_FILES = 100;

/** The proposal branches that can wait for a person in one share. Each one costs two Git processes in each refresh. */
export const MAX_OPEN_PROPOSALS = 100;

/** One complete memory file that a remote agent proposes for a share. */
interface TeamMemoryProposal {
  readonly content: string;
  /** The caller content hash of the proposed memory. */
  readonly contentHash: string;
  readonly memoryUri: string;
  /** The fields of the proposed memory that its caller content hash does not cover. */
  readonly metadata: Pick<MemoryMetadata, 'keywords' | 'outcome' | 'project' | 'references' | 'topic'>;
  readonly relativePath: string;
  /** The caller content hash of the version that the proposal replaces. */
  readonly replaces?: string;
}

/** The document to propose, or the final answer: a refusal, or `unchanged` when the share has the content already. */
export type TeamMemoryPreparedProposal =
  (TeamMemoryProposal & {readonly _tag: 'document'}) | {readonly _tag: 'answer'; readonly result: CallToolResult};

/**
 * The branch of a proposal. The name has only a hash of the path, of everything that the caller proposes and of the
 * replaced version, so the same proposal always has the same branch, and the name tells nothing about the memory or
 * its author.
 */
export const teamMemoryProposalBranch = ({
  contentHash,
  metadata: {keywords = [], outcome, project, references = [], topic},
  relativePath,
  replaces,
}: Pick<TeamMemoryProposal, 'contentHash' | 'metadata' | 'relativePath' | 'replaces'>) => {
  const identity = JSON.stringify([
    relativePath,
    contentHash,
    // As in the file path, two spellings of a name can be the same project or topic.
    uriSegment(project ?? ''),
    uriSegment(topic ?? ''),
    keywords,
    references,
    outcome ?? null,
    replaces ?? null,
  ]);
  return `${PROPOSAL_PREFIX}${EffectString.slice(0, BRANCH_HASH_CHARACTERS)(sha256HexSync(identity))}`;
};

/** One proposal branch of the remote, as the last fetch read it. */
interface ProposalBranch {
  /** The branch name, such as `threadnote/proposal/<hash>`. */
  readonly name: string;
  readonly tip: string;
}

/** What a purge needs to know to decide about each proposal branch. */
interface ProposalPurge {
  /** The heads of the share branch that the purge found before its pushes. A proposal starts at one of them or later. */
  readonly bases: readonly string[];
  /** True when a change writes or deletes a file at the purged path, or writes a purged content. */
  readonly isPurged: (changes: readonly PurgeHistoryChange[]) => Effect.Effect<boolean, unknown>;
  /** False when the share history itself still holds the text: then only a proposal of a purged memory goes. */
  readonly rewritten: boolean;
  /** Records a branch before its deletion, and removes it again (`false`) when the deletion failed. */
  readonly note: (branch: string, deleted: boolean) => Effect.Effect<unknown, unknown>;
}

const PLAIN_FILE_MODE = '100644';

/**
 * The proposal branches of a share. Every function uses only the refs and the objects of the writer clone and never
 * HEAD, the index or the worktree. The caller holds `Lane.network`, so no fetch, push or purge cleanup runs beside it;
 * only `removeSettled` takes it itself, so the other network steps of the share can run between two branches.
 */
export const makeTeamMemoryProposals = (git: ShareGitRunner, purgeGit: PurgeGit) => {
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

  /** The fetched branches: all of them, or with `share` only the ones whose last commit it has, or has not. */
  const list = (lane: Lane, filter?: '--merged' | '--no-merged', share = '') =>
    Effect.map(
      run(lane, [
        'for-each-ref',
        '--format=%(objectname) %(refname)',
        ...(filter === undefined ? [] : [`${filter}=${share}`]),
        TRACKING_REFS,
      ]),
      result =>
        EffectArray.map(lines(result.stdout), (line): ProposalBranch => {
          const [tip = '', ref = ''] = EffectString.split(' ')(line);
          return {name: EffectString.replace('refs/remotes/origin/', '')(ref), tip};
        }),
    );

  /** The fetched state of one branch, and the number of branches that wait for a person. */
  const lookUp = (lane: Lane, share: string, name: string) =>
    Effect.gen(function* () {
      const isNamed = (proposal: ProposalBranch) => proposal.name === name;
      const open = yield* list(lane, '--no-merged', share);
      const merged = yield* list(lane, '--merged', share);
      return {
        isOpen: EffectArray.some(open, isNamed),
        /** The last commit of a branch that the share has already. */
        mergedTip: EffectArray.findFirst(merged, isNamed).pipe(Option.getOrUndefined)?.tip,
        openCount: open.length,
      };
    });

  /** The file changes that `diff-tree` gives for `args`. */
  const changedFiles = (lane: Lane, args: readonly string[]) =>
    run(lane, ['diff-tree', '-r', ...GIT_RAW_CHANGES, ...args]).pipe(
      Effect.timeout(PUSHED_READ_TIMEOUT),
      Effect.map(result => parseRawChanges(result.stdout)),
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
          `commit ${PROPOSAL_BUILD_REF}\nmark :1\ncommitter ${committer}\n`,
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
          .pipe(Effect.ensuring(Effect.ignore(git.run(lane.worktree, ['update-ref', '-d', PROPOSAL_BUILD_REF])))),
      );
      if (commit === undefined) return yield* Effect.fail('git-proposal-failed' as const);
      const [change, ...others] = yield* changedFiles(lane, [parent, commit]);
      if (
        change === undefined ||
        others.length > 0 ||
        change.path !== relativePath ||
        change.mode !== PLAIN_FILE_MODE ||
        (!isAbsentBlob(change.oldBlob) && change.oldMode !== PLAIN_FILE_MODE)
      )
        return yield* Effect.fail('proposal-path-refused' as const);
      return commit;
    });

  /**
   * Pushes a proposal branch that is new, or that replaces the merged commit `mergedTip`. A push whose answer was lost
   * moved the branch, so after a failure the remote decides.
   */
  const create = (
    lane: Lane,
    name: string,
    commit: string,
    mergedTip: string | undefined,
  ): Effect.Effect<'ok' | PushFailureClass> =>
    Effect.gen(function* () {
      const pushed = yield* purgeGit.pushWithLease(lane.worktree, name, commit, mergedTip);
      if (pushed.exitCode === 0) return 'ok' as const;
      const found = yield* run(lane, ['ls-remote', '--refs', 'origin', `refs/heads/${name}`]);
      const [tip = ''] = EffectString.split('\t')(found.stdout);
      if (tip !== '' && tip !== mergedTip) return 'ok' as const;
      // Only a rule of the host can refuse a branch that has the expected state.
      return classifyPurgePush(pushed) === 'rule'
        ? ('permanent' as const)
        : classifyPushFailure(`${pushed.stderr}\n${pushed.stdout}`);
    }).pipe(Effect.orElseSucceed(() => 'transient' as const));

  /** Replaces or deletes (`commit` is `undefined`) a branch, only while the remote still has the tip that was read. */
  const replace = (lane: Lane, {name, tip}: ProposalBranch, commit: string | undefined) =>
    purgeGit.pushWithLease(lane.worktree, name, commit, tip).pipe(
      Effect.map(classifyPurgePush),
      Effect.orElseSucceed((): PurgePushOutcome => 'unavailable'),
    );

  /**
   * True when the share has the only changed file of a branch. This covers a branch that a person edited, and a merge
   * that made a new commit.
   */
  const shareHasFile = (lane: Lane, share: string, {tip}: ProposalBranch) =>
    Effect.gen(function* () {
      const [change, ...others] = yield* changedFiles(lane, ['--merge-base', share, tip]);
      if (change === undefined || others.length > 0) return false;
      return (yield* changedFiles(lane, [share, tip, '--', change.path])).length === 0;
    }).pipe(
      catchLogged(`Team memory share ${lane.share}: a proposal branch could not be compared with the share.`, false),
    );

  const onNetwork = <A, E, R>(lane: Lane, effect: Effect.Effect<A, E, R>) =>
    Semaphore.withPermits(lane.network, 1)(effect);

  /**
   * Fetches the proposal branches and deletes each one that the share has already. A purge that takes the share
   * meanwhile decides about every branch itself. A failure waits for the next refresh.
   */
  const removeSettled = (lane: Lane, branch: string) =>
    Effect.gen(function* () {
      // The ref and not its commit, so each step below reads the share head of its own time.
      const share = trackingRef(branch);
      const found = yield* onNetwork(
        lane,
        Effect.gen(function* () {
          const fetched = yield* fetch(lane);
          if (fetched !== 'ok')
            return yield* Effect.logWarning(
              `Team memory share ${lane.share}: the refresh could not read the proposal branches (${fetched}).`,
            );
          return {merged: yield* list(lane, '--merged', share), open: yield* list(lane, '--no-merged', share)};
        }),
      );
      if (found === undefined) return;
      const isMerged = (proposal: ProposalBranch) =>
        Effect.map(list(lane, '--merged', share), merged =>
          EffectArray.some(merged, ({name, tip}) => name === proposal.name && tip === proposal.tip),
        );
      const removeOne = (proposal: ProposalBranch, isSettled: Effect.Effect<boolean, unknown>) =>
        Effect.gen(function* () {
          if (lane.purge !== undefined || !(yield* isSettled)) return;
          const outcome = yield* replace(lane, proposal, undefined);
          yield* outcome === 'ok'
            ? Effect.logInfo(`Team memory share ${lane.share}: ${proposal.name} is merged; the server deleted it.`)
            : Effect.logWarning(
                `Team memory share ${lane.share}: the merged branch ${proposal.name} was not deleted (${outcome}); the next refresh tries again.`,
              );
        });
      for (const proposal of found.merged) yield* onNetwork(lane, removeOne(proposal, isMerged(proposal)));
      for (const proposal of found.open)
        yield* onNetwork(lane, removeOne(proposal, shareHasFile(lane, share, proposal)));
    }).pipe(catchLogged(`Team memory share ${lane.share}: the merged proposals were not cleaned up.`, undefined));

  const countCommits = (lane: Lane, tip: string, without: readonly string[]) =>
    Effect.map(
      run(lane, ['rev-list', '--count', tip, ...EffectArray.map(without, commit => `^${commit}`)]),
      parseGitCount,
    );

  /**
   * The proposal on the new share head, when nothing but its history has to change: one commit that writes one plain
   * memory file, whose replaced version the share still has.
   */
  const rebuilt = (lane: Lane, share: string, tip: string) =>
    Effect.gen(function* () {
      const parent = yield* purgeGit.resolve(lane.worktree, `${tip}^`);
      if (parent === undefined) return undefined;
      const [change, ...others] = yield* changedFiles(lane, [parent, tip]);
      if (change === undefined || others.length > 0 || change.mode !== PLAIN_FILE_MODE) return undefined;
      if ((yield* changedFiles(lane, [parent, share, '--', change.path])).length > 0) return undefined;
      return yield* commitFile(lane, share, change.path, {blob: change.blob});
    }).pipe(Effect.orElseSucceed(() => undefined));

  /**
   * What a purge does with one branch: `keep` it, `delete` it, or `rebuild` it on the new share head. Every file version
   * in its own commits counts, also one that a later commit removed. A branch that cannot be read, or that changes too
   * many files, is deleted. Without a rewrite, the share history holds the text too, so the history does not count.
   */
  const purgeDecision = (lane: Lane, share: string, bases: readonly string[], tip: string, purge: ProposalPurge) =>
    Effect.gen(function* () {
      const before = [share, ...bases];
      const own = yield* purgeGit
        .changes(lane.worktree, [tip, ...EffectArray.map(before, commit => `^${commit}`)], [], '-c')
        .pipe(Effect.timeout(PUSHED_READ_TIMEOUT));
      if (own.length > MAX_CHANGED_FILES || (yield* purge.isPurged(own))) return 'delete' as const;
      if (!purge.rewritten) return 'keep' as const;
      const ownCommits = yield* countCommits(lane, tip, before);
      // Every other commit that the new share history lacks is of the old one, which holds the text.
      if (ownCommits !== undefined && ownCommits === (yield* countCommits(lane, tip, [share]))) return 'keep' as const;
      return ownCommits === 1 ? ('rebuild' as const) : ('delete' as const);
    }).pipe(Effect.orElseSucceed(() => 'delete' as const));

  /**
   * Applies a purge to every fetched proposal branch, after the share branch of the remote has its new history. `again`
   * is true when a branch changed or moved meanwhile, so the caller fetches and looks again. `moved` names the ones
   * that got a new commit, or that the remote had locked, so nothing is decided about them. `refused` names the branches
   * that the remote does not let the server delete: only the operator can do that, so they never hold the purge. An
   * unreachable remote fails with the code of a purge step.
   */
  const applyPurge = (lane: Lane, branch: string, purge: ProposalPurge) =>
    Effect.gen(function* () {
      const share = yield* purgeGit.resolve(lane.worktree, trackingRef(branch));
      if (share === undefined) return yield* Effect.fail('git-proposal-failed' as const);
      // An earlier try of this purge can have removed an old head from the clone. Then no fetched branch has it.
      const bases = EffectArray.filter(
        yield* Effect.forEach(purge.bases, base => purgeGit.resolve(lane.worktree, base)),
        Predicate.isNotUndefined,
      );
      const moved: string[] = [];
      const refused: string[] = [];
      let again = false;
      for (const proposal of yield* list(lane)) {
        const decision = yield* purgeDecision(lane, share, bases, proposal.tip, purge);
        if (decision === 'keep') continue;
        const commit = decision === 'rebuild' ? yield* rebuilt(lane, share, proposal.tip) : undefined;
        let outcome: PurgePushOutcome = commit === undefined ? 'rule' : yield* replace(lane, proposal, commit);
        // One refusal without a rule can be a short failure of the host.
        if (outcome === 'refused') outcome = yield* replace(lane, proposal, commit);
        // A branch that cannot move to the new history is deleted.
        if (outcome === 'refused' || outcome === 'rule') {
          yield* purge.note(proposal.name, true);
          outcome = yield* replace(lane, proposal, undefined);
          if (outcome !== 'ok') yield* purge.note(proposal.name, false);
        }
        if (outcome === 'unavailable') return yield* PurgeGitError.make({message: 'git-remote-unavailable'});
        if (outcome === 'refused' || outcome === 'rule') {
          refused.push(proposal.name);
          yield* Effect.logError(
            `Team memory share ${lane.share}: the remote does not let the server delete ${proposal.name} for a purge.`,
          );
        } else {
          again = true;
          if (outcome === 'lease') moved.push(proposal.name);
        }
      }
      return {again, moved, refused};
    });

  return {applyPurge, commitFile, create, fetch, lookUp, removeSettled, trackingRef};
};

/** True for the failure of a proposal whose path the share cannot take. */
export const isProposalPathRefused = (error: unknown) => Predicate.isString(error) && error === 'proposal-path-refused';
