import {Array as EffectArray, Record as EffectRecord} from 'effect';
import {mkdir, mkdtemp, rm, writeFile} from '@threadnote/testing/node-fs-promises';
import {tmpdir} from '@threadnote/testing/node-os';
import {dirname, join} from '@threadnote/testing/node-path';
import {it as effectIt} from '@effect/vitest';
import {Cause, Effect, Exit, FileSystem, Layer} from 'effect';
import {TestClock} from 'effect/testing';
import {expect, vi} from 'vitest';
import {clearAutoShareStateForTest} from '@threadnote/threadnote/share/index';
import {runShareSync as runShareSyncEffect} from '@threadnote/threadnote/effect/share';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {
  encodeSharePurgeTombstones,
  SHARE_PURGE_TOMBSTONE_FILE,
  sharePurgedVersion,
  sharePurgePathHash,
} from '@threadnote/threadnote/share/purge_tombstone';
import type {ShareTeamConfig, ShareTeamsFile} from '@threadnote/threadnote/types';
import {runCommand} from '@threadnote/threadnote/utils';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {runEffect} from './effect-runtime.js';
import {gitIdentity, gitIn} from './team-memory-server.js';
import {gitLeaks, LEAKED, LEAKED_URI, leaksIn, NEWER_SECRET, SECRET} from './team-memory-purge.js';
import {PROJECT} from './team-memory-writer.js';
import {provideTestLayer} from './effect-layer.js';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

export interface TestShareRepo {
  readonly config: RuntimeConfig;
  readonly home: string;
  readonly remote: string;
  readonly root: string;
  readonly seed: string;
  readonly worktree: string;
}

export async function git(args: readonly string[], cwd?: string): Promise<void> {
  await runEffect(runCommand('git', args, {cwd}));
}

export function canonicalResourceFile(home: string, uri: string): string {
  return join(
    home,
    'data',
    'local',
    ...Effect2.pipe(uri, __effectPipeInput => {
      const __effectPipeStage0 = Effect2.pipe(__effectPipeInput, EffectString.slice('threadnote://'.length));
      const __effectPipeStage1 = Effect2.pipe(__effectPipeStage0, EffectString.split('/'));
      return __effectPipeStage1;
    }),
  );
}

export async function createShareRepo(): Promise<TestShareRepo> {
  const root = await mkdtemp(join(tmpdir(), 'threadnote-share-sync-'));

  const remote = join(root, 'remote.git');
  const seed = join(root, 'seed');
  await mkdir(seed, {recursive: true});
  await git(['init', '--bare', remote]);
  await git(['init'], seed);
  await git(['checkout', '-b', 'main'], seed);
  await git(['config', 'user.email', 'threadnote-test@example.com'], seed);
  await git(['config', 'user.name', 'Threadnote Test'], seed);
  await writeFile(join(seed, 'README.md'), '# Shared memories\n', 'utf8');
  await git(['add', 'README.md'], seed);
  await git(['commit', '-m', 'initial'], seed);
  await git(['remote', 'add', 'origin', remote], seed);
  await git(['push', '-u', 'origin', 'main'], seed);
  await git(['checkout', '-b', 'other'], seed);
  await writeFile(join(seed, 'other.md'), 'other branch\n', 'utf8');
  await git(['add', 'other.md'], seed);
  await git(['commit', '-m', 'other branch'], seed);
  await git(['push', 'origin', 'other'], seed);
  await git(['checkout', 'main'], seed);
  await git(['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main']);

  const home = join(root, 'home');
  const worktree = join(home, 'share', 'worktrees', 'default');
  const gitdir = join(home, 'share', 'teams', 'default.gitdir');
  await mkdir(dirname(worktree), {recursive: true});
  await mkdir(dirname(gitdir), {recursive: true});
  await git(['clone', `--separate-git-dir=${gitdir}`, '--branch', 'main', '--', remote, worktree]);
  await git(['config', 'user.email', 'threadnote-test@example.com'], worktree);
  await git(['config', 'user.name', 'Threadnote Test'], worktree);

  const config: RuntimeConfig = {
    account: 'local',
    agentContextHome: home,
    agentId: 'threadnote',
    manifestPath: join(home, 'seed-manifest.yaml'),
    user: 'denys',
  };
  const teams: ShareTeamsFile = {
    defaultTeam: 'default',
    teams: {
      default: {
        addedAt: new Date(0).toISOString(),
        gitdir,
        name: 'default',
        remote,
        worktree,
      },
    },
    version: 1,
  };
  await mkdir(join(home, 'share'), {recursive: true});
  await writeFile(join(home, 'share', 'teams.json'), `${JSON.stringify(teams, undefined, 2)}\n`, 'utf8');
  return {config, home, remote, root, seed, worktree};
}

