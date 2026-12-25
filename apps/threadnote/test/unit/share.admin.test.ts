import {Array as EffectArray, Schema, String as EffectString} from 'effect';
import {access, mkdir, mkdtemp, readFile, rm, symlink, writeFile} from '@threadnote/testing/node-fs-promises';
import {tmpdir} from '@threadnote/testing/node-os';
import {join} from '@threadnote/testing/node-path';
import {it as effectIt} from '@effect/vitest';
import {Deferred, Effect, Fiber} from 'effect';
import {TestClock} from 'effect/testing';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {clearAutoShareStateForTest, publishShareGitChange} from '@threadnote/threadnote/share/index';
import {
  runShareRemove as runShareRemoveEffect,
  runShareRename as runShareRenameEffect,
  runShareSetUrl as runShareSetUrlEffect,
  syncSharedReposBeforeAgentRead,
} from '@threadnote/threadnote/effect/share';
import type {CommandResult} from '@threadnote/platform/command';
import type {ShareRuntime} from '@threadnote/threadnote/types';
import * as utils from '@threadnote/threadnote/utils';
import {runEffect} from '../helpers/effect-runtime.js';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {provideTestLayer} from '../helpers/effect-layer.js';

const runShareRemove = (...args: Parameters<typeof runShareRemoveEffect>) => runEffect(runShareRemoveEffect(...args));
const runShareRename = (...args: Parameters<typeof runShareRenameEffect>) => runEffect(runShareRenameEffect(...args));
const runShareSetUrl = (...args: Parameters<typeof runShareSetUrlEffect>) => runEffect(runShareSetUrlEffect(...args));

vi.mock('@threadnote/threadnote/utils', async importOriginal => {
  const actual = await importOriginal<typeof import('@threadnote/threadnote/utils')>();
  return {
    ...actual,
    requiredExecutable: vi.fn().mockReturnValue(Effect.succeed('git')),
    runCommand: vi.fn(),
    sleep: vi.fn().mockReturnValue(Effect.void),
  };
});

const ok = (stdout = ''): CommandResult => ({exitCode: 0, stderr: '', stdout});
/** Git in the share of `makeRuntime`; a command without an answer here prints nothing. */
const gitAnswer = (args: readonly string[]) =>
  ok(
    args.includes('--absolute-git-dir')
      ? join(args[1], '..', '..', 'teams', 'default.gitdir')
      : args[2] === 'config'
        ? 'remote.origin.url git@example.com:old/memories.git\n'
        : args.includes('rev-list') && args.includes('--not')
          ? '0\n'
          : args.includes('ls-remote')
            ? `${EffectString.repeat(40)('b')}\trefs/heads/main\n`
            : args.includes('merge-base')
              ? `${EffectString.repeat(40)('b')}\n`
              : args[2] === 'for-each-ref'
                ? `*${EffectString.repeat(40)('a')} refs/heads/main refs/remotes/origin/main\n ${EffectString.repeat(40)('a')} refs/remotes/origin/main \n`
                : '',
  );
const sharedMemory = 'MEMORY\nkind: durable\nstatus: active\nvisibility: shared\n\nBody\n';

async function makeRuntime(): Promise<ShareRuntime> {
  const home = await mkdtemp(join(tmpdir(), 'threadnote-share-admin-'));
  const worktree = join(home, 'share', 'worktrees', 'default');
  const gitdir = join(home, 'share', 'teams', 'default.gitdir');
  await mkdir(join(worktree, 'durable', 'projects', 'threadnote'), {recursive: true});
  await mkdir(gitdir, {recursive: true});
  await writeFile(join(worktree, 'durable', 'projects', 'threadnote', 'manager.md'), sharedMemory);
  const canonical = join(
    home,
    'data',
    'local',
    'user',
    'denys',
    'memories',
    'shared',
    'default',
    'durable',
    'projects',
    'threadnote',
  );
  await mkdir(canonical, {recursive: true});
  await writeFile(join(canonical, 'manager.md'), sharedMemory);
  await mkdir(join(home, 'share'), {recursive: true});
  await writeFile(
    join(home, 'share', 'teams.json'),
    `${JSON.stringify(
      {
        defaultTeam: 'default',
        teams: {
          default: {
            addedAt: '2026-06-05T00:00:00.000Z',
            gitdir,
            name: 'default',
            remote: 'git@example.com:old/memories.git',
            worktree,
          },
        },
        version: 1,
      },
      undefined,
      2,
    )}\n`,
  );
  return {account: 'local', agentContextHome: home, agentId: 'threadnote', user: 'denys'};
}

