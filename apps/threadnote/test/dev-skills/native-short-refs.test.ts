import {BunServices} from '@effect/platform-bun';
import {it as effectIt} from '@effect/vitest';
import {withoutCliLines, WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import {encodeNativeTaskActionRef} from '@threadnote/workflow-automations/task';
import {Effect, FileSystem, Layer, Path} from 'effect';
import {cryptoLayer} from '@threadnote/platform/crypto';
import * as EffectString from 'effect/String';
import {describe, expect} from 'vitest';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {expandRefs, shortenRefs, withShortRefs} from '../../src/workflow_automation/short_refs.js';

const snapshotRef = encodeNativeTaskActionRef({
  version: 1,
  kind: 'snapshot',
  runId: 'native-run',
  generationHash: EffectString.repeat(64)('a'),
  sourceTree: EffectString.repeat(40)('b'),
});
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

  effectIt.effect('does not expand a handle whose stored reference changed or is missing', () =>
    inHome((config, refs) =>
      Effect.gen(function* () {
        const {snapshotRef: handle} = yield* shortenRefs(config, {snapshotRef});
        const file = (yield* Path.Path).join(refs, EffectString.slice(-24)(handle));
        yield* (yield* FileSystem.FileSystem).writeFileString(file, EffectString.slice(0, -1)(snapshotRef));
        expect(yield* expandRefs(config, {snapshotRef: handle})).toEqual({snapshotRef: handle});
        // The next result with this reference repairs the stored copy.
        yield* shortenRefs(config, {snapshotRef});
        expect(yield* expandRefs(config, {snapshotRef: handle})).toEqual({snapshotRef});
        const unknown = `snapshot-ref-${EffectString.repeat(24)('0')}`;
        expect(yield* expandRefs(config, {snapshotRef: unknown})).toEqual({snapshotRef: unknown});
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
