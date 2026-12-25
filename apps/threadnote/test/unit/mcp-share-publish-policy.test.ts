import {Array as EffectArray} from 'effect';
import {expect, it} from '@effect/vitest';
import {Effect, FileSystem, Path} from 'effect';
import {describe} from 'vitest';
import {createHash} from '@threadnote/testing/node-crypto';
import {runCommandEffect} from '@threadnote/platform/command';
import {ResourceStore} from '@threadnote/store/resource-store';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {createMemoryCodeCitation, MEMORY_SCHEMA_VERSION} from '@threadnote/memory/code/citation';
import {formatMemoryDocument} from '@threadnote/memory/document';
import {noteFileName} from '@threadnote/store/resource-segment';
import {runSharePublishTool} from '@threadnote/threadnote/mcp/server/share';
import {runForget} from '@threadnote/threadnote/memory/commands';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {encodeAuthoringArtifact} from '../../src/workflow_automation/authoring_artifacts.js';
import {provideTestLayer} from '../helpers/effect-layer.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

describe('MCP share-publish citation policy', () => {
  it.effect('rechecks the exact source inside the publish lock after an initially clean read', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-mcp-share-policy-'});
        const worktree = path.join(home, 'share', 'worktrees', 'default');
        const gitdir = path.join(home, 'share', 'teams', 'default.gitdir');
        const sourceUri = 'threadnote://user/tester/memories/durable/projects/threadnote/policy.md';
        const sourcePath = path.join(
          home,
          'data',
          'local',
          'user',
          'tester',
          'memories',
          'durable',
          'projects',
          'threadnote',
          'policy.md',
        );
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath: path.join(home, 'seed-manifest.yaml'),
          user: 'tester',
        };
        yield* fs.makeDirectory(path.dirname(sourcePath), {recursive: true});
        yield* fs.makeDirectory(worktree, {recursive: true});
        yield* fs.makeDirectory(path.join(home, 'share'), {recursive: true});
        yield* fs.writeFileString(
          path.join(home, 'share', 'teams.json'),
          `${JSON.stringify(
            {
              defaultTeam: 'default',
              teams: {
                default: {
                  addedAt: '2026-08-26T20:00:00.000Z',
                  gitdir,
                  name: 'default',
                  remote: 'git@example.com:team/memories.git',
                  worktree,
                },
              },
              version: 1,
            },
            undefined,
            2,
          )}\n`,
        );
        const clean = citedMemory(false);
        const swapped = citedMemory(true);
        yield* fs.writeFileString(sourcePath, swapped);

        const realStore = yield* ResourceStore;
        let sourceReads = 0;
        const initialReadStore = ResourceStore.of({
          ...realStore,
          read: (location, uri) =>
            uri === sourceUri
              ? Effect.sync(() => (++sourceReads === 1 ? clean : swapped))
              : realStore.read(location, uri),
        });
        const result = yield* runSharePublishTool(config, sourceUri, {push: false}).pipe(
          Effect.provideService(ResourceStore, initialReadStore),
        );
        const text = EffectArray.join(
          EffectArray.map(result.content, item => (item.type === 'text' ? item.text : '')),
          '\n',
        );

        expect(result.isError).toBe(true);
        expect(sourceReads).toBe(2);
        expect(text).toContain('dirty worktree cannot be shared');
        expect(yield* fs.readFileString(sourcePath)).toBe(swapped);
        expect(yield* fs.exists(path.join(worktree, 'durable', 'projects', 'threadnote', 'policy.md'))).toBe(false);

        const changedKind = Effect2.pipe(clean, EffectString.replace('kind: durable', 'kind: handoff'));
        yield* fs.writeFileString(sourcePath, changedKind);
        let kindReads = 0;
        const kindSwapStore = ResourceStore.of({
          ...realStore,
          read: (location, uri) =>
            uri === sourceUri
              ? Effect.sync(() => (++kindReads === 1 ? clean : changedKind))
              : realStore.read(location, uri),
        });
        const kindResult = yield* runSharePublishTool(config, sourceUri, {push: false}).pipe(
          Effect.provideService(ResourceStore, kindSwapStore),
        );
        const kindText = EffectArray.join(
          EffectArray.map(kindResult.content, item => (item.type === 'text' ? item.text : '')),
          '\n',
        );
        expect(kindResult.isError).toBe(true);
        expect(kindReads).toBe(2);
        expect(kindText).toContain('only active personal durable memories');
        expect(yield* fs.exists(path.join(worktree, 'durable', 'projects', 'threadnote', 'policy.md'))).toBe(false);
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('refuses a workflow authoring artifact in preview and in the publish-lock recheck', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-mcp-share-authoring-'});
        const worktree = path.join(home, 'share', 'worktrees', 'default');
        const sourceUri = 'threadnote://user/tester/memories/durable/projects/threadnote/plan-data.md';
        const sourcePath = path.join(
          home,
          'data',
          'local',
          'user',
          'tester',
          'memories',
          'durable',
          'projects',
          'threadnote',
          'plan-data.md',
        );
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath: path.join(home, 'seed-manifest.yaml'),
          user: 'tester',
        };
        yield* fs.makeDirectory(path.dirname(sourcePath), {recursive: true});
        yield* fs.makeDirectory(worktree, {recursive: true});
        yield* fs.writeFileString(
          path.join(home, 'share', 'teams.json'),
          `${JSON.stringify({
            defaultTeam: 'default',
            teams: {
              default: {
                addedAt: '2026-08-26T20:00:00.000Z',
                gitdir: path.join(home, 'share', 'teams', 'default.gitdir'),
                name: 'default',
                remote: 'git@example.com:team/memories.git',
                worktree,
              },
            },
            version: 1,
          })}\n`,
        );
        const memory = (body: string) =>
          formatMemoryDocument(
            'MEMORY',
            {
              kind: 'durable',
              project: 'threadnote',
              sourceAgentClient: 'codex',
              status: 'active',
              timestamp: '2026-08-26T20:00:00.000Z',
              topic: 'plan-data',
            },
            body,
          );
        const artifact = memory(
          encodeAuthoringArtifact('Plan', 'Plan data.', {format: 'threadnote-native-authoring-context'}),
        );
        const textOf = (result: Effect.Success<ReturnType<typeof runSharePublishTool>>) =>
          EffectArray.join(
            EffectArray.map(result.content, item => (item.type === 'text' ? item.text : '')),
            '\n',
          );
        yield* fs.writeFileString(sourcePath, artifact);
        const preview = yield* runSharePublishTool(config, sourceUri, {preview: true});
        expect(preview.isError).toBe(true);
        expect(textOf(preview)).toContain('workflow_task_author command: share');

        const realStore = yield* ResourceStore;
        let reads = 0;
        const swapStore = ResourceStore.of({
          ...realStore,
          read: (location, uri) =>
            uri === sourceUri
              ? Effect.sync(() => (++reads === 1 ? memory('A plain durable note.') : artifact))
              : realStore.read(location, uri),
        });
        const published = yield* runSharePublishTool(config, sourceUri, {push: false}).pipe(
          Effect.provideService(ResourceStore, swapStore),
        );
        expect(published.isError).toBe(true);
        expect(reads).toBe(2);
        expect(textOf(published)).toContain('workflow_task_author command: share');
        expect(yield* fs.readFileString(sourcePath)).toBe(artifact);
        expect(yield* fs.exists(path.join(worktree, 'durable', 'projects', 'threadnote', 'plan-data.md'))).toBe(false);
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('refuses pending code citations unless allowUncitedPendingCodeRefs is set', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-mcp-share-pending-'});
        const worktree = path.join(home, 'share', 'worktrees', 'default');
        const gitdir = path.join(home, 'share', 'teams', 'default.gitdir');
        const sourceUri = 'threadnote://user/tester/memories/durable/projects/threadnote/pending.md';
        const sourcePath = path.join(
          home,
          'data',
          'local',
          'user',
          'tester',
          'memories',
          'durable',
          'projects',
          'threadnote',
          'pending.md',
        );
        const pendingPath = path.join(
          home,
          'data',
          'local',
          'user',
          'tester',
          'private',
          'deferred-code-anchors',
          'v1',
          `${createHash('sha256').update(sourceUri).digest('hex')}.json`,
        );
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath: path.join(home, 'seed-manifest.yaml'),
          user: 'tester',
        };
        yield* fs.makeDirectory(path.dirname(sourcePath), {recursive: true});
        yield* fs.makeDirectory(path.dirname(pendingPath), {recursive: true, mode: 0o700});
        yield* fs.chmod(path.dirname(pendingPath), 0o700);
        yield* fs.makeDirectory(worktree, {recursive: true});
        yield* fs.makeDirectory(path.join(home, 'share'), {recursive: true});
        yield* fs.writeFileString(
          path.join(home, 'share', 'teams.json'),
          `${JSON.stringify(
            {
              defaultTeam: 'default',
              teams: {
                default: {
                  addedAt: '2026-08-26T20:00:00.000Z',
                  gitdir,
                  name: 'default',
                  remote: 'git@example.com:team/memories.git',
                  worktree,
                },
              },
              version: 1,
            },
            undefined,
            2,
          )}\n`,
        );
        yield* fs.writeFileString(
          sourcePath,
          EffectArray.join(
            ['MEMORY', 'kind: durable', 'status: active', 'project: threadnote', 'topic: pending', '', 'Body'],
            '\n',
          ),
        );
        yield* fs.writeFileString(pendingPath, '{}\n');

        const refused = yield* runSharePublishTool(config, sourceUri, {preview: true});
        const refusedText = EffectArray.join(
          EffectArray.map(refused.content, item => (item.type === 'text' ? item.text : '')),
          '\n',
        );
        expect(refused.isError).toBe(true);
        expect(refusedText).toContain('code citations are still pending');
        expect(refusedText).toContain('finalize_code_refs');
        expect(refusedText).toContain('allowUncitedPendingCodeRefs');

        const preview = yield* runSharePublishTool(config, sourceUri, {
          allowUncitedPendingCodeRefs: true,
          preview: true,
        });
        const previewText = EffectArray.join(
          EffectArray.map(preview.content, item => (item.type === 'text' ? item.text : '')),
          '\n',
        );
        expect(preview.isError).toBeUndefined();
        expect(previewText).toContain('PREVIEW source:');
        expect(yield* fs.exists(pendingPath)).toBe(true);
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('discards pending code citations after an allow-uncited publish', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-mcp-share-uncited-'});
        const worktree = path.join(home, 'share', 'worktrees', 'default');
        const gitdir = path.join(home, 'share', 'teams', 'default.gitdir');
        const sourceUri = 'threadnote://user/tester/memories/durable/projects/threadnote/pending.md';
        const sourcePath = path.join(
          home,
          'data',
          'local',
          'user',
          'tester',
          'memories',
          'durable',
          'projects',
          'threadnote',
          'pending.md',
        );
        const pendingPath = path.join(
          home,
          'data',
          'local',
          'user',
          'tester',
          'private',
          'deferred-code-anchors',
          'v1',
          `${createHash('sha256').update(sourceUri).digest('hex')}.json`,
        );
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath: path.join(home, 'seed-manifest.yaml'),
          user: 'tester',
        };
        yield* fs.makeDirectory(path.dirname(sourcePath), {recursive: true});
        yield* fs.makeDirectory(path.dirname(pendingPath), {recursive: true, mode: 0o700});
        yield* fs.chmod(path.dirname(pendingPath), 0o700);
        yield* fs.makeDirectory(worktree, {recursive: true});
        yield* fs.makeDirectory(path.join(home, 'share'), {recursive: true});
        yield* fs.writeFileString(
          path.join(home, 'share', 'teams.json'),
          `${JSON.stringify(
            {
              defaultTeam: 'default',
              teams: {
                default: {
                  addedAt: '2026-08-26T20:00:00.000Z',
                  gitdir,
                  name: 'default',
                  remote: 'git@example.com:team/memories.git',
                  worktree,
                },
              },
              version: 1,
            },
            undefined,
            2,
          )}\n`,
        );
        yield* fs.writeFileString(
          sourcePath,
          EffectArray.join(
            ['MEMORY', 'kind: durable', 'status: active', 'project: threadnote', 'topic: pending', '', 'Body'],
            '\n',
          ),
        );
        yield* fs.writeFileString(pendingPath, '{}\n', {mode: 0o600});
        yield* fs.chmod(pendingPath, 0o600);
        yield* runCommandEffect('git', ['init', '--quiet'], {cwd: worktree});
        yield* runCommandEffect('git', ['-C', worktree, 'config', 'user.email', 'threadnote@example.test']);
        yield* runCommandEffect('git', ['-C', worktree, 'config', 'user.name', 'Threadnote Test']);
        yield* runCommandEffect('git', ['-C', worktree, 'commit', '--allow-empty', '--quiet', '--message', 'init']);

        const published = yield* runSharePublishTool(config, sourceUri, {
          allowUncitedPendingCodeRefs: true,
          push: false,
        });
        const publishedText = EffectArray.join(
          EffectArray.map(published.content, item => (item.type === 'text' ? item.text : '')),
          '\n',
        );
        expect(published.isError, publishedText).not.toBe(true);
        expect(publishedText).toContain(`Published ${sourceUri}`);
        expect(yield* fs.exists(sourcePath)).toBe(false);
        expect(yield* fs.exists(pendingPath)).toBe(false);
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('republishes over a forgotten canonical target when its tracked worktree file is clean', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-mcp-share-republish-'});
        const worktree = path.join(home, 'share', 'worktrees', 'default');
        const gitdir = path.join(home, 'share', 'teams', 'default.gitdir');
        const sourceUri = 'threadnote://user/tester/memories/durable/projects/threadnote/replacement-cycle.md';
        const targetUri =
          'threadnote://user/tester/memories/shared/default/durable/projects/threadnote/replacement-cycle.md';
        const relativePath = 'durable/projects/threadnote/replacement-cycle.md';
        const sourcePath = path.join(
          home,
          'data',
          'local',
          'user',
          'tester',
          'memories',
          'durable',
          'projects',
          'threadnote',
          'replacement-cycle.md',
        );
        const targetPath = path.join(
          home,
          'data',
          'local',
          'user',
          'tester',
          'memories',
          'shared',
          'default',
          relativePath,
        );
        const worktreePath = path.join(worktree, relativePath);
        const previous = EffectArray.join(
          [
            'MEMORY',
            'kind: durable',
            'status: active',
            'visibility: shared',
            'project: threadnote',
            'topic: replacement-cycle',
            'memory_id: tn_replacement_cycle',
            '',
            'Previous reviewed body.',
          ],
          '\n',
        );
        const replacement = Effect2.pipe(
          previous,
          EffectString.replace('visibility: shared', 'visibility: personal'),
          EffectString.replace('Previous reviewed body.', 'Replacement reviewed body.'),
        );
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath: path.join(home, 'seed-manifest.yaml'),
          user: 'tester',
        };
        yield* fs.makeDirectory(path.dirname(sourcePath), {recursive: true});
        yield* fs.makeDirectory(path.dirname(targetPath), {recursive: true});
        yield* fs.makeDirectory(path.dirname(worktreePath), {recursive: true});
        yield* fs.makeDirectory(path.join(home, 'share'), {recursive: true});
        yield* fs.writeFileString(sourcePath, replacement);
        yield* fs.writeFileString(targetPath, previous);
        yield* fs.writeFileString(worktreePath, previous);
        yield* fs.writeFileString(
          path.join(home, 'share', 'teams.json'),
          `${JSON.stringify(
            {
              defaultTeam: 'default',
              teams: {
                default: {
                  addedAt: '2026-08-26T20:00:00.000Z',
                  gitdir,
                  name: 'default',
                  remote: 'git@example.com:team/memories.git',
                  worktree,
                },
              },
              version: 1,
            },
            undefined,
            2,
          )}\n`,
        );
        yield* runCommandEffect('git', ['init', '--quiet'], {cwd: worktree});
        yield* runCommandEffect('git', ['-C', worktree, 'config', 'user.email', 'threadnote@example.test']);
        yield* runCommandEffect('git', ['-C', worktree, 'config', 'user.name', 'Threadnote Test']);
        yield* runCommandEffect('git', ['-C', worktree, 'add', '--', relativePath]);
        yield* runCommandEffect('git', ['-C', worktree, 'commit', '--quiet', '--message', 'previous shared memory']);

        const refused = yield* runSharePublishTool(config, sourceUri, {push: false});
        expect(refused.isError).toBe(true);
        const refusedText = EffectArray.join(
          EffectArray.map(refused.content, item => (item.type === 'text' ? item.text : '')),
          '\n',
        );
        // The shared note can be a different one, so only the personal copy is offered for removal.
        expect(refusedText).toContain(`replaceUri ${sourceUri}`);
        expect(refusedText).toContain(`replaceUri ${targetUri}`);
        expect(refusedText).toContain(`threadnote forget ${sourceUri}`);
        expect(refusedText).not.toContain(`forget ${targetUri}`);
        yield* runForget(config, targetUri, {dryRun: true});
        expect(yield* fs.exists(targetPath)).toBe(true);
        yield* runForget(config, targetUri, {});
        expect(
          Effect2.pipe(
            (yield* runCommandEffect('git', ['-C', worktree, 'status', '--porcelain'])).stdout,
            EffectString.trim,
          ),
        ).toBe('');
        yield* fs.writeFileString(path.join(worktree, 'unrelated.md'), 'Unrelated staged work.\n');
        yield* runCommandEffect('git', ['-C', worktree, 'add', '--', 'unrelated.md']);

        const published = yield* runSharePublishTool(config, sourceUri, {push: false});
        const publishedText = EffectArray.join(
          EffectArray.map(published.content, item => (item.type === 'text' ? item.text : '')),
          '\n',
        );
        expect(published.isError, publishedText).not.toBe(true);
        expect(publishedText).toContain(`Published ${sourceUri} -> ${targetUri}`);
        expect(yield* fs.exists(sourcePath)).toBe(false);
        expect(yield* fs.readFileString(targetPath)).toContain('Replacement reviewed body.');
        expect(yield* fs.readFileString(worktreePath)).toContain('Replacement reviewed body.');
        expect(
          Effect2.pipe(
            (yield* runCommandEffect('git', ['-C', worktree, 'diff', '--cached', '--name-only'])).stdout,
            EffectString.trim,
          ),
        ).toBe('unrelated.md');
        expect(
          (yield* runCommandEffect('git', ['-C', worktree, 'ls-tree', '--name-only', 'HEAD', 'unrelated.md'])).stdout,
        ).toBe('');

        // An earlier version published this topic at the address without a hash.
        const hashed = noteFileName({project: 'threadnote', topic: '請求'});
        const billing = EffectString.replace('topic: replacement-cycle', 'topic: 請求')(replacement);
        yield* fs.writeFileString(path.join(path.dirname(targetPath), 'unknown.md'), billing);
        yield* fs.writeFileString(path.join(path.dirname(sourcePath), hashed), billing);
        const second = yield* runSharePublishTool(
          config,
          EffectString.replace('replacement-cycle.md', hashed)(sourceUri),
          {push: false},
        );
        expect(second.isError).toBe(true);
        expect(JSON.stringify(second.content)).toContain(
          'shared/default/durable/projects/threadnote/unknown.md already exists',
        );
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('preview keeps identity-alias relations and drops local projection URIs', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-mcp-share-relations-'});
        const worktree = path.join(home, 'share', 'worktrees', 'default');
        const gitdir = path.join(home, 'share', 'teams', 'default.gitdir');
        const sourceUri = 'threadnote://user/tester/memories/durable/projects/threadnote/relations.md';
        const sourcePath = path.join(
          home,
          'data',
          'local',
          'user',
          'tester',
          'memories',
          'durable',
          'projects',
          'threadnote',
          'relations.md',
        );
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath: path.join(home, 'seed-manifest.yaml'),
          user: 'tester',
        };
        yield* fs.makeDirectory(path.dirname(sourcePath), {recursive: true});
        yield* fs.makeDirectory(worktree, {recursive: true});
        yield* fs.makeDirectory(path.join(home, 'share'), {recursive: true});
        yield* fs.writeFileString(
          path.join(home, 'share', 'teams.json'),
          `${JSON.stringify(
            {
              defaultTeam: 'default',
              teams: {
                default: {
                  addedAt: '2026-08-26T20:00:00.000Z',
                  gitdir,
                  name: 'default',
                  remote: 'git@example.com:team/memories.git',
                  worktree,
                },
              },
              version: 1,
            },
            undefined,
            2,
          )}\n`,
        );
        yield* fs.writeFileString(
          sourcePath,
          EffectArray.join(
            [
              'MEMORY',
              'kind: durable',
              'status: active',
              'project: threadnote',
              'topic: relations',
              'memory_id: tn_share_publish_relations',
              'relation: related_to threadnote://memory/tn_1c56a4a00279466aa450ac4db78a1a72',
              'relation: related_to threadnote://user/tester/memories/durable/projects/threadnote/private.md',
              '',
              'Body',
              '',
            ],
            '\n',
          ),
        );

        const result = yield* runSharePublishTool(config, sourceUri, {preview: true});
        const text = EffectArray.join(
          EffectArray.map(result.content, item => (item.type === 'text' ? item.text : '')),
          '\n',
        );

        expect(result.isError).toBeUndefined();
        expect(text).toContain('relation: related_to threadnote://memory/tn_1c56a4a00279466aa450ac4db78a1a72');
        expect(text).toContain(
          'PREVIEW WARNING: relation threadnote://memory/tn_1c56a4a00279466aa450ac4db78a1a72 is not-found in team default.',
        );
        expect(text).not.toContain('private.md');
        expect(yield* fs.exists(sourcePath)).toBe(true);
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );
});

function citedMemory(sourceDirty: boolean): string {
  const citation = createMemoryCodeCitation({
    extractorSet: 'native-code-graph-13',
    fileContentHash: {algorithm: 'sha256', value: Effect2.pipe('a', EffectString.repeat(64))},
    path: 'src/mcp_server_share.ts',
    repositoryId: Effect2.pipe('b', EffectString.repeat(64)),
    repositoryIdentityKind: 'remote',
    sourceCommit: Effect2.pipe('c', EffectString.repeat(40)),
    sourceDirty,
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
      topic: 'policy',
    },
    sourceDirty ? 'The source changed after the initial read.' : 'Initially clean source.',
  );
}