export function decodeShareTeamsFile(text: string): ShareTeamsFile {
  const value: unknown = JSON.parse(text);
  if (
    !Effect2.Predicate.isObject(value) ||
    !Effect2.Predicate.isObject(value.teams) ||
    typeof value.version !== 'number'
  ) {
    throw new Error('Expected a valid share teams file.');
  }
  if (value.defaultTeam !== undefined && typeof value.defaultTeam !== 'string') {
    throw new Error('Expected defaultTeam to be a string when present.');
  }
  const teams: Record<string, ShareTeamConfig> = {};
  for (const [name, entry] of EffectRecord.toEntries(value.teams)) {
    if (
      !Effect2.Predicate.isObject(entry) ||
      typeof entry.addedAt !== 'string' ||
      typeof entry.gitdir !== 'string' ||
      typeof entry.name !== 'string' ||
      typeof entry.remote !== 'string' ||
      typeof entry.worktree !== 'string' ||
      (entry.access !== undefined && entry.access !== 'read-only' && entry.access !== 'read-write')
    ) {
      throw new Error(`Expected share team ${name} to contain its required fields.`);
    }
    teams[name] = {
      ...entry,
      addedAt: entry.addedAt,
      gitdir: entry.gitdir,
      name: entry.name,
      remote: entry.remote,
      worktree: entry.worktree,
    };
  }
  return {
    ...(value.defaultTeam === undefined ? {} : {defaultTeam: value.defaultTeam}),
    teams,
    version: value.version,
  };
}

/** A shared memory document. */
export const note = (topic: string, body: string, id = topic) =>
  `MEMORY\nkind: durable\nstatus: active\nvisibility: shared\nproject: ${PROJECT}\ntopic: ${topic}\nmemory_id: tn_${EffectString.replaceAll('-', '_')(id)}\n\n${body}\n`;
export const noteFile = (topic: string) => `durable/projects/${PROJECT}/${topic}.md`;
export const LEAKED_NOTE = note('leaked-note', SECRET);
export const NEWER_LEAKED_NOTE = note('leaked-note', NEWER_SECRET);
export const PURGED_VERSIONS = [LEAKED_NOTE, NEWER_LEAKED_NOTE];

export const tombstonesOf = (versions: readonly string[], relativePath = LEAKED, purgedAt = 1) =>
  encodeSharePurgeTombstones([
    {
      pathHash: sharePurgePathHash(relativePath),
      purgedAt,
      versions: EffectArray.map(versions, content => sharePurgedVersion(LEAKED_URI, content)),
    },
  ]);

/** The text of a failure, or of a defect: a sync also throws. */
export const failureOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.exit(effect), exit => (Exit.isFailure(exit) ? Cause.pretty(exit.cause) : 'no failure'));

export const writeIn = (worktree: string, relativePath: string, content: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const target = join(worktree, relativePath);
    yield* fs.makeDirectory(dirname(target), {recursive: true});
    yield* fs.writeFileString(target, content);
  });

export const commitIn = (worktree: string, message: string, files: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    yield* Effect.forEach(EffectRecord.toEntries(files), ([file, content]) => writeIn(worktree, file, content));
    yield* gitIn(worktree, 'add', '--all');
    yield* gitIn(worktree, 'commit', '--quiet', '-m', message);
  });

/**
 * A laptop that synced the two versions of the leaked note, and the notes of a colleague before and after it. `purge`
 * rewrites the remote as the server does: every commit without the file, then the tombstone, and a forced push.
 */
