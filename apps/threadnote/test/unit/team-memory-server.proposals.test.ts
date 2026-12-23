import {it as effectIt} from '@effect/vitest';
import {
  Array as EffectArray,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Order,
  Path,
  Predicate,
  String as EffectString,
} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {EffectMcpServerRegistry} from '@threadnote/threadnote/effect/ai/mcp';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {registerTeamMemoryTools} from '@threadnote/threadnote/mcp/server/index';
import {sharePurgedVersion, sharePurgePathHash} from '@threadnote/threadnote/share/purge_tombstone';
import {teamMemoryScope} from '@threadnote/threadnote/team_memory_server/access';
import {
  DEFAULT_TEAM_MEMORY_LIMITS,
  type TeamMemoryShareRight,
  teamMemoryPersonIdentity,
} from '@threadnote/threadnote/team_memory_server/config';
import {makeTeamMemoryMetrics} from '@threadnote/threadnote/team_memory_server/metrics';
import {makeTeamMemoryPurgeRegistry} from '@threadnote/threadnote/team_memory_server/purge_registry';
import {makeTeamMemoryWriter} from '@threadnote/threadnote/team_memory_server/write_pipeline';
import {runCommand} from '@threadnote/threadnote/utils';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {gitIn, gitResult, makeBareShareRemote, useServerGitIdentity} from '../helpers/team-memory-server.js';
import {
  makeControlledGit,
  noAnswer,
  PROJECT,
  ROOT,
  SEED,
  SHARE,
  structured,
  USER,
} from '../helpers/team-memory-writer.js';

const LOST_ANSWER = gitResult('', 1, 'fatal: the remote end hung up unexpectedly');
const UNREACHABLE = gitResult('', 128, 'fatal: unable to access remote: Could not resolve host');
/** The documented limit of open proposals in one share. */
const OPEN_LIMIT = 100;
const PURGED_TEXT = 'The staging password policy changed.';

