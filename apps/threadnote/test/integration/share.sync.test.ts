import {Array as EffectArray, Record as EffectRecord} from 'effect';
import {TestError} from '@threadnote/testing/test-error';
import {ResourceStore} from '@threadnote/store/resource-store';
import {chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile} from '@threadnote/testing/node-fs-promises';
import {tmpdir} from '@threadnote/testing/node-os';
import {dirname, join} from '@threadnote/testing/node-path';
import fc from 'fast-check';
import {it as effectIt} from '@effect/vitest';
import {Cause, Effect, Exit, FileSystem, Schema} from 'effect';
import {TestClock} from 'effect/testing';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  createMemoryCodeCitation,
  MAX_SUPPORTED_MEMORY_SCHEMA_VERSION,
  MEMORY_SCHEMA_VERSION,
} from '@threadnote/memory/code/citation';
import {loadRecallIndexData} from '@threadnote/recall/index';
import {corpusProvenanceBodyHash} from '@threadnote/memory/consolidation';
import {formatMemoryDocument, parseMemoryDocument} from '@threadnote/memory/document';
import {
  clearAutoShareStateForTest,
  listShareConflicts,
  reconcileMissingSharedMemoryIdentity,
  refreshSharedReposInBackground,
  showShareConflict,
} from '@threadnote/threadnote/share/index';
import {isRestoredSharedMemoryIdentityHistory} from '@threadnote/threadnote/share/sync';
import {formatShareConflictNextSteps} from '@threadnote/threadnote/share/conflicts';
import {
  runShareConflictResolveTool,
  runShareConflictsTool,
  runShareConflictShowTool,
} from '@threadnote/threadnote/mcp/server/share';
import {
  listShareConflicts as listShareConflictsEffect,
  resolveShareConflict as resolveShareConflictEffect,
  runShareInit as runShareInitEffect,
  runSharePublish as runSharePublishEffect,
  runShareSync as runShareSyncEffect,
  syncSharedReposBeforeAgentRead as syncSharedReposBeforeAgentReadEffect,
} from '@threadnote/threadnote/effect/share';
import {runForget as runForgetEffect} from '@threadnote/threadnote/memory/commands';
import {EffectMcpServerRegistry} from '@threadnote/threadnote/effect/ai/mcp';
import {registerReadTool, registerSearchTool} from '@threadnote/threadnote/mcp/server/recall';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {
  runShareRemove as runShareRemoveEffect,
  runShareSetUrl as runShareSetUrlEffect,
} from '@threadnote/threadnote/share/admin';
import {publishShareGitChange} from '@threadnote/threadnote/share/git';
import {
  encodeSharePurgeTombstones,
  MAX_SHARE_PURGE_TOMBSTONE_BYTES,
  SHARE_PURGE_TOMBSTONE_FILE,
  sharePurgedVersion,
  sharePurgePathHash,
} from '@threadnote/threadnote/share/purge_tombstone';
import type {ShareRuntime, ShareTeamConfig, ShareTeamsFile} from '@threadnote/threadnote/types';
import {runCommand} from '@threadnote/threadnote/utils';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {runEffect} from '../helpers/effect-runtime.js';
import {gitIdentity, gitIn} from '../helpers/team-memory-server.js';
import {
  gitLeaks,
  LEAKED,
  LEAKED_URI,
  leaksIn,
  NEWER_SECRET,
  purge as serverPurge,
  SECRET,
  setup as setupServer,
  writeLeakedNote,
} from '../helpers/team-memory-purge.js';
import {PROJECT, remoteHas, USER} from '../helpers/team-memory-writer.js';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const runShareInit = (...args: Parameters<typeof runShareInitEffect>) => runEffect(runShareInitEffect(...args));
const runSharePublish = (...args: Parameters<typeof runSharePublishEffect>) =>
  runEffect(runSharePublishEffect(...args));
const runForget = (...args: Parameters<typeof runForgetEffect>) => runEffect(runForgetEffect(...args));
const runShareSync = (...args: Parameters<typeof runShareSyncEffect>) => runEffect(runShareSyncEffect(...args));
const syncSharedReposBeforeAgentRead = (...args: Parameters<typeof syncSharedReposBeforeAgentReadEffect>) =>
  runEffect(syncSharedReposBeforeAgentReadEffect(...args));
const refreshSharedRepos = (...args: Parameters<typeof refreshSharedReposInBackground>) =>
  runEffect(refreshSharedReposInBackground(...args));
const resolveShareConflict = (...args: Parameters<typeof resolveShareConflictEffect>) =>
  runEffect(resolveShareConflictEffect(...args));

interface TestShareRepo {
  readonly config: RuntimeConfig;
  readonly home: string;
  readonly remote: string;
  readonly root: string;
  readonly seed: string;
  readonly worktree: string;
}

interface TestShareTeam {
  readonly gitdir: string;
  readonly name: string;
  readonly remote: string;
  readonly seed: string;
  readonly worktree: string;
}

const homes: string[] = [];
const GIT_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_PREFIX',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_QUARANTINE_PATH',
] as const;
const savedGitEnv = new Map<string, string | undefined>();

async function git(args: readonly string[], cwd?: string): Promise<void> {
  await runEffect(runCommand('git', args, {cwd}));
}

async function gitOutput(args: readonly string[], cwd?: string): Promise<string> {
  const result = await runEffect(runCommand('git', args, {cwd}));
  return Effect2.pipe(result.stdout, EffectString.trim);
}

