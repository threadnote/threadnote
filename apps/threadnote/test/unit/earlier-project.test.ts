import {it as effectIt} from '@effect/vitest';
import {DateTime, Effect, FileSystem} from 'effect';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import {expect} from 'vitest';
import {createMemoryCodeCitation, MEMORY_CODE_CITATION_SCHEMA_VERSION} from '@threadnote/memory/code/citation';
import {formatMemoryDocument, type MemoryMetadata} from '@threadnote/memory/document';
import {runCommandEffect} from '@threadnote/platform/command';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {earlierProjectNotice, earlierProjectOnSave} from '../../src/memory/earlier_project.js';
import {handoffBranchMetadata} from '../../src/memory/handoff_retirement.js';
import {localUserMemoriesRoot} from '../../src/memory/migrations.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const ABSENT_COMMIT = EffectString.repeat(40)('a');

const citation = (sourceCommit: string) =>
  createMemoryCodeCitation({
    version: 1,
    extractorSet: 'test',
    repositoryId: EffectString.repeat(64)('b'),
    repositoryIdentityKind: 'remote',
    sourceCommit,
    sourceSnapshotId: `cgsn_${EffectString.repeat(40)('c')}`,
    sourceDirty: false,
    fileContentHash: {algorithm: 'sha256', value: EffectString.repeat(64)('d')},
    path: 'src/pool.ts',
    target: {kind: 'file'},
  });

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'earlier-project-'}));
  const git = (cwd: string, ...args: readonly string[]) =>
    runCommandEffect('git', ['-C', cwd, '-c', 'user.email=t@example.test', '-c', 'user.name=t', ...args]).pipe(
      Effect.map(result => EffectString.trim(result.stdout)),
    );
  /** A clone in a folder with the old name, so that the folder name cannot be the proof. */
  const makeClone = Effect.fn('test.makeClone')(function* (parent: string, remote: string) {
    const directory = `${base}/${parent}/oldname`;
    yield* fs.makeDirectory(directory, {recursive: true});
    yield* git(directory, 'init', '--quiet');
    yield* git(directory, 'commit', '--quiet', '--allow-empty', '-m', parent);
    yield* git(directory, 'remote', 'add', 'origin', `https://example.test/acme/${remote}.git`);
    return {commit: yield* git(directory, 'rev-parse', 'HEAD'), directory};
  });
  const config: RuntimeConfig = {
    account: 'local',
    agentContextHome: `${base}/home`,
    agentId: 'threadnote',
    manifestPath: `${base}/home/manifest.yaml`,
    user: 'tester',
  };
  const root = yield* localUserMemoriesRoot(config);
  const write = Effect.fn('test.write')(function* (folder: string, topic: string, metadata: Partial<MemoryMetadata>) {
    yield* fs.makeDirectory(`${root}/${folder}`, {recursive: true});
    const content = formatMemoryDocument(
      'MEMORY',
      {
        kind: 'durable',
        project: 'oldname',
        schemaVersion: MEMORY_CODE_CITATION_SCHEMA_VERSION,
        sourceAgentClient: 'test',
        status: 'active',
        timestamp: DateTime.formatIso(yield* DateTime.now),
        topic,
        ...metadata,
      },
      'The pool size is four.',
    );
    yield* fs.writeFileString(`${root}/${folder}/${topic}.md`, content);
  });
  return {config, makeClone, write};
});

const live = <A, E>(
  program: Effect.Effect<A, E, Effect.Services<typeof setup | ReturnType<typeof earlierProjectNotice>>>,
) => program.pipe(provideTestLayer(ApplicationLayer), TestClock.withLive);

const note = (topic: string) => ({kind: 'durable', project: 'newname', status: 'active', topic}) as const;

effectIt.effect('names the old project of a renamed repository until the new project has notes', () =>
  live(
    Effect.gen(function* () {
      const {config, makeClone, write} = yield* setup;
      const {commit, directory: callerCwd} = yield* makeClone('mine', 'newname');
      yield* write('shared/team/durable/projects/oldname', 'pool', {sourceCommit: commit});

      expect(yield* earlierProjectNotice(config, {callerCwd})).toContain('project: "oldname"');
      // Another project is an explicit choice.
      expect(yield* earlierProjectNotice(config, {callerCwd, projects: ['third']})).toBeUndefined();

      const refused = yield* earlierProjectOnSave(config, note('pool'), {callerCwd});
      expect(refused?.isRefusal).toBe(true);
      expect(refused?.text).toContain('/shared/team/durable/projects/oldname/pool.md');
      const explicit = yield* earlierProjectOnSave(config, note('pool'), {callerCwd, project: 'newname'});
      expect(explicit?.isRefusal).toBe(false);

      yield* write('durable/projects/newname', 'other', {project: 'newname', sourceCommit: commit});
      expect(yield* earlierProjectNotice(config, {callerCwd})).toBeUndefined();
      expect(yield* earlierProjectOnSave(config, note('new'), {callerCwd})).toBeUndefined();
      // A second note with one topic is not a silent one.
      expect((yield* earlierProjectOnSave(config, note('pool'), {callerCwd}))?.isRefusal).toBe(false);
    }),
  ),
);