/** A writer over a clone of a bare remote. The share accepts only proposals unless `policy` says otherwise. */
const startProposals = Effect.fnUntraced(function* (
  options: {
    readonly burst?: number;
    readonly policy?: {readonly remoteProposals?: boolean; readonly remoteWrites?: boolean};
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-proposals-'});
  yield* useServerGitIdentity(root);
  const remote = yield* makeBareShareRemote(root, SHARE, SEED);
  const home = path.join(root, 'home');
  const worktree = path.join(home, 'shared', SHARE);
  yield* fs.makeDirectory(path.dirname(worktree), {recursive: true});
  yield* runCommand('git', ['clone', '--quiet', remote, worktree]);
  const runtime = {
    account: 'local',
    agentContextHome: home,
    agentId: 'threadnote',
    manifestPath: path.join(home, 'manifest.yaml'),
    user: USER,
  };
  const git = yield* makeControlledGit;
  const purges = yield* makeTeamMemoryPurgeRegistry;
  const writer = yield* makeTeamMemoryWriter({
    batchWindowMilliseconds: 0,
    git: git.runner,
    indexUpdate: () => Effect.succeed({state: 'current' as const}),
    metrics: makeTeamMemoryMetrics(),
    purges,
    runtime,
    shares: [{id: SHARE, worktree}],
    writeRate: {durableWriteBurst: options.burst ?? 10, durableWritesPerMinute: 1},
  });
  const config = {
    limits: DEFAULT_TEAM_MEMORY_LIMITS,
    shares: [{id: SHARE, ...(options.policy ?? {remoteProposals: true})}],
  };
  const registry = new EffectMcpServerRegistry();
  registerTeamMemoryTools(registry, runtime, {
    label: 'Team memory',
    resolve: identity => Effect.succeed(teamMemoryScope(config, USER, identity)),
    writer,
  });
  const remember = (args: Readonly<Record<string, unknown>> = {}, right: TeamMemoryShareRight = 'propose') =>
    Effect.map(
      registry.invokeTool(
        'remember_context',
        {
          kind: 'durable',
          project: PROJECT,
          share: SHARE,
          text: 'The cache evicts after ten minutes.',
          topic: 'cache',
          ...args,
        },
        {
          identity: teamMemoryPersonIdentity(config, {}, {handoffs: 'none', label: 'alice', shares: {[SHARE]: right}}),
          transport: 'http',
        },
      ),
      structured,
    );
  /** The branches of the remote other than the share branch. */
  const branches = Effect.map(
    gitIn(remote, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/threadnote'),
    listed => EffectArray.filter(EffectString.split('\n')(listed), Predicate.isTruthy),
  );
  return {branches, git, purges, remember, remote, worktree, writer};
});

const seedHash = Effect.fnUntraced(function* (remember: Effect.Success<ReturnType<typeof startProposals>>['remember']) {
  // A replacement without the version that it replaces is refused, and the refusal names the current version.
  const refused = yield* remember({text: 'The train leaves on Friday.', topic: 'release-train'});
  expect(refused).toMatchObject({failureCode: 'memory-conflict', share: SHARE});
  return String(refused.contentHash);
});

describe('team memory proposals', () => {
  effectIt.effect('the write right and the propose right propose where the share accepts only proposals', () =>
    Effect.gen(function* () {
      const {branches, remember, remote} = yield* startProposals();
      const byWriter = yield* remember({}, 'write');
      expect(byWriter).toMatchObject({
        memoryUri: `${ROOT}/durable/projects/${PROJECT}/cache.md`,
        share: SHARE,
        state: 'proposed',
      });
      expect(byWriter.branch).toMatch(/^threadnote\/proposal\/[0-9a-f]{32}$/u);
      expect((yield* remember()).branch).toBe(byWriter.branch);
      expect(yield* remember({}, 'read')).toEqual({failureCode: 'token-read-only', retrySafe: false, share: SHARE});
      expect(yield* branches).toEqual([byWriter.branch]);
      // Nothing outside the memory file names a person: the commit has the author of every other server commit.
      const commit = yield* gitIn(remote, 'log', '-1', '--format=%an|%cn|%B', String(byWriter.branch));
      expect(commit).toBe(`team-memory[bot]|team-memory[bot]|cloud: propose durable/projects/${PROJECT}/cache.md`);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('the same proposal gives one branch: later, without a topic, and after a lost push answer', () =>
    Effect.gen(function* () {
      const {branches, git, remember} = yield* startProposals();
      const first = yield* remember();
      yield* TestClock.adjust('3 hours');
      expect(yield* remember()).toEqual(first);
      expect(git.state.pushes).toHaveLength(1);

      const untitled = yield* remember({topic: ''});
      yield* TestClock.adjust('3 hours');
      expect(yield* remember({topic: ''})).toEqual(untitled);
      expect(untitled.branch).not.toBe(first.branch);

      // The push reached the remote, but its answer did not come back.
      git.state.onPush = (args, worktree) =>
        Effect.as(Effect.orDie(git.real.run(worktree, args, undefined)), LOST_ANSWER);
      const lost = {text: 'The cache evicts after one hour.', topic: 'cache-lost'};
      expect(yield* remember(lost)).toMatchObject({state: 'proposed'});
      // The check after the lost answer fails too, so only the second attempt finds the branch.
      git.state.onRun = args => (args[0] === 'ls-remote' ? Effect.succeed(UNREACHABLE) : noAnswer);
      const unknown = {text: 'The cache evicts after two hours.', topic: 'cache-unknown'};
      expect(yield* remember(unknown)).toMatchObject({failureCode: 'proposal-not-pushed', retrySafe: true});
      git.state.onRun = undefined;
      git.state.onPush = undefined;
      expect(yield* remember(unknown)).toMatchObject({state: 'proposed'});
      expect(git.state.pushes).toHaveLength(4);
      expect(yield* branches).toHaveLength(4);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a replacement names the current version, and content that the share has gives unchanged', () =>
    Effect.gen(function* () {
      const {branches, remember, remote} = yield* startProposals();
      const current = yield* seedHash(remember);
      const train = {topic: 'release-train'};
      expect(
        yield* remember({
          ...train,
          expectedContentHash: current,
          text: 'The mobile release train leaves every Thursday at noon.',
        }),
      ).toMatchObject({share: SHARE, unchanged: true});
      expect(
        yield* remember({
          ...train,
          expectedContentHash: EffectString.repeat(64)('0'),
          text: 'The train leaves on Friday.',
        }),
      ).toMatchObject({contentHash: current, failureCode: 'memory-conflict'});
      expect(yield* branches).toEqual([]);
      const replacement = yield* remember({
        expectedContentHash: current,
        replaceUri: `${ROOT}/durable/projects/${PROJECT}/release-train.md`,
        text: 'The train leaves on Friday.',
        ...train,
      });
      expect(replacement).toMatchObject({state: 'proposed'});
      const proposed = yield* gitIn(
        remote,
        'show',
        `${String(replacement.branch)}:durable/projects/${PROJECT}/release-train.md`,
      );
      // The proposal keeps the identity of the memory that it replaces.
      expect(proposed).toContain('memory_id: tn_mobile_release_train');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a proposal that the server must refuse makes no branch', () =>
    Effect.gen(function* () {
      const {branches, git, purges, remember, writer} = yield* startProposals();
      const purgedPath = `durable/projects/${PROJECT}/old-note.md`;
      purges.set({
        done: ['drained', 'deleted', 'pushed', 'cleaned', 'objects'],
        entries: [
          {
            pathHash: sharePurgePathHash(purgedPath),
            versions: [
              sharePurgedVersion(
                `${ROOT}/${purgedPath}`,
                `MEMORY\nkind: durable\nstatus: active\nproject: ${PROJECT}\ntopic: old-note\n\n${PURGED_TEXT}\n`,
              ),
            ],
          },
        ],
        id: 'tp-000000000000000000000000',
        kind: 'durable',
        mode: 'versions',
        outcome: 'success',
        share: SHARE,
        startedAt: 0,
        trigger: 'operator',
        uriHash: 'hash',
      });
      purges.arm('tp-000000000000000000000000');
      const token = EffectString.concat('ghp_', EffectString.repeat(36)('a'));
      const refusals = [
        ['a secret', {text: `The deploy token is ${token}.`}, 'write-rejected'],
        ['a purged text', {text: PURGED_TEXT, topic: 'new-note'}, 'content-purged'],
        ['a path outside the memories', {replaceUri: `${ROOT}/README.md`}, 'write-rejected'],
        ['a status without a shared path', {status: 'archived'}, 'write-rejected'],
        ['another share', {share: 'finance'}, 'share-not-allowed'],
      ] as const;
      for (const [name, args, failureCode] of refusals) {
        const refused = yield* remember(args);
        expect(refused, name).toMatchObject({failureCode});
        expect(JSON.stringify(refused), name).not.toContain(token);
      }
      const lane = writer.purgeAccess.lane(SHARE);
      if (lane === undefined) return yield* Effect.die(new Error('The share is not served.'));
      lane.purge = {id: 'tp-1', phase: 'draining'};
      expect(yield* remember()).toMatchObject({failureCode: 'share-purging', retrySafe: true});
      lane.purge = undefined;
      // A purge that takes the share while the proposal waits for the remote.
      git.state.onFetch = Effect.sync(() => {
        lane.purge = {id: 'tp-2', phase: 'draining'};
      });
      expect(yield* remember()).toMatchObject({failureCode: 'share-purging', retrySafe: true});
      git.state.onFetch = Effect.void;
      lane.purge = undefined;
      expect(yield* branches).toEqual([]);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a path below a file of the share is refused, and a rule of the host is final', () =>
    Effect.gen(function* () {
      const {branches, git, remember, remote, worktree} = yield* startProposals();
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(`${worktree}/durable/projects/${PROJECT}-file`, 'A file where a project would be.\n');
      yield* gitIn(worktree, 'add', '.');
      yield* gitIn(worktree, 'commit', '--quiet', '-m', 'a file');
      yield* gitIn(worktree, 'push', '--quiet', 'origin', 'HEAD:main');
      expect(yield* remember({project: `${PROJECT}-file`})).toMatchObject({failureCode: 'write-rejected'});
      yield* fs.writeFileString(`${remote}/hooks/pre-receive`, '#!/bin/sh\necho "GH013: rule"\nexit 1\n');
      yield* fs.chmod(`${remote}/hooks/pre-receive`, 0o755);
      expect(yield* remember()).toMatchObject({failureCode: 'proposal-rejected', retrySafe: false});
      expect(git.state.pushes).toHaveLength(1);
      expect(yield* branches).toEqual([]);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a changed keyword, reference or outcome is another proposal, also for a memory of the share', () =>
    Effect.gen(function* () {
      const {branches, remember, remote} = yield* startProposals({burst: 40});
      const variants = [
        {},
        {keywords: ['eviction']},
        {references: [`${ROOT}/durable/projects/${PROJECT}/release-train.md`]},
        {outcome: {attempted: 'A shorter time', result: 'failed'}},
        {outcome: {attempted: 'A shorter time', result: 'succeeded'}},
      ];
      const names: unknown[] = [];
      for (const variant of variants) {
        const receipt = yield* remember(variant);
        expect(receipt).toMatchObject({state: 'proposed'});
        names.push(receipt.branch);
        expect(yield* remember(variant)).toEqual(receipt);
      }
      expect(new Set(names).size).toBe(variants.length);
      expect(yield* branches).toHaveLength(variants.length);

      const replacement = {
        expectedContentHash: yield* seedHash(remember),
        text: 'The mobile release train leaves every Thursday at noon.',
        topic: 'release-train',
      };
      expect(yield* remember(replacement)).toMatchObject({unchanged: true});
      for (const variant of variants.slice(1)) {
        const {branch, state} = yield* remember({...replacement, ...variant});
        expect(state).toBe('proposed');
        expect(yield* gitIn(remote, 'diff', '--name-only', `main...${String(branch)}`)).toBe(
          `durable/projects/${PROJECT}/release-train.md`,
        );
      }
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect(
    'a corrected topic or project of a memory is another proposal, not the first one or `unchanged`',
    () =>
      Effect.gen(function* () {
        const {branches, remember, remote} = yield* startProposals({burst: 40});
        const file = `durable/projects/${PROJECT}/release-train.md`;
        const replacement = {expectedContentHash: yield* seedHash(remember), replaceUri: `${ROOT}/${file}`};
        const current = {...replacement, text: 'The mobile release train leaves every Thursday at noon.'};
        expect(yield* remember({...current, topic: 'release-train'})).toMatchObject({unchanged: true});
        // Without a topic, the call asks for no other one.
        expect(yield* remember({...current, topic: ''})).toMatchObject({unchanged: true});
        for (const text of [current.text, 'The train leaves on Friday.'])
          for (const [field, value] of [
            ['topic', 'departures'],
            ['topic', 'arrivals'],
            // A file path has the same name for both.
            ['topic', 'план'],
            ['topic', 'тема'],
            ['project', 'web-app'],
          ] as const) {
            const {branch, state} = yield* remember({...replacement, text, topic: 'release-train', [field]: value});
            expect(state).toBe('proposed');
            expect(yield* gitIn(remote, 'show', `${String(branch)}:${file}`)).toContain(`\n${field}: ${value}\n`);
          }
        const {branch} = yield* remember({...current, topic: 'Departures'});
        expect(yield* gitIn(remote, 'show', `${String(branch)}:${file}`)).toContain('\ntopic: departures\n');
        expect(yield* branches).toHaveLength(10);
      }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a replacement keeps the keywords of the remote version, not of the older store', () =>
    Effect.gen(function* () {
      const {remember, remote, worktree} = yield* startProposals();
      const fs = yield* FileSystem.FileSystem;
      const file = `durable/projects/${PROJECT}/release-train.md`;
      const expectedContentHash = yield* seedHash(remember);
      const withKeyword = EffectString.replace('topic: release-train\n', 'topic: release-train\nkeywords: departure\n');
      yield* fs.writeFileString(`${worktree}/${file}`, withKeyword(SEED));
      yield* gitIn(worktree, 'commit', '--quiet', '-am', 'a keyword');
      yield* gitIn(worktree, 'push', '--quiet', 'origin', 'HEAD:main');
      const {branch} = yield* remember({
        expectedContentHash,
        replaceUri: `${ROOT}/${file}`,
        text: 'The train leaves on Friday.',
        topic: 'release-train',
      });
      expect(yield* gitIn(remote, 'show', `${String(branch)}:${file}`)).toContain('keywords: departure\n');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a branch that a person makes before the first push stays as it is', () =>
    Effect.gen(function* () {
      const {git, remember, remote} = yield* startProposals();
      const services = yield* Effect.context<Effect.Services<ReturnType<typeof gitIn>>>();
      let theirs = '';
      git.state.onPush = args =>
        gitIn(remote, 'rev-parse', 'main').pipe(
          Effect.tap(commit =>
            gitIn(
              remote,
              'update-ref',
              EffectArray.lastNonEmpty(['', ...EffectString.split(':')(args.at(-1) ?? '')]),
              commit,
            ),
          ),
          Effect.map(commit => {
            theirs = commit;
            return undefined;
          }),
          Effect.provideContext(services),
          Effect.orDie,
        );
      const {branch} = yield* remember();
      expect(theirs).not.toBe('');
      expect(yield* gitIn(remote, 'rev-parse', String(branch))).toBe(theirs);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a merged branch gets a new commit when the share lost the content again', () =>
    Effect.gen(function* () {
      const {branches, remember, remote, worktree} = yield* startProposals();
      const {branch} = yield* remember();
      const file = `durable/projects/${PROJECT}/cache.md`;
      yield* gitIn(worktree, 'merge', '--quiet', '--ff-only', `origin/${String(branch)}`);
      yield* gitIn(worktree, 'rm', '--quiet', file);
      yield* gitIn(worktree, 'commit', '--quiet', '-m', 'remove the note');
      yield* gitIn(worktree, 'push', '--quiet', 'origin', 'HEAD:main');
      expect(yield* remember()).toMatchObject({branch, state: 'proposed'});
      expect(yield* gitIn(remote, 'diff', '--name-status', `main...${String(branch)}`)).toBe(`A\t${file}`);
      expect(yield* branches).toEqual([branch]);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a share takes a limited number of open proposals', () =>
    Effect.gen(function* () {
      const {branches, remember, remote} = yield* startProposals();
      const known = yield* remember();
      const tip = yield* gitIn(remote, 'rev-parse', String(known.branch));
      for (let index = 1; index < OPEN_LIMIT; index += 1)
        yield* gitIn(remote, 'update-ref', `refs/heads/threadnote/proposal/${index}`, tip);
      // A merged branch waits for no person.
      yield* gitIn(remote, 'update-ref', 'refs/heads/threadnote/proposal/merged', 'main');
      expect(yield* remember({topic: 'second'})).toMatchObject({failureCode: 'too-many-proposals', retrySafe: false});
      expect(yield* branches).toHaveLength(OPEN_LIMIT + 1);
      expect(yield* remember()).toEqual(known);
      yield* gitIn(remote, 'update-ref', '-d', 'refs/heads/threadnote/proposal/1');
      expect(yield* remember({topic: 'second'})).toMatchObject({state: 'proposed'});
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect(
    'the cleanup skips a branch that takes too long to compare, and stops while a purge holds the share',
    () =>
      Effect.gen(function* () {
        const {branches, git, remember, remote, worktree, writer} = yield* startProposals();
        const {lane: laneOf, proposals} = writer.purgeAccess;
        const lane = laneOf(SHARE);
        if (lane === undefined) return yield* Effect.die(new Error('The share is not served.'));
        const both = EffectArray.sort(
          [String((yield* remember()).branch), String((yield* remember({topic: 'second'})).branch)],
          Order.String,
        );
        const [unreadable = ''] = both;
        // The share gets the file of each branch in a new commit, as a squash merge makes it.
        for (const name of both) yield* gitIn(worktree, 'checkout', `origin/${name}`, '--', 'durable');
        yield* gitIn(worktree, 'commit', '--quiet', '-m', 'squash');
        yield* gitIn(worktree, 'push', '--quiet', 'origin', 'HEAD:main');

        git.state.onFetch = Effect.sync(() => {
          lane.purge = {id: 'tp-1', phase: 'draining'};
        });
        yield* proposals.removeSettled(lane, 'main');
        expect(yield* branches).toEqual(both);

        git.state.onFetch = Effect.void;
        lane.purge = undefined;
        const tip = yield* gitIn(remote, 'rev-parse', unreadable);
        const comparing = yield* Deferred.make<void>();
        git.state.onRun = args =>
          args[0] === 'diff-tree' && args.includes(tip)
            ? Effect.andThen(Deferred.succeed(comparing, undefined), Effect.never)
            : noAnswer;
        const cleanup = yield* Effect.forkChild(proposals.removeSettled(lane, 'main'));
        yield* Deferred.await(comparing);
        yield* TestClock.adjust('10 seconds');
        yield* Fiber.join(cleanup);
        expect(yield* branches).toEqual([unreadable]);
      }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a refusal after a fetch uses the rate limit, and a stuck share refuses before it', () =>
    Effect.gen(function* () {
      const {branches, git, remember, writer} = yield* startProposals({burst: 1});
      const lane = writer.purgeAccess.lane(SHARE);
      if (lane === undefined) return yield* Effect.die(new Error('The share is not served.'));
      const fetches = git.state.fetches;
      lane.permanentFailure = 'permanent-error';
      expect(yield* remember()).toMatchObject({failureCode: 'share-stuck'});
      expect(git.state.fetches).toBe(fetches);
      lane.permanentFailure = undefined;
      yield* seedHash(remember);
      expect(yield* remember()).toMatchObject({failureCode: 'busy', retrySafe: true});
      expect(git.state.fetches).toBe(fetches + 1);
      expect(yield* branches).toEqual([]);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
