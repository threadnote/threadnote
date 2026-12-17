import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem} from 'effect';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';
import {describe, expect} from 'vitest';
import {formatMemoryDocument, type MemoryMetadata} from '@threadnote/memory/document';
import {runBinaryCommandEffect} from '@threadnote/platform/command';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {localUserMemoriesRoot} from '../../src/memory/migrations.js';
import {selectProjectMemoryPointers} from '../../src/memory/project_pointers.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const BRANCH = 'f/pointer-work';

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'project-pointers-home-'});
  const repository = `${yield* fs.makeTempDirectoryScoped({prefix: 'project-pointers-repo-'})}/pointer-repo`;
  yield* fs.makeDirectory(repository, {recursive: true});
  const git = (...args: string[]) => runBinaryCommandEffect('git', ['-C', repository, ...args]);
  expect((yield* git('init', '--quiet', '-b', BRANCH)).exitCode).toBe(0);
  expect(
    (yield* git(
      '-c',
      'user.email=t@example.test',
      '-c',
      'user.name=t',
      'commit',
      '--quiet',
      '--allow-empty',
      '-m',
      'x',
    )).exitCode,
  ).toBe(0);
  const config: RuntimeConfig = {
    account: 'local',
    agentContextHome: home,
    agentId: 'threadnote',
    manifestPath: `${home}/manifest.yaml`,
    user: 'tester',
  };
  const root = yield* localUserMemoriesRoot(config);
  const kindOf = (directory: string) =>
    Effect2.pipe(directory, EffectString.startsWith('handoffs'))
      ? 'handoff'
      : Effect2.pipe(directory, EffectString.startsWith('incidents'))
        ? 'incident'
        : 'durable';
  const write = (
    directory: string,
    name: string,
    metadata: Partial<MemoryMetadata> & {readonly timestamp: string},
    body: string,
  ) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(`${root}/${directory}`, {recursive: true});
      yield* fs.writeFileString(
        `${root}/${directory}/${name}.md`,
        formatMemoryDocument(
          kindOf(directory) === 'handoff' ? 'HANDOFF' : 'MEMORY',
          {
            kind: kindOf(directory),
            project: 'pointer-repo',
            sourceAgentClient: 'test',
            status: 'active',
            topic: name,
            ...metadata,
          },
          body,
        ),
      );
    });
  return {config, fs, repository, root, write};
});

describe('selectProjectMemoryPointers', () => {
  effectIt.effect('lists stored project memories without any query words, and only those of the project', () =>
    Effect.gen(function* () {
      const {config, repository, write} = yield* setup;
      yield* write(
        'durable/projects/pointer-repo',
        'earlier-session',
        {timestamp: '2026-01-02T00:00:00.000Z'},
        '# Suspense hydration\n\nKeep the fallback until the dependency resolves.',
      );
      yield* write(
        'durable/projects/other-repo',
        'foreign',
        {project: 'other-repo', timestamp: '2026-01-03T00:00:00.000Z'},
        'Other project.',
      );
      yield* write(
        'durable/projects/pointer-repo',
        'mislabeled',
        {project: 'other-repo', timestamp: '2026-01-03T00:00:00.000Z'},
        'Header project outside the boundary.',
      );
      yield* write(
        'handoffs/active/pointer-repo',
        'old-handoff',
        {status: 'archived', timestamp: '2026-01-04T00:00:00.000Z'},
        'task: archived work',
      );
      const selection = yield* selectProjectMemoryPointers(config, {callerCwd: repository});
      expect(selection?.project).toBe('pointer-repo');
      expect(selection?.pointers).toEqual([
        {
          kind: 'durable',
          title: 'Suspense hydration',
          uri: 'threadnote://user/tester/memories/durable/projects/pointer-repo/earlier-session.md',
        },
      ]);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('puts handoffs of the current branch first, then the newest durable memories', () =>
    Effect.gen(function* () {
      const {config, repository, write} = yield* setup;
      const handoff = (name: string, branchLine: string, timestamp: string, topic?: string) =>
        write(
          'handoffs/active/pointer-repo',
          name,
          {timestamp, ...(topic === undefined ? {} : {topic})},
          `repo: pointer-repo\n${branchLine}\ntask: work of ${name}\n`,
        );
      yield* handoff('on-branch', `branch: ${BRANCH}`, '2026-02-01T00:00:00.000Z');
      yield* handoff('longer-branch', `branch: ${BRANCH}-more`, '2026-02-09T00:00:00.000Z');
      yield* write(
        'durable/projects/pointer-repo',
        'durable-old',
        {timestamp: '2026-01-01T00:00:00.000Z'},
        'Old durable note.',
      );
      yield* write(
        'durable/projects/pointer-repo',
        'durable-new',
        {timestamp: '2026-01-05T00:00:00.000Z', updatedAt: '2026-01-06T00:00:00.000Z'},
        'New durable note.',
      );
      const selection = yield* selectProjectMemoryPointers(config, {callerCwd: repository});
      expect(EffectArray.map(selection?.pointers ?? [], pointer => `${pointer.kind}:${pointer.title}`)).toEqual([
        'handoff:work of on-branch',
        'durable:New durable note.',
        'durable:Old durable note.',
        'handoff:work of longer-branch',
      ]);
      expect(selection?.stored).toBe(4);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('skips workflow records and one broken file without hiding the notes of the user', () =>
    Effect.gen(function* () {
      const {config, fs, repository, root, write} = yield* setup;
      yield* write(
        'durable/projects/pointer-repo',
        'user-note',
        {timestamp: '2026-01-01T00:00:00.000Z'},
        'A note that stays listed.',
      );
      for (let index = 0; index < 60; index++)
        yield* write(
          'durable/projects/pointer-repo',
          `workflow-${index}-source`,
          {sourceAgentClient: 'threadnote', timestamp: '2026-03-01T00:00:00.000Z'},
          'Workflow source record.',
        );
      yield* write(
        'durable/projects/pointer-repo',
        'workflow-save-lock-admission',
        {timestamp: '2026-01-02T00:00:00.000Z'},
        'A user note whose topic starts with workflow.',
      );
      yield* write(
        'durable/projects/pointer-repo',
        'workflow-odd-name',
        {sourceSessionId: 'native-v1-example', timestamp: '2026-03-02T00:00:00.000Z'},
        'Written by a native workflow run.',
      );
      yield* fs.writeFileString(`${root}/durable/projects/pointer-repo/broken.md`, 'not a memory document');
      const selection = yield* selectProjectMemoryPointers(config, {callerCwd: repository});
      expect(EffectArray.map(selection?.pointers ?? [], pointer => pointer.title)).toEqual([
        'A user note whose topic starts with workflow.',
        'A note that stays listed.',
      ]);
      expect(selection?.stored).toBe(4);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('returns nothing for a directory outside a repository', () =>
    Effect.gen(function* () {
      const {config, fs} = yield* setup;
      const outside = yield* fs.makeTempDirectoryScoped({prefix: 'project-pointers-outside-'});
      expect(yield* selectProjectMemoryPointers(config, {callerCwd: outside})).toBeUndefined();
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