async function readTeams(config: ShareRuntime): Promise<ShareTeamsProjection> {
  const value: unknown = JSON.parse(await readFile(join(config.agentContextHome, 'share', 'teams.json'), 'utf8'));
  if (!isShareTeamsProjection(value)) throw new Error('The share administration file is missing its team projection.');
  return value;
}

interface ShareTeamsProjection {
  readonly defaultTeam?: string;
  readonly teams: Readonly<
    Record<string, {readonly name?: string; readonly remote?: string; readonly worktree?: string}>
  >;
}

const ShareTeamsProjectionSchema = Schema.StructWithRest(
  Schema.Struct({
    defaultTeam: Schema.optionalKey(Schema.String),
    teams: Schema.Record(
      Schema.String,
      Schema.Struct({
        name: Schema.optionalKey(Schema.String),
        remote: Schema.optionalKey(Schema.String),
        worktree: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);

function isShareTeamsProjection(value: unknown): value is ShareTeamsProjection {
  return Schema.is(ShareTeamsProjectionSchema)(value);
}

describe('share administration', () => {
  const homes: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    clearAutoShareStateForTest();
    vi.mocked(utils.requiredExecutable).mockReturnValue(Effect.succeed('git'));
    vi.mocked(utils.runCommand).mockImplementation((_executable, args) => Effect.succeed(gitAnswer(args)));
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    clearAutoShareStateForTest();
    vi.restoreAllMocks();
    await Promise.all(EffectArray.map(homes.splice(0), home => rm(home, {force: true, recursive: true})));
  });

  it('renames a share team, moves its worktree/gitdir, and updates teams.json', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);

    await runShareRename(config, {team: 'default', to: 'friends'});

    const teams = await readTeams(config);
    expect(teams.defaultTeam).toBe('friends');
    expect(teams.teams.friends?.name).toBe('friends');
    expect(teams.teams.friends?.worktree).toBe(join(config.agentContextHome, 'share', 'worktrees', 'friends'));
    expect(teams.teams.default).toBeUndefined();
    await access(join(config.agentContextHome, 'share', 'worktrees', 'friends'));
    await access(join(config.agentContextHome, 'data', 'local', 'user', 'denys', 'memories', 'shared', 'friends'));
    await expect(
      access(join(config.agentContextHome, 'data', 'local', 'user', 'denys', 'memories', 'shared', 'default')),
    ).rejects.toThrow();
    await access(join(config.agentContextHome, 'share', 'teams', 'friends.gitdir'));
  });

  it('reports a committed rename with a recovery warning when post-commit reindex fails', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    await writeFile(
      join(config.agentContextHome, 'share', 'worktrees', 'default', 'durable', 'projects', 'threadnote', 'manager.md'),
      `${sharedMemory}\nAKIAABCDEFGHIJKLMNOP\n`,
    );

    const result = await runShareRenameEffect(config, {team: 'default', to: 'friends'}).pipe(captureConsole, runEffect);

    const teams = await readTeams(config);
    expect(teams.teams.friends?.name).toBe('friends');
    expect(teams.teams.default).toBeUndefined();
    await access(join(config.agentContextHome, 'data', 'local', 'user', 'denys', 'memories', 'shared', 'default'));
    expect(result.output).toContain('The rename is committed, but shared-context reindex did not complete');
    expect(result.output).toContain('threadnote share sync --team friends');
  });

  it('changes the configured remote URL and verifies it with fetch', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);

    await runShareSetUrl(config, 'git@example.com:new/memories.git', {team: 'default'});

    const teams = await readTeams(config);
    expect(teams.teams.default?.remote).toBe('git@example.com:new/memories.git');
    expect(
      EffectArray.some(
        vi.mocked(utils.runCommand).mock.calls,
        ([executable, args]) =>
          executable === 'git' &&
          args[0] === '-C' &&
          args[2] === 'remote' &&
          args[3] === 'set-url' &&
          args[5] === '--' &&
          args[6] === 'git@example.com:new/memories.git',
      ),
    ).toBe(true);
    expect(
      EffectArray.some(
        vi.mocked(utils.runCommand).mock.calls,
        ([executable, args]) => executable === 'git' && args.includes('fetch'),
      ),
    ).toBe(true);
  });

  it('uses a literal path separator for git rm during shared deletions', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);

    await runEffect(
      publishShareGitChange(join(config.agentContextHome, 'share-worktree'), '-dash.md', 'remove dash', {
        push: false,
        verb: 'rm',
      }),
    );

    expect(vi.mocked(utils.runCommand)).toHaveBeenCalledWith(
      'git',
      ['-C', join(config.agentContextHome, 'share-worktree'), 'rm', '--', '-dash.md'],
      {allowFailure: true},
    );
  });

  it('skips a scoped commit when every ignored removal path is already absent', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    vi.mocked(utils.runCommand).mockImplementation((_executable, args) => {
      if (args.includes('diff')) return Effect.succeed(ok(''));
      return Effect.succeed(ok());
    });

    const preview = await publishShareGitChange(
      join(config.agentContextHome, 'share-worktree'),
      ['durable/missing-a.md', 'durable/missing-b.md'],
      'remove missing memories',
      {dryRun: true, ignoreMissingRemovePaths: true, push: false, verb: 'rm'},
    ).pipe(captureConsole, runEffect);

    const messages = await runEffect(
      publishShareGitChange(
        join(config.agentContextHome, 'share-worktree'),
        ['durable/missing-a.md', 'durable/missing-b.md'],
        'remove missing memories',
        {ignoreMissingRemovePaths: true, push: false, verb: 'rm'},
      ),
    );

    expect(preview.output).toContain('Would inspect requested paths staged by the planned git rm.');
    expect(preview.output).toContain(
      'Would commit only concrete staged requested paths with message: remove missing memories; would skip the commit when none remain.',
    );
    expect(preview.output).not.toContain('git commit');
    expect(messages).toContain('git commit: nothing to commit (requested paths already absent)');
    expect(EffectArray.some(vi.mocked(utils.runCommand).mock.calls, ([, args]) => args.includes('commit'))).toBe(false);
  });

  it('commits only staged members of a mixed ignored-removal path set', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const existing = 'durable/existing.md';
    const missing = 'durable/missing.md';
    vi.mocked(utils.runCommand).mockImplementation((_executable, args) => {
      if (args.includes('diff')) return Effect.succeed(ok(`${existing}\0`));
      if (args.includes('commit')) return Effect.succeed(ok('[main abc123] remove existing'));
      return Effect.succeed(ok());
    });

    const preview = await publishShareGitChange(
      join(config.agentContextHome, 'share-worktree'),
      [existing, missing],
      'remove memories',
      {dryRun: true, ignoreMissingRemovePaths: true, push: false, verb: 'rm'},
    ).pipe(captureConsole, runEffect);

    await runEffect(
      publishShareGitChange(join(config.agentContextHome, 'share-worktree'), [existing, missing], 'remove memories', {
        ignoreMissingRemovePaths: true,
        push: false,
        verb: 'rm',
      }),
    );

    expect(preview.output).toContain('Would inspect requested paths staged by the planned git rm.');
    expect(preview.output).toContain(
      'Would commit only concrete staged requested paths with message: remove memories; would skip the commit when none remain.',
    );
    expect(preview.output).not.toContain('git commit');
    expect(vi.mocked(utils.runCommand)).toHaveBeenCalledWith(
      'git',
      [
        '-C',
        join(config.agentContextHome, 'share-worktree'),
        'commit',
        '-m',
        'remove memories',
        '--only',
        '--',
        existing,
      ],
      {allowFailure: true},
    );
  });

  it('bounds automatic share fetch and upstream inspection commands', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);

    await runEffect(syncSharedReposBeforeAgentRead(config));

    expect(vi.mocked(utils.runCommand)).toHaveBeenCalledWith(
      'git',
      [
        '-C',
        join(config.agentContextHome, 'share', 'worktrees', 'default'),
        'fetch',
        '--quiet',
        '--no-prune',
        '--no-recurse-submodules',
        'origin',
      ],
      {allowFailure: true, timeoutMs: 5_000},
    );
    expect(vi.mocked(utils.runCommand)).toHaveBeenCalledWith(
      'git',
      [
        '-C',
        join(config.agentContextHome, 'share', 'worktrees', 'default'),
        'rev-list',
        '--left-right',
        '--count',
        'HEAD...@{u}',
      ],
      {allowFailure: true, timeoutMs: 5_000},
    );
  });

  it('shares one fetch across twelve restarted reader states', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);

    const commands = vi.mocked(utils.runCommand).mock.calls;
    let firstReader = 0;
    for (let reader = 0; reader < 12; reader += 1) {
      clearAutoShareStateForTest();
      await runEffect(syncSharedReposBeforeAgentRead(config));
      firstReader ||= commands.length;
    }

    const fetches = EffectArray.filter(commands, ([, args]) => args[2] === 'fetch');
    const inspections = EffectArray.filter(commands, ([, args]) => args[2] === 'rev-list');
    expect(fetches).toHaveLength(1);
    expect(inspections).toHaveLength(1);
    // The URL, its record, the fetch, and what the remote has new.
    expect(firstReader).toBeLessThanOrEqual(4);
    // The other readers run no Git command at all.
    expect(commands).toHaveLength(firstReader);
    // No output of Git can fill the memory of this process.
    const limits = EffectArray.map(commands, ([, , options]) => options?.maxOutputBytes ?? 1);
    expect(Math.min(...limits)).toBeGreaterThan(0);
    expect(Math.max(...limits)).toBeLessThanOrEqual(32 * 1024 * 1024);
    await expect(
      readFile(join(config.agentContextHome, 'share', 'fetch-receipts', 'default.json'), 'utf8'),
    ).resolves.toContain('"succeeded":true');
  });

  effectIt.effect('defers a concurrent reader and reuses the completed fetch receipt afterward', () =>
    Effect.gen(function* () {
      const config = yield* Effect.promise(makeRuntime);
      homes.push(config.agentContextHome);
      const fetchStarted = yield* Deferred.make<void>();
      const fetchBlocked = yield* Deferred.make<void>();
      vi.mocked(utils.runCommand).mockImplementation((_executable, args) =>
        args[2] === 'fetch'
          ? Deferred.succeed(fetchStarted, undefined).pipe(
              Effect.andThen(Deferred.await(fetchBlocked)),
              Effect.as(ok()),
            )
          : Effect.succeed(gitAnswer(args)),
      );
      const first = yield* Effect.forkScoped(syncSharedReposBeforeAgentRead(config));
      yield* Deferred.await(fetchStarted);
      clearAutoShareStateForTest();
      // It must return while the first fetch is still blocked, without launching another fetch.
      const second = yield* syncSharedReposBeforeAgentRead(config).pipe(
        Effect.timeout('1 second'),
        Effect.ensuring(Deferred.succeed(fetchBlocked, undefined)),
      );
      expect(second).toEqual({syncedTeams: [], warnings: [], deferred: true});
      expect(yield* Fiber.join(first)).toEqual({syncedTeams: [], warnings: []});
      expect(yield* syncSharedReposBeforeAgentRead(config)).toEqual({syncedTeams: [], warnings: []});
      const commands = vi.mocked(utils.runCommand).mock.calls;
      expect(EffectArray.filter(commands, ([, args]) => args[2] === 'fetch')).toHaveLength(1);
      expect(EffectArray.filter(commands, ([, args]) => args[2] === 'rev-list')).toHaveLength(1);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  it('repairs a corrupt fetch receipt by performing one fresh fetch', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const receipt = join(config.agentContextHome, 'share', 'fetch-receipts', 'default.json');
    await mkdir(join(config.agentContextHome, 'share', 'fetch-receipts'), {recursive: true});
    await writeFile(receipt, '{not-json\n');

    await runEffect(syncSharedReposBeforeAgentRead(config));

    expect(EffectArray.filter(vi.mocked(utils.runCommand).mock.calls, ([, args]) => args[2] === 'fetch')).toHaveLength(
      1,
    );
    await expect(readFile(receipt, 'utf8').then(content => JSON.parse(content))).resolves.toMatchObject({
      succeeded: true,
      team: 'default',
      version: 1,
    });
  });

  it('can preserve shared durable memories locally before removing a share', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);

    await runShareRemove(config, {preserveLocal: true, team: 'default'});

    const teams = await readTeams(config);
    expect(teams.teams.default).toBeUndefined();
    const personal = await readFile(
      join(
        config.agentContextHome,
        'data',
        'local',
        'user',
        'denys',
        'memories',
        'durable',
        'projects',
        'threadnote',
        'manager.md',
      ),
      'utf8',
    );
    expect(personal).toContain('Body');
    expect(personal).toContain('visibility: personal');
    expect(personal).not.toContain('visibility: shared');
    await expect(
      access(join(config.agentContextHome, 'data', 'local', 'user', 'denys', 'memories', 'shared', 'default')),
    ).rejects.toThrow();
  });

  it('removes canonical shared context by default and still removes it with keep-files', async () => {
    for (const keepFiles of [false, true]) {
      const config = await makeRuntime();
      homes.push(config.agentContextHome);
      const worktree = join(config.agentContextHome, 'share', 'worktrees', 'default');
      const gitdir = join(config.agentContextHome, 'share', 'teams', 'default.gitdir');
      const canonical = join(
        config.agentContextHome,
        'data',
        'local',
        'user',
        'denys',
        'memories',
        'shared',
        'default',
      );

      await runShareRemove(config, {keepFiles, team: 'default'});

      await expect(access(canonical)).rejects.toThrow();
      if (keepFiles) {
        await access(worktree);
        await access(gitdir);
      } else {
        await expect(access(worktree)).rejects.toThrow();
        await expect(access(gitdir)).rejects.toThrow();
      }
    }
  });

  it('refuses differing preserve-local collisions in dry-run and apply before changing configuration', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const personalPath = join(
      config.agentContextHome,
      'data',
      'local',
      'user',
      'denys',
      'memories',
      'durable',
      'projects',
      'threadnote',
      'manager.md',
    );
    await mkdir(join(personalPath, '..'), {recursive: true});
    await writeFile(personalPath, 'MEMORY\nkind: durable\nstatus: active\nvisibility: personal\n\nNewer body\n');

    await expect(runShareRemove(config, {dryRun: true, preserveLocal: true, team: 'default'})).rejects.toThrow(
      'a different personal memory already exists',
    );
    expect((await readTeams(config)).teams.default).toBeDefined();
    await expect(runShareRemove(config, {preserveLocal: true, team: 'default'})).rejects.toThrow(
      'a different personal memory already exists',
    );
    expect((await readTeams(config)).teams.default).toBeDefined();
    await expect(readFile(personalPath, 'utf8')).resolves.toContain('Newer body');
  });

  it.runIf(process.platform !== 'win32')(
    'keeps a committed team removal successful when canonical cleanup fails',
    async () => {
      const config = await makeRuntime();
      homes.push(config.agentContextHome);
      const canonical = join(
        config.agentContextHome,
        'data',
        'local',
        'user',
        'denys',
        'memories',
        'shared',
        'default',
      );
      const outside = await mkdtemp(join(tmpdir(), 'threadnote-share-remove-outside-'));
      homes.push(outside);
      await writeFile(join(outside, 'keep.md'), 'outside');
      await rm(canonical, {recursive: true});
      await symlink(outside, canonical);

      const result = await runShareRemoveEffect(config, {team: 'default'}).pipe(captureConsole, runEffect);

      expect((await readTeams(config)).teams.default).toBeUndefined();
      await expect(readFile(join(outside, 'keep.md'), 'utf8')).resolves.toBe('outside');
      expect(result.output).toContain('removed from configuration, but its canonical shared-context cleanup');
      expect(result.output).toContain('threadnote forget');
    },
  );
});
