import {discardMemoryRelocation, recordMemoryRelocation} from '@threadnote/memory/relocation';
import {Console, DateTime, Effect, FileSystem, Option, Result} from 'effect';
import {ResourceStore} from '@threadnote/store/resource-store';
import {resourceIdIsManagedMemoryNamespace} from '@threadnote/store/resource-id';
import {withMemoryUriLocks} from '@threadnote/memory/lock';
import {
  assertMemoryDocumentSchemaWritable,
  assertMemoryRecordArchivable,
  formatMemoryDocument,
  memoryArchiveBody,
  memoryArchiveMetadata,
  parseMemoryDocument,
} from '@threadnote/memory/document';
import {consolidationRevision} from '@threadnote/memory/consolidation';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import type {ArchiveOptions} from '../types.js';
import {assertNoTeamArchive} from '../share/index.js';
import {assertResourceUri} from '../utils.js';
import {storeMemory} from './commands.js';
import {discardDeferredCodeAnchorIntent} from './deferred/code_anchor.js';
import {
  attemptSync,
  MemoryOperationError,
  NATIVE_RESOURCE_BACKEND,
  normalizeOptionalMetadata,
  removeResourceWithRetry,
  resourceStoreLocation,
} from './migrations.js';
import {refreshRecallDerivedIndexesAfterCanonicalMutation} from '@threadnote/recall/mcp/refresh';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const archivableRecord = Effect.fn('memory.archivableRecord')(function* (uri: string, content: string) {
  // Before the parser: it gives no record for a kind of a newer schema, and the schema is the true reason.
  yield* attemptSync(() => assertMemoryDocumentSchemaWritable(content));
  const record = parseMemoryDocument(uri, content);
  if (!record) return yield* MemoryOperationError.make({message: `Cannot archive invalid memory ${uri}.`});
  yield* attemptSync(() => assertMemoryRecordArchivable(record));
  return record;
});

/** Reads and checks a memory, and makes its archived form. Writes nothing. */
const prepareArchive = Effect.fn('memory.prepareArchive')(function* (
  config: RuntimeConfig,
  uri: string,
  options: ArchiveOptions,
) {
  const store = yield* ResourceStore;
  const rawOriginalMemory = yield* store.read(resourceStoreLocation(config), uri);
  const originalMemory = Effect2.pipe(rawOriginalMemory, EffectString.trim);
  if (options.expectedRevision !== undefined && consolidationRevision(rawOriginalMemory) !== options.expectedRevision)
    return yield* MemoryOperationError.make({
      message: `Memory ${uri} changed after consolidation review. Source cleanup was refused.`,
    });
  if (
    options.expectedContent !== undefined &&
    originalMemory !== Effect2.pipe(options.expectedContent, EffectString.trim)
  ) {
    return yield* MemoryOperationError.make({
      message: `Memory ${uri} changed after the hygiene plan. Re-run compact before archiving.`,
    });
  }
  const record = yield* archivableRecord(uri, originalMemory);
  const metadata = memoryArchiveMetadata(record.metadata, {
    archivedFrom: uri,
    kind: options.kind ?? record.metadata.kind ?? 'handoff',
    project: normalizeOptionalMetadata(options.project),
    sourceAgentClient: 'threadnote',
    timestamp: options.consolidationCleanup?.timestamp ?? DateTime.formatIso(yield* DateTime.now),
    topic: normalizeOptionalMetadata(options.topic),
  });
  return {archiveBody: memoryArchiveBody(record.body), metadata, originalMemory, rawOriginalMemory};
});

/** True when `runArchive` can keep the text of this note. A note in the archive has its text there already. */
export const canArchiveNote = Effect.fn('memory.canArchiveNote')(
  function* (config: RuntimeConfig, uri: string) {
    if (!(yield* attemptSync(() => resourceIdIsManagedMemoryNamespace(uri)))) return false;
    yield* assertNoTeamArchive(config, uri);
    const store = yield* ResourceStore;
    const content = EffectString.trim(yield* store.read(resourceStoreLocation(config), uri));
    return (yield* archivableRecord(uri, content)).metadata.status !== 'archived';
  },
  Effect.orElseSucceed(() => false),
);

/**
 * Makes the old address open the archived copy. Call it before the removal of the original, and discard the receipt when
 * the removal fails. The archive is stored already, so a failure gives only the line to show.
 */
export const relocateToArchive = Effect.fn('memory.relocateToArchive')(
  function* (
    config: RuntimeConfig,
    archived: {readonly archiveUri: string; readonly content: string; readonly uri: string},
  ) {
    const store = yield* ResourceStore;
    yield* recordMemoryRelocation(config, {
      fromContent: archived.content,
      fromUri: archived.uri,
      toContent: yield* store.read(resourceStoreLocation(config), archived.archiveUri),
      toUri: archived.archiveUri,
    });
    return undefined;
  },
  (effect, _config, {uri}) =>
    Effect.orElseSucceed(effect, () => `The old address will not open the archived memory: ${uri}`),
);

