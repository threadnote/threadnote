import {provideTestLayer} from '../helpers/effect-layer.js';
import {mkdirSync, mkdtempSync, rmSync} from '@threadnote/testing/node-fs';
import {tmpdir} from '@threadnote/testing/node-os';
import {join} from '@threadnote/testing/node-path';
import {it as effectIt} from '@effect/vitest';
import {Effect} from 'effect';
import {TestClock} from 'effect/testing';
import type {MemoryKind} from '@threadnote/memory/types';
import {expect} from 'vitest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {resolveMemoryProject} from '../../src/memory/project_default.js';
import {runCommand} from '@threadnote/threadnote/utils';

effectIt.effect(
  'defaults the project of a repository note to the repository of the caller cwd',
  () => {
    let root: string | undefined;
    return Effect.gen(function* () {
      root = mkdtempSync(join(tmpdir(), 'threadnote-project-default-'));
      const repository = join(root, 'default-project-repo');
      const outside = join(root, 'outside');
      mkdirSync(repository, {recursive: true});
      mkdirSync(outside, {recursive: true});
      yield* runCommand('git', ['init'], {cwd: repository});

      const handoff = {callerCwd: repository, kind: 'handoff'};
      expect(yield* resolveMemoryProject(handoff)).toBe('default-project-repo');
      expect(yield* resolveMemoryProject({...handoff, project: ' explicit '})).toBe('explicit');
      expect(yield* resolveMemoryProject({kind: 'handoff'})).toBeUndefined();
      expect(yield* resolveMemoryProject({callerCwd: 'relative/path', kind: 'handoff'})).toBeUndefined();
      expect(yield* resolveMemoryProject({callerCwd: outside, kind: 'handoff'})).toBeUndefined();
      const project = (kind: string | undefined, replaced?: {kind: MemoryKind; project?: string}) =>
        resolveMemoryProject({callerCwd: repository, kind, replaced});
      for (const kind of [undefined, 'durable', 'incident'])
        expect(yield* project(kind), kind).toBe('default-project-repo');
      for (const kind of ['preference', 'smoke']) expect(yield* project(kind), kind).toBeUndefined();
      expect(yield* resolveMemoryProject({kind: 'durable'})).toBeUndefined();

      // A replacement does not move a note.
      expect(yield* project('durable', {kind: 'durable', project: 'other'})).toBe('other');
      expect(yield* project('durable', {kind: 'durable'})).toBeUndefined();
      expect(yield* project('handoff', {kind: 'handoff'})).toBe('default-project-repo');
      expect(yield* project('handoff', {kind: 'handoff', project: 'other'})).toBe('other');
      expect(yield* project('preference', {kind: 'preference', project: 'other'})).toBe('other');
    }).pipe(
      Effect.ensuring(Effect.sync(() => (root ? rmSync(root, {force: true, recursive: true}) : undefined))),
      provideTestLayer(ApplicationLayer),
      TestClock.withLive,
    );
  },
  30_000,
);