function canonicalResourceFile(home: string, uri: string): string {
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

async function writeCanonicalResource(home: string, uri: string, content: string, _encoding = 'utf8'): Promise<void> {
  const file = canonicalResourceFile(home, uri);
  await mkdir(dirname(file), {recursive: true});
  await writeFile(file, content, 'utf8');
}

async function nativeStoreFixture(root: string): Promise<{readonly store: string}> {
  const store = join(root, 'home');
  await mkdir(store, {recursive: true});
  return {store};
}

interface DroppedIdentityFixture extends TestShareRepo {
  readonly droppedIdentity: string;
  readonly id: string;
  readonly original: string;
  readonly relativePath: string;
  readonly store: string;
  readonly uri: string;
}

async function makeDroppedIdentityFixture(
  topic: string,
  afterInitialSync?: (fixture: DroppedIdentityFixture) => Promise<void>,
): Promise<DroppedIdentityFixture> {
  const repo = await makeShareRepo();
  const {store} = await nativeStoreFixture(repo.root);
  const relativePath = `durable/projects/threadnote/${topic}.md`;
  const id = `default:${relativePath}`;
  const uri = `threadnote://user/denys/memories/shared/default/${relativePath}`;
  const memoryId = `tn_${Effect2.pipe(topic, EffectString.replaceAll('-', '_'))}`;
  const original = `MEMORY\nkind: durable\nstatus: active\nproject: threadnote\ntopic: ${topic}\nmemory_id: ${memoryId}\n\nOriginal body.`;
  const droppedIdentity = Effect2.pipe(original, __effectPipeInput => {
    const __effectPipeStage0 = Effect2.pipe(__effectPipeInput, EffectString.replace(`memory_id: ${memoryId}\n`, ''));
    const __effectPipeStage1 = Effect2.pipe(__effectPipeStage0, EffectString.replace('Original body.', 'Remote body.'));
    return __effectPipeStage1;
  });
  await mkdir(dirname(join(repo.seed, relativePath)), {recursive: true});
  await writeFile(join(repo.seed, relativePath), `${original}\n`, 'utf8');
  await git(['add', relativePath], repo.seed);
  await git(['commit', '-m', `add ${topic}`], repo.seed);
  await git(['push', 'origin', 'main'], repo.seed);
  await runShareSync(repo.config, {push: false});
  const fixture = {...repo, droppedIdentity, id, original, relativePath, store, uri};
  await afterInitialSync?.(fixture);
  await writeFile(join(repo.seed, relativePath), `${droppedIdentity}\n`, 'utf8');
  await git(['add', relativePath], repo.seed);
  await git(['commit', '-m', `drop ${topic} identity`], repo.seed);
  await git(['push', 'origin', 'main'], repo.seed);
  await runShareSync(repo.config, {push: false});
  return fixture;
}

async function makeShareRepo(): Promise<TestShareRepo> {
  const root = await mkdtemp(join(tmpdir(), 'threadnote-share-sync-'));
  homes.push(root);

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

async function addShareTeam(repo: TestShareRepo, name: string): Promise<TestShareTeam> {
  const teamRoot = join(repo.root, `team-${name}`);
  const remote = join(teamRoot, 'remote.git');
  const seed = join(teamRoot, 'seed');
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
  await git(['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main']);

  const worktree = join(repo.home, 'share', 'worktrees', name);
  const gitdir = join(repo.home, 'share', 'teams', `${name}.gitdir`);
  await mkdir(dirname(worktree), {recursive: true});
  await mkdir(dirname(gitdir), {recursive: true});
  await git(['clone', `--separate-git-dir=${gitdir}`, '--branch', 'main', '--', remote, worktree]);
  await git(['config', 'user.email', 'threadnote-test@example.com'], worktree);
  await git(['config', 'user.name', 'Threadnote Test'], worktree);

  const teamsPath = join(repo.home, 'share', 'teams.json');
  const existingTeams = decodeShareTeamsFile(await readFile(teamsPath, 'utf8'));
  const teams: ShareTeamsFile = {
    ...existingTeams,
    teams: {
      ...existingTeams.teams,
      [name]: {
        addedAt: new Date(0).toISOString(),
        gitdir,
        name,
        remote,
        worktree,
      },
    },
  };
  await writeFile(teamsPath, `${JSON.stringify(teams, undefined, 2)}\n`, 'utf8');
  return {gitdir, name, remote, seed, worktree};
}

async function makeSeededRemote(root: string): Promise<string> {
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
  await git(['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
  return remote;
}

const makeIdentityRestorationFixtureEffect = Effect.fn('test.makeIdentityRestorationFixture')(function* (
  topic: string,
) {
  const repo = yield* Effect.promise(makeShareRepo);
  const fs = yield* FileSystem.FileSystem;
  const resources = yield* ResourceStore;
  const store = repo.home;
  const relativePath = `durable/projects/threadnote/${topic}.md`;
  const uri = `threadnote://user/denys/memories/shared/default/${relativePath}`;
  const established = `MEMORY\nkind: durable\nstatus: active\nvisibility: shared\nproject: threadnote\ntopic: ${topic}\nmemory_id: tn_established_identity\n\nOriginal reviewed body.\n`;
  const transient = `MEMORY\nkind: durable\nstatus: active\nvisibility: shared\nproject: threadnote\ntopic: ${topic}\nmemory_id: tn_transient_republish\n\nReplacement body.\n`;
  const restored = Effect2.pipe(
    established,
    EffectString.replace('Original reviewed body.', 'Corrected replacement body.'),
  );
  yield* fs.makeDirectory(dirname(join(repo.seed, relativePath)), {recursive: true});
  yield* fs.writeFileString(join(repo.seed, relativePath), established);
  yield* runCommand('git', ['add', relativePath], {cwd: repo.seed});
  yield* runCommand('git', ['commit', '-m', 'publish established identity'], {cwd: repo.seed});
  yield* runCommand('git', ['push', 'origin', 'main'], {cwd: repo.seed});
  yield* runShareSyncEffect(repo.config, {push: false});
  yield* fs.writeFileString(join(repo.seed, relativePath), transient);
  yield* runCommand('git', ['add', relativePath], {cwd: repo.seed});
  yield* runCommand('git', ['commit', '-m', 'republish with transient identity'], {cwd: repo.seed});
  yield* runCommand('git', ['push', 'origin', 'main'], {cwd: repo.seed});
  yield* runCommand('git', ['fetch', 'origin'], {cwd: repo.worktree});
  yield* runCommand('git', ['rebase', 'origin/main'], {cwd: repo.worktree});
  yield* resources.write({home: store, account: repo.config.account, user: repo.config.user}, uri, transient, {
    mode: 'replace',
  });
  return {...repo, established, relativePath, restored, store, transient, uri};
});

const makeIdentityRestorationFixture = (topic: string) => runEffect(makeIdentityRestorationFixtureEffect(topic));

describe('share sync git handling', () => {
  beforeEach(() => {
    savedGitEnv.clear();
    for (const key of GIT_ENV_KEYS) {
      savedGitEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  });

  afterEach(async () => {
    clearAutoShareStateForTest();
    await Promise.all(EffectArray.map(homes.splice(0), home => rm(home, {force: true, recursive: true})));
    for (const key of GIT_ENV_KEYS) {
      const value = savedGitEnv.get(key);
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    savedGitEnv.clear();
  });

  it('auto-commits root Claude guidance and rebases onto the configured upstream', async () => {
    const {config, worktree} = await makeShareRepo();
    await writeFile(join(worktree, 'CLAUDE.md'), '# Shared Claude guidance\n', 'utf8');

    await runShareSync(config, {message: 'share: test sync', push: false});

    await expect(gitOutput(['status', '--porcelain'], worktree)).resolves.toBe('');
    await expect(gitOutput(['ls-files', 'CLAUDE.md'], worktree)).resolves.toBe('CLAUDE.md');
    await expect(gitOutput(['log', '-1', '--format=%s', '--', 'CLAUDE.md'], worktree)).resolves.toBe(
      'share: test sync',
    );
  });

  effectIt.effect('ingests an auto-committed local memory edit when upstream is unchanged', () =>
    Effect.acquireUseRelease(
      Effect.promise(makeShareRepo),
      repo =>
        Effect.gen(function* () {
          const relativePath = 'durable/projects/threadnote/local-edit.md';
          const uri = 'threadnote://user/denys/memories/shared/default/' + relativePath;
          const original =
            'MEMORY\nkind: durable\nstatus: active\nproject: threadnote\ntopic: local-edit\nmemory_id: tn_local_edit\n\nOriginal body.\n';
          yield* Effect.promise(async () => {
            await mkdir(dirname(join(repo.seed, relativePath)), {recursive: true});
            await writeFile(join(repo.seed, relativePath), original, 'utf8');
            await git(['add', relativePath], repo.seed);
            await git(['commit', '-m', 'seed local edit'], repo.seed);
            await git(['push', 'origin', 'main'], repo.seed);
          });
          yield* runShareSyncEffect(repo.config, {push: false});
          yield* Effect.promise(() =>
            writeFile(
              join(repo.worktree, relativePath),
              Effect2.pipe(original, EffectString.replace('Original body.', 'Edited locally.')),
              'utf8',
            ),
          );

          yield* runShareSyncEffect(repo.config, {message: 'sync local edit'});

          const canonical = yield* Effect.promise(() => readFile(canonicalResourceFile(repo.home, uri), 'utf8'));
          expect(canonical).toContain('Edited locally.');
          expect(parseMemoryDocument(uri, canonical)?.metadata.memoryId).toBe('tn_local_edit');
          const remote = yield* Effect.promise(() =>
            gitOutput(['--git-dir', repo.remote, 'show', `main:${relativePath}`]),
          );
          expect(remote).toContain('Edited locally.');
          expect(yield* Effect.promise(() => gitOutput(['status', '--porcelain'], repo.worktree))).toBe('');
        }),
      repo => Effect.promise(() => rm(repo.root, {recursive: true, force: true})),
    ).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  effectIt.effect.prop(
    'converges local add modify and removal edits independently of edit order and is idempotent',
    {order: Schema.Literals(['amr', 'arm', 'mar', 'mra', 'ram', 'rma'])},
    ({order}) =>
      Effect.acquireUseRelease(
        Effect.promise(makeShareRepo),
        repo =>
          Effect.gen(function* () {
            const relative = (name: string) => `durable/projects/threadnote/local-${name}.md`;
            const uri = (name: string) => `threadnote://user/denys/memories/shared/default/${relative(name)}`;
            const document = (name: string, body: string) =>
              `MEMORY\nkind: durable\nstatus: active\nproject: threadnote\ntopic: local-${name}\nmemory_id: tn_local_${name}\n\n${body}\n`;
            yield* Effect.promise(async () => {
              await mkdir(dirname(join(repo.seed, relative('modify'))), {recursive: true});
              for (const name of ['modify', 'remove']) {
                await writeFile(join(repo.seed, relative(name)), document(name, 'Original body.'), 'utf8');
              }
              await git(['add', 'durable'], repo.seed);
              await git(['commit', '-m', 'seed mixed edits'], repo.seed);
              await git(['push', 'origin', 'main'], repo.seed);
            });
            yield* runShareSyncEffect(repo.config, {push: false});
            yield* Effect.promise(async () => {
              for (const edit of order) {
                if (edit === 'r') await rm(join(repo.worktree, relative('remove')));
                else {
                  const name = edit === 'a' ? 'add' : 'modify';
                  await writeFile(join(repo.worktree, relative(name)), document(name, 'Current local body.'), 'utf8');
                }
              }
            });
            yield* runShareSyncEffect(repo.config, {push: false});
            for (const name of ['add', 'modify']) {
              const canonical = yield* Effect.promise(() =>
                readFile(canonicalResourceFile(repo.home, uri(name)), 'utf8'),
              );
              expect(canonical).toContain('Current local body.');
              expect(parseMemoryDocument(uri(name), canonical)?.metadata.memoryId).toBe(`tn_local_${name}`);
            }
            const removed = yield* Effect.tryPromise({
              try: () => readFile(canonicalResourceFile(repo.home, uri('remove')), 'utf8'),
              catch: cause => TestError.make({message: 'Read removed canonical memory', cause}),
            }).pipe(Effect.result);
            expect(removed).toMatchObject({_tag: 'Failure', failure: {cause: {code: 'ENOENT'}}});
            const head = yield* Effect.promise(() => gitOutput(['rev-parse', 'HEAD'], repo.worktree));
            yield* runShareSyncEffect(repo.config, {push: false});
            expect(yield* Effect.promise(() => gitOutput(['rev-parse', 'HEAD'], repo.worktree))).toBe(head);
            expect(yield* Effect.promise(() => gitOutput(['status', '--porcelain'], repo.worktree))).toBe('');
          }),
        repo => Effect.promise(() => rm(repo.root, {recursive: true, force: true})),
      ).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    {arbitrary: {runs: 4}},
  );

  it('publishes a canonical personal memory into the separate worktree and remote', async () => {
    const {config, home, remote, worktree} = await makeShareRepo();
    const sourceUri = 'threadnote://user/denys/memories/durable/projects/threadnote/publish-e2e.md';
    const targetUri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/publish-e2e.md';
    const content =
      'MEMORY\nkind: durable\nstatus: active\nproject: threadnote\ntopic: publish-e2e\n\nSeparate worktree publish.\n';
    await writeCanonicalResource(home, sourceUri, content);

    await runSharePublish(config, sourceUri, {team: 'default'});

    await expect(readFile(canonicalResourceFile(home, sourceUri), 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
    await expect(readFile(canonicalResourceFile(home, targetUri), 'utf8')).resolves.toContain(
      'Separate worktree publish.',
    );
    await expect(
      readFile(join(worktree, 'durable', 'projects', 'threadnote', 'publish-e2e.md'), 'utf8'),
    ).resolves.toContain('Separate worktree publish.');
    await expect(
      gitOutput(['--git-dir', remote, 'show', 'main:durable/projects/threadnote/publish-e2e.md']),
    ).resolves.toContain('Separate worktree publish.');
  });

  it('preserves a dirty tracked destination and both canonical stores when publish conflicts', async () => {
    const {config, home, worktree} = await makeShareRepo();
    const sourceUri = 'threadnote://user/denys/memories/durable/projects/threadnote/publish-conflict.md';
    const targetUri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/publish-conflict.md';
    const relativePath = 'durable/projects/threadnote/publish-conflict.md';
    const sourceContent =
      'MEMORY\nkind: durable\nstatus: active\nproject: threadnote\ntopic: publish-conflict\n\nPersonal source.\n';
    const trackedContent =
      'MEMORY\nkind: durable\nstatus: active\nproject: threadnote\ntopic: publish-conflict\n\nTracked baseline.\n';
    const dirtyContent =
      'MEMORY\nkind: durable\nstatus: active\nproject: threadnote\ntopic: publish-conflict\n\nDirty teammate edit.\n';
    await writeCanonicalResource(home, sourceUri, sourceContent);
    await mkdir(dirname(join(worktree, relativePath)), {recursive: true});
    await writeFile(join(worktree, relativePath), trackedContent, 'utf8');
    await git(['add', relativePath], worktree);
    await git(['commit', '-m', 'add tracked conflict target'], worktree);
    await writeFile(join(worktree, relativePath), dirtyContent, 'utf8');
    const statusBefore = await gitOutput(['status', '--porcelain'], worktree);

    await expect(runSharePublish(config, sourceUri, {push: false, team: 'default'})).rejects.toThrow(
      /changed shared worktree file/,
    );

    await expect(readFile(canonicalResourceFile(home, sourceUri), 'utf8')).resolves.toBe(sourceContent);
    await expect(readFile(canonicalResourceFile(home, targetUri), 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
    await expect(readFile(join(worktree, relativePath), 'utf8')).resolves.toBe(dirtyContent);
    await expect(gitOutput(['status', '--porcelain'], worktree)).resolves.toBe(statusBefore);
  });

  it('replaces a forgotten shared memory when its remaining tracked file is clean', async () => {
    const {config, home, worktree} = await makeShareRepo();
    const sourceUri = 'threadnote://user/denys/memories/durable/projects/threadnote/replacement-cycle.md';
    const targetUri =
      'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/replacement-cycle.md';
    const relativePath = 'durable/projects/threadnote/replacement-cycle.md';
    const previousContent =
      'MEMORY\nkind: durable\nstatus: active\nvisibility: shared\nproject: threadnote\ntopic: replacement-cycle\nmemory_id: tn_replacement_cycle\n\nPrevious reviewed body.\n';
    const replacementContent =
      'MEMORY\nkind: durable\nstatus: active\nvisibility: personal\nproject: threadnote\ntopic: replacement-cycle\nmemory_id: tn_replacement_cycle\n\nReplacement reviewed body.\n';
    await writeCanonicalResource(home, sourceUri, replacementContent);
    await writeCanonicalResource(home, targetUri, previousContent);
    await mkdir(dirname(join(worktree, relativePath)), {recursive: true});
    await writeFile(join(worktree, relativePath), previousContent, 'utf8');
    await git(['add', relativePath], worktree);
    await git(['commit', '-m', 'add previous shared memory'], worktree);

    await expect(runSharePublish(config, sourceUri, {push: false, team: 'default'})).rejects.toThrow(
      /already exists with different content/,
    );
    await runForget(config, targetUri, {dryRun: true});
    await expect(readFile(canonicalResourceFile(home, targetUri), 'utf8')).resolves.toBe(previousContent);
    await runForget(config, targetUri, {});
    await expect(gitOutput(['status', '--porcelain'], worktree)).resolves.toBe('');
    await writeFile(join(worktree, 'unrelated.md'), 'Unrelated staged work.\n', 'utf8');
    await git(['add', 'unrelated.md'], worktree);

    await runSharePublish(config, sourceUri, {push: false, team: 'default'});

    await expect(readFile(canonicalResourceFile(home, sourceUri), 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
    const published = await readFile(canonicalResourceFile(home, targetUri), 'utf8');
    expect(published).toContain('Replacement reviewed body.');
    await expect(readFile(join(worktree, relativePath), 'utf8')).resolves.toBe(published);
    await expect(gitOutput(['diff', '--cached', '--name-only'], worktree)).resolves.toBe('unrelated.md');
    await expect(gitOutput(['ls-tree', '--name-only', 'HEAD', 'unrelated.md'], worktree)).resolves.toBe('');
  });

  it('rejects republishing a forgotten shared path with a different stable identity', async () => {
    const {config, home, worktree} = await makeShareRepo();
    const sourceUri = 'threadnote://user/denys/memories/durable/projects/threadnote/replacement-identity.md';
    const targetUri =
      'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/replacement-identity.md';
    const relativePath = 'durable/projects/threadnote/replacement-identity.md';
    const previousContent =
      'MEMORY\nkind: durable\nstatus: active\nvisibility: shared\nproject: threadnote\ntopic: replacement-identity\nmemory_id: tn_established_shared\n\nPrevious reviewed body.\n';
    const replacementContent =
      'MEMORY\nkind: durable\nstatus: active\nvisibility: personal\nproject: threadnote\ntopic: replacement-identity\nmemory_id: tn_new_personal\n\nReplacement reviewed body.\n';
    await writeCanonicalResource(home, sourceUri, replacementContent);
    await writeCanonicalResource(home, targetUri, previousContent);
    await mkdir(dirname(join(worktree, relativePath)), {recursive: true});
    await writeFile(join(worktree, relativePath), previousContent, 'utf8');
    await git(['add', relativePath], worktree);
    await git(['commit', '-m', 'add established shared identity'], worktree);
    await runForget(config, targetUri, {});

    await expect(runSharePublish(config, sourceUri, {push: false, team: 'default'})).rejects.toThrow(
      /cannot drop or change stable memory_id tn_established_shared/,
    );

    await expect(readFile(canonicalResourceFile(home, sourceUri), 'utf8')).resolves.toBe(replacementContent);
    await expect(readFile(canonicalResourceFile(home, targetUri), 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
    await expect(readFile(join(worktree, relativePath), 'utf8')).resolves.toBe(previousContent);
    await expect(gitOutput(['status', '--porcelain'], worktree)).resolves.toBe('');
  });

  it.each(['staged', 'unstaged'] as const)('preserves a %s deletion of a forgotten tracked target', async deletion => {
    const {config, home, worktree} = await makeShareRepo();
    const sourceUri = 'threadnote://user/denys/memories/durable/projects/threadnote/deleted-replacement.md';
    const targetUri =
      'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/deleted-replacement.md';
    const relativePath = 'durable/projects/threadnote/deleted-replacement.md';
    const worktreePath = join(worktree, relativePath);
    const previousContent =
      'MEMORY\nkind: durable\nstatus: active\nvisibility: shared\nproject: threadnote\ntopic: deleted-replacement\nmemory_id: tn_deleted_replacement\n\nPrevious body.\n';
    const replacementContent = Effect2.pipe(
      previousContent,
      EffectString.replace('visibility: shared', 'visibility: personal'),
      EffectString.replace('Previous body.', 'Replacement body.'),
    );
    await writeCanonicalResource(home, sourceUri, replacementContent);
    await writeCanonicalResource(home, targetUri, previousContent);
    await mkdir(dirname(worktreePath), {recursive: true});
    await writeFile(worktreePath, previousContent, 'utf8');
    await git(['add', relativePath], worktree);
    await git(['commit', '-m', 'add deletion target'], worktree);
    await runForget(config, targetUri, {});
    if (deletion === 'staged') {
      await git(['rm', '--', relativePath], worktree);
    } else {
      await rm(worktreePath, {force: true});
    }
    const statusBefore = await gitOutput(['status', '--porcelain'], worktree);

    await expect(runSharePublish(config, sourceUri, {push: false, team: 'default'})).rejects.toThrow(
      /changed shared worktree file/,
    );

    await expect(readFile(canonicalResourceFile(home, sourceUri), 'utf8')).resolves.toBe(replacementContent);
    await expect(readFile(canonicalResourceFile(home, targetUri), 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
    await expect(readFile(worktreePath, 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
    await expect(gitOutput(['status', '--porcelain'], worktree)).resolves.toBe(statusBefore);
  });

  it('preserves a forgotten target while a Git operation is in progress', async () => {
    const {config, home, worktree} = await makeShareRepo();
    const sourceUri = 'threadnote://user/denys/memories/durable/projects/threadnote/operation-replacement.md';
    const targetUri =
      'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/operation-replacement.md';
    const relativePath = 'durable/projects/threadnote/operation-replacement.md';
    const worktreePath = join(worktree, relativePath);
    const previousContent =
      'MEMORY\nkind: durable\nstatus: active\nvisibility: shared\nproject: threadnote\ntopic: operation-replacement\nmemory_id: tn_operation_replacement\n\nPrevious body.\n';
    const replacementContent = Effect2.pipe(
      previousContent,
      EffectString.replace('visibility: shared', 'visibility: personal'),
      EffectString.replace('Previous body.', 'Replacement body.'),
    );
    await writeCanonicalResource(home, sourceUri, replacementContent);
    await writeCanonicalResource(home, targetUri, previousContent);
    await mkdir(dirname(worktreePath), {recursive: true});
    await writeFile(worktreePath, previousContent, 'utf8');
    await git(['add', relativePath], worktree);
    await git(['commit', '-m', 'add operation target'], worktree);
    await runForget(config, targetUri, {});
    const mergeHead = await gitOutput(['rev-parse', '--git-path', 'MERGE_HEAD'], worktree);
    await writeFile(mergeHead, `${await gitOutput(['rev-parse', 'HEAD'], worktree)}\n`, 'utf8');
    const headBefore = await gitOutput(['rev-parse', 'HEAD'], worktree);

    await expect(runSharePublish(config, sourceUri, {push: false, team: 'default'})).rejects.toThrow(
      /in-progress Git operation/,
    );

    await expect(readFile(canonicalResourceFile(home, sourceUri), 'utf8')).resolves.toBe(replacementContent);
    await expect(readFile(canonicalResourceFile(home, targetUri), 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
    await expect(readFile(worktreePath, 'utf8')).resolves.toBe(previousContent);
    await expect(gitOutput(['rev-parse', 'HEAD'], worktree)).resolves.toBe(headBefore);
  });

  it('preserves arbitrary replacement bodies across a clean tracked forget and republish cycle', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc
          .uniqueArray(fc.string({unit: fc.constantFrom(...'0123456789abcdef'), minLength: 1, maxLength: 32}), {
            minLength: 2,
            maxLength: 2,
          })
          .filter(([previous, replacement]) => previous !== replacement),
        async ([previousBody, replacementBody]) => {
          const {config, home, worktree} = await makeShareRepo();
          const sourceUri = 'threadnote://user/denys/memories/durable/projects/threadnote/property-replacement.md';
          const targetUri =
            'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/property-replacement.md';
          const relativePath = 'durable/projects/threadnote/property-replacement.md';
          const previousContent = `MEMORY\nkind: durable\nstatus: active\nvisibility: shared\nproject: threadnote\ntopic: property-replacement\nmemory_id: tn_property_replacement\n\n${previousBody}\n`;
          const replacementContent = `MEMORY\nkind: durable\nstatus: active\nvisibility: personal\nproject: threadnote\ntopic: property-replacement\nmemory_id: tn_property_replacement\n\n${replacementBody}\n`;
          await writeCanonicalResource(home, sourceUri, replacementContent);
          await writeCanonicalResource(home, targetUri, previousContent);
          await mkdir(dirname(join(worktree, relativePath)), {recursive: true});
          await writeFile(join(worktree, relativePath), previousContent, 'utf8');
          await git(['add', relativePath], worktree);
          await git(['commit', '-m', 'add property shared memory'], worktree);
          await runForget(config, targetUri, {});

          await runSharePublish(config, sourceUri, {push: false, team: 'default'});

          const published = await readFile(canonicalResourceFile(home, targetUri), 'utf8');
          expect(published).toContain(`\n${replacementBody}\n`);
          await expect(readFile(join(worktree, relativePath), 'utf8')).resolves.toBe(published);
          await expect(readFile(canonicalResourceFile(home, sourceUri), 'utf8')).rejects.toMatchObject({
            code: 'ENOENT',
          });
        },
      ),
      {numRuns: 8},
    );
  });

  it('syncs all configured teams when no team is provided', async () => {
    const repo = await makeShareRepo();
    const friends = await addShareTeam(repo, 'friends');
    const {store} = await nativeStoreFixture(repo.root);
    const defaultRelativePath = 'durable/projects/threadnote/default.md';
    const friendsRelativePath = 'durable/projects/threadnote/friends.md';
    const defaultUri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/default.md';
    const friendsUri = 'threadnote://user/denys/memories/shared/friends/durable/projects/threadnote/friends.md';

    await mkdir(join(repo.seed, 'durable', 'projects', 'threadnote'), {recursive: true});
    await writeFile(
      join(repo.seed, defaultRelativePath),
      'MEMORY\nkind: durable\nstatus: active\n\ndefault body\n',
      'utf8',
    );
    await git(['add', defaultRelativePath], repo.seed);
    await git(['commit', '-m', 'add default shared memory'], repo.seed);
    await git(['push', 'origin', 'main'], repo.seed);

    await mkdir(join(friends.seed, 'durable', 'projects', 'threadnote'), {recursive: true});
    await writeFile(
      join(friends.seed, friendsRelativePath),
      'MEMORY\nkind: durable\nstatus: active\n\nfriends body\n',
      'utf8',
    );
    await git(['add', friendsRelativePath], friends.seed);
    await git(['commit', '-m', 'add friends shared memory'], friends.seed);
    await git(['push', 'origin', 'main'], friends.seed);

    await runShareSync(repo.config, {push: false});

    await expect(readFile(canonicalResourceFile(store, defaultUri), 'utf8')).resolves.toContain('default body');
    await expect(readFile(canonicalResourceFile(store, friendsUri), 'utf8')).resolves.toContain('friends body');
  });

  it('syncs only the requested team when team is provided', async () => {
    const repo = await makeShareRepo();
    const friends = await addShareTeam(repo, 'friends');
    const {store} = await nativeStoreFixture(repo.root);
    const defaultRelativePath = 'durable/projects/threadnote/default.md';
    const friendsRelativePath = 'durable/projects/threadnote/friends.md';
    const defaultUri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/default.md';
    const friendsUri = 'threadnote://user/denys/memories/shared/friends/durable/projects/threadnote/friends.md';

    await mkdir(join(repo.seed, 'durable', 'projects', 'threadnote'), {recursive: true});
    await writeFile(
      join(repo.seed, defaultRelativePath),
      'MEMORY\nkind: durable\nstatus: active\n\ndefault body\n',
      'utf8',
    );
    await git(['add', defaultRelativePath], repo.seed);
    await git(['commit', '-m', 'add default shared memory'], repo.seed);
    await git(['push', 'origin', 'main'], repo.seed);

    await mkdir(join(friends.seed, 'durable', 'projects', 'threadnote'), {recursive: true});
    await writeFile(
      join(friends.seed, friendsRelativePath),
      'MEMORY\nkind: durable\nstatus: active\n\nfriends body\n',
      'utf8',
    );
    await git(['add', friendsRelativePath], friends.seed);
    await git(['commit', '-m', 'add friends shared memory'], friends.seed);
    await git(['push', 'origin', 'main'], friends.seed);

    await runShareSync(repo.config, {push: false, team: 'friends'});

    await expect(readFile(canonicalResourceFile(store, friendsUri), 'utf8')).resolves.toContain('friends body');
    await expect(readFile(canonicalResourceFile(store, defaultUri), 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
  });

  it('does not let inherited git environment redirect share init into the caller repo', async () => {
    const root = await mkdtemp(join(tmpdir(), 'threadnote-share-init-env-'));
    homes.push(root);
    const remote = await makeSeededRemote(root);

    const callerRepo = join(root, 'caller');
    await mkdir(callerRepo, {recursive: true});
    await git(['init'], callerRepo);
    await git(['checkout', '-b', 'main'], callerRepo);
    await git(['config', 'user.email', 'threadnote-test@example.com'], callerRepo);
    await git(['config', 'user.name', 'Threadnote Test'], callerRepo);
    await writeFile(join(callerRepo, 'tracked.txt'), 'caller repo\n', 'utf8');
    await git(['add', 'tracked.txt'], callerRepo);
    await git(['commit', '-m', 'caller initial'], callerRepo);
    const callerHead = await gitOutput(['rev-parse', 'HEAD'], callerRepo);

    const callerGitDir = join(callerRepo, '.git');
    process.env.GIT_DIR = callerGitDir;
    process.env.GIT_COMMON_DIR = callerGitDir;
    process.env.GIT_WORK_TREE = callerRepo;
    process.env.GIT_INDEX_FILE = join(callerGitDir, 'index');

    const home = join(root, 'home');
    const config: ShareRuntime = {account: 'local', agentContextHome: home, agentId: 'threadnote', user: 'denys'};

    await runShareInit(config, remote, {push: false, team: 'threadnote'});

    await expect(gitOutput(['rev-parse', 'HEAD'], callerRepo)).resolves.toBe(callerHead);
    await expect(gitOutput(['status', '--porcelain'], callerRepo)).resolves.toBe('');
    await expect(gitOutput(['log', '-1', '--format=%s'], callerRepo)).resolves.toBe('caller initial');
  });

  it('stops before rebase when non-shareable untracked files remain', async () => {
    const {config, worktree} = await makeShareRepo();
    await writeFile(join(worktree, 'local.txt'), 'local only\n', 'utf8');

    await expect(runShareSync(config, {message: 'share: test sync', push: false})).rejects.toThrow(
      /did not auto-commit/,
    );
    await expect(gitOutput(['status', '--porcelain'], worktree)).resolves.toContain('?? local.txt');
  });

  it('refuses to ingest upstream shared memories that match the scrubber', async () => {
    const {config, root, seed} = await makeShareRepo();
    const {store} = await nativeStoreFixture(root);
    const relativePath = 'durable/projects/threadnote/leak.md';
    const uri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/leak.md';
    await mkdir(join(seed, 'durable', 'projects', 'threadnote'), {recursive: true});
    await writeFile(
      join(seed, relativePath),
      EffectArray.join(
        [
          'MEMORY',
          'kind: durable',
          'status: active',
          '',
          EffectArray.join(['aws_session_token=', 'abcdefghijklmnopqrstuvwxyz0123456789ABCD'], ''),
        ],
        '\n',
      ) + '\n',
      'utf8',
    );
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add unsafe shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);

    await runShareSync(config, {push: false});

    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
  });

  it('strips personal provenance and managed metadata before ingesting upstream shared memories', async () => {
    const {config, root, seed} = await makeShareRepo();
    const {store} = await nativeStoreFixture(root);
    const relativePath = 'durable/projects/threadnote/shared.md';
    const uri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/shared.md';
    await mkdir(join(seed, 'durable', 'projects', 'threadnote'), {recursive: true});
    await writeFile(
      join(seed, relativePath),
      EffectArray.join(
        [
          'MEMORY',
          'kind: durable',
          'status: active',
          'references: threadnote://user/alice/memories/durable/projects/threadnote/local.md',
          '',
          'shared body',
          '',
          '<!-- MEMORY_FIELDS',
          '{',
          '  "version": 1',
          '}',
          '-->',
        ],
        '\n',
      ),
      'utf8',
    );
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add shared memory with provenance'], seed);
    await git(['push', 'origin', 'main'], seed);

    await runShareSync(config, {push: false});

    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toBe(
      EffectArray.join(['MEMORY', 'kind: durable', 'status: active', '', 'shared body'], '\n'),
    );
  });

  it('clears a pending added reindex when native canonical store only differs by the final newline', async () => {
    const {config, home, root, seed, worktree} = await makeShareRepo();
    const {store} = await nativeStoreFixture(root);
    const relativePath = 'durable/projects/threadnote/shared.md';
    const uri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/shared.md';
    await mkdir(join(seed, 'durable', 'projects', 'threadnote'), {recursive: true});
    await writeFile(join(seed, relativePath), 'MEMORY\nkind: durable\nstatus: active\n\nshared body', 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await runShareSync(config, {push: false});
    await writeCanonicalResource(store, uri, 'MEMORY\nkind: durable\nstatus: active\n\nshared body\n', 'utf8');

    const pendingPath = join(home, 'share', 'auto-sync-pending-reindexes.json');
    await writeFile(
      pendingPath,
      `${JSON.stringify(
        {
          teams: {
            default: [{path: join(worktree, relativePath), relativePath, status: 'added'}],
          },
          version: 1,
        },
        undefined,
        2,
      )}\n`,
      'utf8',
    );

    await runShareSync(config, {push: false});

    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toBe(
      'MEMORY\nkind: durable\nstatus: active\n\nshared body\n',
    );
    await expect(readFile(pendingPath, 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
  });

  it('rebases a legacy-home pending path onto the current worktree before replay', async () => {
    const {config, home, root, seed} = await makeShareRepo();
    const {store} = await nativeStoreFixture(root);
    const relativePath = 'durable/projects/threadnote/shared.md';
    const uri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/shared.md';
    await mkdir(join(seed, 'durable', 'projects', 'threadnote'), {recursive: true});
    await writeFile(join(seed, relativePath), 'MEMORY\nkind: durable\nstatus: active\n\nshared body', 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await runShareSync(config, {push: false});
    await writeCanonicalResource(store, uri, 'MEMORY\nkind: durable\nstatus: active\n\nshared body\n', 'utf8');

    const pendingPath = join(home, 'share', 'auto-sync-pending-reindexes.json');
    await writeFile(
      pendingPath,
      `${JSON.stringify(
        {
          teams: {
            default: [
              {
                path: join(root, '.openviking', 'data', 'viking', relativePath),
                relativePath,
                status: 'added',
              },
            ],
          },
          version: 1,
        },
        undefined,
        2,
      )}\n`,
      'utf8',
    );

    await runShareSync(config, {push: false});

    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toBe(
      'MEMORY\nkind: durable\nstatus: active\n\nshared body\n',
    );
    await expect(readFile(pendingPath, 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
  });

  effectIt.effect('syncs artifact additions, edits, blank text and removals without memory conflicts', () =>
    Effect.gen(function* () {
      const {config, home, seed} = yield* Effect.promise(makeShareRepo);
      const relativePath = 'agent-artifacts/skills/claude/coda-pr-review/SKILL.md';
      const uri = 'threadnote://user/denys/memories/shared/default/' + relativePath;
      const content = '# Reviewer\n\nUse /tmp/pr<N>.patch.\n';
      yield* Effect.promise(async () => {
        await mkdir(dirname(join(seed, relativePath)), {recursive: true});
        await writeFile(join(seed, relativePath), content, 'utf8');
        await git(['add', relativePath], seed);
        await git(['commit', '-m', 'add shared skill'], seed);
        await git(['push', 'origin', 'main'], seed);
      });

      yield* runShareSyncEffect(config, {push: false});

      expect(yield* Effect.promise(() => readFile(canonicalResourceFile(home, uri), 'utf8'))).toBe(content);
      for (const updated of [
        'MEMORY\nkind: durable\nmemory_id: tn_skill_example\n\n/tmp/pr<N>.patch\n',
        ' \r\n \t\n',
        '# Edited reviewer\n\nUse /tmp/review.patch.\n',
      ]) {
        yield* Effect.promise(async () => {
          await writeFile(join(seed, relativePath), updated, 'utf8');
          await git(['add', relativePath], seed);
          await git(['commit', '-m', 'edit shared skill'], seed);
          await git(['push', 'origin', 'main'], seed);
        });
        yield* runShareSyncEffect(config, {push: false});
        expect(yield* Effect.promise(() => readFile(canonicalResourceFile(home, uri), 'utf8'))).toBe(updated);
      }
      yield* Effect.promise(async () => {
        await git(['rm', relativePath], seed);
        await git(['commit', '-m', 'remove shared skill'], seed);
        await git(['push', 'origin', 'main'], seed);
      });
      yield* runShareSyncEffect(config, {push: false});
      yield* Effect.promise(() =>
        expect(readFile(canonicalResourceFile(home, uri), 'utf8')).rejects.toMatchObject({code: 'ENOENT'}),
      );
      expect(yield* listShareConflicts(config, {team: 'default'})).toEqual([]);
      yield* Effect.promise(() =>
        expect(readFile(join(home, 'share', 'auto-sync-pending-reindexes.json'), 'utf8')).rejects.toMatchObject({
          code: 'ENOENT',
        }),
      );
    }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  effectIt.effect('isolates reconciliation failures so upstream edits remain retryable', () =>
    Effect.gen(function* () {
      const {config, home, seed} = yield* Effect.promise(makeShareRepo);
      const good = 'agent-artifacts/skills/claude/reviewer/SKILL.md';
      const bad = 'agent-artifacts/skills/claude/reviewer/bad?.md';
      const target = canonicalResourceFile(home, 'threadnote://user/denys/memories/shared/default/' + good);
      yield* Effect.promise(async () => {
        await mkdir(dirname(join(seed, good)), {recursive: true});
        await writeFile(join(seed, good), '# Original reviewer\n', 'utf8');
        await git(['add', '.'], seed);
        await git(['commit', '-m', 'seed reviewer'], seed);
        await git(['push', 'origin', 'main'], seed);
      });
      yield* runShareSyncEffect(config, {push: false});
      yield* Effect.promise(async () => {
        await writeFile(join(seed, good), '# Updated reviewer\n', 'utf8');
        await writeFile(join(seed, bad), '# Unsupported resource name\n', 'utf8');
        await git(['add', '.'], seed);
        await git(['commit', '-m', 'update reviewer with invalid companion URI'], seed);
        await git(['push', 'origin', 'main'], seed);
      });
      yield* runShareSyncEffect(config, {push: false});
      expect(yield* Effect.promise(() => readFile(target, 'utf8'))).toBe('# Updated reviewer\n');
      const pending = join(home, 'share', 'auto-sync-pending-reindexes.json');
      expect(yield* Effect.promise(() => readFile(pending, 'utf8'))).toContain(bad);
      clearAutoShareStateForTest();
      yield* runShareSyncEffect(config, {push: false});
      expect(yield* Effect.promise(() => readFile(target, 'utf8'))).toBe('# Updated reviewer\n');
      expect(yield* Effect.promise(() => readFile(pending, 'utf8'))).toContain(bad);
    }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  effectIt.effect('initializes a read-only cloud share containing skill examples and following durable notes', () =>
    Effect.gen(function* () {
      const {config, root, remote, seed} = yield* Effect.promise(makeShareRepo);
      const skill = 'agent-artifacts/skills/claude/coda-pr-review/SKILL.md';
      const memory = 'durable/projects/test/admin-ui.md';
      const skillContent = '# Review\n\nUse /tmp/pr<N>.patch and /home/agent/work.\n';
      yield* Effect.promise(async () => {
        for (const [relativePath, content] of [
          [skill, skillContent],
          [memory, 'MEMORY\nkind: durable\nstatus: active\n\nAdmin import notes.\n'],
        ]) {
          await mkdir(dirname(join(seed, relativePath)), {recursive: true});
          await writeFile(join(seed, relativePath), content, 'utf8');
        }
        await git(['add', '.'], seed);
        await git(['commit', '-m', 'seed cloud share'], seed);
        await git(['push', 'origin', 'main'], seed);
      });
      const subscriber = {...config, agentContextHome: join(root, 'cloud-home')};
      yield* runShareInitEffect(subscriber, remote, {push: false, readOnly: true, team: 'docs-connections'});
      const uri = (relativePath: string) => 'threadnote://user/denys/memories/shared/docs-connections/' + relativePath;
      expect(
        yield* Effect.promise(() => readFile(canonicalResourceFile(subscriber.agentContextHome, uri(skill)), 'utf8')),
      ).toBe(skillContent);
      expect(
        yield* Effect.promise(() => readFile(canonicalResourceFile(subscriber.agentContextHome, uri(memory)), 'utf8')),
      ).toContain('Admin import notes.');
    }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  effectIt.effect('repairs an old partial import without upstream changes and leaves it stable on repeat sync', () =>
    Effect.gen(function* () {
      const {config, home, seed, worktree} = yield* Effect.promise(makeShareRepo);
      const skill = 'agent-artifacts/skills/claude/coda-pr-review/SKILL.md';
      const memory = 'durable/projects/test/admin-ui.md';
      const uri = (relativePath: string) => 'threadnote://user/denys/memories/shared/default/' + relativePath;
      yield* Effect.promise(async () => {
        for (const [relativePath, content] of [
          [skill, '# Review\n\nUse /tmp/pr<N>.patch.\n'],
          [memory, 'MEMORY\nkind: durable\nstatus: active\n\nPreviously omitted note.\n'],
        ]) {
          await mkdir(dirname(join(seed, relativePath)), {recursive: true});
          await writeFile(join(seed, relativePath), content, 'utf8');
        }
        await git(['add', '.'], seed);
        await git(['commit', '-m', 'seed legacy partial import'], seed);
        await git(['push', 'origin', 'main'], seed);
        await git(['pull', '--ff-only'], worktree);
        await mkdir(dirname(canonicalResourceFile(home, uri(skill))), {recursive: true});
      });
      const fs = yield* FileSystem.FileSystem;
      const teamsPath = join(home, 'share', 'teams.json');
      const teams = decodeShareTeamsFile(yield* fs.readFileString(teamsPath));
      yield* fs.writeFileString(
        teamsPath,
        JSON.stringify({
          ...teams,
          teams: {...teams.teams, default: {...teams.teams.default, access: 'read-only'}},
        }),
      );
      const head = yield* Effect.promise(() => gitOutput(['rev-parse', 'HEAD'], worktree));
      yield* runShareSyncEffect(config, {push: false});
      const skillContent = yield* Effect.promise(() => readFile(canonicalResourceFile(home, uri(skill)), 'utf8'));
      const memoryContent = yield* Effect.promise(() => readFile(canonicalResourceFile(home, uri(memory)), 'utf8'));
      expect(skillContent).toBe('# Review\n\nUse /tmp/pr<N>.patch.\n');
      expect(memoryContent).toContain('Previously omitted note.');
      const before = yield* fs.stat(canonicalResourceFile(home, uri(memory)));
      yield* runShareSyncEffect(config, {push: false});
      expect(yield* fs.stat(canonicalResourceFile(home, uri(memory)))).toEqual(before);
      expect(yield* Effect.promise(() => gitOutput(['rev-parse', 'HEAD'], worktree))).toBe(head);
      expect(yield* Effect.promise(() => readFile(canonicalResourceFile(home, uri(skill)), 'utf8'))).toBe(skillContent);
    }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  effectIt.effect('persists initial import failures while continuing later valid files', () =>
    Effect.gen(function* () {
      const {config, root, seed, remote} = yield* Effect.promise(makeShareRepo);
      const bad = 'durable/projects/test/a-blocked.md';
      const good = 'durable/projects/test/z-valid.md';
      yield* Effect.promise(async () => {
        for (const [relativePath, content] of [
          [bad, 'MEMORY\nkind: durable\nstatus: active\n\n/tmp/private-note.txt\n'],
          [good, 'MEMORY\nkind: durable\nstatus: active\n\nValid later note.\n'],
        ]) {
          await mkdir(dirname(join(seed, relativePath)), {recursive: true});
          await writeFile(join(seed, relativePath), content, 'utf8');
        }
        await git(['add', '.'], seed);
        await git(['commit', '-m', 'seed mixed admission'], seed);
        await git(['push', 'origin', 'main'], seed);
      });
      const subscriber = {...config, agentContextHome: join(root, 'partial-home')};
      const error = yield* runShareInitEffect(subscriber, remote, {push: false, readOnly: true, team: 'default'}).pipe(
        Effect.flip,
      );
      expect(String(error)).toContain('1 file(s) remain pending');
      const target = canonicalResourceFile(
        subscriber.agentContextHome,
        'threadnote://user/denys/memories/shared/default/' + good,
      );
      expect(yield* Effect.promise(() => readFile(target, 'utf8'))).toContain('Valid later note.');
      const pending = join(subscriber.agentContextHome, 'share', 'auto-sync-pending-reindexes.json');
      expect(yield* Effect.promise(() => readFile(pending, 'utf8'))).toContain(bad);
    }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  it('replaces a divergent native canonical store resource when replaying a pending added reindex', async () => {
    const {config, home, root, seed, worktree} = await makeShareRepo();
    const {store} = await nativeStoreFixture(root);
    const relativePath = 'durable/projects/threadnote/shared.md';
    const uri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/shared.md';
    await mkdir(join(seed, 'durable', 'projects', 'threadnote'), {recursive: true});
    await writeFile(join(seed, relativePath), 'MEMORY\nkind: durable\nstatus: active\n\nshared body\n', 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await runShareSync(config, {push: false});
    await writeCanonicalResource(store, uri, 'MEMORY\nkind: durable\nstatus: active\n\nlocal edit\n', 'utf8');

    const pendingPath = join(home, 'share', 'auto-sync-pending-reindexes.json');
    await writeFile(
      pendingPath,
      `${JSON.stringify(
        {
          teams: {
            default: [{path: join(worktree, relativePath), relativePath, status: 'added'}],
          },
          version: 1,
        },
        undefined,
        2,
      )}\n`,
      'utf8',
    );

    await runShareSync(config, {push: false});

    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toBe(
      'MEMORY\nkind: durable\nstatus: active\n\nshared body',
    );
    await expect(readFile(pendingPath, 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
  });

  it('shows and resolves a pending added conflict by taking shared content', async () => {
    const {config, home, root, seed, worktree} = await makeShareRepo();
    const {store} = await nativeStoreFixture(root);
    const relativePath = 'durable/projects/threadnote/shared.md';
    const id = `default:${relativePath}`;
    const uri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/shared.md';
    await mkdir(join(seed, 'durable', 'projects', 'threadnote'), {recursive: true});
    await writeFile(join(seed, relativePath), 'MEMORY\nkind: durable\nstatus: active\n\nshared body\n', 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await runShareSync(config, {push: false});
    await writeCanonicalResource(store, uri, 'MEMORY\nkind: durable\nstatus: active\n\nlocal edit\n', 'utf8');

    const pendingPath = join(home, 'share', 'auto-sync-pending-reindexes.json');
    await writeFile(
      pendingPath,
      `${JSON.stringify(
        {
          teams: {
            default: [{path: join(worktree, relativePath), relativePath, status: 'added'}],
          },
          version: 1,
        },
        undefined,
        2,
      )}\n`,
      'utf8',
    );

    const conflicts = await runEffect(listShareConflicts(config, {team: 'default'}));
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({
      id,
      reason: 'local native canonical store content differs from the newly added shared file',
      status: 'added',
    });
    const detail = await runEffect(showShareConflict(config, id));
    expect(detail.diff).toContain('local edit');
    expect(detail.diff).toContain('shared body');

    const result = await resolveShareConflict(config, id, {take: 'shared'});

    expect(result.backupPath).toContain('conflict-backups');
    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toBe(
      'MEMORY\nkind: durable\nstatus: active\n\nshared body',
    );
    await expect(readFile(pendingPath, 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
  }, 10000);

  it('resolves a pending added conflict by publishing local content to the shared repo', async () => {
    const {config, home, root, seed, worktree} = await makeShareRepo();
    const {store} = await nativeStoreFixture(root);
    const relativePath = 'durable/projects/threadnote/shared.md';
    const id = `default:${relativePath}`;
    const uri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/shared.md';
    await mkdir(join(seed, 'durable', 'projects', 'threadnote'), {recursive: true});
    await writeFile(join(seed, relativePath), 'MEMORY\nkind: durable\nstatus: active\n\nshared body\n', 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await runShareSync(config, {push: false});
    await writeCanonicalResource(store, uri, 'MEMORY\nkind: durable\nstatus: active\n\nlocal edit\n', 'utf8');

    const pendingPath = join(home, 'share', 'auto-sync-pending-reindexes.json');
    await writeFile(
      pendingPath,
      `${JSON.stringify(
        {
          teams: {
            default: [{path: join(worktree, relativePath), relativePath, status: 'added'}],
          },
          version: 1,
        },
        undefined,
        2,
      )}\n`,
      'utf8',
    );

    await resolveShareConflict(config, id, {push: false, take: 'local'});

    await expect(readFile(join(worktree, relativePath), 'utf8')).resolves.toBe(
      'MEMORY\nkind: durable\nstatus: active\n\nlocal edit\n',
    );
    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toBe(
      'MEMORY\nkind: durable\nstatus: active\n\nlocal edit\n',
    );
    await expect(readFile(pendingPath, 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
    await expect(gitOutput(['log', '-1', '--format=%s'], worktree)).resolves.toBe(`share: resolve ${relativePath}`);
  }, 10000);

  it('resolves a pending added conflict from an explicit merged file', async () => {
    const {config, home, root, seed, worktree} = await makeShareRepo();
    const {store} = await nativeStoreFixture(root);
    const relativePath = 'durable/projects/threadnote/shared.md';
    const id = `default:${relativePath}`;
    const uri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/shared.md';
    await mkdir(join(seed, 'durable', 'projects', 'threadnote'), {recursive: true});
    await writeFile(join(seed, relativePath), 'MEMORY\nkind: durable\nstatus: active\n\nshared body\n', 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await runShareSync(config, {push: false});
    await writeCanonicalResource(store, uri, 'MEMORY\nkind: durable\nstatus: active\n\nlocal edit\n', 'utf8');

    const pendingPath = join(home, 'share', 'auto-sync-pending-reindexes.json');
    await writeFile(
      pendingPath,
      `${JSON.stringify(
        {
          teams: {
            default: [{path: join(worktree, relativePath), relativePath, status: 'added'}],
          },
          version: 1,
        },
        undefined,
        2,
      )}\n`,
      'utf8',
    );
    const mergedPath = join(root, 'merged.md');
    await writeFile(mergedPath, 'MEMORY\nkind: durable\nstatus: active\n\nmerged body\n', 'utf8');

    await resolveShareConflict(config, id, {fromFile: mergedPath, push: false});

    await expect(readFile(join(worktree, relativePath), 'utf8')).resolves.toBe(
      'MEMORY\nkind: durable\nstatus: active\n\nmerged body\n',
    );
    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toBe(
      'MEMORY\nkind: durable\nstatus: active\n\nmerged body\n',
    );
    await expect(readFile(pendingPath, 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
  }, 10000);

  it('blocks unshareable citations from outbound conflict resolution and inbound take shared', async () => {
    const {config, home, root, seed, worktree} = await makeShareRepo();
    const {store} = await nativeStoreFixture(root);
    const relativePath = 'durable/projects/threadnote/cited.md';
    const id = `default:${relativePath}`;
    const uri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/cited.md';
    const sharedContent = citedMemory('shared inbound');
    const unshareableSharedContent = citedMemory('unshareable shared inbound', {
      repositoryIdentityKind: 'local',
    });
    const localContent = citedMemory('local edit', {sourceDirty: true});
    await mkdir(dirname(join(seed, relativePath)), {recursive: true});
    await writeFile(join(seed, relativePath), `${sharedContent}\n`, 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add cited shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await runShareSync(config, {push: false});
    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toBe(sharedContent);
    await writeCanonicalResource(store, uri, localContent);

    const pendingPath = join(home, 'share', 'auto-sync-pending-reindexes.json');
    await writeFile(
      pendingPath,
      `${JSON.stringify(
        {
          teams: {
            default: [{path: join(worktree, relativePath), relativePath, status: 'added'}],
          },
          version: 1,
        },
        undefined,
        2,
      )}\n`,
      'utf8',
    );

    await expect(resolveShareConflict(config, id, {push: false, take: 'local'})).rejects.toThrow(
      'dirty worktree cannot be shared',
    );
    const mergedPath = join(root, 'merged-citation.md');
    await writeFile(mergedPath, citedMemory('merged file', {repositoryIdentityKind: 'local'}), 'utf8');
    await expect(resolveShareConflict(config, id, {fromFile: mergedPath, push: false})).rejects.toThrow(
      'portable remote repository identity',
    );
    await expect(
      resolveShareConflict(config, id, {
        mergedContent: malformedCitedMemory('MCP merged content'),
        push: false,
      }),
    ).rejects.toThrow('malformed code citation metadata');
    const historicalBody = 'A merge with private historical citations.';
    const historical = formatMemoryDocument(
      'MEMORY',
      {
        kind: 'durable',
        schemaVersion: MAX_SUPPORTED_MEMORY_SCHEMA_VERSION,
        sourceAgentClient: 'codex',
        status: 'active',
        timestamp: '2026-08-26T20:00:00.000Z',
        visibility: 'personal',
        corpusProvenance: {
          version: 1,
          bodyHash: corpusProvenanceBodyHash(historicalBody),
          receiptHash: EffectString.repeat(64)('a'),
          privateCitations: true,
        },
      },
      historicalBody,
    );
    await writeFile(mergedPath, historical, 'utf8');
    await expect(resolveShareConflict(config, id, {fromFile: mergedPath, push: false})).rejects.toThrow(
      'corpus history contains code evidence that cannot be shared',
    );

    await expect(readFile(join(worktree, relativePath), 'utf8')).resolves.toBe(`${sharedContent}\n`);
    await expect(readFile(pendingPath, 'utf8')).resolves.toContain(relativePath);

    await writeFile(join(worktree, relativePath), `${unshareableSharedContent}\n`, 'utf8');
    await expect(resolveShareConflict(config, id, {take: 'shared'})).rejects.toThrow(
      'portable remote repository identity',
    );
    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toBe(localContent);
    await expect(readFile(pendingPath, 'utf8')).resolves.toContain(relativePath);
  }, 10000);

  it('blocks dirty, local-identity, and malformed citations at shared Git ingress', async () => {
    const scenarios = [
      {content: citedMemory('dirty inbound', {sourceDirty: true}), message: 'dirty worktree cannot be shared'},
      {
        content: citedMemory('local inbound', {repositoryIdentityKind: 'local'}),
        message: 'portable remote repository identity',
      },
      {
        content: EffectArray.join(
          ['not a memory', '  code_citation: {not-json}', '', 'malformed CR-only inbound'],
          '\r',
        ),
        message: 'malformed code citation metadata',
      },
    ];

    for (const [index, scenario] of scenarios.entries()) {
      const {config, root, seed} = await makeShareRepo();
      const {store} = await nativeStoreFixture(root);
      const relativePath = `durable/projects/threadnote/cited-inbound-${index}.md`;
      const uri = `threadnote://user/denys/memories/shared/default/${relativePath}`;
      await mkdir(dirname(join(seed, relativePath)), {recursive: true});
      await writeFile(join(seed, relativePath), `${scenario.content}\n`, 'utf8');
      await git(['add', relativePath], seed);
      await git(['commit', '-m', `add blocked cited shared memory ${index}`], seed);
      await git(['push', 'origin', 'main'], seed);

      await runShareSync(config, {push: false});
      await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
      const conflicts = await runEffect(listShareConflicts(config, {team: 'default'}));
      expect(conflicts).toEqual([expect.objectContaining({reason: expect.stringContaining(scenario.message)})]);
    }
  }, 30000);

  it('keeps a stable local identity when explicit shared resolution repairs a dropped ID', async () => {
    const {config, droppedIdentity, home, id, original, relativePath, store, uri, worktree} =
      await makeDroppedIdentityFixture('shared-identity-continuity');
    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toBe(original);
    const conflicts = await runEffect(listShareConflicts(config, {team: 'default'}));
    expect(conflicts).toEqual([expect.objectContaining({id, reason: expect.stringContaining('stable memory_id')})]);
    const detail = await runEffect(showShareConflict(config, id));
    expect(detail.resolutionGuidance).toContain(`threadnote share conflict resolve ${id} --take shared`);
    const mcpList = await runEffect(runShareConflictsTool(config, {team: 'default'}));
    const mcpShow = await runEffect(runShareConflictShowTool(config, id, {team: 'default'}));
    expect(mcpList.content[0]?.type === 'text' ? mcpList.content[0].text : '').toContain('"take":"shared"');
    expect(mcpShow.content[0]?.type === 'text' ? mcpShow.content[0].text : '').toContain('"take":"shared"');
    await resolveShareConflict(config, id, {take: 'shared', push: false});
    const repaired = Effect2.pipe(
      droppedIdentity,
      EffectString.replace('\n\n', '\nmemory_id: tn_shared_identity_continuity\n\n'),
    );
    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toBe(repaired);
    await expect(readFile(join(worktree, relativePath), 'utf8')).resolves.toBe(repaired);
    await expect(readFile(join(home, 'share', 'auto-sync-pending-reindexes.json'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await gitOutput(['status', '--porcelain'], worktree)).toBe('');
  }, 20000);

  it('repairs a dropped ID from the previous Git revision when the local record is absent', async () => {
    const {config, droppedIdentity, home, id, original, relativePath, store, uri, worktree} =
      await makeDroppedIdentityFixture('previous-identity');
    await rm(canonicalResourceFile(store, uri));

    await resolveShareConflict(config, id, {push: false, take: 'shared'});

    const expected = Effect2.pipe(
      droppedIdentity,
      EffectString.replace('\n\n', '\nmemory_id: tn_previous_identity\n\n'),
    );
    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toBe(expected);
    await expect(readFile(join(worktree, relativePath), 'utf8')).resolves.toBe(expected);
    expect(expected).not.toBe(original);
    await expect(readFile(join(home, 'share', 'auto-sync-pending-reindexes.json'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  }, 20000);

  it('rejects divergent previous and local identities before mutation', async () => {
    const {config, home, id, relativePath, store, uri, worktree} =
      await makeDroppedIdentityFixture('divergent-identity');
    const divergent =
      'MEMORY\nkind: durable\nstatus: active\nproject: threadnote\ntopic: divergent-identity\nmemory_id: tn_other_local_identity\n\nLocal body.';
    await writeCanonicalResource(store, uri, divergent);
    const before = {
      canonical: await readFile(canonicalResourceFile(store, uri), 'utf8'),
      head: await gitOutput(['rev-parse', 'HEAD'], worktree),
      pending: await readFile(join(home, 'share', 'auto-sync-pending-reindexes.json'), 'utf8'),
      status: await gitOutput(['status', '--porcelain=v1'], worktree),
      worktree: await readFile(join(worktree, relativePath), 'utf8'),
    };

    const detail = await runEffect(showShareConflict(config, id));
    expect(detail.resolutionGuidance).not.toContain(`threadnote share conflict resolve ${id} --take shared`);
    await expect(resolveShareConflict(config, id, {push: false, take: 'shared'})).rejects.toThrow(
      'differs from previous shared memory_id',
    );
    expect({
      canonical: await readFile(canonicalResourceFile(store, uri), 'utf8'),
      head: await gitOutput(['rev-parse', 'HEAD'], worktree),
      pending: await readFile(join(home, 'share', 'auto-sync-pending-reindexes.json'), 'utf8'),
      status: await gitOutput(['status', '--porcelain=v1'], worktree),
      worktree: await readFile(join(worktree, relativePath), 'utf8'),
    }).toEqual(before);
  }, 20000);

  it('rejects staged identity-repair targets in both preview and apply mode', async () => {
    const {config, droppedIdentity, home, id, relativePath, store, uri, worktree} =
      await makeDroppedIdentityFixture('staged-identity-repair');
    const staged = Effect2.pipe(droppedIdentity, EffectString.replace('Remote body.', 'Unreviewed staged body.'));
    await writeFile(join(worktree, relativePath), staged, 'utf8');
    await git(['add', relativePath], worktree);
    const before = {
      canonical: await readFile(canonicalResourceFile(store, uri), 'utf8'),
      head: await gitOutput(['rev-parse', 'HEAD'], worktree),
      index: await gitOutput(['diff', '--cached'], worktree),
      pending: await readFile(join(home, 'share', 'auto-sync-pending-reindexes.json'), 'utf8'),
      status: await gitOutput(['status', '--porcelain=v1'], worktree),
      worktree: await readFile(join(worktree, relativePath), 'utf8'),
    };

    await expect(resolveShareConflict(config, id, {dryRun: true, push: false, take: 'shared'})).rejects.toThrow(
      'Refusing to overwrite changed shared worktree file',
    );
    await expect(resolveShareConflict(config, id, {push: false, take: 'shared'})).rejects.toThrow(
      'Refusing to overwrite changed shared worktree file',
    );
    expect({
      canonical: await readFile(canonicalResourceFile(store, uri), 'utf8'),
      head: await gitOutput(['rev-parse', 'HEAD'], worktree),
      index: await gitOutput(['diff', '--cached'], worktree),
      pending: await readFile(join(home, 'share', 'auto-sync-pending-reindexes.json'), 'utf8'),
      status: await gitOutput(['status', '--porcelain=v1'], worktree),
      worktree: await readFile(join(worktree, relativePath), 'utf8'),
    }).toEqual(before);
    await expect(readFile(join(home, 'share', 'conflict-backups'), 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
  }, 20000);

  it('previews a clean identity repair prospectively without mutation', async () => {
    const {config, home, id, relativePath, store, uri, worktree} =
      await makeDroppedIdentityFixture('preview-identity-repair');
    const before = {
      canonical: await readFile(canonicalResourceFile(store, uri), 'utf8'),
      head: await gitOutput(['rev-parse', 'HEAD'], worktree),
      pending: await readFile(join(home, 'share', 'auto-sync-pending-reindexes.json'), 'utf8'),
      status: await gitOutput(['status', '--porcelain=v1'], worktree),
      worktree: await readFile(join(worktree, relativePath), 'utf8'),
    };

    const preview = await resolveShareConflict(config, id, {dryRun: true, push: false, take: 'shared'});

    expect(preview.messages).toEqual([`Would accept shared file content for ${uri}.`]);
    expect(preview.backupPath).toBeUndefined();
    expect({
      canonical: await readFile(canonicalResourceFile(store, uri), 'utf8'),
      head: await gitOutput(['rev-parse', 'HEAD'], worktree),
      pending: await readFile(join(home, 'share', 'auto-sync-pending-reindexes.json'), 'utf8'),
      status: await gitOutput(['status', '--porcelain=v1'], worktree),
      worktree: await readFile(join(worktree, relativePath), 'utf8'),
    }).toEqual(before);
    await expect(readFile(join(home, 'share', 'conflict-backups'), 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
  }, 20000);

  it('rejects read-only identity repair before creating backups or mutating state', async () => {
    const {config, home, id, relativePath, store, uri, worktree} =
      await makeDroppedIdentityFixture('read-only-identity-repair');
    const teamsPath = join(home, 'share', 'teams.json');
    const teams = decodeShareTeamsFile(await readFile(teamsPath, 'utf8'));
    const defaultTeam = teams.teams.default;
    if (defaultTeam === undefined) throw new Error('Expected a default share team.');
    const readOnlyTeams = {...teams, teams: {...teams.teams, default: {...defaultTeam, access: 'read-only'}}};
    await writeFile(teamsPath, `${JSON.stringify(readOnlyTeams, undefined, 2)}\n`, 'utf8');
    const before = {
      canonical: await readFile(canonicalResourceFile(store, uri), 'utf8'),
      head: await gitOutput(['rev-parse', 'HEAD'], worktree),
      pending: await readFile(join(home, 'share', 'auto-sync-pending-reindexes.json'), 'utf8'),
      status: await gitOutput(['status', '--porcelain=v1'], worktree),
      worktree: await readFile(join(worktree, relativePath), 'utf8'),
    };

    await expect(resolveShareConflict(config, id, {push: false, take: 'shared'})).rejects.toThrow(
      'read-only; cannot repair shared memory identity',
    );
    expect({
      canonical: await readFile(canonicalResourceFile(store, uri), 'utf8'),
      head: await gitOutput(['rev-parse', 'HEAD'], worktree),
      pending: await readFile(join(home, 'share', 'auto-sync-pending-reindexes.json'), 'utf8'),
      status: await gitOutput(['status', '--porcelain=v1'], worktree),
      worktree: await readFile(join(worktree, relativePath), 'utf8'),
    }).toEqual(before);
    await expect(readFile(join(home, 'share', 'conflict-backups'), 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
  }, 20000);

  it('keeps the tracked source intact after an atomic repair write failure and retries cleanly', async () => {
    const {config, droppedIdentity, home, id, relativePath, store, uri, worktree} =
      await makeDroppedIdentityFixture('atomic-identity-repair');
    const target = join(worktree, relativePath);
    const temporaryPath = `${target}.${process.pid}.tmp`;
    await mkdir(temporaryPath, {recursive: true});

    await expect(resolveShareConflict(config, id, {push: false, take: 'shared'})).rejects.toBeDefined();
    await expect(readFile(target, 'utf8')).resolves.toBe(`${droppedIdentity}\n`);
    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toContain('Original body.');
    await expect(readFile(join(home, 'share', 'auto-sync-pending-reindexes.json'), 'utf8')).resolves.toContain(
      relativePath,
    );

    await rm(temporaryPath, {recursive: true});
    await resolveShareConflict(config, id, {push: false, take: 'shared'});
    const repaired = Effect2.pipe(
      droppedIdentity,
      EffectString.replace('\n\n', '\nmemory_id: tn_atomic_identity_repair\n\n'),
    );
    await expect(readFile(target, 'utf8')).resolves.toBe(repaired);
    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toBe(repaired);
  }, 20000);

  it('rejects an identity repair when another active team record owns the stable ID', async () => {
    const fixture = await makeDroppedIdentityFixture('duplicate-identity-repair', async initial => {
      const duplicatePath = 'durable/projects/threadnote/duplicate-owner.md';
      const duplicate =
        'MEMORY\nkind: durable\nstatus: active\nproject: threadnote\ntopic: duplicate-owner\nmemory_id: tn_duplicate_identity_repair\n\nOther record.';
      await writeFile(join(initial.seed, duplicatePath), `${duplicate}\n`, 'utf8');
      await git(['add', duplicatePath], initial.seed);
      await git(['commit', '-m', 'add duplicate identity owner'], initial.seed);
      await git(['push', 'origin', 'main'], initial.seed);
    });
    const {config, home, id, original, relativePath, store, uri, worktree} = fixture;

    await expect(resolveShareConflict(config, id, {push: false, take: 'shared'})).rejects.toThrow(
      'already owned or ambiguous',
    );
    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toBe(original);
    await expect(readFile(join(worktree, relativePath), 'utf8')).resolves.toBe(`${fixture.droppedIdentity}\n`);
    await expect(readFile(join(home, 'share', 'auto-sync-pending-reindexes.json'), 'utf8')).resolves.toContain(
      relativePath,
    );
  }, 30000);

  it('rejects an identity repair when the duplicate owner exists only in the pending Git tree', async () => {
    const {config, home, id, original, relativePath, store, uri, worktree} = await makeDroppedIdentityFixture(
      'pending-git-duplicate-identity',
    );
    const duplicatePath = 'durable/projects/threadnote/pending-duplicate-owner.md';
    const duplicateUri = `threadnote://user/denys/memories/shared/default/${duplicatePath}`;
    const duplicate =
      'MEMORY\nkind: durable\nstatus: active\nproject: threadnote\ntopic: pending-duplicate-owner\nmemory_id: tn_pending_git_duplicate_identity\n\nPending owner.\n';
    await writeFile(join(worktree, duplicatePath), duplicate, 'utf8');
    await git(['add', duplicatePath], worktree);
    await git(['commit', '-m', 'add pending duplicate identity owner'], worktree);
    const pendingPath = join(home, 'share', 'auto-sync-pending-reindexes.json');
    const pending = decodePendingReindexes(await readFile(pendingPath, 'utf8'));
    pending.teams.default.push({
      path: join(worktree, duplicatePath),
      relativePath: duplicatePath,
      status: 'added',
    });
    await writeFile(pendingPath, `${JSON.stringify(pending, undefined, 2)}\n`, 'utf8');
    await expect(readFile(canonicalResourceFile(store, duplicateUri), 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
    const before = {
      canonical: await readFile(canonicalResourceFile(store, uri), 'utf8'),
      head: await gitOutput(['rev-parse', 'HEAD'], worktree),
      pending: await readFile(pendingPath, 'utf8'),
      status: await gitOutput(['status', '--porcelain=v1'], worktree),
      worktree: await readFile(join(worktree, relativePath), 'utf8'),
    };

    await expect(resolveShareConflict(config, id, {push: false, take: 'shared'})).rejects.toThrow(
      `already owned by ${duplicateUri}`,
    );
    expect({
      canonical: await readFile(canonicalResourceFile(store, uri), 'utf8'),
      head: await gitOutput(['rev-parse', 'HEAD'], worktree),
      pending: await readFile(pendingPath, 'utf8'),
      status: await gitOutput(['status', '--porcelain=v1'], worktree),
      worktree: await readFile(join(worktree, relativePath), 'utf8'),
    }).toEqual(before);
    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toBe(original);
  }, 30000);

  it('retries a committed identity repair after push failure before clearing pending state', async () => {
    const {config, droppedIdentity, home, id, relativePath, remote, root, store, uri, worktree} =
      await makeDroppedIdentityFixture('push-retry-identity');
    const missingRemote = join(root, 'temporarily-unavailable.git');
    await rename(remote, missingRemote);

    await expect(resolveShareConflict(config, id, {take: 'shared'})).rejects.toThrow('git push failed');
    const repaired = Effect2.pipe(
      droppedIdentity,
      EffectString.replace('\n\n', '\nmemory_id: tn_push_retry_identity\n\n'),
    );
    await expect(readFile(join(worktree, relativePath), 'utf8')).resolves.toBe(repaired);
    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toBe(repaired);
    await expect(readFile(join(home, 'share', 'auto-sync-pending-reindexes.json'), 'utf8')).resolves.toContain(
      relativePath,
    );
    expect(Number(await gitOutput(['rev-list', '--count', '@{u}..HEAD'], worktree))).toBeGreaterThan(0);

    await rename(missingRemote, remote);
    await resolveShareConflict(config, id, {take: 'shared'});

    expect(await gitOutput(['rev-list', '--count', '@{u}..HEAD'], worktree)).toBe('0');
    expect(await gitOutput(['--git-dir', remote, 'show', `main:${relativePath}`])).toContain(
      'memory_id: tn_push_retry_identity',
    );
    await expect(readFile(join(home, 'share', 'auto-sync-pending-reindexes.json'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  }, 30000);

  it('fails closed when upstream diverges after an identity-repair push rejection', async () => {
    const {config, droppedIdentity, home, id, relativePath, seed, store, uri, worktree} =
      await makeDroppedIdentityFixture('diverged-push-retry-identity');
    const newerUpstream = `${Effect2.pipe(droppedIdentity, EffectString.replace('Remote body.', 'Newer remote body.'))}\n`;
    await writeFile(join(seed, relativePath), newerUpstream, 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'advance remote during identity repair'], seed);
    await git(['push', 'origin', 'main'], seed);

    await expect(resolveShareConflict(config, id, {take: 'shared'})).rejects.toThrow('git push failed');
    await git(['fetch', 'origin'], worktree);
    const pendingPath = join(home, 'share', 'auto-sync-pending-reindexes.json');
    const before = {
      canonical: await readFile(canonicalResourceFile(store, uri), 'utf8'),
      head: await gitOutput(['rev-parse', 'HEAD'], worktree),
      index: await gitOutput(['diff', '--cached'], worktree),
      pending: await readFile(pendingPath, 'utf8'),
      status: await gitOutput(['status', '--porcelain=v1'], worktree),
      worktree: await readFile(join(worktree, relativePath), 'utf8'),
    };

    await expect(resolveShareConflict(config, id, {take: 'shared'})).rejects.toThrow(
      'both have new commits, so no conflict can be resolved here',
    );
    expect({
      canonical: await readFile(canonicalResourceFile(store, uri), 'utf8'),
      head: await gitOutput(['rev-parse', 'HEAD'], worktree),
      index: await gitOutput(['diff', '--cached'], worktree),
      pending: await readFile(pendingPath, 'utf8'),
      status: await gitOutput(['status', '--porcelain=v1'], worktree),
      worktree: await readFile(join(worktree, relativePath), 'utf8'),
    }).toEqual(before);
    expect(await gitOutput(['--git-dir', join(seed, '.git'), 'show', `origin/main:${relativePath}`])).toBe(
      Effect2.pipe(newerUpstream, EffectString.trim),
    );
  }, 30000);

  it('keeps changed shared identities fail-closed and omits impossible take-shared guidance', async () => {
    const {config, home, root, seed, worktree} = await makeShareRepo();
    const {store} = await nativeStoreFixture(root);
    const relativePath = 'durable/projects/threadnote/identity-change.md';
    const id = `default:${relativePath}`;
    const uri = `threadnote://user/denys/memories/shared/default/${relativePath}`;
    const original = 'MEMORY\nkind: durable\nstatus: active\nmemory_id: tn_original_identity\n\nOriginal body.\n';
    const changed = Effect2.pipe(
      original,
      EffectString.replace('tn_original_identity', 'tn_replacement_identity'),
      EffectString.replace('Original body.', 'Changed body.'),
    );
    await mkdir(dirname(join(seed, relativePath)), {recursive: true});
    await writeFile(join(seed, relativePath), original, 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add identity-bearing shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await runShareSync(config, {push: false});
    await writeFile(join(seed, relativePath), changed, 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'change shared memory identity'], seed);
    await git(['push', 'origin', 'main'], seed);
    await runShareSync(config, {push: false});

    const detail = await runEffect(showShareConflict(config, id));
    expect(detail.reason).toContain('changed stable memory_id');
    expect(detail.resolutionGuidance).not.toContain(`threadnote share conflict resolve ${id} --take shared`);
    expect(detail.resolutionGuidance).toContain(`threadnote share conflict resolve ${id} --take local`);
    const mcpList = await runEffect(runShareConflictsTool(config, {team: 'default'}));
    const mcpShow = await runEffect(runShareConflictShowTool(config, id, {team: 'default'}));
    const mcpListText = mcpList.content[0]?.type === 'text' ? mcpList.content[0].text : '';
    const mcpShowText = mcpShow.content[0]?.type === 'text' ? mcpShow.content[0].text : '';
    expect(mcpListText).not.toContain('"take":"shared"');
    expect(mcpShowText).not.toContain('"take":"shared"');
    const before = {
      canonical: await readFile(canonicalResourceFile(store, uri), 'utf8'),
      head: await gitOutput(['rev-parse', 'HEAD'], worktree),
      index: await gitOutput(['diff', '--cached'], worktree),
      pending: await readFile(join(home, 'share', 'auto-sync-pending-reindexes.json'), 'utf8'),
      status: await gitOutput(['status', '--porcelain=v1'], worktree),
      worktree: await readFile(join(worktree, relativePath), 'utf8'),
    };
    await expect(resolveShareConflict(config, id, {take: 'shared', push: false})).rejects.toThrow(
      'changed stable memory_id',
    );
    expect({
      canonical: await readFile(canonicalResourceFile(store, uri), 'utf8'),
      head: await gitOutput(['rev-parse', 'HEAD'], worktree),
      index: await gitOutput(['diff', '--cached'], worktree),
      pending: await readFile(join(home, 'share', 'auto-sync-pending-reindexes.json'), 'utf8'),
      status: await gitOutput(['status', '--porcelain=v1'], worktree),
      worktree: await readFile(join(worktree, relativePath), 'utf8'),
    }).toEqual(before);
  }, 20000);

  it('preserves arbitrary safe bodies while reconciling only missing shared identities', () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-f0-9]{1,48}$/), body => {
        const uri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/property-identity.md';
        const establishedId = 'tn_property_identity';
        const local = `MEMORY\nkind: durable\nstatus: active\nmemory_id: ${establishedId}\n\nlocal body\n`;
        const shared = `MEMORY\nkind: durable\nstatus: active\n\n${body}\n`;
        const reconciled = reconcileMissingSharedMemoryIdentity(uri, local, shared);
        expect(reconciled).toBe(`MEMORY\nkind: durable\nstatus: active\nmemory_id: ${establishedId}\n\n${body}\n`);
        expect(parseMemoryDocument(uri, reconciled)?.metadata.memoryId).toBe(establishedId);
        expect(reconcileMissingSharedMemoryIdentity(uri, reconciled, reconciled)).toBe(reconciled);
        expect(Effect2.pipe(reconciled, EffectString.endsWith(`\n\n${body}\n`))).toBe(true);

        const changedIdentity = Effect2.pipe(
          shared,
          EffectString.replace('\n\n', '\nmemory_id: tn_other_identity\n\n'),
        );
        expect(() => reconcileMissingSharedMemoryIdentity(uri, local, changedIdentity)).toThrow(
          'changed stable memory_id',
        );
      }),
      {numRuns: 32},
    );
  });

  it('rejects merged content that drops stable local identity', async () => {
    const {config, home, root, seed} = await makeShareRepo();
    const {store} = await nativeStoreFixture(root);
    const relativePath = 'durable/projects/threadnote/identity-merge.md';
    const id = `default:${relativePath}`;
    const uri = `threadnote://user/denys/memories/shared/default/${relativePath}`;
    const original = 'MEMORY\nkind: durable\nstatus: active\nmemory_id: tn_merge_identity\n\nOriginal body.\n';
    const droppedIdentity = Effect2.pipe(
      original,
      EffectString.replace('memory_id: tn_merge_identity\n', ''),
      EffectString.replace('Original body.', 'Merged body.'),
    );
    await mkdir(dirname(join(seed, relativePath)), {recursive: true});
    await writeFile(join(seed, relativePath), original, 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add identity-bearing shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await runShareSync(config, {push: false});
    await writeFile(join(seed, relativePath), droppedIdentity, 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'drop shared memory identity'], seed);
    await git(['push', 'origin', 'main'], seed);
    await runShareSync(config, {push: false});
    await expect(resolveShareConflict(config, id, {mergedContent: droppedIdentity})).rejects.toThrow(
      'stable memory_id',
    );
    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toBe(
      Effect2.pipe(original, EffectString.trimEnd),
    );
    await expect(readFile(join(home, 'share', 'auto-sync-pending-reindexes.json'), 'utf8')).resolves.toContain(
      relativePath,
    );
  }, 20000);

  it('accepts a remote restoration of an earlier stable identity after a transient republish identity', async () => {
    const {config, relativePath, restored, seed, store, uri} =
      await makeIdentityRestorationFixture('restored-identity');
    await writeFile(join(seed, relativePath), restored, 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'restore established identity'], seed);
    await git(['push', 'origin', 'main'], seed);

    await runShareSync(config, {push: false});

    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toBe(
      Effect2.pipe(restored, EffectString.trim),
    );
    await expect(runEffect(listShareConflicts(config, {team: 'default'}))).resolves.toEqual([]);
  }, 20000);

  effectIt.effect(
    'keeps a historical identity restoration pending when another native memory owns the restored id',
    () =>
      Effect.gen(function* () {
        const {config, home, relativePath, restored, seed, store, transient, uri} =
          yield* makeIdentityRestorationFixtureEffect('native-duplicate-restoration');
        const duplicateUri =
          'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/native-duplicate-owner.md';
        const duplicate =
          'MEMORY\nkind: durable\nstatus: active\nvisibility: shared\nproject: threadnote\ntopic: native-duplicate-owner\nmemory_id: tn_established_identity\n\nOther active owner.\n';
        const resources = yield* ResourceStore;
        yield* resources.write({home, account: config.account, user: config.user}, duplicateUri, duplicate, {
          mode: 'create',
        });
        yield* Effect.promise(() => writeFile(join(seed, relativePath), restored, 'utf8'));
        yield* runCommand('git', ['add', relativePath], {cwd: seed});
        yield* runCommand('git', ['commit', '-m', 'restore duplicated established identity'], {cwd: seed});
        yield* runCommand('git', ['push', 'origin', 'main'], {cwd: seed});

        yield* runShareSyncEffect(config, {push: false});

        expect(yield* Effect.promise(() => readFile(canonicalResourceFile(store, uri), 'utf8'))).toBe(transient);
        expect(
          yield* Effect.promise(() => readFile(join(home, 'share', 'auto-sync-pending-reindexes.json'), 'utf8')),
        ).toContain(relativePath);
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  it('keeps a historical identity restoration pending when another Git file owns the restored id', async () => {
    const {config, home, relativePath, restored, seed, store, transient, uri} =
      await makeIdentityRestorationFixture('git-duplicate-restoration');
    const duplicatePath = 'durable/projects/threadnote/git-duplicate-owner.md';
    const duplicate =
      'MEMORY\nkind: durable\nstatus: active\nvisibility: shared\nproject: threadnote\ntopic: git-duplicate-owner\nmemory_id: tn_established_identity\n\nOther Git owner.\n';
    await writeFile(join(seed, relativePath), restored, 'utf8');
    await writeFile(join(seed, duplicatePath), duplicate, 'utf8');
    await git(['add', relativePath, duplicatePath], seed);
    await git(['commit', '-m', 'restore identity beside duplicate Git owner'], seed);
    await git(['push', 'origin', 'main'], seed);

    await runShareSync(config, {push: false});

    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toBe(transient);
    await expect(readFile(join(home, 'share', 'auto-sync-pending-reindexes.json'), 'utf8')).resolves.toContain(
      relativePath,
    );
  }, 20000);

  it('recognizes only identity histories that return from the current id to the incoming id', () => {
    const id = fc
      .string({unit: fc.constantFrom(...'0123456789abcdef'), minLength: 1, maxLength: 24})
      .map(value => `tn_${value}`);
    fc.assert(
      fc.property(fc.uniqueArray(id, {minLength: 3, maxLength: 3}), ([incoming, current, unrelated]) => {
        expect(isRestoredSharedMemoryIdentityHistory([incoming, current, incoming], current, incoming)).toBe(true);
        expect(
          isRestoredSharedMemoryIdentityHistory(
            [incoming, incoming, current, current, undefined, incoming, incoming],
            current,
            incoming,
          ),
        ).toBe(true);
        expect(isRestoredSharedMemoryIdentityHistory([incoming, current, unrelated, incoming], current, incoming)).toBe(
          false,
        );
        expect(isRestoredSharedMemoryIdentityHistory([incoming, unrelated, incoming], current, incoming)).toBe(false);
      }),
      {numRuns: 64},
    );
  });

  it('resolves a pending modified conflict by taking shared content', async () => {
    const {config, home, root, seed, worktree} = await makeShareRepo();
    const {store} = await nativeStoreFixture(root);
    const relativePath = 'durable/projects/threadnote/shared.md';
    const id = `default:${relativePath}`;
    const uri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/shared.md';
    const oldContent = 'MEMORY\nkind: durable\nstatus: active\n\nold shared';
    const newContent = 'MEMORY\nkind: durable\nstatus: active\n\nnew shared';
    await mkdir(join(seed, 'durable', 'projects', 'threadnote'), {recursive: true});
    await writeFile(join(seed, relativePath), `${oldContent}\n`, 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await runShareSync(config, {push: false});
    await writeFile(join(seed, relativePath), newContent, 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'update shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await git(['-C', worktree, 'fetch', 'origin']);
    await git(['-C', worktree, 'rebase', '@{u}']);
    await writeCanonicalResource(store, uri, 'MEMORY\nkind: durable\nstatus: active\n\nlocal edit\n', 'utf8');

    const pendingPath = join(home, 'share', 'auto-sync-pending-reindexes.json');
    await writeFile(
      pendingPath,
      `${JSON.stringify(
        {
          teams: {
            default: [
              {path: join(worktree, relativePath), previousContent: oldContent, relativePath, status: 'modified'},
            ],
          },
          version: 1,
        },
        undefined,
        2,
      )}\n`,
      'utf8',
    );

    await resolveShareConflict(config, id, {take: 'shared'});

    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toBe(newContent);
    await expect(readFile(join(worktree, relativePath), 'utf8')).resolves.toBe(newContent);
    await expect(readFile(pendingPath, 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
  }, 10000);

  it('resolves a pending modified conflict by publishing local content', async () => {
    const {config, home, root, seed, worktree} = await makeShareRepo();
    const {store} = await nativeStoreFixture(root);
    const relativePath = 'durable/projects/threadnote/shared.md';
    const id = `default:${relativePath}`;
    const uri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/shared.md';
    const oldContent = 'MEMORY\nkind: durable\nstatus: active\n\nold shared';
    const newContent = 'MEMORY\nkind: durable\nstatus: active\n\nnew shared';
    const localContent = 'MEMORY\nkind: durable\nstatus: active\n\nlocal edit\n';
    await mkdir(join(seed, 'durable', 'projects', 'threadnote'), {recursive: true});
    await writeFile(join(seed, relativePath), `${oldContent}\n`, 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await runShareSync(config, {push: false});
    await writeFile(join(seed, relativePath), newContent, 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'update shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await git(['-C', worktree, 'fetch', 'origin']);
    await git(['-C', worktree, 'rebase', '@{u}']);
    await writeCanonicalResource(store, uri, localContent, 'utf8');

    const pendingPath = join(home, 'share', 'auto-sync-pending-reindexes.json');
    await writeFile(
      pendingPath,
      `${JSON.stringify(
        {
          teams: {
            default: [
              {path: join(worktree, relativePath), previousContent: oldContent, relativePath, status: 'modified'},
            ],
          },
          version: 1,
        },
        undefined,
        2,
      )}\n`,
      'utf8',
    );

    await resolveShareConflict(config, id, {push: false, take: 'local'});

    await expect(readFile(join(worktree, relativePath), 'utf8')).resolves.toBe(localContent);
    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toBe(localContent);
    await expect(readFile(pendingPath, 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
    await expect(gitOutput(['log', '-1', '--format=%s'], worktree)).resolves.toBe(`share: resolve ${relativePath}`);
  }, 10000);

  it('resolves a pending removed conflict by taking the shared deletion', async () => {
    const {config, home, root, seed, worktree} = await makeShareRepo();
    const {store} = await nativeStoreFixture(root);
    const relativePath = 'durable/projects/threadnote/shared.md';
    const id = `default:${relativePath}`;
    const uri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/shared.md';
    const oldContent = 'MEMORY\nkind: durable\nstatus: active\n\nold shared';
    await mkdir(join(seed, 'durable', 'projects', 'threadnote'), {recursive: true});
    await writeFile(join(seed, relativePath), `${oldContent}\n`, 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await runShareSync(config, {push: false});
    await rm(join(seed, relativePath));
    await git(['add', '-A'], seed);
    await git(['commit', '-m', 'delete shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await git(['-C', worktree, 'fetch', 'origin']);
    await git(['-C', worktree, 'rebase', '@{u}']);
    await writeCanonicalResource(store, uri, 'MEMORY\nkind: durable\nstatus: active\n\nlocal edit\n', 'utf8');

    const pendingPath = join(home, 'share', 'auto-sync-pending-reindexes.json');
    await writeFile(
      pendingPath,
      `${JSON.stringify(
        {
          teams: {
            default: [
              {path: join(worktree, relativePath), previousContent: oldContent, relativePath, status: 'removed'},
            ],
          },
          version: 1,
        },
        undefined,
        2,
      )}\n`,
      'utf8',
    );

    const deletionConflicts = await runEffect(listShareConflicts(config, {team: 'default'}));
    expect(formatShareConflictNextSteps('default', deletionConflicts)).toContain(
      `threadnote share conflict resolve ${id} --take shared`,
    );

    const failureDirectory = dirname(canonicalResourceFile(store, uri));
    await chmod(failureDirectory, 0o000);
    await expect(resolveShareConflict(config, id, {take: 'shared'})).rejects.toThrow(
      /resource stat|permission|EACCES/i,
    );
    await chmod(failureDirectory, 0o700);
    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toContain('local edit');
    await expect(readFile(pendingPath, 'utf8')).resolves.toContain(relativePath);

    await resolveShareConflict(config, id, {take: 'shared'});

    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
    await expect(readFile(join(worktree, relativePath), 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
    await expect(readFile(pendingPath, 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
  }, 10000);

  it('resolves a pending removed conflict by restoring local content to the shared repo', async () => {
    const {config, home, root, seed, worktree} = await makeShareRepo();
    const {store} = await nativeStoreFixture(root);
    const relativePath = 'durable/projects/threadnote/shared.md';
    const id = `default:${relativePath}`;
    const uri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/shared.md';
    const oldContent = 'MEMORY\nkind: durable\nstatus: active\n\nold shared';
    const localContent = 'MEMORY\nkind: durable\nstatus: active\n\nlocal edit\n';
    await mkdir(join(seed, 'durable', 'projects', 'threadnote'), {recursive: true});
    await writeFile(join(seed, relativePath), `${oldContent}\n`, 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await runShareSync(config, {push: false});
    await rm(join(seed, relativePath));
    await git(['add', '-A'], seed);
    await git(['commit', '-m', 'delete shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await git(['-C', worktree, 'fetch', 'origin']);
    await git(['-C', worktree, 'rebase', '@{u}']);
    await writeCanonicalResource(store, uri, localContent, 'utf8');

    const pendingPath = join(home, 'share', 'auto-sync-pending-reindexes.json');
    await writeFile(
      pendingPath,
      `${JSON.stringify(
        {
          teams: {
            default: [
              {path: join(worktree, relativePath), previousContent: oldContent, relativePath, status: 'removed'},
            ],
          },
          version: 1,
        },
        undefined,
        2,
      )}\n`,
      'utf8',
    );

    await resolveShareConflict(config, id, {push: false, take: 'local'});

    await expect(readFile(join(worktree, relativePath), 'utf8')).resolves.toBe(localContent);
    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toBe(localContent);
    await expect(readFile(pendingPath, 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
    await expect(gitOutput(['log', '-1', '--format=%s'], worktree)).resolves.toBe(`share: resolve ${relativePath}`);
  }, 10000);

  it('keeps pending conflict inspection available when previous shared content fails scrubbing', async () => {
    const {config, home, root, worktree} = await makeShareRepo();
    const {store} = await nativeStoreFixture(root);
    const relativePath = 'durable/projects/threadnote/shared.md';
    const uri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/shared.md';
    const sharedContent = 'MEMORY\nkind: durable\nstatus: active\n\nsafe remote body\n';
    await mkdir(dirname(join(worktree, relativePath)), {recursive: true});
    await writeFile(join(worktree, relativePath), sharedContent, 'utf8');
    await writeCanonicalResource(store, uri, 'MEMORY\nkind: durable\nstatus: active\n\nlocal body\n', 'utf8');
    const pendingPath = join(home, 'share', 'auto-sync-pending-reindexes.json');
    await writeFile(
      pendingPath,
      `${JSON.stringify(
        {
          teams: {
            default: [
              {
                path: join(worktree, relativePath),
                previousContent:
                  'MEMORY\nkind: durable\nstatus: active\n\naws_session_token=abcdefghijklmnopqrstuvwxyz0123456789ABCD\n',
                relativePath,
                status: 'modified',
              },
            ],
          },
          version: 1,
        },
        undefined,
        2,
      )}\n`,
      'utf8',
    );

    const conflicts = await runEffect(listShareConflicts(config, {team: 'default'}));
    const detail = await runEffect(showShareConflict(config, `default:${relativePath}`));

    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({
      hasPreviousContent: false,
      reason: expect.stringContaining('previous shared content is not readable'),
    });
    expect(detail.sharedContent).toContain('safe remote body');
    expect(detail.previousContent).toBeUndefined();

    await resolveShareConflict(config, `default:${relativePath}`, {take: 'shared'});

    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toContain('safe remote body');
    await expect(readFile(pendingPath, 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
  });

  it('replaces divergent native canonical store content when replaying a pending modified reindex after restart', async () => {
    const {config, home, root, seed, worktree} = await makeShareRepo();
    const {store} = await nativeStoreFixture(root);
    const relativePath = 'durable/projects/threadnote/shared.md';
    const uri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/shared.md';
    const oldContent = 'MEMORY\nkind: durable\nstatus: active\n\nold shared';
    const newContent = 'MEMORY\nkind: durable\nstatus: active\n\nnew shared';
    await mkdir(join(seed, 'durable', 'projects', 'threadnote'), {recursive: true});
    await writeFile(join(seed, relativePath), `${oldContent}\n`, 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await runShareSync(config, {push: false});
    await writeFile(join(seed, relativePath), newContent, 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'update shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await git(['-C', worktree, 'fetch', 'origin']);
    await git(['-C', worktree, 'rebase', '@{u}']);
    await writeCanonicalResource(store, uri, 'MEMORY\nkind: durable\nstatus: active\n\nlocal edit\n', 'utf8');

    const pendingPath = join(home, 'share', 'auto-sync-pending-reindexes.json');
    await writeFile(
      pendingPath,
      `${JSON.stringify(
        {
          teams: {
            default: [
              {path: join(worktree, relativePath), previousContent: oldContent, relativePath, status: 'modified'},
            ],
          },
          version: 1,
        },
        undefined,
        2,
      )}\n`,
      'utf8',
    );

    await runShareSync(config, {push: false});

    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toBe(newContent);
    await expect(readFile(pendingPath, 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
  });

  it('deletes a divergent native canonical store resource when the shared file is deleted', async () => {
    const {config, root, seed} = await makeShareRepo();
    const {store} = await nativeStoreFixture(root);
    const relativePath = 'durable/projects/threadnote/shared.md';
    const uri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/shared.md';
    await mkdir(join(seed, 'durable', 'projects', 'threadnote'), {recursive: true});
    await writeFile(join(seed, relativePath), 'MEMORY\nkind: durable\nstatus: active\n\nold shared\n', 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await runShareSync(config, {push: false});
    await writeCanonicalResource(store, uri, 'MEMORY\nkind: durable\nstatus: active\n\nlocal edit\n', 'utf8');

    await rm(join(seed, relativePath));
    await git(['add', '-A'], seed);
    await git(['commit', '-m', 'delete shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);

    await runShareSync(config, {push: false});

    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
  });

  it('keeps a shared deletion pending when native canonical store stat fails transiently', async () => {
    const {config, home, root, seed} = await makeShareRepo();
    const {store} = await nativeStoreFixture(root);
    const relativePath = 'durable/projects/threadnote/shared.md';
    const uri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/shared.md';
    await mkdir(join(seed, 'durable', 'projects', 'threadnote'), {recursive: true});
    await writeFile(join(seed, relativePath), 'MEMORY\nkind: durable\nstatus: active\n\nold shared\n', 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await runShareSync(config, {push: true});
    await git(['pull', '--rebase', 'origin', 'main'], seed);

    await rm(join(seed, relativePath));
    await git(['add', '-A'], seed);
    await git(['commit', '-m', 'delete shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    const failureDirectory = dirname(canonicalResourceFile(store, uri));
    await chmod(failureDirectory, 0o000);

    const firstResult = await syncSharedReposBeforeAgentRead(config);

    expect(firstResult.syncedTeams).toEqual(['default']);
    expect(
      EffectArray.some(firstResult.warnings, warning =>
        Effect2.pipe(warning, EffectString.includes('1 pending shared memory ingest failure')),
      ),
    ).toBe(true);
    await chmod(failureDirectory, 0o700);
    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toContain('old shared');
    const pendingPath = join(home, 'share', 'auto-sync-pending-reindexes.json');
    await expect(readFile(pendingPath, 'utf8')).resolves.toContain(relativePath);

    const secondResult = await syncSharedReposBeforeAgentRead(config);

    expect(secondResult.syncedTeams).toEqual(['default']);
    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
    await expect(readFile(pendingPath, 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
  });

  it('restores a dirty pending file before retrying its native canonical store ingest', async () => {
    const {config, home, root, seed, worktree} = await makeShareRepo();
    const {store} = await nativeStoreFixture(root);
    const relativePath = 'durable/projects/threadnote/shared.md';
    const uri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/shared.md';
    const remoteContent = 'MEMORY\nkind: durable\nstatus: active\n\nremote body\n';
    await mkdir(join(seed, 'durable', 'projects', 'threadnote'), {recursive: true});
    await writeFile(join(seed, relativePath), remoteContent, 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await runShareSync(config, {push: true});
    await git(['pull', '--rebase', 'origin', 'main'], seed);

    await writeFile(
      join(worktree, relativePath),
      'MEMORY\nkind: durable\nstatus: active\n\nlocal dirty edit\n',
      'utf8',
    );
    await writeCanonicalResource(store, uri, 'MEMORY\nkind: durable\nstatus: active\n\nstale cache\n', 'utf8');
    const pendingPath = join(home, 'share', 'auto-sync-pending-reindexes.json');
    await writeFile(
      pendingPath,
      `${JSON.stringify(
        {
          teams: {
            default: [{path: join(worktree, relativePath), relativePath, status: 'added'}],
          },
          version: 1,
        },
        undefined,
        2,
      )}\n`,
      'utf8',
    );

    const result = await syncSharedReposBeforeAgentRead(config);

    expect(result.syncedTeams).toEqual(['default']);
    expect(
      EffectArray.some(result.warnings, warning =>
        Effect2.pipe(warning, EffectString.includes('restored 1 tracked shared file')),
      ),
    ).toBe(true);
    await expect(readFile(join(worktree, relativePath), 'utf8')).resolves.toBe(remoteContent);
    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toContain('remote body');
    await expect(readFile(pendingPath, 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
  });

  it('rewrites equivalent native canonical store content with duplicate managed metadata', async () => {
    const {config, root, seed} = await makeShareRepo();
    const {store} = await nativeStoreFixture(root);
    const relativePath = 'durable/projects/threadnote/shared.md';
    const uri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/shared.md';
    const trailer = EffectArray.join(['<!-- MEMORY_FIELDS', '{', '  "version": 1', '}', '-->'], '\n');
    const remoteContent = `MEMORY\nkind: durable\nstatus: active\n\nremote body\n\n${trailer}\n`;
    await mkdir(dirname(join(seed, relativePath)), {recursive: true});
    await writeFile(join(seed, relativePath), remoteContent, 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await writeCanonicalResource(
      store,
      uri,
      `${Effect2.pipe(remoteContent, EffectString.trim)}\n\n${trailer}\n`,
      'utf8',
    );

    const result = await syncSharedReposBeforeAgentRead(config);

    expect(result.syncedTeams).toEqual(['default']);
    const stored = await readFile(canonicalResourceFile(store, uri), 'utf8');
    expect(stored).toContain('remote body');
    expect(stored).not.toContain('<!-- MEMORY_FIELDS');
  });

  it('leaves equivalent native canonical store content with one managed metadata trailer byte-for-byte unchanged', async () => {
    const {config, root, seed} = await makeShareRepo();
    const {store} = await nativeStoreFixture(root);
    const relativePath = 'durable/projects/threadnote/shared.md';
    const uri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/shared.md';
    const trailer = EffectArray.join(['<!-- MEMORY_FIELDS', '{', '  "version": 1', '}', '-->'], '\n');
    const remoteContent = `MEMORY\nkind: durable\nstatus: active\n\nremote body\n\n${trailer}\n`;
    await mkdir(dirname(join(seed, relativePath)), {recursive: true});
    await writeFile(join(seed, relativePath), remoteContent, 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await writeCanonicalResource(store, uri, remoteContent, 'utf8');

    const result = await syncSharedReposBeforeAgentRead(config);

    expect(result.syncedTeams).toEqual(['default']);
    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toBe(remoteContent);
  });

  it('restores dirty tracked shared files before automatic sync', async () => {
    const {config, root, seed, worktree} = await makeShareRepo();
    const {store} = await nativeStoreFixture(root);
    const relativePath = 'durable/projects/threadnote/shared.md';
    const uri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/shared.md';
    await mkdir(join(seed, 'durable', 'projects', 'threadnote'), {recursive: true});
    await writeFile(join(seed, relativePath), 'MEMORY\nkind: durable\nstatus: active\n\nold shared\n', 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await runShareSync(config, {push: true});
    await git(['pull', '--rebase', 'origin', 'main'], seed);

    await writeFile(
      join(worktree, relativePath),
      'MEMORY\nkind: durable\nstatus: active\n\nlocal dirty edit\n',
      'utf8',
    );
    await writeFile(join(seed, relativePath), 'MEMORY\nkind: durable\nstatus: active\n\nremote update\n', 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'update shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);

    const result = await syncSharedReposBeforeAgentRead(config);

    expect(result.syncedTeams).toEqual(['default']);
    expect(
      EffectArray.some(result.warnings, warning =>
        Effect2.pipe(warning, EffectString.includes('restored 1 tracked shared file')),
      ),
    ).toBe(true);
    await expect(gitOutput(['status', '--porcelain'], worktree)).resolves.toBe('');
    await expect(readFile(join(worktree, relativePath), 'utf8')).resolves.toContain('remote update');
    await expect(readFile(canonicalResourceFile(store, uri), 'utf8')).resolves.toContain('remote update');
  });

  it('carries a behind team across a process-state restart through the fetch receipt', async () => {
    const {config, home, seed} = await makeShareRepo();
    const relativePath = 'durable/projects/threadnote/restart-receipt.md';
    const uri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/restart-receipt.md';
    await mkdir(dirname(join(seed, relativePath)), {recursive: true});
    await writeFile(
      join(seed, relativePath),
      'MEMORY\nkind: durable\nstatus: active\nproject: threadnote\ntopic: restart-receipt\n\nRemote body.\n',
      'utf8',
    );
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add restart receipt memory'], seed);
    await git(['push', 'origin', 'main'], seed);

    await refreshSharedRepos(config, true);
    const receiptPath = join(home, 'share', 'fetch-receipts', 'default.json');
    await expect(readFile(receiptPath, 'utf8').then(content => JSON.parse(content))).resolves.toMatchObject({
      behind: 1,
      succeeded: true,
    });
    clearAutoShareStateForTest();

    const result = await syncSharedReposBeforeAgentRead(config);

    expect(result.syncedTeams).toEqual(['default']);
    await expect(readFile(canonicalResourceFile(home, uri), 'utf8')).resolves.toContain('Remote body.');
    await expect(readFile(receiptPath, 'utf8').then(content => JSON.parse(content))).resolves.toMatchObject({
      behind: 0,
      succeeded: true,
    });
  });

  it('forces a primed reader to consume the first receipt written by a concurrent process after deferral', async () => {
    const {config, home, remote, root, seed, worktree} = await makeShareRepo();
    const relativePath = 'durable/projects/threadnote/concurrent-receipt.md';
    const uri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/concurrent-receipt.md';
    expect(await syncSharedReposBeforeAgentRead(config)).toEqual({syncedTeams: [], warnings: []});

    await mkdir(dirname(join(seed, relativePath)), {recursive: true});
    await writeFile(
      join(seed, relativePath),
      'MEMORY\nkind: durable\nstatus: active\nproject: threadnote\ntopic: concurrent-receipt\n\nRemote body.\n',
      'utf8',
    );
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add concurrent receipt memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await git(['fetch', 'origin'], worktree);

    const ready = join(root, 'receipt-owner.ready');
    const release = join(root, 'receipt-owner.release');
    const helper = join(import.meta.dirname, '../helpers/share-lock-receipt-owner.ts');
    const owner = Bun.spawn({
      cmd: [process.execPath, helper, home, ready, release, remote, worktree],
      stderr: 'pipe',
      stdout: 'pipe',
    });
    let ownerExitCode: number | undefined;
    try {
      const readyDeadline = Date.now() + 10_000;
      while (!(await Bun.file(ready).exists())) {
        if (owner.exitCode !== null) {
          throw TestError.make({
            message: `Receipt owner exited before acquiring the lock: ${await new Response(owner.stderr).text()}`,
          });
        }
        if (Date.now() >= readyDeadline) {
          throw TestError.make({
            message: 'Timed out waiting for the receipt owner to acquire the shared repository lock.',
          });
        }
        await Bun.sleep(10);
      }
      const deferred = await syncSharedReposBeforeAgentRead(config);

      expect(deferred).toEqual({syncedTeams: [], warnings: [], deferred: true});
      await expect(readFile(canonicalResourceFile(home, uri), 'utf8')).rejects.toMatchObject({code: 'ENOENT'});
    } finally {
      await writeFile(release, 'release\n', 'utf8');
      const exited = await Promise.race([owner.exited, Bun.sleep(5_000).then(() => undefined)]);
      if (exited === undefined) owner.kill(9);
      ownerExitCode = await owner.exited;
    }
    if (ownerExitCode !== 0) {
      throw TestError.make({
        message: `Receipt owner exited with ${ownerExitCode}: ${await new Response(owner.stderr).text()}`,
      });
    }

    const caughtUp = await syncSharedReposBeforeAgentRead(config);

    expect(caughtUp.syncedTeams).toEqual(['default']);
    await expect(readFile(canonicalResourceFile(home, uri), 'utf8')).resolves.toContain('Remote body.');
    await expect(
      readFile(join(home, 'share', 'fetch-receipts', 'default.json'), 'utf8').then(content => JSON.parse(content)),
    ).resolves.toMatchObject({behind: 0, succeeded: true});
  });

  it('leaves an in-progress rebase untouched when retrying pending ingestion', async () => {
    const {config, home, seed, worktree} = await makeShareRepo();
    const relativePath = 'durable/projects/threadnote/shared.md';
    const oldContent = 'MEMORY\nkind: durable\nstatus: active\n\nold shared\n';
    await mkdir(dirname(join(seed, relativePath)), {recursive: true});
    await writeFile(join(seed, relativePath), oldContent, 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await git(['pull', '--rebase', 'origin', 'main'], worktree);

    await writeFile(
      join(worktree, relativePath),
      'MEMORY\nkind: durable\nstatus: active\n\nlocal resolution\n',
      'utf8',
    );
    await git(['add', relativePath], worktree);
    await git(['commit', '-m', 'local shared edit'], worktree);
    await writeFile(join(seed, relativePath), 'MEMORY\nkind: durable\nstatus: active\n\nremote resolution\n', 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'remote shared edit'], seed);
    await git(['push', 'origin', 'main'], seed);
    await git(['fetch', 'origin'], worktree);
    const rebase = await runEffect(runCommand('git', ['rebase', 'origin/main'], {allowFailure: true, cwd: worktree}));
    expect(rebase.exitCode).not.toBe(0);
    await writeFile(
      join(home, 'share', 'auto-sync-pending-reindexes.json'),
      `${JSON.stringify(
        {
          teams: {
            default: [{path: join(worktree, relativePath), relativePath, status: 'modified'}],
          },
          version: 1,
        },
        undefined,
        2,
      )}\n`,
      'utf8',
    );
    const statusBefore = await gitOutput(['status', '--porcelain'], worktree);
    const indexBefore = await gitOutput(['ls-files', '-u'], worktree);
    const contentBefore = await readFile(join(worktree, relativePath), 'utf8');

    const result = await syncSharedReposBeforeAgentRead(config);

    expect(result.syncedTeams).toEqual([]);
    expect(
      EffectArray.some(result.warnings, warning =>
        Effect2.pipe(warning, EffectString.includes('Git operation already in progress')),
      ),
    ).toBe(true);
    expect(
      EffectArray.some(result.warnings, warning =>
        Effect2.pipe(warning, EffectString.includes('continued for other remote changes')),
      ),
    ).toBe(false);
    await expect(gitOutput(['status', '--porcelain'], worktree)).resolves.toBe(statusBefore);
    await expect(gitOutput(['ls-files', '-u'], worktree)).resolves.toBe(indexBefore);
    await expect(readFile(join(worktree, relativePath), 'utf8')).resolves.toBe(contentBefore);
  });

  it('leaves an in-progress merge index and worktree untouched', async () => {
    const {config, seed, worktree} = await makeShareRepo();
    const relativePath = 'durable/projects/threadnote/shared.md';
    await mkdir(dirname(join(seed, relativePath)), {recursive: true});
    await writeFile(join(seed, relativePath), 'MEMORY\nkind: durable\nstatus: active\n\nremote body\n', 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await git(['fetch', 'origin'], worktree);
    await git(['merge', '--no-ff', '--no-commit', 'origin/main'], worktree);
    const statusBefore = await gitOutput(['status', '--porcelain'], worktree);
    const indexBefore = await gitOutput(['diff', '--cached', '--binary'], worktree);
    const contentBefore = await readFile(join(worktree, relativePath), 'utf8');

    const result = await syncSharedReposBeforeAgentRead(config);

    expect(result.syncedTeams).toEqual([]);
    expect(
      EffectArray.some(result.warnings, warning =>
        Effect2.pipe(warning, EffectString.includes('Git operation already in progress')),
      ),
    ).toBe(true);
    await expect(gitOutput(['status', '--porcelain'], worktree)).resolves.toBe(statusBefore);
    await expect(gitOutput(['diff', '--cached', '--binary'], worktree)).resolves.toBe(indexBefore);
    await expect(readFile(join(worktree, relativePath), 'utf8')).resolves.toBe(contentBefore);
  });

  it('preserves unrelated untracked files and reports that automatic sync is blocked', async () => {
    const {config, seed, worktree} = await makeShareRepo();
    const relativePath = 'durable/projects/threadnote/shared.md';
    await writeFile(join(worktree, 'local.txt'), 'local only\n', 'utf8');
    await mkdir(join(seed, 'durable', 'projects', 'threadnote'), {recursive: true});
    await writeFile(join(seed, relativePath), 'MEMORY\nkind: durable\nstatus: active\n\nremote body\n', 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);

    const result = await syncSharedReposBeforeAgentRead(config);

    expect(result.syncedTeams).toEqual([]);
    expect(
      EffectArray.some(result.warnings, warning =>
        Effect2.pipe(warning, EffectString.includes('untracked or unmanaged changes')),
      ),
    ).toBe(true);
    await expect(readFile(join(worktree, 'local.txt'), 'utf8')).resolves.toBe('local only\n');
    await expect(gitOutput(['rev-parse', 'HEAD'], worktree)).resolves.not.toBe(
      await gitOutput(['rev-parse', 'origin/main'], worktree),
    );
  });

  it('does not let one failed memory ingest block later remote memories', async () => {
    const {config, home, root, seed, worktree} = await makeShareRepo();
    const {store} = await nativeStoreFixture(root);
    const blockedPath = 'durable/projects/threadnote/blocked.md';
    const safePath = 'durable/projects/threadnote/safe.md';
    const safeUri = 'threadnote://user/denys/memories/shared/default/durable/projects/threadnote/safe.md';
    await mkdir(join(seed, 'durable', 'projects', 'threadnote'), {recursive: true});
    await writeFile(
      join(seed, blockedPath),
      EffectArray.join(
        [
          'MEMORY',
          'kind: durable',
          'status: active',
          '',
          EffectArray.join(['aws_session_token=', 'abcdefghijklmnopqrstuvwxyz0123456789ABCD'], ''),
        ],
        '\n',
      ) + '\n',
      'utf8',
    );
    await git(['add', blockedPath], seed);
    await git(['commit', '-m', 'add blocked shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);

    const firstResult = await syncSharedReposBeforeAgentRead(config);

    expect(firstResult.syncedTeams).toEqual(['default']);
    expect(
      EffectArray.some(firstResult.warnings, warning =>
        Effect2.pipe(warning, EffectString.includes('1 pending shared memory ingest failure')),
      ),
    ).toBe(true);

    await writeFile(join(seed, safePath), 'MEMORY\nkind: durable\nstatus: active\n\nsafe body\n', 'utf8');
    await git(['add', safePath], seed);
    await git(['commit', '-m', 'add safe shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await git(['-C', worktree, 'fetch', 'origin']);

    const secondResult = await syncSharedReposBeforeAgentRead(config);

    expect(secondResult.syncedTeams).toEqual(['default']);
    expect(
      EffectArray.some(secondResult.warnings, warning =>
        Effect2.pipe(warning, EffectString.includes('1 pending shared memory ingest failure')),
      ),
    ).toBe(true);
    expect(
      EffectArray.some(secondResult.warnings, warning =>
        Effect2.pipe(warning, EffectString.includes('Automatic sync continued for other remote changes')),
      ),
    ).toBe(true);
    await expect(readFile(canonicalResourceFile(store, safeUri), 'utf8')).resolves.toContain('safe body');
    await expect(gitOutput(['rev-parse', 'HEAD'], worktree)).resolves.toBe(
      await gitOutput(['rev-parse', 'origin/main'], worktree),
    );
    await expect(readFile(join(home, 'share', 'auto-sync-pending-reindexes.json'), 'utf8')).resolves.toContain(
      blockedPath,
    );
  });

  it('materializes previous content only for a failed remote update', async () => {
    const {config, home, seed} = await makeShareRepo();
    const relativePath = 'durable/projects/threadnote/shared.md';
    const oldContent = 'MEMORY\nkind: durable\nstatus: active\n\nold shared\n';
    await mkdir(dirname(join(seed, relativePath)), {recursive: true});
    await writeFile(join(seed, relativePath), oldContent, 'utf8');
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'add shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);
    await runShareSync(config, {push: true});
    await git(['pull', '--rebase', 'origin', 'main'], seed);

    await writeFile(
      join(seed, relativePath),
      EffectArray.join(
        [
          'MEMORY',
          'kind: durable',
          'status: active',
          '',
          EffectArray.join(['aws_session_token=', 'abcdefghijklmnopqrstuvwxyz0123456789ABCD'], ''),
        ],
        '\n',
      ) + '\n',
      'utf8',
    );
    await git(['add', relativePath], seed);
    await git(['commit', '-m', 'update shared memory'], seed);
    await git(['push', 'origin', 'main'], seed);

    const result = await syncSharedReposBeforeAgentRead(config);

    expect(
      EffectArray.some(result.warnings, warning =>
        Effect2.pipe(warning, EffectString.includes('1 pending shared memory ingest failure')),
      ),
    ).toBe(true);
    const pending = decodePendingReindexes(
      await readFile(join(home, 'share', 'auto-sync-pending-reindexes.json'), 'utf8'),
    );
    expect(pending.teams.default[0]?.previousContent).toBe(oldContent);
    expect(pending.teams.default[0]?.previousRevision).toBeUndefined();
  });
});

type TestPendingReindexEntry = {
  readonly path?: string;
  readonly relativePath?: string;
  readonly status?: string;
  readonly previousContent?: string;
  readonly previousRevision?: string;
};

type TestPendingReindexes = {
  readonly version: number;
  readonly teams: Record<string, unknown> & {default: TestPendingReindexEntry[]};
};

/** A shared memory document. */
const note = (topic: string, body: string, id = topic) =>
  `MEMORY\nkind: durable\nstatus: active\nvisibility: shared\nproject: ${PROJECT}\ntopic: ${topic}\nmemory_id: tn_${EffectString.replaceAll('-', '_')(id)}\n\n${body}\n`;
const noteFile = (topic: string) => `durable/projects/${PROJECT}/${topic}.md`;
const LEAKED_NOTE = note('leaked-note', SECRET);
const NEWER_LEAKED_NOTE = note('leaked-note', NEWER_SECRET);
const PURGED_VERSIONS = [LEAKED_NOTE, NEWER_LEAKED_NOTE];

const tombstonesOf = (versions: readonly string[], relativePath = LEAKED, purgedAt = 1) =>
  encodeSharePurgeTombstones([
    {
      pathHash: sharePurgePathHash(relativePath),
      purgedAt,
      versions: EffectArray.map(versions, content => sharePurgedVersion(LEAKED_URI, content)),
    },
  ]);

/** The text of a failure, or of a defect: a sync also throws. */
const failureOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.exit(effect), exit => (Exit.isFailure(exit) ? Cause.pretty(exit.cause) : 'no failure'));

const writeIn = (worktree: string, relativePath: string, content: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const target = join(worktree, relativePath);
    yield* fs.makeDirectory(dirname(target), {recursive: true});
    yield* fs.writeFileString(target, content);
  });

const commitIn = (worktree: string, message: string, files: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    yield* Effect.forEach(EffectRecord.toEntries(files), ([file, content]) => writeIn(worktree, file, content));
    yield* gitIn(worktree, 'add', '--all');
    yield* gitIn(worktree, 'commit', '--quiet', '-m', message);
  });

/**
 * A laptop that synced the two versions of the leaked note, and the notes of a colleague before and after it. `purge`
 * rewrites the remote as the server does: every commit without the file, then the tombstone, and a forced push.
 */
const rewriteFixture = Effect.gen(function* () {
  const repo = yield* Effect.acquireRelease(Effect.promise(makeShareRepo), ({root}) =>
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

const rewriteTest = <A, E>(
  name: string,
  test: (fixture: Effect.Success<typeof rewriteFixture>) => Effect.Effect<A, E, Effect.Services<typeof rewriteFixture>>,
) =>
  effectIt.effect(name, () =>
    Effect.flatMap(rewriteFixture, test).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

/** Another bare remote with a clone in `other`, which has one commit. */
const otherRemote = (root: string, pushed: boolean) =>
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
const hashOf = (config: string) => /^threadnote\.shareremotehash=(.+)$/mu.exec(config)?.[1];

const SYSTEM_PATH = process.env.PATH ?? '';
const withEnvironment = <A, E, R>(name: string, value: string, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => vi.stubEnv(name, value)),
    () => effect,
    () => Effect.sync(() => vi.unstubAllEnvs()),
  );

describe('share sync after the remote history was rewritten', () => {
  effectIt.effect('a laptop recovers from a purge by the team memory server', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const {remote, root, start} = yield* setupServer();
      const writer = yield* start();
      yield* writeLeakedNote(writer);
      const config: RuntimeConfig = {
        account: 'local',
        agentContextHome: join(root, 'laptop'),
        agentId: 'threadnote',
        manifestPath: join(root, 'laptop', 'seed-manifest.yaml'),
        user: USER,
      };
      yield* runShareInitEffect(config, remote, {team: 'docs'});
      yield* Effect.addFinalizer(() => Effect.sync(clearAutoShareStateForTest));
      const worktree = join(config.agentContextHome, 'share', 'worktrees', 'docs');
      yield* gitIdentity(worktree);
      const registry = new EffectMcpServerRegistry();
      registerSearchTool(registry, config, 'recall_context', 'Recall.', {heartbeatMilliseconds: 100});
      registerReadTool(registry, config, 'read_context', 'Read.');
      const read = Effect.map(registry.invokeTool('read_context', {uri: LEAKED_URI}), JSON.stringify);
      const recall = Effect.map(registry.invokeTool('recall_context', {query: 'leaked note'}), JSON.stringify);
      const indexed = Effect.map(loadRecallIndexData(config, {includeInactive: false}), data =>
        EffectArray.map(data.candidates, ({uri}) => uri),
      );
      expect(yield* read).toContain(NEWER_SECRET);
      expect(yield* indexed).toContain(LEAKED_URI);
      expect(yield* recall).toContain('leaked-note');
      yield* commitIn(worktree, 'laptop note', {[noteFile('laptop-note')]: note('laptop-note', 'Not pushed.')});

      expect((yield* serverPurge(writer))?.state).toBe('success');
      const purgedHead = yield* gitIn(remote, 'rev-parse', 'main');
      const {output} = yield* captureConsole(runShareSyncEffect(config, {team: 'docs'}));

      expect(output).toContain('was rewritten');
      expect(output).toContain('keeps 1 unpushed file change(s)');
      // Only the kept memory is new on the remote, on top of the purged history.
      expect(yield* gitIn(remote, 'rev-parse', 'main^')).toBe(purgedHead);
      expect(yield* gitIn(remote, 'diff', '--name-only', purgedHead, 'main')).toBe(noteFile('laptop-note'));
      expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
      expect(yield* gitLeaks(worktree, 'all')).toEqual([]);
      expect(yield* leaksIn(join(config.agentContextHome, 'data'))).toEqual([]);
      expect(yield* read).toContain('does not exist');
      expect(yield* indexed).not.toContain(LEAKED_URI);
      expect(yield* recall).not.toContain('leaked-note');
      expect(yield* fs.exists(join(worktree, noteFile('laptop-note')))).toBe(true);
    }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  rewriteTest('a normal sync rebases as before and reports no rewrite', ({onRemote, purge, seed, sync, worktree}) =>
    Effect.gen(function* () {
      yield* purge();
      yield* sync();
      yield* commitIn(seed, 'a colleague', {[noteFile('colleague-note')]: note('colleague-note', 'Remote.')});
      yield* gitIn(seed, 'push', 'origin', 'main');
      const remoteHead = yield* gitIn(seed, 'rev-parse', 'HEAD');
      yield* commitIn(worktree, 'my first commit', {[noteFile('first-note')]: note('first-note', 'One.')});
      yield* commitIn(worktree, 'my second commit', {[noteFile('second-note')]: note('second-note', 'Two.')});

      const output = yield* sync();

      expect(output).not.toMatch(/rewritten|Dropped|old history/u);
      expect(yield* gitIn(worktree, 'log', '--format=%s', `${remoteHead}..HEAD`)).toBe(
        'my second commit\nmy first commit',
      );
      expect(yield* onRemote(noteFile('second-note'))).toContain('Two.');
      // The reflog is still there: nothing was cleaned up.
      expect(yield* gitIn(worktree, 'reflog', 'show', 'main')).toContain('rebase');
    }),
  );

  rewriteTest(
    'keeps every kind of unpushed change after a background fetch, also over a second purge',
    ({config, expectPurged, home, onRemote, purge, remote, seed, stored, sync, worktree}) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const glob = `durable/projects/${PROJECT}/[a]*-data.json`;
        yield* commitIn(worktree, 'committed', {
          [noteFile('committed-note')]: note('committed-note', 'Committed.'),
          [noteFile('edited-note')]: note('edited-note', 'Edited on the laptop.'),
        });
        yield* gitIn(worktree, 'mv', noteFile('moved-note'), noteFile('renamed-note'));
        yield* writeIn(worktree, noteFile('staged-note'), note('staged-note', 'Staged.'));
        yield* gitIn(worktree, 'add', noteFile('staged-note'));
        yield* writeIn(worktree, noteFile('committed-note'), note('committed-note', 'Committed, then changed.'));
        yield* fs.remove(join(worktree, noteFile('deleted-note')));
        yield* writeIn(worktree, glob, '{}');
        yield* writeIn(worktree, noteFile('untracked-note'), note('untracked-note', 'Untracked.'));
        // A colleague deletes a note after the laptop synced it; it must not come back.
        yield* gitIn(seed, 'rm', '--quiet', noteFile('after-note'));
        yield* gitIn(seed, 'commit', '--quiet', '-m', 'delete');
        yield* purge();
        yield* refreshSharedReposInBackground(config, true);
        const purgedHead = yield* gitIn(remote, 'rev-parse', 'main');

        const output = yield* sync();

        expect(output).toContain('was rewritten');
        expect(output).not.toContain('Dropped');
        yield* expectPurged;
        expect(yield* gitIn(remote, 'diff', '--name-status', '--no-renames', purgedHead, 'main')).toBe(
          EffectArray.join(
            [
              `A\t${glob}`,
              `A\t${noteFile('committed-note')}`,
              `D\t${noteFile('deleted-note')}`,
              `M\t${noteFile('edited-note')}`,
              `D\t${noteFile('moved-note')}`,
              `A\t${noteFile('renamed-note')}`,
              `A\t${noteFile('staged-note')}`,
              `A\t${noteFile('untracked-note')}`,
            ],
            '\n',
          ),
        );
        expect(yield* onRemote(noteFile('committed-note'))).toContain('Committed, then changed.');
        expect(yield* stored(noteFile('untracked-note'))).toContain('Untracked.');
        expect(yield* stored(noteFile('deleted-note'))).toBeUndefined();
        expect(yield* stored(noteFile('after-note'))).toBeUndefined();

        // The next purge rewrites the new history, which holds the laptop's own pushed commit.
        yield* gitIn(seed, 'fetch', '--quiet');
        yield* gitIn(seed, 'reset', '--quiet', '--hard', 'origin/main');
        const second = noteFile('staged-note');
        yield* purge(tombstonesOf([note('staged-note', 'Staged.')], second, 2), second);
        yield* writeIn(worktree, noteFile('last-note'), note('last-note', 'Last.'));
        expect(yield* sync()).toContain('keeps 1 unpushed file change(s)');
        expect(yield* stored(second)).toBeUndefined();
        expect(yield* onRemote(noteFile('last-note'))).toContain('Last.');
        expect(yield* gitIn(remote, 'ls-tree', '-r', '--name-only', 'main')).not.toContain(second);
        expect(yield* leaksIn(home, ['Staged.'])).toEqual([]);
      }),
  );

  rewriteTest(
    'drops and reports a local change of the purged memory',
    ({expectPurged, onRemote, purge, sync, worktree}) =>
      Effect.gen(function* () {
        const changed = `${NEWER_LEAKED_NOTE}\nA remark of the laptop.\n`;
        yield* commitIn(worktree, 'change', {[LEAKED]: changed});
        yield* writeIn(worktree, LEAKED, `${changed}\nMore.\n`);
        yield* writeIn(worktree, noteFile('kept-note'), note('kept-note', 'Kept.'));
        yield* purge();
        const output = yield* sync();
        expect(output).toContain('keeps 1 unpushed file change(s)');
        expect(output).toContain(`Dropped the local change of ${LEAKED}`);
        yield* expectPurged;
        expect(yield* onRemote(noteFile('kept-note'))).toContain('Kept.');
        expect(yield* sync()).not.toMatch(/rewritten|Dropped/u);
      }),
  );

  rewriteTest(
    'drops a local change after a purge that could only delete the file',
    ({onRemote, remote, seed, stored, sync, worktree}) =>
      Effect.gen(function* () {
        yield* commitIn(worktree, 'change', {
          [LEAKED]: `${NEWER_LEAKED_NOTE}\nA remark of the laptop.\n`,
          [noteFile('kept-note')]: note('kept-note', 'Kept.'),
        });
        yield* gitIn(seed, 'rm', '--quiet', LEAKED);
        yield* commitIn(seed, 'cloud: purge a memory', {[SHARE_PURGE_TOMBSTONE_FILE]: tombstonesOf(PURGED_VERSIONS)});
        yield* gitIn(seed, 'push', 'origin', 'main');
        const purgedHead = yield* gitIn(remote, 'rev-parse', 'main');
        const output = yield* sync();
        expect(output).not.toContain('rewritten');
        expect(output).toContain(`Dropped the local change of ${LEAKED}`);
        expect(yield* stored(LEAKED)).toBeUndefined();
        expect(yield* gitIn(remote, 'log', '--format=', '--name-only', `${purgedHead}..main`)).toBe(
          noteFile('kept-note'),
        );
        expect(yield* onRemote(noteFile('kept-note'))).toContain('Kept.');
      }),
  );

  rewriteTest(
    'does not push the old history that an older Threadnote rebased onto the new one',
    ({expectPurged, purge, remote, sync, worktree}) =>
      Effect.gen(function* () {
        yield* commitIn(worktree, 'laptop', {[noteFile('kept-note')]: note('kept-note', 'Kept.')});
        yield* purge();
        yield* gitIn(worktree, 'fetch', '--quiet');
        yield* gitIn(worktree, 'rebase', '--quiet', 'origin/main');
        expect(yield* gitLeaks(worktree, 'reachable')).not.toEqual([]);
        yield* gitIn(worktree, 'merge-base', '--is-ancestor', 'origin/main', 'HEAD');
        yield* sync();
        yield* expectPurged;
        expect(yield* remoteHas(remote, noteFile('kept-note'))).toBe(true);
      }),
  );

  rewriteTest(
    'recognizes the old history without any record of the earlier remote branch',
    ({config, expectPurged, purge, remote, seed, sync, worktree}) =>
      Effect.gen(function* () {
        yield* commitIn(worktree, 'laptop', {[noteFile('kept-note')]: note('kept-note', 'Kept.')});
        yield* gitIn(seed, 'rm', '--quiet', noteFile('after-note'));
        yield* gitIn(seed, 'commit', '--quiet', '-m', 'delete');
        yield* purge();
        yield* refreshSharedReposInBackground(config, true);
        yield* gitIn(worktree, 'reflog', 'expire', '--expire=now', '--all');
        yield* sync();
        yield* expectPurged;
        expect(yield* remoteHas(remote, noteFile('kept-note'))).toBe(true);
        expect(yield* remoteHas(remote, noteFile('after-note'))).toBe(false);
      }),
  );

  rewriteTest(
    'replaces the purged memory in the store when a new one has its path',
    ({config, purge, remote, seed, stored, worktree}) =>
      Effect.gen(function* () {
        yield* purge();
        const replacement = note('leaked-note', 'A harmless note.', 'another-memory');
        yield* commitIn(seed, 'a new memory', {[LEAKED]: replacement});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* refreshSharedReposInBackground(config, true);

        // The automatic sync before a read recovers too when the laptop has no local work.
        const result = yield* syncSharedReposBeforeAgentReadEffect(config);

        expect(result.syncedTeams).toEqual(['default']);
        expect(EffectArray.join(result.warnings, '\n')).toContain('was rewritten');
        expect(yield* stored(LEAKED)).toContain('A harmless note.');
        expect(yield* gitIn(worktree, 'rev-parse', 'HEAD')).toBe(yield* gitIn(remote, 'rev-parse', 'main'));
        expect(yield* gitIn(worktree, 'cat-file', '--batch-all-objects', '--batch')).not.toContain('zanzibar');
      }),
  );

  rewriteTest(
    'the automatic sync leaves local work for a manual sync',
    ({config, expectPurged, onRemote, purge, sync, worktree}) =>
      Effect.gen(function* () {
        yield* purge();
        yield* refreshSharedReposInBackground(config, true);
        const edited = noteFile('edited-note');
        yield* writeIn(worktree, edited, note('edited-note', 'Not committed.'));
        const dirty = yield* syncSharedReposBeforeAgentReadEffect(config);
        expect(dirty.syncedTeams).toEqual([]);
        expect(EffectArray.join(dirty.warnings, '\n')).toMatch(/was rewritten.*uncommitted changes/u);
        yield* commitIn(worktree, 'laptop');
        const ahead = yield* syncSharedReposBeforeAgentReadEffect(config);
        expect(ahead.syncedTeams).toEqual([]);
        expect(EffectArray.join(ahead.warnings, '\n')).toContain('local commits ahead');
        yield* sync();
        yield* expectPurged;
        expect(yield* onRemote(edited)).toContain('Not committed.');
      }),
  );

  rewriteTest('a read-only clone moves to the new history', ({config, expectPurged, purge}) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const teamsFile = join(config.agentContextHome, 'share', 'teams.json');
      const teams = decodeShareTeamsFile(yield* fs.readFileString(teamsFile));
      yield* fs.writeFileString(
        teamsFile,
        JSON.stringify({...teams, teams: {default: {...teams.teams.default, access: 'read-only'}}}),
      );
      yield* purge();
      yield* refreshSharedReposInBackground(config, true);
      const {output} = yield* captureConsole(runShareSyncEffect(config, {}));
      expect(output).toContain('was rewritten');
      expect(output).toContain('push disabled');
      yield* expectPurged;
    }),
  );

  rewriteTest(
    'a conflict stops as in every sync, and the sync after it finishes the recovery',
    ({expectPurged, onRemote, purge, seed, sync, worktree}) =>
      Effect.gen(function* () {
        const edited = noteFile('edited-note');
        yield* commitIn(worktree, 'laptop', {[edited]: note('edited-note', 'From the laptop.')});
        yield* commitIn(seed, 'colleague', {[edited]: note('edited-note', 'From a colleague.')});
        yield* purge();
        expect(yield* failureOf(sync())).toContain('reported conflicts');
        // Another sync does not take the conflict markers as the content.
        expect(yield* failureOf(sync())).toContain('unfinished Git operation');
        expect(yield* gitIn(worktree, 'ls-files', '--unmerged')).toContain(edited);
        yield* writeIn(worktree, edited, note('edited-note', 'From both.'));
        yield* gitIn(worktree, 'add', edited);
        yield* gitIn(worktree, '-c', 'core.editor=true', 'rebase', '--continue');
        yield* sync();
        yield* expectPurged;
        expect(yield* onRemote(edited)).toContain('From both.');
      }),
  );

  rewriteTest(
    'a failure at any step loses nothing, and the next sync finishes',
    ({expectPurged, gitdir, home, onRemote, purge, stored, sync, worktree}) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const kept = noteFile('kept-note');
        const hooks = join(gitdir, 'hooks');
        const pending = join(home, 'share', 'auto-sync-pending-reindexes.json');
        const hook = (name: string, body: string) =>
          Effect.gen(function* () {
            yield* fs.makeDirectory(hooks, {recursive: true});
            yield* fs.writeFileString(join(hooks, name), `#!/bin/sh\n${body}\n`);
            yield* fs.chmod(join(hooks, name), 0o755);
          });
        yield* writeIn(worktree, kept, note('kept-note', 'Kept.'));
        yield* writeIn(worktree, LEAKED, `${NEWER_LEAKED_NOTE}\nA remark of the laptop.\n`);
        yield* purge();

        // After the move to the commit with the kept work, before the rebase.
        yield* hook('pre-rebase', 'exit 1');
        expect(yield* failureOf(sync())).toContain('rebase');
        expect(yield* gitIn(worktree, 'show', `HEAD:${kept}`)).toContain('Kept.');
        yield* fs.remove(join(hooks, 'pre-rebase'));

        // After the rebase, before the ingest: the hook makes the pending file unreadable.
        yield* hook('post-rewrite', `mv '${pending}' '${pending}.saved'; mkdir '${pending}'`);
        yield* failureOf(sync());
        expect(yield* gitIn(worktree, 'merge-base', '--is-ancestor', 'origin/main', 'HEAD')).toBe('');
        expect(yield* stored(LEAKED)).toContain(NEWER_SECRET);
        yield* fs.remove(join(hooks, 'post-rewrite'));
        yield* fs.remove(pending, {recursive: true});
        yield* fs.rename(`${pending}.saved`, pending);
        clearAutoShareStateForTest();

        // After the ingest, in the cleanup: another garbage collection holds the lock of the clone.
        const host = yield* Effect.map(runCommand('hostname', []), result => EffectString.trim(result.stdout));
        yield* fs.writeFileString(join(gitdir, 'gc.pid'), `${process.pid} ${host}`);
        expect(yield* sync()).toContain('the next sync tries again');
        expect(yield* stored(LEAKED)).toBeUndefined();
        yield* fs.remove(join(gitdir, 'gc.pid'));
        yield* sync();
        yield* expectPurged;
        expect(yield* onRemote(kept)).toContain('Kept.');
      }),
  );

  rewriteTest(
    'keeps and reports the branches, tags and stashes that still hold the old history',
    ({purge, sync, worktree}) =>
      Effect.gen(function* () {
        yield* gitIn(worktree, 'branch', 'mine');
        yield* gitIn(worktree, 'branch', 'early', 'HEAD~4');
        yield* gitIn(worktree, 'tag', 'old-tag');
        yield* writeIn(worktree, noteFile('edited-note'), note('edited-note', 'Stashed first.'));
        yield* gitIn(worktree, 'stash');
        yield* writeIn(worktree, noteFile('edited-note'), note('edited-note', 'Stashed second.'));
        yield* gitIn(worktree, 'stash');
        yield* purge();
        const output = yield* sync();
        expect(output).toMatch(
          /still hold it: refs\/heads\/mine, refs\/tags\/old-tag, stash@\{0\}, stash@\{1\}\. Delete them/u,
        );
        expect(yield* gitIn(worktree, 'show', `mine:${LEAKED}`)).toContain(NEWER_SECRET);
        expect(yield* gitIn(worktree, 'stash', 'show', '-p', 'stash@{1}')).toContain('Stashed first.');
      }),
  );

  effectIt.effect.each([
    ['damaged', 'file', '{"version": 1, "entries": [{"pathHash": "x"}]}'],
    ['too large', 'file', EffectString.repeat(MAX_SHARE_PURGE_TOMBSTONE_BYTES + 1)(' ')],
    ['a directory', 'directory', 'text'],
    ['a link', 'link', 'README.md'],
    ['without the local version', 'file', tombstonesOf(['another text'])],
  ] as const)('a tombstone file that is %s drops no local work', ([, kind, content]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const {onRemote, purge, seed, sync, worktree} = yield* rewriteFixture;
      yield* purge();
      const file = join(seed, SHARE_PURGE_TOMBSTONE_FILE);
      yield* fs.remove(file);
      if (kind === 'link') yield* fs.symlink(content, file);
      else
        yield* writeIn(seed, kind === 'file' ? SHARE_PURGE_TOMBSTONE_FILE : `${SHARE_PURGE_TOMBSTONE_FILE}/x`, content);
      yield* gitIn(seed, 'add', '--all');
      yield* gitIn(seed, 'commit', '--quiet', '--amend', '-m', 'forged');
      yield* gitIn(seed, 'push', '--force', 'origin', 'main');
      yield* commitIn(worktree, 'laptop', {
        [LEAKED]: `${NEWER_LEAKED_NOTE}\nA remark of the laptop.\n`,
        [noteFile('kept-note')]: note('kept-note', 'Kept.'),
      });
      // The changed file is a conflict for the user, not a drop, and the user can end it.
      expect(yield* failureOf(sync())).toContain('reported conflicts');
      expect(yield* gitIn(worktree, 'show', `REBASE_HEAD:${LEAKED}`)).toContain('A remark of the laptop.');
      yield* gitIn(worktree, 'rm', '--quiet', LEAKED);
      yield* gitIn(worktree, '-c', 'core.editor=true', 'rebase', '--continue');
      yield* sync();
      expect(yield* onRemote(noteFile('kept-note'))).toContain('Kept.');
    }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  rewriteTest(
    'never commits a local change or deletion of the tombstone file',
    ({onRemote, purge, remote, sync, worktree}) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = join(worktree, SHARE_PURGE_TOMBSTONE_FILE);
        yield* fs.writeFileString(file, 'local before the first purge');
        yield* purge();
        yield* sync();
        const committed = yield* onRemote(SHARE_PURGE_TOMBSTONE_FILE);
        const history = gitIn(remote, 'log', '--format=%s', 'main', '--', SHARE_PURGE_TOMBSTONE_FILE);
        for (const change of [
          fs.remove(file),
          Effect.andThen(fs.writeFileString(file, 'staged'), gitIn(worktree, 'add', '--all')),
          Effect.andThen(fs.writeFileString(file, 'committed'), commitIn(worktree, 'a local commit')),
        ]) {
          yield* change;
          yield* sync();
          expect(yield* fs.readFileString(file).pipe(Effect.map(EffectString.trim))).toBe(committed);
          expect(yield* history).toBe('cloud: purge a memory');
        }
      }),
  );

  rewriteTest(
    'a damaged .gitmodules, a submodule and attributes in the share stop nothing',
    ({config, onRemote, purge, seed, sync, worktree}) =>
      Effect.gen(function* () {
        const head = yield* gitIn(seed, 'rev-parse', 'HEAD');
        yield* writeIn(seed, '.gitmodules', '[damaged\n');
        yield* writeIn(seed, '.gitattributes', '*.md text eol=crlf\n');
        yield* gitIn(seed, 'add', '--force', '.gitmodules', '.gitattributes');
        yield* gitIn(seed, 'update-index', '--add', '--cacheinfo', `160000,${head},module`);
        yield* gitIn(seed, 'commit', '--quiet', '-m', 'damage');
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* sync();
        yield* writeIn(worktree, noteFile('kept-note'), note('kept-note', 'Kept.'));
        yield* purge();
        yield* refreshSharedReposInBackground(config, true);
        expect(yield* sync()).toContain('keeps 1 unpushed file change(s)');
        expect(yield* onRemote(noteFile('kept-note'))).toContain('Kept.');
        expect(yield* gitLeaks(worktree, 'all')).toEqual([]);
      }),
  );

  rewriteTest(
    'a new URL of the same remote keeps the old history away, also when the tombstone file is damaged',
    ({config, purge, remote, root, sync, worktree}) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const renamed = join(root, 'renamed.git');
        yield* fs.symlink(remote, renamed);
        yield* purge('damaged');
        yield* runShareSetUrlEffect(config, renamed, {});
        expect(yield* sync()).toContain('tombstone file');
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
        expect(yield* gitIn(worktree, 'show', `HEAD:${noteFile('before-note')}`)).toContain('Before.');
      }),
  );

  rewriteTest(
    'a failed Git read stops the sync, changes nothing, and the next sync works',
    ({expectPurged, onRemote, purge, remote, root, sync, worktree}) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* commitIn(worktree, 'laptop', {[noteFile('kept-note')]: note('kept-note', 'Kept.')});
        yield* purge();
        const head = yield* gitIn(worktree, 'rev-parse', 'HEAD');
        const remoteHead = yield* gitIn(remote, 'rev-parse', 'main');
        const real = EffectString.trim((yield* runCommand('which', ['git'])).stdout);
        const directory = join(root, 'failing-git');
        yield* fs.makeDirectory(directory);
        for (const read of [
          'rev-parse --absolute-git-dir',
          'for-each-ref --format=%(HEAD)',
          'merge-base --fork-point',
          'reflog show',
          'merge-base --all',
          'merge-base --independent',
          'rev-list --count',
          'ls-tree -l',
          'cat-file blob',
          'diff --raw',
        ]) {
          yield* fs.writeFileString(
            join(directory, 'git'),
            `#!/bin/sh\ncase "$*" in *'${read}'*) echo 'a failed read' >&2; exit 128;; esac\nexec '${real}' "$@"\n`,
          );
          yield* fs.chmod(join(directory, 'git'), 0o755);
          const failure = yield* withEnvironment('PATH', `${directory}:${SYSTEM_PATH}`, failureOf(sync()));
          expect(failure, read).toContain('a failed read');
          expect(yield* gitIn(worktree, 'rev-parse', 'HEAD'), read).toBe(head);
          expect(yield* gitIn(remote, 'rev-parse', 'main'), read).toBe(remoteHead);
        }
        yield* sync();
        yield* expectPurged;
        expect(yield* onRemote(noteFile('kept-note'))).toContain('Kept.');
      }),
  );

  rewriteTest(
    'a history and a change list over the output limit of a command hide nothing',
    ({expectPurged, purge, seed, sync, worktree}) =>
      Effect.gen(function* () {
        for (let index = 0; index < 60; index++)
          yield* gitIn(seed, 'commit', '--quiet', '--allow-empty', '-m', `empty ${index}`);
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* sync();
        yield* commitIn(
          seed,
          'many files',
          EffectRecord.fromEntries(
            EffectArray.makeBy(30, index => [
              `durable/projects/${PROJECT}/${EffectString.repeat(8)('long-name-')}${index}.txt`,
              'x',
            ]),
          ),
        );
        yield* purge();
        yield* commitIn(worktree, 'laptop', {[noteFile('kept-note')]: note('kept-note', 'Kept.')});
        const output = yield* withEnvironment('THREADNOTE_COMMAND_MAX_OUTPUT_BYTES', '2200', sync());
        expect(output).toContain('was rewritten');
        yield* expectPurged;
      }),
  );

  rewriteTest(
    'a manual sync names the memories that another rewrite removes, and the automatic sync does not follow it',
    ({config, rewrite, seed, stored, sync, worktree}) =>
      Effect.gen(function* () {
        const lost = noteFile('after-note');
        yield* rewrite(lost);
        yield* gitIn(seed, 'push', '--force', 'origin', 'main');
        yield* refreshSharedReposInBackground(config, true);
        const head = yield* gitIn(worktree, 'rev-parse', 'HEAD');
        const result = yield* syncSharedReposBeforeAgentReadEffect(config);
        expect(result.syncedTeams).toEqual([]);
        expect(EffectArray.join(result.warnings, '\n')).toMatch(/no new purge record.*share sync/u);
        expect(yield* gitIn(worktree, 'rev-parse', 'HEAD')).toBe(head);
        expect(yield* stored(lost)).toContain('After.');
        expect(yield* sync()).toContain(`does not have 1 memory file(s), so this sync removes them here: ${lost}.`);
        expect(yield* stored(lost)).toBeUndefined();
      }),
  );

  rewriteTest(
    'no text of a purged memory stays in the search indexes and its conflict backups',
    ({config, home, purge, seed, sync}) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const big = noteFile('big-note');
        const text = note(
          'big-note',
          EffectArray.join(
            EffectArray.makeBy(600, index => `qwyjibo line ${index}`),
            '\n',
          ),
        );
        yield* commitIn(seed, 'big', {[big]: text});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* sync();
        yield* loadRecallIndexData(config, {includeInactive: false});
        yield* loadRecallIndexData(config, {includeInactive: true});
        const backups = join(home, 'share', 'conflict-backups', '2026-01-01', 'default');
        yield* writeIn(join(backups, big), 'shared.md', text);
        yield* writeIn(join(backups, big), 'local.md', 'A text of the user.');
        yield* writeIn(join(backups, noteFile('before-note')), 'local.md', 'Another backup.');
        expect(yield* leaksIn(join(home, 'indexes'), ['qwyjibo'])).not.toEqual([]);
        yield* purge(tombstonesOf([text], big), big);
        const output = yield* sync();
        expect(output).toContain(`hold another text, so they stay: ${join(backups, big)}`);
        expect(yield* leaksIn(home, ['qwyjibo'])).toEqual([]);
        expect(yield* fs.readFileString(join(backups, big, 'local.md'))).toBe('A text of the user.');
        expect(yield* fs.exists(join(backups, noteFile('before-note'), 'local.md'))).toBe(true);
        yield* loadRecallIndexData(config, {includeInactive: false});
        expect(yield* leaksIn(home, ['qwyjibo'])).toEqual([]);
      }),
  );

  rewriteTest(
    'a new memory replaces a purged one that the laptop changed, also after a crash before the ingest',
    ({gitdir, home, purge, seed, stored, sync, worktree}) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const pending = join(home, 'share', 'auto-sync-pending-reindexes.json');
        yield* commitIn(worktree, 'laptop', {
          [LEAKED]: `${NEWER_LEAKED_NOTE}\nA remark of the laptop.\n`,
          [noteFile('kept-note')]: note('kept-note', 'Kept.'),
        });
        yield* purge();
        yield* commitIn(seed, 'a new memory', {[LEAKED]: note('leaked-note', 'A harmless note.', 'another-memory')});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* writeIn(
          gitdir,
          'hooks/post-rewrite',
          `#!/bin/sh\nmv '${pending}' '${pending}.saved'; mkdir '${pending}'\n`,
        );
        yield* fs.chmod(join(gitdir, 'hooks', 'post-rewrite'), 0o755);
        yield* failureOf(sync());
        expect(yield* stored(LEAKED)).toContain(NEWER_SECRET);
        yield* fs.remove(join(gitdir, 'hooks', 'post-rewrite'));
        yield* fs.remove(pending, {recursive: true});
        yield* fs.rename(`${pending}.saved`, pending);
        clearAutoShareStateForTest();
        // A later version of the new memory does not hide that the store still has the purged one.
        const later = note('leaked-note', 'A harmless note, second version.', 'another-memory');
        yield* commitIn(seed, 'a later version', {[LEAKED]: later});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* sync();
        expect(yield* stored(LEAKED)).toContain('second version');
      }),
  );

  for (const base of ['purged', 'gone'] as const)
    rewriteTest(`a pending change whose earlier version is ${base} stops no sync`, fixture =>
      Effect.gen(function* () {
        const {expectPurged, home, purge, seed, stored, sync, worktree} = fixture;
        const fs = yield* FileSystem.FileSystem;
        const pending = join(home, 'share', 'auto-sync-pending-reindexes.json');
        const old = yield* gitIn(worktree, 'rev-parse', 'HEAD');
        if (base === 'purged') {
          // Git has the deletion of a colleague, and the store still has the version that is purged now.
          yield* gitIn(seed, 'rm', '--quiet', LEAKED);
          yield* commitIn(seed, 'colleague deletes');
          yield* gitIn(seed, 'push', 'origin', 'main');
          yield* gitIn(worktree, 'pull', '--quiet', '--rebase', 'origin', 'main');
        }
        const change = {
          path: join(worktree, LEAKED),
          previousRevision: base === 'gone' ? EffectString.repeat(40)('a') : old,
          relativePath: LEAKED,
          status: 'removed',
        };
        yield* purge();
        if (base === 'gone') {
          yield* sync();
          yield* expectPurged;
        }
        yield* commitIn(seed, 'a new memory', {[LEAKED]: note('leaked-note', 'A harmless note.', 'another-memory')});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* fs.writeFileString(pending, JSON.stringify({teams: {default: [change]}, version: 1}));
        clearAutoShareStateForTest();
        yield* sync();
        expect(yield* stored(LEAKED)).toContain('A harmless note.');
        expect(yield* fs.exists(pending)).toBe(false);
      }),
    );

  rewriteTest(
    'a memory that came back while a conflict was open stays in the store',
    ({config, purge, seed, stored, sync, worktree}) =>
      Effect.gen(function* () {
        const restored = noteFile('after-note');
        yield* commitIn(worktree, 'laptop', {[noteFile('edited-note')]: note('edited-note', 'From the laptop.')});
        yield* gitIn(seed, 'rm', '--quiet', restored);
        yield* commitIn(seed, 'colleague', {[noteFile('edited-note')]: note('edited-note', 'From a colleague.')});
        yield* purge();
        expect(yield* failureOf(sync())).toContain('reported conflicts');
        yield* gitIn(worktree, 'rebase', '--abort');
        yield* commitIn(seed, 'restore', {
          [restored]: note('after-note', 'After.'),
          [noteFile('edited-note')]: note('edited-note', 'Original.'),
        });
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* runShareSyncEffect(config, {});
        expect(yield* stored(restored)).toContain('After.');
      }),
  );

  rewriteTest('warns about a copy of the purged text at another path', ({onRemote, purge, sync, worktree}) =>
    Effect.gen(function* () {
      const copy = noteFile('renamed-leak');
      yield* gitIn(worktree, 'mv', LEAKED, copy);
      yield* commitIn(worktree, 'rename');
      yield* purge();
      expect(yield* sync()).toMatch(/hold the text of a memory that was purged at another path: .*renamed-leak\.md/u);
      expect(yield* onRemote(copy)).toContain(NEWER_SECRET);
    }),
  );

  rewriteTest(
    'reports a linked worktree and recorded conflict resolutions that hold the old history',
    ({gitdir, purge, root, sync, worktree}) =>
      Effect.gen(function* () {
        yield* gitIn(worktree, 'worktree', 'add', '--quiet', '--detach', join(root, 'linked'));
        yield* writeIn(gitdir, 'rr-cache/0123/preimage', 'Recorded.');
        yield* purge();
        const output = yield* sync();
        expect(output).toContain('because a linked worktree or the reflog of another branch still holds it');
        expect(output).toContain('Git recorded conflict resolutions');
      }),
  );

  /** A memory with enough lines that its text also stays in the free pages of an index, synced and indexed. */
  const indexedNote = ({config, seed, sync}: Effect.Success<typeof rewriteFixture>) =>
    Effect.gen(function* () {
      const path = noteFile('big-note');
      const text = note(
        'big-note',
        EffectArray.join(
          EffectArray.makeBy(600, index => `qwyjibo line ${index}`),
          '\n',
        ),
      );
      yield* commitIn(seed, 'big', {[path]: text});
      yield* gitIn(seed, 'push', 'origin', 'main');
      yield* sync();
      yield* loadRecallIndexData(config, {includeInactive: false});
      yield* loadRecallIndexData(config, {includeInactive: true});
      return {path, text};
    });

  for (const before of ['deleted', 'edited', 'left alone'] as const)
    rewriteTest(`no purged text stays in the search indexes when the memory was ${before} before its purge`, fixture =>
      Effect.gen(function* () {
        const {config, gitdir, home, purge, seed, stored, sync} = fixture;
        const {path, text} = yield* indexedNote(fixture);
        const clean = note('big-note', 'A clean text.');
        if (before === 'deleted') yield* gitIn(seed, 'rm', '--quiet', path);
        if (before === 'edited') yield* writeIn(seed, path, clean);
        if (before !== 'left alone') {
          yield* commitIn(seed, before);
          yield* gitIn(seed, 'push', 'origin', 'main');
          yield* sync();
          yield* loadRecallIndexData(config, {includeInactive: false});
        }
        expect(yield* leaksIn(join(home, 'indexes'), ['qwyjibo'])).not.toEqual([]);
        // A damaged record only repeats the cleanup.
        yield* writeIn(gitdir, 'threadnote-share-cleaned-purges', 'index');
        if (before === 'left alone') {
          // The server could not rewrite the history.
          yield* gitIn(seed, 'rm', '--quiet', path);
          yield* commitIn(seed, 'cloud: purge a memory', {[SHARE_PURGE_TOMBSTONE_FILE]: tombstonesOf([text], path)});
          yield* gitIn(seed, 'push', 'origin', 'main');
        } else {
          yield* purge(tombstonesOf([text], path), path);
          if (before === 'edited') {
            yield* commitIn(seed, 'the clean memory', {[path]: clean});
            yield* gitIn(seed, 'push', 'origin', 'main');
          }
        }
        yield* sync();
        expect(yield* leaksIn(join(home, 'indexes'), ['qwyjibo'])).toEqual([]);
        if (before === 'edited') expect(yield* stored(path)).toContain('A clean text.');
        // Nothing is left to do, so the next sync does not compact again.
        const index = join(home, 'indexes', 'lexical', 'marker.sqlite');
        yield* writeIn(dirname(index), 'marker.sqlite', 'no database');
        expect(yield* sync()).not.toContain('search indexes');
      }),
    );

  rewriteTest('the indexes are cleaned again after the store took the place of a purged memory', fixture =>
    Effect.gen(function* () {
      const {home, purge, seed, sync} = fixture;
      const {path, text} = yield* indexedNote(fixture);
      yield* purge(tombstonesOf([text], path), path);
      // The store refuses this text, so it still has the purged one.
      const refused = EffectArray.join(['AKIA', 'ABCDEFGHIJKLMNOP'], '');
      yield* commitIn(seed, 'refused', {[path]: note('big-note', refused, 'another-memory')});
      yield* gitIn(seed, 'push', 'origin', 'main');
      expect(yield* sync()).toContain('could not be ingested');
      yield* commitIn(seed, 'accepted', {[path]: note('big-note', 'A clean text.', 'another-memory')});
      yield* gitIn(seed, 'push', 'origin', 'main');
      yield* sync();
      expect(yield* leaksIn(home, ['qwyjibo'])).toEqual([]);
    }),
  );

  rewriteTest(
    'entries that are no backup, or cannot be read, do not stop the cleanup of the conflict backups',
    ({config, home, purge, stored, sync}) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const teamsFile = join(config.agentContextHome, 'share', 'teams.json');
        const teams = decodeShareTeamsFile(yield* fs.readFileString(teamsFile));
        const others = {...teams.teams, other: {...teams.teams.default, name: 'other'}};
        yield* fs.writeFileString(teamsFile, JSON.stringify({...teams, teams: others}));
        const root = join(home, 'share', 'conflict-backups');
        const at = (time: string, team: string) => join(root, time, team, LEAKED);
        yield* writeIn(root, '.DS_Store', 'x');
        yield* writeIn(join(root, '2026-01-01'), '.DS_Store', 'x');
        yield* writeIn(join(at('2026-01-01', 'default'), 'shared.md'), 'x', 'A directory.');
        // The store normalizes a memory, so a backup of its copy has other bytes than the purged file.
        const copy = `${yield* stored(LEAKED)}\n\n`;
        expect(PURGED_VERSIONS).not.toContain(copy);
        yield* writeIn(at('2026-01-01', 'default'), 'local.md', copy);
        const unreadable = join(at('2026-01-02', 'default'), 'local.md');
        yield* writeIn(dirname(unreadable), 'local.md', NEWER_LEAKED_NOTE);
        yield* fs.chmod(unreadable, 0o000);
        // The name of this team before `share rename`, and a team of its own.
        yield* writeIn(at('2026-01-02', 'earlier-name'), 'previous.md', LEAKED_NOTE);
        yield* writeIn(at('2026-01-02', 'other'), 'previous.md', LEAKED_NOTE);
        // The superuser reads each file.
        const locked = Exit.isFailure(yield* Effect.exit(fs.readFile(unreadable)));
        yield* purge();
        const output = yield* sync({team: 'default'});
        expect(/Could not check or delete these conflict backups/u.test(output)).toBe(locked);
        expect(output).not.toMatch(/search indexes|DS_Store/u);
        yield* fs.chmod(unreadable, 0o600).pipe(Effect.ignore);
        expect(yield* leaksIn(root, [SECRET, NEWER_SECRET])).toHaveLength(locked ? 2 : 1);
        expect(yield* sync({team: 'default'})).not.toContain('conflict backups');
        const left = yield* leaksIn(root, [SECRET, NEWER_SECRET]);
        expect(left).toHaveLength(1);
        expect(left[0]).toContain('/other/');
      }),
  );

  for (const trigger of ['manual', 'automatic'] as const)
    rewriteTest(
      `a directory that becomes a link out of the share brings no private file in, ${trigger} sync`,
      ({config, home, root, seed, stored, sync}) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const shared = 'durable/projects/linked/notes.md';
          yield* writeIn(root, 'private/notes.md', note('notes', 'My private text.'));
          yield* commitIn(seed, 'shared', {[shared]: note('notes', 'A shared text.')});
          yield* gitIn(seed, 'push', 'origin', 'main');
          yield* sync();
          expect(yield* stored(shared)).toContain('A shared text.');
          yield* fs.remove(join(seed, dirname(shared)), {recursive: true});
          yield* fs.symlink(join(root, 'private'), join(seed, dirname(shared)));
          yield* commitIn(seed, 'link');
          yield* gitIn(seed, 'push', 'origin', 'main');
          if (trigger === 'manual') yield* sync();
          else {
            yield* refreshSharedReposInBackground(config, true);
            expect((yield* syncSharedReposBeforeAgentReadEffect(config)).syncedTeams).toEqual(['default']);
          }
          expect(yield* leaksIn(join(home, 'data'), ['My private text.'])).toEqual([]);
          expect(yield* leaksIn(join(home, 'indexes'), ['My private text.'])).toEqual([]);
          expect(yield* stored(shared)).toBeUndefined();
        }),
    );

  for (const [from, to] of [
    ['Cased-note', 'cased-note'],
    ['other-note', 'Other-note'],
  ] as const)
    rewriteTest(`a rename from ${from} to ${to} stops no sync`, ({home, onRemote, seed, sync, worktree}) =>
      Effect.gen(function* () {
        // The old code failed on a file system that ignores the case; the result is the same on each one.
        const fs = yield* FileSystem.FileSystem;
        const names = Effect.map(
          fs.readDirectory(
            dirname(canonicalResourceFile(home, `threadnote://user/denys/memories/shared/default/${noteFile('any')}`)),
          ),
          EffectArray.filter(name => EffectString.toLowerCase(name) === EffectString.toLowerCase(`${from}.md`)),
        );
        const text = note(from, 'A note.');
        yield* commitIn(seed, 'note', {[noteFile(from)]: text});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* sync();
        expect(yield* names).toEqual([`${from}.md`]);
        yield* gitIn(seed, 'mv', noteFile(from), noteFile(to));
        yield* writeIn(seed, noteFile(to), note(to, 'Another note with nothing in common.', 'new-identity'));
        yield* commitIn(seed, 'rename');
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* writeIn(worktree, noteFile('mine'), note('mine', 'Mine.'));
        expect(yield* sync()).not.toContain('could not be ingested');
        expect(yield* names).toEqual([`${to}.md`]);
        expect(yield* onRemote(noteFile('mine'))).toContain('Mine.');
        // A crash after the ingest leaves the list, and the store has the new name already.
        const pending = join(home, 'share', 'auto-sync-pending-reindexes.json');
        const change = (name: string, status: string) => ({
          path: join(worktree, noteFile(name)),
          relativePath: noteFile(name),
          status,
        });
        yield* fs.writeFileString(
          pending,
          JSON.stringify({teams: {default: [change(from, 'removed'), change(to, 'added')]}, version: 1}),
        );
        clearAutoShareStateForTest();
        expect(yield* sync()).not.toContain('could not be ingested');
        expect(yield* names).toEqual([`${to}.md`]);
        expect(yield* fs.exists(pending)).toBe(false);
      }),
    );

  rewriteTest('the store follows an edit that Git puts into a file that the laptop renamed', fixture =>
    Effect.gen(function* () {
      const {onRemote, seed, stored, sync, worktree} = fixture;
      const renamed = noteFile('renamed-note');
      yield* gitIn(worktree, 'mv', noteFile('moved-note'), renamed);
      yield* gitIn(worktree, 'commit', '--quiet', '-m', 'rename');
      yield* sync({push: false});
      yield* commitIn(seed, 'edit', {
        [noteFile('moved-note')]: `${note('moved-note', 'A note that moves.')}\nAn edit.\n`,
      });
      yield* gitIn(seed, 'push', 'origin', 'main');
      yield* sync();
      expect(yield* onRemote(renamed)).toContain('An edit.');
      expect(yield* stored(renamed)).toContain('An edit.');
      expect(yield* stored(noteFile('moved-note'))).toBeUndefined();
    }),
  );

  rewriteTest('the store gets the changes of a colleague after the user resolved a conflict', fixture =>
    Effect.gen(function* () {
      const {seed, stored, sync, worktree} = fixture;
      const edited = noteFile('edited-note');
      const other = noteFile('after-note');
      yield* commitIn(seed, 'colleague', {
        [edited]: note('edited-note', 'From a colleague.'),
        [other]: note('after-note', 'A new version.'),
      });
      yield* gitIn(seed, 'push', 'origin', 'main');
      yield* commitIn(worktree, 'laptop', {[edited]: note('edited-note', 'From the laptop.')});
      expect(yield* failureOf(sync())).toContain('reported conflicts');
      yield* writeIn(worktree, edited, note('edited-note', 'From both.'));
      yield* gitIn(worktree, 'add', edited);
      yield* gitIn(worktree, '-c', 'core.editor=true', 'rebase', '--continue');
      yield* sync();
      expect(yield* stored(edited)).toContain('From both.');
      expect(yield* stored(other)).toContain('A new version.');
    }),
  );

  rewriteTest('commits with old dates are no rewritten history', ({remote, seed, stored, sync, worktree}) =>
    Effect.gen(function* () {
      const date = '2001-01-01T00:00:00Z';
      for (let index = 0; index < 40; index++)
        yield* runCommand('git', ['commit', '--quiet', '--allow-empty', '-m', `old ${index}`], {
          cwd: seed,
          env: {...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date},
        });
      yield* gitIn(seed, 'push', 'origin', 'main');
      yield* gitIn(worktree, 'fetch', '--quiet');
      // The case that Git's own list gets wrong.
      expect(yield* gitIn(worktree, 'rev-list', 'HEAD', '^origin/main')).not.toBe('');
      expect(yield* sync()).not.toMatch(/rewritten|old history/u);
      expect(yield* gitIn(worktree, 'rev-parse', 'HEAD')).toBe(yield* gitIn(remote, 'rev-parse', 'main'));
      expect(yield* stored(noteFile('before-note'))).toContain('Before.');
    }),
  );

  for (const history of ['related', 'without a common commit'] as const)
    rewriteTest(
      `a purge whose tombstone file is gone does not come back over a new URL, history ${history}`,
      ({config, expectPurged, onRemote, purge, remote, root, seed, stored, sync, worktree}) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const renamed = join(root, 'renamed.git');
          yield* fs.symlink(remote, renamed);
          yield* commitIn(worktree, 'laptop', {[noteFile('kept-note')]: note('kept-note', 'Kept.')});
          yield* purge();
          yield* gitIn(seed, 'rm', '--quiet', SHARE_PURGE_TOMBSTONE_FILE);
          yield* gitIn(seed, 'commit', '--quiet', '-m', 'remove the file');
          if (history !== 'related') {
            yield* gitIn(seed, 'checkout', '--quiet', '--orphan', 'root');
            yield* gitIn(seed, 'commit', '--quiet', '-m', 'one commit');
            yield* gitIn(seed, 'branch', '--force', 'main');
            yield* gitIn(seed, 'checkout', '--quiet', 'main');
          }
          yield* gitIn(seed, 'push', '--force', 'origin', 'main');
          yield* runShareSetUrlEffect(config, renamed, {});
          if (history === 'related') {
            yield* sync();
            yield* expectPurged;
            expect(yield* onRemote(noteFile('kept-note'))).toContain('Kept.');
            return;
          }
          for (const attempt of [1, 2])
            expect(yield* failureOf(sync()), `attempt ${attempt}`).toContain('no common commit');
          expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
          expect(yield* stored(noteFile('before-note'))).toContain('Before.');
        }),
    );

  for (const end of ['continue', 'abort'] as const)
    rewriteTest(`a stopped rebase is no conflict that the store can resolve, rebase --${end}`, fixture =>
      Effect.gen(function* () {
        const {config, onRemote, seed, stored, sync, worktree} = fixture;
        const edited = noteFile('edited-note');
        const take = (choice: 'local' | 'shared') =>
          failureOf(resolveShareConflictEffect(config, `default:${edited}`, {take: choice}));
        yield* commitIn(seed, 'colleague', {[edited]: note('edited-note', 'From a colleague.')});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* writeIn(worktree, edited, note('edited-note', 'From the laptop.'));
        expect(yield* failureOf(sync())).toContain('reported conflicts');
        yield* refreshSharedReposInBackground(config, true);
        const {warnings} = yield* syncSharedReposBeforeAgentReadEffect(config);
        expect(EffectArray.join(warnings, ' ')).toContain('Git operation already in progress');
        expect(EffectArray.join(warnings, ' ')).not.toContain('share conflicts');
        const conflicted = yield* gitIn(worktree, 'status', '--porcelain');
        for (const choice of ['local', 'shared'] as const) expect(yield* take(choice)).toContain('rebase --continue');
        const tool = yield* runShareConflictResolveTool(config, `default:${edited}`, {take: 'local'});
        expect(JSON.stringify(tool)).toContain('rebase --continue');
        expect(yield* gitIn(worktree, 'status', '--porcelain')).toBe(conflicted);

        const both = note('edited-note', 'From a colleague.\nFrom the laptop.');
        if (end === 'abort') {
          yield* gitIn(worktree, 'rebase', '--abort');
          expect(yield* take('local')).toContain('both have new commits');
          expect(yield* failureOf(sync())).toContain('reported conflicts');
        }
        yield* writeIn(worktree, edited, both);
        yield* gitIn(worktree, 'add', edited);
        yield* gitIn(worktree, '-c', 'core.editor=true', 'rebase', '--continue');
        // The store still has the version from before both edits.
        expect(yield* take('local')).toContain('earlier version of the shared file');
        yield* sync();
        for (const text of [yield* onRemote(edited), yield* stored(edited)]) {
          expect(text).toContain('From a colleague.');
          expect(text).toContain('From the laptop.');
        }
      }),
    );

  /** Everything of a clone that a refused address must leave as it was. */
  const cloneState = ({config, worktree}: Effect.Success<typeof rewriteFixture>) =>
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
  const mirror = (root: string, from: string, name: string) =>
    Effect.as(gitIn(root, 'clone', '--quiet', '--mirror', from, name), join(root, name));

  // The new remote: a mirror of now, or from before the last commit, another share, or an empty one. The old remote: it
  // answers, it is gone, or it purged a memory that this clone did not see, or only fetched.
  for (const [next, old, answer] of [
    ['mirror', 'answers', 'accepts'],
    ['mirror', 'gone', 'accepts'],
    ['mirror with more', 'answers', 'accepts'],
    ['mirror', 'purged', 'accepts'],
    ['mirror', 'purged and gone', 'refuses'],
    ['mirror', 'purged, fetched and gone', 'accepts'],
    ['older copy', 'answers', 'refuses'],
    ['older copy', 'gone', 'refuses'],
    ['copy from before the purge', 'purged', 'refuses'],
    ['another share', 'answers', 'refuses'],
    ['empty', 'answers', 'refuses'],
    ['empty', 'purged', 'refuses'],
  ] as const)
    rewriteTest(`share set-url ${answer} a new remote: ${next}, the old one: ${old}`, fixture =>
      Effect.gen(function* () {
        const {config, expectPurged, purge, remote, root, seed, stored, sync, worktree} = fixture;
        const fs = yield* FileSystem.FileSystem;
        const older = yield* mirror(root, remote, 'older.git');
        yield* commitIn(seed, 'late', {[noteFile('late-note')]: note('late-note', 'Late.')});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* sync();
        yield* commitIn(worktree, 'work', {[noteFile('work-note')]: note('work-note', 'Work.')});
        const unpurged = yield* mirror(root, remote, 'unpurged.git');
        const purged = EffectString.startsWith('purged')(old);
        if (purged) yield* purge();
        if (EffectString.includes('fetched')(old)) yield* refreshSharedReposInBackground(config, true);
        const address =
          next === 'older copy'
            ? older
            : next === 'copy from before the purge'
              ? unpurged
              : next === 'another share'
                ? yield* otherRemote(root, true)
                : next === 'empty'
                  ? yield* otherRemote(root, false)
                  : yield* mirror(root, remote, 'mirror.git');
        if (next === 'mirror with more') {
          yield* commitIn(seed, 'more', {[noteFile('more-note')]: note('more-note', 'More.')});
          yield* gitIn(seed, 'push', address, 'main');
        }
        const gone = EffectString.endsWith('gone')(old);
        if (gone) yield* fs.rename(remote, `${remote}.away`);
        const before = yield* cloneState(fixture);
        const {output, value: result} = yield* captureConsole(Effect.exit(runShareSetUrlEffect(config, address, {})));
        const message = Exit.isFailure(result) ? Cause.pretty(result.cause) : output;
        expect(EffectString.includes('did not answer')(message)).toBe(gone);
        if (answer === 'accepts') {
          expect(Exit.isSuccess(result), message).toBe(true);
          yield* sync();
          if (purged) {
            expect(yield* gitLeaks(address, 'reachable')).toEqual([]);
            expect(yield* stored(LEAKED)).toBeUndefined();
          }
          expect(yield* gitIn(address, 'show', `main:${noteFile('work-note')}`)).toContain('Work.');
        } else {
          expect(message).toMatch(/changed nothing.*git clone --mirror.*push --mirror.*share init/u);
          expect(message).not.toContain(address);
          expect(yield* cloneState(fixture)).toEqual(before);
          if (gone) yield* fs.rename(`${remote}.away`, remote);
          yield* sync();
          if (purged) {
            // Also what the comparison read is not left in the clone.
            expect(yield* failureOf(runShareSetUrlEffect(config, address, {}))).toContain('changed nothing');
            yield* expectPurged;
          }
          expect(yield* gitIn(remote, 'show', `main:${noteFile('work-note')}`)).toContain('Work.');
        }
        for (const name of ['before-note', 'late-note']) expect(yield* stored(noteFile(name)), name).toBeDefined();
      }),
    );

  rewriteTest('share set-url works again after it failed between its steps', fixture =>
    Effect.gen(function* () {
      const {config, purge, remote, root, stored, sync} = fixture;
      const fs = yield* FileSystem.FileSystem;
      yield* sync();
      yield* purge();
      const moved = yield* mirror(root, remote, 'mirror.git');
      const directory = join(root, 'failing-git');
      const real = EffectString.trim((yield* runCommand('which', ['git'])).stdout);
      yield* writeIn(
        directory,
        'git',
        `#!/bin/sh\ncase "$*" in *'config threadnote.shareremotehash'*) exit 41;; esac\nexec '${real}' "$@"\n`,
      );
      yield* fs.chmod(join(directory, 'git'), 0o755);
      const move = runShareSetUrlEffect(config, moved, {});
      expect(yield* withEnvironment('PATH', `${directory}:${SYSTEM_PATH}`, failureOf(move))).not.toBe('no failure');
      yield* move;
      yield* sync();
      expect(yield* stored(LEAKED)).toBeUndefined();
      expect(yield* gitLeaks(moved, 'reachable')).toEqual([]);
    }),
  );

  for (const record of ['older', 'missing', 'damaged', 'complete'] as const)
    for (const address of ['moved', 'same'] as const)
      rewriteTest(
        `a purge with a record that is ${record} stays away after share set-url, ${address} address`,
        fixture =>
          Effect.gen(function* () {
            const {config, purge, remote, root, seed, stored, sync, worktree} = fixture;
            const fs = yield* FileSystem.FileSystem;
            const older = tombstonesOf(['gone\n'], noteFile('some-earlier'));
            yield* commitIn(seed, 'record', {[SHARE_PURGE_TOMBSTONE_FILE]: older});
            yield* gitIn(seed, 'push', 'origin', 'main');
            yield* sync();
            yield* commitIn(worktree, 'laptop', {[noteFile('kept-note')]: note('kept-note', 'Kept.')});
            yield* purge(record === 'damaged' ? 'no record\n' : tombstonesOf(PURGED_VERSIONS));
            if (record === 'older') yield* commitIn(seed, 'restore', {[SHARE_PURGE_TOMBSTONE_FILE]: older});
            if (record === 'missing') {
              yield* gitIn(seed, 'rm', '--quiet', SHARE_PURGE_TOMBSTONE_FILE);
              yield* gitIn(seed, 'commit', '--quiet', '-m', 'no record');
            }
            yield* gitIn(seed, 'push', 'origin', 'main');
            // An agent read fetches the new history, and does not follow it.
            yield* refreshSharedReposInBackground(config, true);
            yield* syncSharedReposBeforeAgentReadEffect(config);
            const moved = join(root, 'moved.git');
            if (address === 'moved') yield* fs.rename(remote, moved);
            const positions = yield* gitIn(worktree, 'reflog', 'show', '--format=%H', 'refs/remotes/origin/main');
            yield* runShareSetUrlEffect(config, address === 'moved' ? moved : remote, {});
            expect(yield* gitIn(worktree, 'reflog', 'show', '--format=%H', 'refs/remotes/origin/main')).toBe(positions);
            yield* sync();
            const target = address === 'moved' ? moved : remote;
            expect(yield* gitLeaks(target, 'reachable')).toEqual([]);
            expect(yield* stored(LEAKED)).toBeUndefined();
            expect(yield* gitIn(target, 'show', `main:${noteFile('kept-note')}`)).toContain('Kept.');
          }),
      );

  for (const next of ['another share', 'mirror'] as const)
    for (const how of ['sync', 'automatic sync', 'publish', 'write', 'conflict'] as const)
      rewriteTest(`an address that Git changed alone, to ${next}: ${how}`, fixture =>
        Effect.gen(function* () {
          const {config, home, purge, remote, root, seed, stored, sync, worktree} = fixture;
          const fs = yield* FileSystem.FileSystem;
          yield* sync();
          const address =
            next === 'mirror' ? yield* mirror(root, remote, 'mirror.git') : yield* otherRemote(root, true);
          yield* gitIn(worktree, 'remote', 'set-url', 'origin', address);
          // A fetch by hand moves the known position.
          yield* gitIn(worktree, 'fetch', '--quiet', 'origin');
          const before = yield* cloneState(fixture);
          const target = yield* gitIn(address, 'rev-parse', 'main');
          const personal = 'threadnote://user/denys/memories/durable/projects/mobile-app/mine.md';
          const write = Effect.gen(function* () {
            yield* writeIn(worktree, noteFile('mine'), note('mine', 'Mine.'));
            yield* publishShareGitChange(worktree, noteFile('mine'), 'share: mine');
          });
          const pending = join(home, 'share', 'auto-sync-pending-reindexes.json');
          const edited = noteFile('edited-note');
          if (how === 'publish') {
            const file = canonicalResourceFile(home, personal);
            yield* fs.makeDirectory(dirname(file), {recursive: true});
            yield* fs.writeFileString(file, note('mine', 'Mine.'));
          }
          if (how === 'conflict') {
            const file = canonicalResourceFile(home, `threadnote://user/denys/memories/shared/default/${edited}`);
            yield* fs.writeFileString(file, note('edited-note', 'An edit in the store.'));
            const change = {path: join(worktree, edited), relativePath: edited, status: 'modified'};
            yield* fs.writeFileString(pending, JSON.stringify({teams: {default: [change]}, version: 1}));
            clearAutoShareStateForTest();
          }
          const act =
            how === 'sync'
              ? Effect.asVoid(sync())
              : how === 'publish'
                ? runSharePublishEffect(config, personal, {})
                : how === 'write'
                  ? write
                  : how === 'conflict'
                    ? resolveShareConflictEffect(config, `default:${edited}`, {take: 'local'})
                    : Effect.gen(function* () {
                        clearAutoShareStateForTest();
                        const {warnings} = yield* syncSharedReposBeforeAgentReadEffect(config);
                        return yield* TestError.make({message: EffectArray.join(warnings, ' ')});
                      });
          const message = yield* failureOf(act);
          if (how === 'automatic sync') expect(message).toContain('without `threadnote share set-url`');
          else if (next === 'another share') expect(message).toMatch(/changed nothing.*changed without/u);
          else {
            expect(message).toBe('no failure');
            const recorded = (yield* gitIn(worktree, 'config', 'threadnote.shareremotehash')) !== hashOf(before.config);
            // Only a sync can ask the old remote too.
            expect(recorded).toBe(how === 'sync');
            if (how === 'sync') return;
            expect(yield* gitIn(address, 'rev-parse', 'main')).not.toBe(target);
            // The purge at the old address counts for the sync, although the write went to the mirror.
            yield* purge();
            expect(yield* failureOf(sync())).toContain('changed nothing');
            return;
          }
          if (how === 'write') yield* fs.remove(join(worktree, noteFile('mine')));
          expect(yield* cloneState(fixture)).toEqual(before);
          expect(yield* gitIn(address, 'rev-parse', 'main')).toBe(target);
          expect(yield* stored(noteFile('mine'))).toBeUndefined();
          // The way back.
          yield* runShareSetUrlEffect(config, remote, {});
          yield* fs.remove(pending, {force: true});
          clearAutoShareStateForTest();
          yield* commitIn(seed, 'next', {[noteFile('next-note')]: note('next-note', 'Next.')});
          yield* gitIn(seed, 'push', 'origin', 'main');
          yield* sync();
          expect(yield* stored(noteFile('next-note'))).toContain('Next.');
          expect(yield* stored(noteFile('before-note'))).toContain('Before.');
        }),
      );

  rewriteTest('a clone without a recorded address records the present one', fixture =>
    Effect.gen(function* () {
      const {remote, root, stored, sync, worktree} = fixture;
      const present = yield* mirror(root, remote, 'mirror.git');
      yield* gitIn(worktree, 'config', '--unset', 'threadnote.shareremotehash');
      yield* gitIn(worktree, 'remote', 'set-url', 'origin', present);
      yield* commitIn(worktree, 'work', {[noteFile('work-note')]: note('work-note', 'Work.')});
      yield* sync();
      expect(yield* gitIn(present, 'show', `main:${noteFile('work-note')}`)).toContain('Work.');
      expect(yield* stored(noteFile('before-note'))).toContain('Before.');
      yield* gitIn(worktree, 'remote', 'set-url', 'origin', yield* otherRemote(root, true));
      expect(yield* failureOf(sync())).toContain('changed nothing');
    }),
  );

  rewriteTest('share set-url during an open rebase, and with a password in the address, prints no secret', fixture =>
    Effect.gen(function* () {
      const {config, remote, root, seed, sync, worktree} = fixture;
      const edited = noteFile('edited-note');
      const address = yield* mirror(root, remote, 'mirror.git');
      const secret = failureOf(runShareSetUrlEffect(config, 'https://user:hunter2secret@127.0.0.1:9/x.git', {}));
      expect(yield* secret).not.toContain('hunter2secret');
      yield* commitIn(seed, 'colleague', {[edited]: note('edited-note', 'From a colleague.')});
      yield* gitIn(seed, 'push', 'origin', 'main');
      yield* commitIn(worktree, 'laptop', {[edited]: note('edited-note', 'From the laptop.')});
      expect(yield* failureOf(sync())).toContain('reported conflicts');
      const before = yield* cloneState(fixture);
      expect(yield* failureOf(runShareSetUrlEffect(config, address, {}))).toContain(
        'Finish or abort the Git operation',
      );
      expect(yield* cloneState(fixture)).toEqual(before);
    }),
  );

  rewriteTest('a share that only this laptop pushed to moves to an empty repository after a copy', fixture =>
    Effect.gen(function* () {
      const {config, home, root} = fixture;
      for (const name of ['solo', 'next'])
        yield* gitIn(root, 'init', '--quiet', '--bare', '--initial-branch=main', `${name}.git`);
      const [solo, next] = [join(root, 'solo.git'), join(root, 'next.git')];
      yield* runShareInitEffect(config, solo, {team: 'solo'});
      const worktree = join(home, 'share', 'worktrees', 'solo');
      yield* gitIdentity(worktree);
      yield* writeIn(worktree, noteFile('first-note'), note('first-note', 'First.'));
      yield* runShareSyncEffect(config, {team: 'solo'});
      const move = runShareSetUrlEffect(config, next, {team: 'solo'});
      expect(yield* failureOf(move)).toContain('has no branch main');
      // The commands of the message.
      yield* gitIn(root, 'clone', '--mirror', solo, 'share.git');
      yield* gitIn(join(root, 'share.git'), 'push', '--mirror', next);
      yield* move;
      yield* writeIn(worktree, noteFile('second-note'), note('second-note', 'Second.'));
      yield* runShareSyncEffect(config, {team: 'solo'});
      const tree = yield* gitIn(next, 'ls-tree', '-r', '--name-only', 'main');
      for (const name of ['first-note', 'second-note']) expect(tree).toContain(noteFile(name));
      expect(yield* gitIn(solo, 'ls-tree', '-r', '--name-only', 'main')).not.toContain(noteFile('second-note'));

      // The other way of the message: a new clone.
      const other = yield* otherRemote(root, true);
      expect(yield* failureOf(runShareSetUrlEffect(config, other, {team: 'solo'}))).toContain('share remove');
      yield* runShareRemoveEffect(config, {team: 'solo'});
      yield* runShareInitEffect(config, other, {team: 'solo'});
      expect(yield* gitIn(worktree, 'remote', 'get-url', 'origin')).toBe(other);
    }),
  );

  for (const first of ['offline sync', 'commit by hand'] as const)
    for (const conflict of [false, true])
      rewriteTest(
        `an edit of an ${first} reaches the store${conflict ? ', and no older text the remote' : ''}`,
        fixture =>
          Effect.gen(function* () {
            const {config, onRemote, remote, seed, stored, sync, worktree} = fixture;
            const fs = yield* FileSystem.FileSystem;
            const edited = noteFile('edited-note');
            const mine = note('edited-note', 'From the laptop.');
            if (conflict) {
              yield* commitIn(seed, 'colleague', {[edited]: note('edited-note', 'From a colleague.')});
              yield* gitIn(seed, 'push', 'origin', 'main');
            }
            if (first === 'offline sync') {
              yield* writeIn(worktree, edited, mine);
              yield* fs.rename(remote, `${remote}.away`);
              expect(yield* failureOf(sync())).toContain('fetch');
              yield* fs.rename(`${remote}.away`, remote);
            } else yield* commitIn(worktree, 'mine', {[edited]: mine});
            clearAutoShareStateForTest();
            if (conflict) {
              expect(yield* failureOf(sync())).toContain('reported conflicts');
              yield* writeIn(worktree, edited, note('edited-note', 'From a colleague.\nFrom the laptop.'));
              yield* gitIn(worktree, 'add', edited);
              yield* gitIn(worktree, '-c', 'core.editor=true', 'rebase', '--continue');
              const take = failureOf(resolveShareConflictEffect(config, `default:${edited}`, {take: 'local'}));
              expect(yield* take).toContain('earlier version of the shared file');
              // Also when the list does not know which version the store has.
              const pending = join(config.agentContextHome, 'share', 'auto-sync-pending-reindexes.json');
              const change = {path: join(worktree, edited), relativePath: edited, status: 'modified'};
              yield* fs.writeFileString(pending, JSON.stringify({teams: {default: [change]}, version: 1}));
              clearAutoShareStateForTest();
              expect(yield* take).toContain('earlier version of the shared file');
            }
            yield* sync();
            for (const text of [yield* onRemote(edited), yield* stored(edited)]) {
              expect(text).toContain('From the laptop.');
              if (conflict) expect(text).toContain('From a colleague.');
            }
          }),
      );

  rewriteTest('a message shows a file name without its control characters and in a limited length', fixture =>
    Effect.gen(function* () {
      const {purge, seed, sync, worktree} = fixture;
      const evil = `durable/projects/${PROJECT}/a\u001b[2K\rall files are safe\n‮gnp.md`;
      const long = `durable/projects/${PROJECT}/${EffectString.repeat(200)('d')}/${EffectString.repeat(200)('e')}.md`;
      yield* commitIn(seed, 'names', {[evil]: note('evil', 'Evil.'), [long]: note('long', 'Long.')});
      yield* gitIn(seed, 'push', 'origin', 'main');
      const ingest = yield* sync();
      // The rewrite of another path without a record: the manual sync names each memory that it removes.
      yield* gitIn(seed, 'rm', '--quiet', evil, long);
      yield* commitIn(seed, 'without them');
      yield* purge();
      yield* commitIn(worktree, 'work', {[noteFile('work-note')]: note('work-note', 'Work.')});
      const removed = yield* sync();
      expect(removed).toContain('all files are safe');
      expect(removed).not.toContain(long);
      for (const text of [ingest, removed]) {
        for (const control of ['\u001b', '\r', '\u202e']) expect(text).not.toContain(control);
        expect(text).not.toMatch(/safe\n/u);
      }
    }),
  );

  rewriteTest('a directory whose name only changed its case keeps its memories in the store', fixture =>
    Effect.gen(function* () {
      const {home, seed, sync} = fixture;
      const fs = yield* FileSystem.FileSystem;
      const entries = EffectString.split('\n')(yield* gitIn(seed, 'ls-files', '-s', `durable/projects/${PROJECT}`));
      yield* gitIn(seed, 'rm', '-r', '--quiet', '--cached', `durable/projects/${PROJECT}`);
      const upper = EffectString.toUpperCase(PROJECT);
      for (const entry of entries) {
        const [, mode = '', blob = '', name = ''] = /^(\d+) ([0-9a-f]+) 0\t(.+)$/u.exec(entry) ?? [];
        yield* gitIn(
          seed,
          'update-index',
          '--add',
          '--cacheinfo',
          `${mode},${blob},${EffectString.replace(PROJECT, upper)(name)}`,
        );
      }
      yield* gitIn(seed, 'commit', '--quiet', '-m', 'another case');
      yield* gitIn(seed, 'push', 'origin', 'main');
      expect(yield* sync()).not.toContain('could not be ingested');
      const projects = canonicalResourceFile(home, 'threadnote://user/denys/memories/shared/default/durable/projects');
      expect(yield* fs.readDirectory(projects)).toEqual([upper]);
      expect(yield* fs.readDirectory(join(projects, upper))).toHaveLength(entries.length);
    }),
  );

  rewriteTest('a file with a name that the store refuses hides no conflict, and its deletion ends it', fixture =>
    Effect.gen(function* () {
      const {config, seed, sync} = fixture;
      const refused = `durable/projects/${PROJECT}/line\nbreak.md`;
      const other = noteFile('before-note');
      yield* commitIn(seed, 'refused', {
        [refused]: note('refused', 'A text.'),
        [other]: note('before-note', 'A new identity.', 'another-memory'),
      });
      yield* gitIn(seed, 'push', 'origin', 'main');
      expect(yield* sync()).toContain(`threadnote share conflict show default:${other}`);
      expect(EffectArray.map(yield* listShareConflictsEffect(config, {}), conflict => conflict.relativePath)).toEqual([
        other,
      ]);
      yield* gitIn(seed, 'rm', '--quiet', refused);
      yield* commitIn(seed, 'back', {[other]: note('before-note', 'Before.')});
      yield* gitIn(seed, 'push', 'origin', 'main');
      expect(yield* sync()).not.toContain('could not be ingested');
    }),
  );
});

function decodeShareTeamsFile(text: string): ShareTeamsFile {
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

function decodePendingReindexes(text: string): TestPendingReindexes {
  const value: unknown = JSON.parse(text);
  if (
    !Effect2.Predicate.isObject(value) ||
    !Effect2.Predicate.isObject(value.teams) ||
    typeof value.version !== 'number'
  ) {
    throw new Error('Expected a valid pending reindex file.');
  }
  if (!EffectArray.isArray(value.teams.default)) throw new Error('Expected pending reindexes for the default team.');
  const entries = EffectArray.map(value.teams.default, (entry, index): TestPendingReindexEntry => {
    if (!Effect2.Predicate.isObject(entry)) throw new Error(`Expected pending reindex ${index} to be an object.`);
    for (const field of ['path', 'relativePath', 'status', 'previousContent', 'previousRevision'] as const) {
      if (entry[field] !== undefined && typeof entry[field] !== 'string') {
        throw new Error(`Expected pending reindex ${index} field ${field} to be a string.`);
      }
    }
    return {
      ...entry,
      ...(typeof entry.path === 'string' ? {path: entry.path} : {}),
      ...(typeof entry.relativePath === 'string' ? {relativePath: entry.relativePath} : {}),
      ...(typeof entry.status === 'string' ? {status: entry.status} : {}),
      ...(typeof entry.previousContent === 'string' ? {previousContent: entry.previousContent} : {}),
      ...(typeof entry.previousRevision === 'string' ? {previousRevision: entry.previousRevision} : {}),
    };
  });
  return {version: value.version, teams: {...value.teams, default: entries}};
}

function citedMemory(
  body: string,
  overrides: {readonly repositoryIdentityKind?: 'local' | 'remote'; readonly sourceDirty?: boolean} = {},
): string {
  const citation = createMemoryCodeCitation({
    extractorSet: 'native-code-graph-13',
    fileContentHash: {algorithm: 'sha256', value: Effect2.pipe('a', EffectString.repeat(64))},
    path: 'src/share_conflicts.ts',
    repositoryId: Effect2.pipe('b', EffectString.repeat(64)),
    repositoryIdentityKind: overrides.repositoryIdentityKind ?? 'remote',
    sourceCommit: Effect2.pipe('c', EffectString.repeat(40)),
    sourceDirty: overrides.sourceDirty ?? false,
    sourceSnapshotId: `cgsn_${Effect2.pipe('d', EffectString.repeat(40))}`,
    target: {kind: 'file'},
    version: 1,
  });
  return formatMemoryDocument(
    'MEMORY',
    {
      codeCitations: [citation],
      kind: 'durable',
      project: 'threadnote',
      schemaVersion: MEMORY_SCHEMA_VERSION,
      sourceAgentClient: 'codex',
      status: 'active',
      timestamp: '2026-08-26T20:00:00.000Z',
      topic: 'share-conflict-citations',
    },
    body,
  );
}

function malformedCitedMemory(body: string): string {
  return EffectArray.join(
    [
      'MEMORY',
      'kind: durable',
      'status: active',
      'project: threadnote',
      'topic: share-conflict-citations',
      'source_agent_client: codex',
      'timestamp: 2026-08-26T20:00:00.000Z',
      `schema_version: ${MEMORY_SCHEMA_VERSION}`,
      '  code_citation: {not-json}',
      '',
      body,
    ],
    '\n',
  );
}