/** The reason when the original cannot be read again after its archive was stored. */
export const originalLostReason = (uri: string) =>
  `Memory ${uri} is gone or not readable after its archive was stored.`;

/**
 * Call it before the removal of an archived copy. When the original is gone or not readable, the copy can be the only
 * one. So the copy goes only when the original is still a readable note, which changed or was not removed.
 */
export const assertOriginalRemains = Effect.fn('memory.assertOriginalRemains')(function* (
  config: RuntimeConfig,
  archived: {readonly archiveUri: string; readonly error: unknown; readonly uri: string},
) {
  const store = yield* ResourceStore;
  const original = yield* store.read(resourceStoreLocation(config), archived.uri).pipe(Effect.option);
  if (Option.exists(original, content => parseMemoryDocument(archived.uri, content) !== undefined)) return;
  const reason = archived.error instanceof Error ? archived.error.message : String(archived.error);
  return yield* MemoryOperationError.make({
    message: `The text of the memory is safe in the archive: ${archived.archiveUri}\n${reason}`,
  });
});

export const runArchive = Effect.fn('runArchive')(function* (
  config: RuntimeConfig,
  uri: string,
  options: ArchiveOptions,
) {
  yield* attemptSync(() => assertResourceUri(uri));
  // The cleanup of a reviewed consolidation has its own consent for shared sources.
  if (options.consolidationCleanup === undefined) yield* assertNoTeamArchive(config, uri);
  const ov = NATIVE_RESOURCE_BACKEND;
  const store = yield* ResourceStore;
  if (options.dryRun === true) {
    const {archiveBody, metadata} = yield* prepareArchive(config, uri, options);
    yield* storeMemory(config, {bodyText: archiveBody, dryRun: true, metadata, title: 'MEMORY'});
    yield* Console.log(`Would remove archived native resource: ${uri}`);
    return;
  }
  const fs = yield* FileSystem.FileSystem;
  const invalidatedUris = options.invalidatedUris ?? [uri];
  yield* withMemoryUriLocks(
    fs,
    config.agentContextHome,
    [uri],
    Effect.gen(function* () {
      const {archiveBody, metadata, originalMemory, rawOriginalMemory} = yield* prepareArchive(config, uri, options);
      const archiveFingerprint = yield* store.fingerprint(formatMemoryDocument('MEMORY', metadata, archiveBody));
      const archiveUri = yield* storeMemory(config, {
        bodyText: archiveBody,
        consolidationArchiveKey: options.consolidationCleanup?.key,
        deferRecallIndexRefresh: true,
        dryRun: false,
        metadata,
        skipMemoryIdentityLock: true,
        title: 'MEMORY',
      });
      invalidatedUris.push(archiveUri);
      // Record the new address before the original can go, so no stop in between can lose it. A consolidation gives the old
      // address to the combined memory, not to the archived source.
      if (options.consolidationCleanup === undefined) {
        const warning = yield* relocateToArchive(config, {archiveUri, content: originalMemory, uri});
        if (warning !== undefined) yield* Console.error(warning);
      }
      const rollBackArchive = Effect.fnUntraced(function* (error: unknown) {
        yield* assertOriginalRemains(config, {archiveUri, error, uri});
        if (options.consolidationCleanup === undefined) yield* discardMemoryRelocation(config, uri);
        return yield* removeResourceWithRetry(ov, config, archiveUri, {expectedFingerprint: archiveFingerprint});
      });
      const currentSource = yield* store.read(resourceStoreLocation(config), uri).pipe(Effect.option);
      if (Option.isNone(currentSource) || Effect2.pipe(currentSource.value, EffectString.trim) !== originalMemory) {
        const rolledBack = yield* rollBackArchive(originalLostReason(uri));
        return yield* MemoryOperationError.make({
          message: rolledBack
            ? `Memory ${uri} changed while its archive was being stored. The archived copy was rolled back; re-run the operation.`
            : `Memory ${uri} changed while its archive was being stored. The source was preserved, but cleanup of ${archiveUri} needs review.`,
        });
      }
      const removal = yield* removeResourceWithRetry(ov, config, uri, {
        alreadyLocked: true,
        ...(options.expectedRevision === undefined
          ? {}
          : {expectedFingerprint: yield* store.fingerprint(rawOriginalMemory)}),
      }).pipe(Effect.result);
      if (Result.isFailure(removal)) {
        yield* rollBackArchive(removal.failure);
        return yield* Effect.fail(removal.failure);
      }
      const removedOriginal = removal.success;
      if (removedOriginal) {
        yield* discardDeferredCodeAnchorIntent(config, uri);
        yield* Console.log(`Archived original memory: ${uri}`);
      } else {
        yield* Console.error(`Archive stored and the original is no longer present: ${uri}`);
      }
    }),
  ).pipe(
    Effect.ensuring(
      options.deferRecallIndexRefresh
        ? Effect.void
        : refreshRecallDerivedIndexesAfterCanonicalMutation(config, invalidatedUris).pipe(Effect.asVoid),
    ),
  );
});
