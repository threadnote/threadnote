import {BunServices} from '@effect/platform-bun';
import {it as effectIt} from '@effect/vitest';
import {withoutCliLines, WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import {encodeNativeTaskActionRef, type NativeTaskActionRef} from '@threadnote/workflow-automations/task';
import {Array as EffectArray, Effect, FileSystem, Layer, Path} from 'effect';
import {cryptoLayer} from '@threadnote/platform/crypto';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {describe, expect} from 'vitest';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {expandRefs, shortenRefs, withShortRefs} from '../../src/workflow_automation/short_refs.js';

const refOf = (tree: string) =>
  encodeNativeTaskActionRef({
    version: 1,
    kind: 'snapshot',
    runId: 'native-run',
    generationHash: EffectString.repeat(64)('a'),
    sourceTree: EffectString.repeat(40)(tree),
  });
const snapshotRef = refOf('b');
const otherRef = refOf('c');

const hash = EffectString.repeat(64)('a');
const commit = EffectString.repeat(40)('b');
const source = {phaseId: 'one', phaseHash: hash, snapshotId: 'tree-1', sourceHead: commit, sourceTree: commit};
const watch = {watchId: 'watch', consumerId: 'consumer', wakeupId: 'wakeup'};
const candidate = {
  ...source,
  ...watch,
  baselineHead: commit,
  baselineTree: commit,
  baselineRef: 'refs/heads/main',
  payloadDigest: hash,
};
const retained = {watchEventId: 'event', workViewDigest: hash, workRowDigest: hash};
/** The fields that each kind needs. The type refuses a list without one of the kinds. */
const taskRefFields: Record<NativeTaskActionRef['kind'], Partial<NativeTaskActionRef>> = {
  task: {},
  work: {},
  snapshot: {},
  validation: {},
  delivery: {},
  'retained-work': {...watch, ...retained},
  'candidate-watch': candidate,
  'candidate-notice': {...candidate, eventKey: 'wakeup:1:1'},
  'candidate-delivery': {...candidate, watchDeliveryId: 'delivery'},
  'candidate-event': {...candidate, watchDeliveryId: 'delivery', watchEventId: 'event'},
  'candidate-work': {...candidate, ...retained},
  'supplemental-publication': {...source, publicationId: hash, publicationRef: hash, stateRevision: hash},
  'closeout-prepare': {jobId: 'job'},
  'closeout-finish': {jobId: 'job', transactionId: hash, closeoutRevision: hash},
};
const taskRefs = EffectRecord.map(taskRefFields, (fields, kind) =>
  encodeNativeTaskActionRef({version: 1, runId: 'native-run', generationHash: hash, ...fields, kind}),
);
const inHome = <A, E, R>(use: (config: {readonly agentContextHome: string}, refs: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const refs = (yield* Path.Path).join(home, 'workflow-automations', 'refs-v1');
    return yield* use({agentContextHome: home}, refs);
  }).pipe(provideTestLayer(Layer.mergeAll(BunServices.layer, cryptoLayer)));

describe('short workflow references', () => {
  effectIt.effect('returns a handle for each reference and expands the handle to the exact reference', () =>
    inHome(config =>
      Effect.gen(function* () {
        const next = {
          tool: 'workflow_task_view',
          cli: `view --snapshot-ref '${snapshotRef}'`,
          arguments: {snapshotRef},
        };
        const short = yield* shortenRefs(config, {
          snapshotRef,
          files: ['docs/task-v1.md', 'task-v1.json'],
          note: `see ${snapshotRef}`,
          count: 2,
          next,
        });
        expect(short.snapshotRef).toMatch(/^snapshot-ref-[a-f0-9]{24}$/u);
        expect(short).toEqual({
          snapshotRef: short.snapshotRef,
          // Text that is not exactly a reference stays as the user wrote it.
          files: ['docs/task-v1.md', 'task-v1.json'],
          note: `see ${snapshotRef}`,
          count: 2,
          next: {
            tool: 'workflow_task_view',
            cli: `view --snapshot-ref '${short.snapshotRef}'`,
            arguments: {snapshotRef: short.snapshotRef},
          },
        });
        expect(yield* expandRefs(config, {snapshotRef: short.snapshotRef, reason: 'kept'})).toEqual({
          snapshotRef,
          reason: 'kept',
        });
        // An open run may still hold a complete reference.
        expect(yield* expandRefs(config, {snapshotRef})).toEqual({snapshotRef});
      }),
    ),
  );

  effectIt.effect('gives each kind of reference its own handle and returns the exact reference for it', () =>
    inHome(config =>
      Effect.gen(function* () {
        const body = Buffer.from(JSON.stringify({version: 1})).toString('base64url');
        const refs: Record<string, string> = {
          ...taskRefs,
          document: `authorref-v1.${body}`,
          job: `authorjob-v1.${body}`,
          page: `task-v1.${body}`,
          watch: `threadnote-standalone-watch-v1:${body}`,
          event: `threadnote-standalone-event-v1:${body}`,
        };
        const short = yield* shortenRefs(config, refs);
        for (const [kind, handle] of EffectRecord.toEntries(short))
          expect(handle).toMatch(new RegExp(`^${kind}-ref-[a-f0-9]{24}$`, 'u'));
        expect(yield* expandRefs(config, short)).toEqual(refs);
        expect(yield* shortenRefs(config, yield* expandRefs(config, short))).toEqual(short);
      }),
    ),
  );

  effectIt.effect(
    'refuses a handle that is lost, damaged, renamed or from another home, and names the current card',
    () =>
      inHome((config, refs) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const scope = {runId: 'native-run', callerCwd: '/repo'};
          const {snapshotRef: handle, other} = yield* shortenRefs(config, {snapshotRef, other: otherRef});
          const file = (yield* Path.Path).join(refs, EffectString.slice(-24)(handle));
          const refused = (home: {readonly agentContextHome: string}, value: string, fields: object = scope) =>
            expandRefs(home, {...fields, snapshotRef: value}).pipe(Effect.flip);
          const expected = {code: 'unknown-ref', next: {tool: 'workflow_task_view', arguments: scope}};

          expect(yield* refused({agentContextHome: yield* fs.makeTempDirectoryScoped()}, handle)).toMatchObject(
            expected,
          );
          // The kind in a handle must be the kind of the stored reference.
          const renamed = `validation-ref-${EffectString.slice(-24)(handle)}`;
          expect(yield* refused(config, renamed)).toMatchObject(expected);
          // Valid bytes of another reference under this name, a cut file and no file are all refused.
          yield* fs.writeFileString(file, otherRef);
          expect(yield* refused(config, handle)).toMatchObject(expected);
          yield* fs.writeFileString(file, EffectString.slice(0, -1)(snapshotRef));
          expect(yield* refused(config, handle)).toMatchObject(expected);
          yield* fs.remove(file);
          expect(yield* refused(config, handle)).toMatchObject(expected);
          const prUrl = 'https://github.com/example/repo/pull/1';
          expect(yield* refused(config, handle, {...scope, prUrl})).toMatchObject({
            next: {tool: 'workflow_task_watch_pr', arguments: {callerCwd: '/repo', prUrl, operation: 'inspect'}},
          });
          expect(yield* expandRefs(config, {snapshotRef: other})).toEqual({snapshotRef: otherRef});

          // The next result with this reference stores it again.
          yield* shortenRefs(config, {snapshotRef});
          expect(yield* expandRefs(config, {snapshotRef: handle})).toEqual({snapshotRef});
        }),
      ),
  );

  effectIt.effect('leaves one complete file when writers store the same reference at the same time', () =>
    inHome((config, refs) =>
      Effect.gen(function* () {
        const results = yield* Effect.all(
          EffectArray.makeBy(16, () => shortenRefs(config, {snapshotRef})),
          {concurrency: 'unbounded'},
        );
        const [handle] = EffectArray.dedupe(EffectArray.map(results, result => result.snapshotRef));
        expect(yield* (yield* FileSystem.FileSystem).readDirectory(refs)).toEqual([EffectString.slice(-24)(handle)]);
        expect(yield* expandRefs(config, {snapshotRef: handle})).toEqual({snapshotRef});
      }),
    ),
  );

  effectIt.effect('returns the complete reference when the home cannot store it', () =>
    inHome((config, refs) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory((yield* Path.Path).dirname(refs), {recursive: true});
        yield* fs.writeFileString(refs, 'not a directory');
        expect(yield* shortenRefs(config, {snapshotRef})).toEqual({snapshotRef});
      }),
    ),
  );

  effectIt.effect('shortens the next command of a refusal, and only the MCP form drops its CLI line', () =>
    inHome(config =>
      Effect.gen(function* () {
        const refused = yield* Effect.fail(
          WorkflowAutomationError.make({
            code: 'stale-snapshot-ref',
            message: 'Read the current card.',
            retryable: true,
            next: {
              tool: 'workflow_task_view',
              command: 'view',
              cli: `task-view --snapshot-ref ${snapshotRef}`,
              arguments: {snapshotRef},
            },
          }),
        ).pipe(withShortRefs(config), Effect.flip);
        const handle = refused.next?.arguments.snapshotRef;
        expect(handle).toMatch(/^snapshot-ref-[a-f0-9]{24}$/u);
        expect(refused).toMatchObject({
          code: 'stale-snapshot-ref',
          retryable: true,
          next: {cli: `task-view --snapshot-ref ${String(handle)}`},
        });
        expect(withoutCliLines({next: refused.next})).toEqual({
          next: {tool: 'workflow_task_view', command: 'view', arguments: {snapshotRef: handle}},
        });
      }),
    ),
  );
});