effectIt.effect('does not take a project with an equal folder name for the same repository', () =>
  live(
    Effect.gen(function* () {
      const {config, makeClone, write} = yield* setup;
      const other = yield* makeClone('other', 'oldname');
      const {directory: callerCwd} = yield* makeClone('mine', 'newname');
      yield* write('durable/projects/oldname', 'pool', {sourceCommit: other.commit});
      yield* write('durable/projects/oldname', 'plain', {});
      yield* write('handoffs/active/oldname', 'work', {
        kind: 'handoff',
        sourceCommit: ABSENT_COMMIT,
        ...(yield* handoffBranchMetadata(other.directory)),
      });

      expect(yield* earlierProjectNotice(config, {callerCwd})).toBeUndefined();
      expect(yield* earlierProjectOnSave(config, note('pool'), {callerCwd})).toBeUndefined();
    }),
  ),
);

effectIt.effect('needs more than one stray note from this repository', () =>
  live(
    Effect.gen(function* () {
      const {config, makeClone, write} = yield* setup;
      const {commit, directory: callerCwd} = yield* makeClone('mine', 'newname');
      yield* write('durable/projects/oldname', 'stray', {sourceCommit: commit});
      for (const topic of ['a', 'b']) yield* write('durable/projects/oldname', topic, {sourceCommit: ABSENT_COMMIT});
      expect(yield* earlierProjectNotice(config, {callerCwd})).toBeUndefined();
      yield* write('durable/projects/oldname', 'second', {sourceCommit: commit});
      expect(yield* earlierProjectNotice(config, {callerCwd})).toContain('"oldname"');
    }),
  ),
);

effectIt.effect('uses the stored repository address for commits that a fresh clone does not have', () =>
  live(
    Effect.gen(function* () {
      const {config, makeClone, write} = yield* setup;
      const {commit, directory: callerCwd} = yield* makeClone('fresh', 'newname');
      const cited = (topic: string, sourceCommit: string) =>
        write('shared/team/durable/projects/oldname', topic, {codeCitations: [citation(sourceCommit)], sourceCommit});
      for (const topic of ['a', 'b', 'c']) yield* cited(topic, ABSENT_COMMIT);
      expect(yield* earlierProjectNotice(config, {callerCwd})).toBeUndefined();
      yield* cited('merged', commit);
      expect(yield* earlierProjectNotice(config, {callerCwd})).toContain('"oldname"');
    }),
  ),
);

effectIt.effect('quotes a stored project name in a suggested command', () =>
  live(
    Effect.gen(function* () {
      const {config, makeClone, write} = yield* setup;
      const {commit, directory: callerCwd} = yield* makeClone('mine', 'newname');
      yield* write('durable/projects/x-touch-y', 'pool', {project: 'x$(touch y)', sourceCommit: commit});
      expect(yield* earlierProjectNotice(config, {callerCwd, cli: true})).toContain("--project 'x$(touch y)'");
      expect((yield* earlierProjectOnSave(config, note('new'), {callerCwd, cli: true}))?.text).toContain(
        "--project 'x$(touch y)'",
      );
    }),
  ),
);

effectIt.effect('accepts a handoff of this clone, but not one that is older than the clone', () =>
  live(
    Effect.gen(function* () {
      const {config, makeClone, write} = yield* setup;
      const {directory: callerCwd} = yield* makeClone('mine', 'newname');
      const origin = yield* handoffBranchMetadata(callerCwd);
      const handoff = (createdAt: string) =>
        write('handoffs/active/oldname', 'work', {createdAt, kind: 'handoff', timestamp: createdAt, ...origin});

      yield* handoff('2020-01-01T00:00:00.000Z');
      expect(yield* earlierProjectNotice(config, {callerCwd})).toBeUndefined();
      yield* handoff(DateTime.formatIso(DateTime.add(yield* DateTime.now, {minutes: 1})));
      expect(yield* earlierProjectNotice(config, {callerCwd})).toContain('"oldname"');
    }),
  ),
);