export const rewriteFixture = Effect.gen(function* () {
  const repo = yield* Effect.acquireRelease(Effect.promise(createShareRepo), ({root}) =>
    Effect.promise(() => rm(root, {force: true, recursive: true})),
  );
  yield* Effect.addFinalizer(() => Effect.sync(clearAutoShareStateForTest));
  const {config, remote, seed, worktree} = repo;
  yield* commitIn(seed, 'before', {
    [noteFile('before-note')]: note('before-note', 'Before.'),
    [noteFile('edited-note')]: note('edited-note', 'Original.'),
    [noteFile('moved-note')]: note('moved-note', 'A note that moves.'),
    [noteFile('deleted-note')]: note('deleted-note', 'A note to delete.'),
  });
  yield* commitIn(seed, 'first version', {[LEAKED]: LEAKED_NOTE});
  yield* commitIn(seed, 'second version', {[LEAKED]: NEWER_LEAKED_NOTE});
  yield* commitIn(seed, 'after', {[noteFile('after-note')]: note('after-note', 'After.')});
  yield* gitIn(seed, 'push', 'origin', 'main');
  yield* runShareSyncEffect(config, {});
  // The first sync of a laptop pushes its .gitignore.
  yield* gitIn(seed, 'pull', '--quiet', '--rebase', 'origin', 'main');
  const rewrite = (relativePath = LEAKED) =>
    runCommand(
      'git',
      ['filter-branch', '--force', '--index-filter', `git rm -q --cached --ignore-unmatch '${relativePath}'`, 'main'],
      {cwd: seed, env: {...process.env, FILTER_BRANCH_SQUELCH_WARNING: '1'}},
    );
  const purge = (tombstones = tombstonesOf(PURGED_VERSIONS), relativePath = LEAKED) =>
    Effect.gen(function* () {
      yield* rewrite(relativePath);
      yield* commitIn(seed, 'cloud: purge a memory', {[SHARE_PURGE_TOMBSTONE_FILE]: tombstones});
      yield* gitIn(seed, 'push', '--force', 'origin', 'main');
    });
  const stored = (relativePath: string) =>
    Effect.flatMap(FileSystem.FileSystem, fs =>
      fs
        .readFileString(
          canonicalResourceFile(repo.home, `threadnote://user/denys/memories/shared/default/${relativePath}`),
        )
        .pipe(Effect.orElseSucceed(() => undefined)),
    );
  expect(yield* stored(LEAKED)).toContain(NEWER_SECRET);
  const sync = (options: Parameters<typeof runShareSyncEffect>[1] = {}) =>
    Effect.map(captureConsole(runShareSyncEffect(config, options)), ({output}) => output);
  const onRemote = (relativePath: string) => gitIn(remote, 'show', `main:${relativePath}`);
  const gitdir = join(repo.home, 'share', 'teams', 'default.gitdir');
  /** The clone is clean and at the remote head, and no object of it or of the remote branch holds the purged text. */
  const expectPurged = Effect.gen(function* () {
    expect(yield* stored(LEAKED)).toBeUndefined();
    expect(yield* gitIn(worktree, 'status', '--porcelain')).toBe('');
    expect(yield* gitIn(worktree, 'rev-parse', 'HEAD')).toBe(yield* gitIn(remote, 'rev-parse', 'main'));
    expect(yield* gitLeaks(worktree, 'all')).toEqual([]);
    expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
    expect(yield* leaksIn(repo.home)).toEqual([]);
  });
  return {...repo, expectPurged, gitdir, onRemote, purge, rewrite, stored, sync};
});

export const rewriteTest = <A, E>(
  name: string,
  test: (
    fixture: Effect.Success<typeof rewriteFixture>,
  ) => Effect.Effect<A, E, Effect.Services<typeof rewriteFixture> | Layer.Success<typeof ApplicationLayer>>,
) =>
  effectIt.effect(name, () =>
    Effect.flatMap(rewriteFixture, test).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

/**
 * Runs the Git commands that a message prints, exactly as printed except for the addresses. The shell starts in `root`.
 */
export const runPrinted = (root: string, message: string, oldAddress: string, newAddress: string) =>
  Effect.forEach(
    EffectArray.filter(
      EffectArray.map([...EffectString.matchAll(/`([^`]+)`/gu)(message)], ([, command = '']) => command),
      EffectString.startsWith('git '),
    ),
    command =>
      Effect.as(
        runCommand(
          'sh',
          [
            '-c',
            Effect2.pipe(
              command,
              EffectString.replace('<old address>', oldAddress),
              EffectString.replace('<new address>', newAddress),
            ),
          ],
          {cwd: root},
        ),
        command,
      ),
  );

/** Another bare remote with a clone in `other`, which has one commit. */
export const otherRemote = (root: string, pushed: boolean) =>
  Effect.gen(function* () {
    const other = join(root, 'other');
    yield* gitIn(root, 'init', '--quiet', '--bare', '--initial-branch=main', 'other.git');
    yield* gitIn(root, 'clone', '--quiet', `${other}.git`, 'other');
    yield* gitIdentity(other);
    yield* commitIn(other, 'initial', {'NOTES.txt': 'A new repository.\n'});
    if (pushed) yield* gitIn(other, 'push', '--quiet', 'origin', 'HEAD:main');
    return `${other}.git`;
  });

/** The recorded hash of the remote URL in a listed Git configuration. */
export const hashOf = (config: string) => /^threadnote\.shareremotehash=(.+)$/mu.exec(config)?.[1];

export const SYSTEM_PATH = process.env.PATH ?? '';
export const withEnvironment = <A, E, R>(name: string, value: string, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => vi.stubEnv(name, value)),
    () => effect,
    () => Effect.sync(() => vi.unstubAllEnvs()),
  );

/** Everything of a clone that a refused address must leave as it was. */
export const cloneState = ({config, worktree}: Effect.Success<typeof rewriteFixture>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return {
      config: yield* gitIn(worktree, 'config', '--local', '--list'),
      head: yield* gitIn(worktree, 'reflog', 'show', '--format=%H', 'HEAD'),
      refs: yield* gitIn(worktree, 'for-each-ref'),
      status: yield* gitIn(worktree, 'status', '--porcelain'),
      teams: yield* fs.readFileString(join(config.agentContextHome, 'share', 'teams.json')),
      tracking: yield* gitIn(worktree, 'reflog', 'show', '--format=%H', 'refs/remotes/origin/main'),
    };
  });
export const mirror = (root: string, from: string, name: string) =>
  Effect.as(gitIn(root, 'clone', '--quiet', '--mirror', from, name), join(root, name));
