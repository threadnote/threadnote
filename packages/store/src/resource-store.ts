import {SecureRandom} from 'effect/crypto';
import {Array as EffectArray} from 'effect';
import {Cause, Context, Effect, FileSystem, Layer, Option, Path, PlatformError, Result, Schedule, Schema} from 'effect';
import {uriSegment} from '@threadnote/store/resource-segment';
import {globToRegExp} from '@threadnote/platform/glob';
import {readExclusiveFileLockOwner} from '@threadnote/platform/file/lock';
import {resourceAccountMutationLockPath, resourceAccountMutationLockPolicy} from './resource/lock.js';
import {
  advanceCanonicalMutationGeneration,
  withCanonicalMutationLock,
  type CanonicalMutationGenerationTransition,
} from './resource/mutation_generation.js';
import {ResourceRecallInvalidation, type ResourceRecallInvalidationShape} from './resource/recall-invalidation.js';
import {SystemInfo} from '@threadnote/platform/system';
import {
  canonicalResourceUri,
  InvalidResourceId,
  parseResourceId,
  resourceIdWithoutAnchor,
  type ResourceId,
  validatePortableSegment,
} from '@threadnote/store/resource-id';
import {threadnoteStorageLayout, WORKFLOW_RECORDS_DIRECTORY} from '@threadnote/store/layout';
import {sha256Hex} from '@threadnote/platform/digest';
import {ExternalSourcePolicy, externalResourceAccess} from './external-resource.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

export interface ResourceStoreLocation {
  readonly account: string;
  readonly home: string;
  readonly user: string;
}

export interface ResourceMutationLockEvent {
  readonly account: string;
  readonly lockPath: string;
  readonly uri: string;
}

export interface ResourceStoreLayerOptions {
  readonly onMutationLockAcquired?: (event: ResourceMutationLockEvent) => Effect.Effect<void, never>;
  readonly onMutationLockCompleted?: (event: ResourceMutationLockEvent) => Effect.Effect<void, never>;
  readonly onMutationLockContention?: (event: ResourceMutationLockEvent) => Effect.Effect<void, never>;
  readonly onRecallInvalidationFailed?: (event: ResourceRecallInvalidationFailureEvent) => Effect.Effect<void, never>;
}

export interface ResourceRecallInvalidationFailureEvent {
  readonly account: string;
  readonly cause: Cause.Cause<unknown>;
  readonly home: string;
  readonly includeInactive: boolean;
  readonly invalidatedUriCount: number;
}

export interface ResourceStoreEntry {
  readonly modifiedAt?: string;
  readonly size: number;
  readonly type: 'directory' | 'file';
  readonly uri: string;
}

export type ResourceStoreBoundedRead =
  {readonly content: string; readonly truncated: false} | {readonly truncated: true};

export interface ResourceStoreReadOptions {
  /** Refuse missing storage roots without creating them. */
  readonly existingOnly?: boolean;
}

export interface ResourceStoreWriteOptions {
  readonly expectedFingerprint?: string;
  readonly mode: 'create' | 'replace' | 'upsert';
  /**
   * Store a new file as a workflow record. Its exact URI resolves like a memory URI, but no list, search or index sees
   * it. A file that exists keeps its place.
   */
  readonly workflowRecord?: boolean;
}

export type ResourceStoreMutation =
  | {
      readonly content: string;
      readonly options: ResourceStoreWriteOptions;
      readonly type: 'write';
      readonly uri: string;
    }
  | {
      readonly ignoreMissing?: boolean;
      readonly options?: {readonly expectedFingerprint?: string; readonly recursive?: boolean};
      readonly type: 'remove';
      readonly uri: string;
    };

export interface ResourceStoreGrepMatch {
  readonly line: number;
  readonly text: string;
  readonly uri: string;
}

export interface ResourceStoreMultiGrepMatch extends ResourceStoreGrepMatch {
  readonly term: string;
}

export class ResourceAccessDenied extends Schema.TaggedError<ResourceAccessDenied, {readonly brand: unique symbol}>()(
  'ResourceAccessDenied',
  {
    message: Schema.String,
    uri: Schema.String,
  },
) {}

export class ResourceAlreadyExists extends Schema.TaggedError<ResourceAlreadyExists, {readonly brand: unique symbol}>()(
  'ResourceAlreadyExists',
  {
    message: Schema.String,
    uri: Schema.String,
  },
) {}

export class ResourceConflict extends Schema.TaggedError<ResourceConflict, {readonly brand: unique symbol}>()(
  'ResourceConflict',
  {
    actualFingerprint: Schema.String,
    expectedFingerprint: Schema.String,
    message: Schema.String,
    uri: Schema.String,
  },
) {}

export class ResourceIoFailed extends Schema.TaggedError<ResourceIoFailed, {readonly brand: unique symbol}>()(
  'ResourceIoFailed',
  {
    cause: Schema.Defect(),
    message: Schema.String,
    operation: Schema.String,
    uri: Schema.String,
  },
) {}

export class ResourceNotFound extends Schema.TaggedError<ResourceNotFound, {readonly brand: unique symbol}>()(
  'ResourceNotFound',
  {
    message: Schema.String,
    uri: Schema.String,
  },
) {}

export class ResourcePathUnsafe extends Schema.TaggedError<ResourcePathUnsafe, {readonly brand: unique symbol}>()(
  'ResourcePathUnsafe',
  {
    message: Schema.String,
    path: Schema.String,
    uri: Schema.String,
  },
) {}

export type ResourceStoreError =
  | InvalidResourceId
  | ResourceAccessDenied
  | ResourceAlreadyExists
  | ResourceConflict
  | ResourceIoFailed
  | ResourceNotFound
  | ResourcePathUnsafe;

export interface ResourceStoreShape {
  readonly fingerprint: (content: string | Uint8Array) => Effect.Effect<string, ResourceStoreError>;
  readonly glob: (
    location: ResourceStoreLocation,
    uri: string,
    pattern: string,
  ) => Effect.Effect<readonly ResourceStoreEntry[], ResourceStoreError>;
  readonly grep: (
    location: ResourceStoreLocation,
    uri: string,
    term: string,
    limit?: number,
  ) => Effect.Effect<readonly ResourceStoreGrepMatch[], ResourceStoreError>;
  readonly grepMany: (
    location: ResourceStoreLocation,
    uri: string,
    terms: readonly string[],
    limitPerTerm?: number,
  ) => Effect.Effect<readonly ResourceStoreMultiGrepMatch[], ResourceStoreError>;
  readonly list: (
    location: ResourceStoreLocation,
    uri: string,
    options?: {
      readonly recursive?: boolean;
      /** List the workflow records below this URI instead of the memories. */
      readonly workflowRecords?: boolean;
    },
  ) => Effect.Effect<readonly ResourceStoreEntry[], ResourceStoreError>;
  readonly makeDirectory: (location: ResourceStoreLocation, uri: string) => Effect.Effect<void, ResourceStoreError>;
  readonly mutate: (
    location: ResourceStoreLocation,
    mutations: readonly ResourceStoreMutation[],
  ) => Effect.Effect<void, ResourceStoreError>;
  /** Preflight every mutation, then run a read-only check and the batch under one account mutation lock. */
  readonly mutateChecked: <E, R>(
    location: ResourceStoreLocation,
    mutations: readonly ResourceStoreMutation[],
    check: Effect.Effect<void, E, R>,
  ) => Effect.Effect<void, E | ResourceStoreError, R>;
  readonly read: (
    location: ResourceStoreLocation,
    uri: string,
    options?: ResourceStoreReadOptions,
  ) => Effect.Effect<string, ResourceStoreError>;
  readonly readBounded: (
    location: ResourceStoreLocation,
    uri: string,
    maximumBytes: number,
  ) => Effect.Effect<ResourceStoreBoundedRead, ResourceStoreError>;
  readonly remove: (
    location: ResourceStoreLocation,
    uri: string,
    options?: {readonly expectedFingerprint?: string; readonly recursive?: boolean},
  ) => Effect.Effect<void, ResourceStoreError>;
  readonly stat: (
    location: ResourceStoreLocation,
    uri: string,
  ) => Effect.Effect<ResourceStoreEntry, ResourceStoreError>;
  readonly write: (
    location: ResourceStoreLocation,
    uri: string,
    content: string,
    options: ResourceStoreWriteOptions,
  ) => Effect.Effect<{readonly fingerprint: string; readonly uri: string}, ResourceStoreError>;
  /** Run a read-only invariant check under the account mutation lock immediately before writing. */
  readonly writeChecked: <E, R>(
    location: ResourceStoreLocation,
    uri: string,
    content: string,
    options: ResourceStoreWriteOptions,
    check: Effect.Effect<void, E, R>,
  ) => Effect.Effect<{readonly fingerprint: string; readonly uri: string}, E | ResourceStoreError, R>;
}

export class ResourceStore extends Context.Service<ResourceStore, ResourceStoreShape>()(
  '@threadnote/store/resource-store/ResourceStore',
) {
  static layerWith(options: ResourceStoreLayerOptions = {}) {
    return Layer.effect(
      ResourceStore,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const recallInvalidation = yield* ResourceRecallInvalidation;
        const externalPolicy = yield* Effect.serviceOption(ExternalSourcePolicy);
        const lockServices = (yield* Effect.context<SecureRandom.SecureRandom | Path.Path | SystemInfo>()).pipe(
          Context.pick(SecureRandom.SecureRandom, Path.Path, SystemInfo),
        );
        const provideLockServices = <A, E, R>(
          effect: Effect.Effect<A, E, R>,
        ): Effect.Effect<A, E, Exclude<R, SecureRandom.SecureRandom | Path.Path | SystemInfo>> =>
          effect.pipe(Effect.provide(lockServices));
        const operation = createResourceStoreOperations(
          fs,
          path,
          provideLockServices,
          recallInvalidation,
          options,
          externalPolicy,
        );
        return ResourceStore.of(operation);
      }),
    );
  }

  static readonly layer = ResourceStore.layerWith();
}

function createResourceStoreOperations(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  provideLockServices: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, Exclude<R, SecureRandom.SecureRandom | Path.Path | SystemInfo>>,
  recallInvalidation: ResourceRecallInvalidationShape,
  layerOptions: ResourceStoreLayerOptions,
  externalPolicy: Option.Option<Context.Service.Shape<typeof ExternalSourcePolicy>>,
): ResourceStoreShape {
  const externalAllowed = (location: ResourceStoreLocation, uri: string, content?: string) => {
    const access = externalResourceAccess(location, uri, content).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    return Option.isSome(externalPolicy)
      ? access.pipe(Effect.provideService(ExternalSourcePolicy, externalPolicy.value))
      : access;
  };
  const assertExternalAccess = (location: ResourceStoreLocation, uri: string, content?: string) =>
    externalAllowed(location, uri, content).pipe(
      Effect.flatMap(allowed =>
        allowed
          ? Effect.void
          : Effect.fail(ResourceAccessDenied.make({message: 'External resource access is unavailable.', uri})),
      ),
    );
  const visibleEntries = (location: ResourceStoreLocation, entries: readonly ResourceStoreEntry[]) =>
    Effect.filter(entries, entry => externalAllowed(location, entry.uri));
  /** Mutations use this form and locate the file again inside the account mutation lock. */
  const resolveUnlocated = (location: ResourceStoreLocation, uri: string, options?: ResourceStoreReadOptions) =>
    resolveResourcePath(fs, path, location, uri, options).pipe(mapIoError('resolve', uri));
  const resolve = (location: ResourceStoreLocation, uri: string, options?: ResourceStoreReadOptions) =>
    resolveUnlocated(location, uri, options).pipe(
      Effect.flatMap(resolved => locateResource(fs, resolved)),
      mapIoError('resolve', uri),
    );
  const invalidateRecall = (
    location: ResourceStoreLocation,
    includeInactive: boolean,
    invalidatedUris: readonly string[],
    canonicalMutationGeneration: CanonicalMutationGenerationTransition,
  ) =>
    provideLockServices(
      recallInvalidation
        .expire(location.home, includeInactive, invalidatedUris, canonicalMutationGeneration)
        .pipe(Effect.provideService(FileSystem.FileSystem, fs)),
    );
  const invalidateRecallBestEffort = (
    location: ResourceStoreLocation,
    invalidatedUris: readonly string[],
    canonicalMutationGeneration: CanonicalMutationGenerationTransition,
  ) =>
    Effect.forEach(
      [false, true],
      includeInactive =>
        invalidateRecall(location, includeInactive, invalidatedUris, canonicalMutationGeneration).pipe(
          Effect.retry(Schedule.recurs(2)),
          Effect.catchCause(cause => {
            const event = {
              account: location.account,
              cause,
              home: location.home,
              includeInactive,
              invalidatedUriCount: invalidatedUris.length,
            } satisfies ResourceRecallInvalidationFailureEvent;
            return Effect.logWarning(
              `Recall index per-URI invalidation failed after a canonical mutation attempt (${includeInactive ? 'with-inactive' : 'active'} scope); the durable canonical generation will force recovery on the next read.`,
            ).pipe(Effect.andThen(layerOptions.onRecallInvalidationFailed?.(event) ?? Effect.void), Effect.ignoreCause);
          }),
        ),
      {concurrency: 2, discard: true},
    ).pipe(Effect.uninterruptible);
  const withLock = <A, E, R>(location: ResourceStoreLocation, id: ResourceId, effect: Effect.Effect<A, E, R>) => {
    const lockPath = resourceAccountMutationLockPath(path, location.home, location.account);
    const event = {account: location.account, lockPath, uri: id.canonicalUri};
    const lockEffect = withCanonicalMutationLock(
      fs,
      path,
      location.home,
      location.account,
      {
        ...resourceAccountMutationLockPolicy,
        ...(layerOptions.onMutationLockAcquired ? {onAcquired: () => layerOptions.onMutationLockAcquired!(event)} : {}),
        ...(layerOptions.onMutationLockCompleted
          ? {onCompleted: () => layerOptions.onMutationLockCompleted!(event)}
          : {}),
        ...(layerOptions.onMutationLockContention
          ? {onContention: () => layerOptions.onMutationLockContention!(event)}
          : {}),
      },
      Effect.result(effect),
    );
    return provideLockServices(lockEffect).pipe(
      Effect.catch(error =>
        readExclusiveFileLockOwner(fs, lockPath).pipe(
          Effect.flatMap(owner => {
            const processId = Option.getOrUndefined(owner)?.processId;
            const reason = systemFailureReason(error);
            return Effect.fail(
              ResourceIoFailed.make({
                cause: error,
                // Another process is not the cause of a full disk or a folder that cannot be written.
                message:
                  reason === undefined
                    ? resourceMutationLockFailureMessage(id.canonicalUri, processId)
                    : `Resource lock failed for ${id.canonicalUri}: ${reason}.`,
                operation: 'lock',
                uri: id.canonicalUri,
              }),
            );
          }),
        ),
      ),
      Effect.flatMap(
        Result.match({
          onFailure: error => Effect.fail(error),
          onSuccess: value => Effect.succeed(value),
        }),
      ),
    );
  };
  const verifyFingerprint = (resolved: ResolvedResourcePath, expectedFingerprint: string | undefined) =>
    Effect.gen(function* () {
      if (expectedFingerprint === undefined) return;
      const actualFingerprint = yield* provideLockServices(sha256Hex(yield* fs.readFile(resolved.path)));
      if (actualFingerprint !== expectedFingerprint) {
        return yield* ResourceConflict.make({
          actualFingerprint,
          expectedFingerprint,
          message: `Resource changed before mutation: ${resolved.id.canonicalUri}`,
          uri: resolved.id.canonicalUri,
        });
      }
    });
  const removeResourceUnlocked = (
    location: ResourceStoreLocation,
    unlocated: ResolvedResourcePath,
    options?: {readonly expectedFingerprint?: string; readonly recursive?: boolean},
  ) =>
    Effect.suspend(() => {
      let stage: ResourceRemoveStage = 'verify';
      return Effect.gen(function* () {
        const resolved = yield* locateResource(fs, unlocated);
        yield* verifyExistingPath(fs, path, resolved);
        stage = 'fingerprint';
        yield* verifyFingerprint(resolved, options?.expectedFingerprint);
        // One address can have a file in both places. Remove both, or the other copy would become readable.
        const {recordPath} = resolved;
        const hasOtherCopy = recordPath !== undefined && resolved.path !== recordPath && (yield* fs.exists(recordPath));
        if (hasOtherCopy) yield* verifyExistingPath(fs, path, {...resolved, path: recordPath});
        const remove = Effect.forEach(
          hasOtherCopy ? [recordPath, resolved.path] : [resolved.path],
          target =>
            Effect.suspend(() => fs.remove(target, {recursive: options?.recursive === true})).pipe(
              Effect.andThen(syncDirectory(fs, path.dirname(target))),
            ),
          {discard: true},
        );
        if (resolved.path === resolved.recordPath) {
          stage = 'remove';
          return yield* remove;
        }
        stage = 'generation';
        const canonicalMutationGeneration = yield* provideLockServices(
          advanceCanonicalMutationGeneration(fs, path, location.home, location.account),
        );
        stage = 'remove';
        yield* remove.pipe(
          Effect.ensuring(
            invalidateRecallBestEffort(location, [resolved.id.canonicalUri], canonicalMutationGeneration),
          ),
        );
      }).pipe(Effect.mapError(error => resourceRemoveError(stage, unlocated.id.canonicalUri, error)));
    });
  const removeResource = (
    location: ResourceStoreLocation,
    uri: string,
    options?: {readonly expectedFingerprint?: string; readonly recursive?: boolean},
  ) =>
    resolveUnlocated(location, uri).pipe(
      Effect.flatMap(resolved => withLock(location, resolved.id, removeResourceUnlocked(location, resolved, options))),
      mapIoError('remove', uri),
    );
  const preflightWrite = (resolved: ResolvedResourcePath, options: ResourceStoreWriteOptions) =>
    Effect.gen(function* () {
      const exists = yield* fs.exists(resolved.path);
      if (options.mode === 'create' && exists) {
        return yield* ResourceAlreadyExists.make({
          message: `Resource already exists: ${resolved.id.canonicalUri}`,
          uri: resolved.id.canonicalUri,
        });
      }
      if (!exists && (options.mode === 'replace' || options.expectedFingerprint !== undefined)) {
        return yield* ResourceNotFound.make({
          message: `Resource does not exist for mutation: ${resolved.id.canonicalUri}`,
          uri: resolved.id.canonicalUri,
        });
      }
      if (exists) {
        yield* verifyExistingPath(fs, path, resolved, 'File');
        yield* verifyFingerprint(resolved, options.expectedFingerprint);
      }
    }).pipe(mapIoError('write', resolved.id.canonicalUri));
  const writeResourceUnlocked = (
    location: ResourceStoreLocation,
    unlocated: ResolvedResourcePath,
    content: string,
    options: ResourceStoreWriteOptions,
  ) =>
    Effect.gen(function* () {
      const resolved = yield* locateResource(fs, unlocated, options.workflowRecord);
      yield* makeSafeDirectoryChain(fs, path, {...resolved, path: path.dirname(resolved.path)});
      yield* assertCaseCompatible(fs, path.dirname(resolved.path), path.basename(resolved.path), resolved.id);
      yield* preflightWrite(resolved, options);
      const write = writeAtomically(fs, path, resolved, content, options.mode === 'create');
      // No derived index holds a workflow record, so its mutation makes no index stale.
      if (resolved.path === resolved.recordPath) return yield* write;
      const canonicalMutationGeneration = yield* provideLockServices(
        advanceCanonicalMutationGeneration(fs, path, location.home, location.account),
      );
      yield* write.pipe(
        Effect.ensuring(invalidateRecallBestEffort(location, [resolved.id.canonicalUri], canonicalMutationGeneration)),
      );
    }).pipe(mapIoError('write', unlocated.id.canonicalUri));
  const writeResourceChecked = <E, R>(
    location: ResourceStoreLocation,
    uri: string,
    content: string,
    options: ResourceStoreWriteOptions,
    check: Effect.Effect<void, E, R>,
  ) =>
    Effect.gen(function* () {
      const resolved = yield* resolveUnlocated(location, uri);
      const fingerprint = yield* provideLockServices(sha256Hex(content)).pipe(mapIoError('write', uri));
      yield* withLock(
        location,
        resolved.id,
        check.pipe(Effect.andThen(writeResourceUnlocked(location, resolved, content, options))),
      );
      return {fingerprint, uri: resolved.id.canonicalUri};
    });
  const writeResource = (
    location: ResourceStoreLocation,
    uri: string,
    content: string,
    options: ResourceStoreWriteOptions,
  ): Effect.Effect<{readonly fingerprint: string; readonly uri: string}, ResourceStoreError> =>
    writeResourceChecked<never, never>(location, uri, content, options, Effect.void);
  const applyMutation = (location: ResourceStoreLocation, mutation: ResourceStoreMutation) => {
    if (mutation.type === 'write') {
      return writeResource(location, mutation.uri, mutation.content, mutation.options).pipe(Effect.asVoid);
    }
    const remove = removeResource(location, mutation.uri, mutation.options);
    return mutation.ignoreMissing === true
      ? remove.pipe(Effect.catchTag('ResourceNotFound', () => Effect.void))
      : remove;
  };
  const mutateResourceChecked = <E, R>(
    location: ResourceStoreLocation,
    mutations: readonly ResourceStoreMutation[],
    check: Effect.Effect<void, E, R>,
  ) =>
    Effect.gen(function* () {
      if (mutations.length === 0) return yield* check;
      const unlocated = yield* Effect.forEach(mutations, mutation =>
        resolveUnlocated(location, mutation.uri).pipe(Effect.map(resolved => ({mutation, resolved}))),
      );
      return yield* withLock(
        location,
        unlocated[0].resolved.id,
        Effect.gen(function* () {
          const prepared = yield* Effect.forEach(unlocated, ({mutation, resolved}) =>
            locateResource(fs, resolved, mutation.type === 'write' && mutation.options.workflowRecord).pipe(
              Effect.map(located => ({mutation, resolved: located})),
              mapIoError('locate', mutation.uri),
            ),
          );
          for (const {mutation, resolved} of prepared) {
            const preflight =
              mutation.type === 'write'
                ? preflightWrite(resolved, mutation.options)
                : verifyExistingPath(fs, path, resolved).pipe(
                    Effect.andThen(verifyFingerprint(resolved, mutation.options?.expectedFingerprint)),
                    mapIoError('remove', mutation.uri),
                  );
            yield* mutation.type === 'remove' && mutation.ignoreMissing === true
              ? preflight.pipe(Effect.catchTag('ResourceNotFound', () => Effect.void))
              : preflight;
          }
          yield* check;
          for (const {mutation, resolved} of prepared) {
            if (mutation.type === 'write') {
              yield* writeResourceUnlocked(location, resolved, mutation.content, mutation.options);
              yield* verifyFingerprint(resolved, yield* provideLockServices(sha256Hex(mutation.content))).pipe(
                mapIoError('write', mutation.uri),
              );
            } else {
              const remove = removeResourceUnlocked(location, resolved, mutation.options);
              yield* mutation.ignoreMissing === true
                ? remove.pipe(Effect.catchTag('ResourceNotFound', () => Effect.void))
                : remove;
            }
          }
        }),
      );
    });
  return {
    fingerprint: content =>
      provideLockServices(sha256Hex(content)).pipe(mapIoError('fingerprint', 'threadnote://local/content')),
    glob: (location, uri, pattern) =>
      Effect.gen(function* () {
        const resolved = yield* resolve(location, uri);
        const matcher = globToRegExp(Effect2.pipe(pattern, EffectString.replaceAll('\\', '/')));
        const entries = yield* visibleEntries(location, yield* listEntries(fs, path, resolved, true));
        return EffectArray.filter(entries, entry => {
          const relative = Effect2.pipe(entry.uri, __effectPipeInput => {
            const __effectPipeStage0 = Effect2.pipe(
              __effectPipeInput,
              EffectString.slice(Effect2.pipe(resolved.id.canonicalUri, EffectString.replace(/#.*$/, '')).length),
            );
            const __effectPipeStage1 = Effect2.pipe(__effectPipeStage0, EffectString.replace(/^\/+/, ''));
            return __effectPipeStage1;
          });
          return matcher.test(relative);
        });
      }).pipe(mapIoError('glob', uri)),
    grep: (location, uri, term, limit = 100) =>
      Effect.gen(function* () {
        if (!term) return [];
        const resolved = yield* resolve(location, uri);
        return EffectArray.map(
          yield* grepManyInTree(fs, path, resolved, [term], limit, (entry, content) =>
            externalAllowed(location, entry.uri, content),
          ),
          ({line, text, uri}) => ({
            line,
            text,
            uri,
          }),
        );
      }).pipe(mapIoError('grep', uri)),
    grepMany: (location, uri, terms, limitPerTerm = 100) =>
      Effect.gen(function* () {
        const normalizedTerms = [
          ...new Set(
            EffectArray.filter(
              EffectArray.map(terms, term => Effect2.pipe(term, EffectString.trim)),
              Boolean,
            ),
          ),
        ];
        if (normalizedTerms.length === 0 || limitPerTerm <= 0) return [];
        const resolved = yield* resolve(location, uri);
        return yield* grepManyInTree(fs, path, resolved, normalizedTerms, limitPerTerm, (entry, content) =>
          externalAllowed(location, entry.uri, content),
        );
      }).pipe(mapIoError('grep', uri)),
    list: (location, uri, options) =>
      resolve(location, uri).pipe(
        Effect.map(resolved =>
          options?.workflowRecords === true && resolved.recordPath !== undefined
            ? {...resolved, path: resolved.recordPath}
            : resolved,
        ),
        Effect.flatMap(resolved => listEntries(fs, path, resolved, options?.recursive === true)),
        Effect.flatMap(entries => visibleEntries(location, entries)),
        mapIoError('list', uri),
      ),
    makeDirectory: (location, uri) =>
      Effect.gen(function* () {
        const resolved = yield* resolve(location, uri);
        yield* withLock(
          location,
          resolved.id,
          Effect.gen(function* () {
            yield* makeSafeDirectoryChain(fs, path, resolved);
            yield* verifyExistingPath(fs, path, resolved, 'Directory');
          }),
        );
      }).pipe(mapIoError('mkdir', uri)),
    mutate: (location, mutations) =>
      mutations.length === 0
        ? Effect.void
        : Effect.forEach(mutations, mutation => applyMutation(location, mutation), {
            discard: true,
          }),
    mutateChecked: (location, mutations, check) => mutateResourceChecked(location, mutations, check),
    read: (location, uri, options) =>
      // A migration can move the file between the lookup and the read, so look once more before reporting it missing.
      Effect.gen(function* () {
        const resolved = yield* resolve(location, uri, options);
        yield* assertExternalAccess(location, resolved.id.canonicalUri);
        yield* verifyExistingPath(fs, path, resolved, 'File');
        const content = yield* fs.readFileString(resolved.path);
        yield* assertExternalAccess(location, resolved.id.canonicalUri, content);
        return content;
      }).pipe(mapIoError('read', uri), Effect.retry({times: 1, while: error => error._tag === 'ResourceNotFound'})),
    readBounded: (location, uri, maximumBytes) =>
      Effect.gen(function* () {
        const resolved = yield* resolve(location, uri);
        yield* assertExternalAccess(location, resolved.id.canonicalUri);
        const result = yield* readResourceBounded(fs, path, resolved, maximumBytes);
        yield* assertExternalAccess(location, resolved.id.canonicalUri, result.truncated ? undefined : result.content);
        return result;
      }).pipe(mapIoError('read', uri)),
    remove: (location, uri, options) => removeResource(location, uri, options),
    stat: (location, uri) =>
      Effect.gen(function* () {
        const resolved = yield* resolve(location, uri);
        yield* assertExternalAccess(location, resolved.id.canonicalUri);
        const info = yield* verifyExistingPath(fs, path, resolved);
        return entryForInfo(resolved.id.canonicalUri, info);
      }).pipe(mapIoError('stat', uri)),
    write: (location, uri, content, options) => writeResource(location, uri, content, options),
    writeChecked: (location, uri, content, options, check) =>
      writeResourceChecked(location, uri, content, options, check),
  };
}

export function resourceMutationLockFailureMessage(uri: string, processId?: number): string {
  const ownerMessage = processId === undefined ? '' : ` Local process ${processId} currently owns the lock.`;
  return `Resource lock failed for ${uri}.${ownerMessage} Retry after the active operation completes; use threadnote processes and threadnote doctor --dry-run for recovery guidance.`;
}

interface ResolvedResourcePath {
  readonly boundaryRoot: string;
  readonly id: ResourceId;
  readonly path: string;
  /** Present for a personal memory URI: the place of the same URI when the file is a workflow record. */
  readonly recordPath?: string;
}

/** Choose between the two places of one URI. Mutations call this inside the account mutation lock. */
function locateResource(fs: FileSystem.FileSystem, resolved: ResolvedResourcePath, createAsRecord = false) {
  return Effect.gen(function* () {
    const {recordPath} = resolved;
    if (recordPath === undefined || (yield* fs.exists(resolved.path))) return resolved;
    if (createAsRecord) return {...resolved, path: recordPath};
    const record = yield* fs.stat(recordPath).pipe(Effect.option);
    return Option.isSome(record) && record.value.type === 'File' ? {...resolved, path: recordPath} : resolved;
  });
}

function resolveResourcePath(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  location: ResourceStoreLocation,
  uri: string,
  options?: ResourceStoreReadOptions,
) {
  return Effect.gen(function* () {
    const id = resourceIdWithoutAnchor(parseResourceId(uri));
    const userSegment = uriSegment(location.user);
    const layout = threadnoteStorageLayout(path, location.home, location.account, userSegment);
    let relativeSegments: readonly string[];
    if (id.namespace === 'resources') {
      relativeSegments = ['resources', ...id.segments];
    } else if (id.namespace === 'user') {
      if (id.segments[0] !== userSegment) {
        return yield* ResourceAccessDenied.make({
          message: `Resource user scope does not match the configured Threadnote user.`,
          uri: id.canonicalUri,
        });
      }
      relativeSegments = ['user', ...id.segments];
    } else {
      return yield* ResourceAccessDenied.make({
        message: `Unsupported Threadnote resource namespace: ${id.namespace}`,
        uri: id.canonicalUri,
      });
    }
    validatePortableSegment(location.account, location.account);
    const resolved = path.resolve(layout.accountRoot, ...relativeSegments);
    const relative = path.relative(layout.accountRoot, resolved);
    if (escapesBoundary(relative, path)) {
      return yield* ResourcePathUnsafe.make({
        message: `Resolved resource path escapes the Threadnote account root.`,
        path: resolved,
        uri: id.canonicalUri,
      });
    }
    const realBoundaryRoot = yield* resolveOwnedAccountBoundary(fs, path, location, id.canonicalUri, options);
    // A shared memory belongs to its team repository, so it has one place only.
    const recordSegments =
      id.namespace === 'user' && id.segments[1] === 'memories' && id.segments.length > 2 && id.segments[2] !== 'shared'
        ? id.segments.slice(2)
        : undefined;
    return {
      boundaryRoot: realBoundaryRoot,
      id,
      path: path.resolve(realBoundaryRoot, relative),
      ...(recordSegments === undefined
        ? {}
        : {
            recordPath: path.join(realBoundaryRoot, 'user', userSegment, WORKFLOW_RECORDS_DIRECTORY, ...recordSegments),
          }),
    };
  });
}

function resolveOwnedAccountBoundary(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  location: ResourceStoreLocation,
  uri: string,
  options?: ResourceStoreReadOptions,
) {
  return Effect.gen(function* () {
    const logicalHome = path.resolve(location.home);
    if (options?.existingOnly) {
      if (!(yield* fs.exists(logicalHome))) {
        return yield* ResourceNotFound.make({message: `Resource does not exist: ${uri}`, uri});
      }
    } else yield* fs.makeDirectory(logicalHome, {recursive: true, mode: 0o700});
    const realHome = yield* fs.realPath(logicalHome);
    let logicalCurrent = logicalHome;
    let realCurrent = realHome;
    for (const segment of ['data', location.account]) {
      logicalCurrent = path.join(logicalCurrent, segment);
      if (Option.isSome(yield* fs.readLink(logicalCurrent).pipe(Effect.option))) {
        return yield* ResourcePathUnsafe.make({
          message: 'Symbolic links are not allowed inside Threadnote-owned storage roots.',
          path: logicalCurrent,
          uri,
        });
      }
      if (!(yield* fs.exists(logicalCurrent))) {
        if (options?.existingOnly) {
          return yield* ResourceNotFound.make({message: `Resource does not exist: ${uri}`, uri});
        }
        // First-use callers may race here. Only an existing entry is recoverable; validation below decides its safety.
        yield* fs.makeDirectory(logicalCurrent, {mode: 0o700}).pipe(
          Effect.catchIf(
            error => error instanceof PlatformError.PlatformError && error.reason._tag === 'AlreadyExists',
            () => Effect.void,
          ),
        );
      }
      const info = yield* fs.stat(logicalCurrent);
      if (info.type !== 'Directory') {
        return yield* ResourcePathUnsafe.make({
          message: 'Threadnote-owned storage root component is not a directory.',
          path: logicalCurrent,
          uri,
        });
      }
      realCurrent = path.join(realCurrent, segment);
      const actual = yield* fs.realPath(logicalCurrent);
      if (actual !== realCurrent) {
        return yield* ResourcePathUnsafe.make({
          message: 'Threadnote-owned storage root was redirected through a path alias.',
          path: logicalCurrent,
          uri,
        });
      }
    }
    return realCurrent;
  });
}

function makeSafeDirectoryChain(fs: FileSystem.FileSystem, path: Path.Path, resolved: ResolvedResourcePath) {
  return Effect.gen(function* () {
    const logicalBoundary = path.resolve(resolved.boundaryRoot);
    const relative = path.relative(logicalBoundary, path.resolve(resolved.path));
    if (escapesBoundary(relative, path)) {
      return yield* unsafe(resolved, 'Directory path escapes its boundary.');
    }
    let current = logicalBoundary;
    for (const segment of EffectArray.filter(Effect2.pipe(relative, EffectString.split(path.sep)), Boolean)) {
      yield* assertCaseCompatible(fs, current, segment, resolved.id);
      current = path.join(current, segment);
      if (!(yield* fs.exists(current))) {
        yield* fs.makeDirectory(current, {mode: 0o700});
      }
      yield* verifyPathAtExpectedLocation(fs, path, resolved, current, 'Directory');
    }
  });
}

function verifyExistingPath(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  resolved: ResolvedResourcePath,
  expectedType?: 'Directory' | 'File',
) {
  return Effect.gen(function* () {
    if (!(yield* fs.exists(resolved.path))) {
      return yield* ResourceNotFound.make({
        message: `Resource does not exist: ${resolved.id.canonicalUri}`,
        uri: resolved.id.canonicalUri,
      });
    }
    return yield* verifyPathAtExpectedLocation(fs, path, resolved, resolved.path, expectedType);
  });
}

function verifyPathAtExpectedLocation(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  resolved: ResolvedResourcePath,
  logicalPath: string,
  expectedType?: 'Directory' | 'File',
) {
  return Effect.gen(function* () {
    const relative = path.relative(path.resolve(resolved.boundaryRoot), path.resolve(logicalPath));
    if (escapesBoundary(relative, path)) return yield* unsafe(resolved, 'Path escapes its storage boundary.');
    const actual = yield* fs.realPath(logicalPath);
    const expected = path.resolve(resolved.boundaryRoot, relative);
    if (actual !== expected) return yield* unsafe(resolved, 'Symbolic links or path aliases are not allowed.');
    const info = yield* fs.stat(logicalPath);
    if (info.type === 'SymbolicLink') return yield* unsafe(resolved, 'Symbolic links are not allowed.');
    if (expectedType && info.type !== expectedType) {
      return yield* unsafe(
        resolved,
        `Expected a ${Effect2.pipe(expectedType, EffectString.toLowerCase)}, found ${info.type}.`,
      );
    }
    return info;
  });
}

function readResourceBounded(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  resolved: ResolvedResourcePath,
  maximumBytes: number,
) {
  return Effect.gen(function* () {
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0 || maximumBytes >= Number.MAX_SAFE_INTEGER) {
      return yield* ResourceIoFailed.make({
        cause: new Error('invalid bounded resource read size'),
        message: 'Resource read bound is invalid.',
        operation: 'read',
        uri: resolved.id.canonicalUri,
      });
    }
    const pathInfoBefore = yield* verifyExistingPath(fs, path, resolved, 'File');
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fs.open(resolved.path, {flag: 'r'});
        const openedInfoBefore = yield* file.stat;
        const pathInfoOpened = yield* verifyExistingPath(fs, path, resolved, 'File');
        if (!sameOpenedResourceFile(pathInfoBefore, pathInfoOpened, openedInfoBefore)) {
          return yield* unsafe(resolved, 'Resource changed while opening it for a bounded read.');
        }
        if (openedInfoBefore.size > BigInt(maximumBytes)) {
          return {truncated: true} as const;
        }
        const bytes = new Uint8Array(maximumBytes + 1);
        let offset = 0;
        while (offset < bytes.length) {
          const count = Number(yield* file.read(bytes.subarray(offset)));
          if (count <= 0) break;
          offset += count;
        }
        if (offset < Number(openedInfoBefore.size)) {
          return yield* unsafe(resolved, 'Resource ended before its bounded read completed.');
        }
        const openedInfoAfter = yield* file.stat;
        const pathInfoAfter = yield* verifyExistingPath(fs, path, resolved, 'File');
        if (
          !sameOpenedResourceFile(pathInfoBefore, pathInfoAfter, openedInfoAfter) ||
          !sameOpenedResourceState(openedInfoBefore, openedInfoAfter)
        ) {
          return yield* unsafe(resolved, 'Resource changed during a bounded read.');
        }
        if (offset > maximumBytes) return {truncated: true} as const;
        const content = yield* Effect.try({
          try: () => new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes.subarray(0, offset)),
          catch: cause =>
            ResourceIoFailed.make({
              cause,
              message: 'Resource content is not valid UTF-8.',
              operation: 'read',
              uri: resolved.id.canonicalUri,
            }),
        });
        return {content, truncated: false} as const;
      }),
    );
  });
}

function sameOpenedResourceFile(
  before: FileSystem.File.Info,
  current: FileSystem.File.Info,
  opened: FileSystem.File.Info,
): boolean {
  const beforeInode = Option.getOrUndefined(before.ino);
  const currentInode = Option.getOrUndefined(current.ino);
  const openedInode = Option.getOrUndefined(opened.ino);
  // Threadnote's Bun FileSystem is backed by Node Stats, whose `ino` field is
  // mandatory on every supported platform (including Windows), and Effect
  // therefore wraps it in Some. Fail closed for custom FileSystem providers
  // that omit inode identity instead of weakening the open/stat interlock.
  return (
    before.type === 'File' &&
    current.type === 'File' &&
    opened.type === 'File' &&
    before.dev === current.dev &&
    current.dev === opened.dev &&
    beforeInode !== undefined &&
    currentInode !== undefined &&
    openedInode !== undefined &&
    beforeInode === currentInode &&
    currentInode === openedInode
  );
}

function sameOpenedResourceState(before: FileSystem.File.Info, after: FileSystem.File.Info): boolean {
  const beforeMtime = Option.getOrUndefined(before.mtime)?.getTime();
  const afterMtime = Option.getOrUndefined(after.mtime)?.getTime();
  return (
    before.size === after.size && beforeMtime !== undefined && afterMtime !== undefined && beforeMtime === afterMtime
  );
}

function assertCaseCompatible(fs: FileSystem.FileSystem, parent: string, desired: string, id: ResourceId) {
  return Effect.gen(function* () {
    if (!(yield* fs.exists(parent))) return;
    const desiredNfc = Effect2.pipe(desired, EffectString.normalize('NFC'));
    const collision = Option.getOrUndefined(
      EffectArray.findFirst(yield* fs.readDirectory(parent), entry => {
        const entryNfc = Effect2.pipe(entry, EffectString.normalize('NFC'));
        return (
          Effect2.pipe(entryNfc, EffectString.toLocaleLowerCase()) ===
            Effect2.pipe(desiredNfc, EffectString.toLocaleLowerCase()) && entryNfc !== desiredNfc
        );
      }),
    );
    if (collision) {
      return yield* ResourcePathUnsafe.make({
        message: `Portable path collision between "${desired}" and existing "${collision}".`,
        path: pathForMessage(parent, desired),
        uri: id.canonicalUri,
      });
    }
  });
}

/** A child may disappear during enumeration; containing directories remain authoritative. */
function listEntries(fs: FileSystem.FileSystem, path: Path.Path, resolved: ResolvedResourcePath, recursive: boolean) {
  const notFound = (error: unknown): boolean =>
    error instanceof PlatformError.PlatformError && error.reason._tag === 'NotFound';
  const validateDirectory = (directory: string) =>
    verifyPathAtExpectedLocation(fs, path, {...resolved, path: directory}, directory, 'Directory');
  const admitAbsentChild = (directory: string, childPath: string) =>
    Effect.gen(function* () {
      yield* validateDirectory(resolved.path);
      yield* validateDirectory(directory);
      const link = yield* fs.readLink(childPath).pipe(Effect.result);
      if (link._tag === 'Success')
        return yield* unsafe(resolved, 'Symbolic links are not allowed in resource inventory.');
      if (!notFound(link.failure)) return yield* link.failure;
      yield* validateDirectory(directory);
      yield* validateDirectory(resolved.path);
      return [] as ResourceStoreEntry[];
    }).pipe(mapIoError('list', resolved.id.canonicalUri));
  return Effect.gen(function* () {
    const rootInfo = yield* verifyExistingPath(fs, path, resolved);
    if (rootInfo.type === 'File') return [entryForInfo(resolved.id.canonicalUri, rootInfo)];
    if (rootInfo.type !== 'Directory') return yield* unsafe(resolved, `Unsupported resource type ${rootInfo.type}.`);
    const visit = (directory: string, segments: readonly string[]): Effect.Effect<ResourceStoreEntry[], unknown> =>
      Effect.gen(function* () {
        const entries: ResourceStoreEntry[] = [];
        for (const name of [...(yield* fs.readDirectory(directory))].sort()) {
          const childPath = path.join(directory, name);
          // Buffer the complete branch: a vanished directory must not expose a partial subtree.
          const branch = yield* Effect.gen(function* () {
            const childResolved = {...resolved, path: childPath};
            const info = yield* verifyPathAtExpectedLocation(fs, path, childResolved, childPath);
            if (info.type !== 'Directory' && info.type !== 'File') return [];
            const childSegments = [...segments, Effect2.pipe(name, EffectString.normalize('NFC'))];
            const uri = canonicalResourceUri(resolved.id.namespace, [...resolved.id.segments, ...childSegments]);
            const children = recursive && info.type === 'Directory' ? yield* visit(childPath, childSegments) : [];
            return [entryForInfo(uri, info), ...children];
          }).pipe(Effect.catchIf(notFound, () => admitAbsentChild(directory, childPath)));
          for (const entry of branch) entries.push(entry);
        }
        return entries;
      });
    return yield* visit(resolved.path, []);
  });
}

function grepManyInTree(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  resolved: ResolvedResourcePath,
  terms: readonly string[],
  limitPerTerm: number,
  allowed: (entry: ResourceStoreEntry, content?: string) => Effect.Effect<boolean>,
) {
  return Effect.gen(function* () {
    const normalized = EffectArray.map(terms, term => ({
      lower: Effect2.pipe(term, EffectString.toLocaleLowerCase()),
      term,
    }));
    const counts = new Map(EffectArray.map(normalized, ({term}) => [term, 0]));
    const matches: ResourceStoreMultiGrepMatch[] = [];
    const entries = yield* listEntries(fs, path, resolved, true);
    for (const entry of entries) {
      if (entry.type !== 'file' || !(yield* allowed(entry))) continue;
      const entryId = resourceIdWithoutAnchor(parseResourceId(entry.uri));
      const relativeSegments = entryId.segments.slice(resolved.id.segments.length);
      const fileResolved = {...resolved, id: entryId, path: path.join(resolved.path, ...relativeSegments)};
      yield* verifyExistingPath(fs, path, fileResolved, 'File');
      const content = yield* fs.readFileString(fileResolved.path);
      if (!(yield* allowed(entry, content))) continue;
      for (const [index, line] of Effect2.pipe(content, EffectString.split(/\r?\n/)).entries()) {
        const lowerLine = Effect2.pipe(line, EffectString.toLocaleLowerCase());
        for (const {lower, term} of normalized) {
          if ((counts.get(term) ?? 0) >= limitPerTerm || !Effect2.pipe(lowerLine, EffectString.includes(lower)))
            continue;
          matches.push({line: index + 1, term, text: line, uri: entry.uri});
          counts.set(term, (counts.get(term) ?? 0) + 1);
        }
      }
      if (EffectArray.every(normalized, ({term}) => (counts.get(term) ?? 0) >= limitPerTerm)) break;
    }
    return matches;
  });
}

function entryForInfo(uri: string, info: FileSystem.File.Info): ResourceStoreEntry {
  return {
    ...(Option.isSome(info.mtime) ? {modifiedAt: info.mtime.value.toISOString()} : {}),
    size: Number(info.size),
    type: info.type === 'Directory' ? 'directory' : 'file',
    uri,
  };
}

function writeAtomically(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  resolved: ResolvedResourcePath,
  content: string,
  createOnly: boolean,
) {
  return Effect.gen(function* () {
    const crypto = yield* SecureRandom.SecureRandom;
    const parent = path.dirname(resolved.path);
    const temporary = path.join(parent, `.${path.basename(resolved.path)}.${yield* crypto.uuidV4()}.tmp`);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fs.open(temporary, {flag: 'wx', mode: 0o600});
        yield* file.writeAll(new TextEncoder().encode(content));
        yield* file.sync;
      }),
    );
    yield* verifyPathAtExpectedLocation(fs, path, {...resolved, path: temporary}, temporary, 'File');
    if (createOnly) {
      const linked = yield* fs.link(temporary, resolved.path).pipe(Effect.result);
      if (linked._tag === 'Failure') {
        if (yield* fs.exists(resolved.path)) {
          return yield* ResourceAlreadyExists.make({
            message: `Resource already exists: ${resolved.id.canonicalUri}`,
            uri: resolved.id.canonicalUri,
          });
        }
        return yield* linked.failure;
      }
      yield* fs.remove(temporary, {force: true});
    } else {
      yield* fs.rename(temporary, resolved.path);
    }
    yield* syncDirectory(fs, parent);
  }).pipe(Effect.ensuring(removeTemporarySiblings(fs, path, resolved)));
}

function removeTemporarySiblings(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  resolved: ResolvedResourcePath,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const parent = path.dirname(resolved.path);
    if (!(yield* fs.exists(parent))) return;
    const prefix = `.${path.basename(resolved.path)}.`;
    for (const entry of yield* fs.readDirectory(parent)) {
      if (Effect2.pipe(entry, EffectString.startsWith(prefix)) && Effect2.pipe(entry, EffectString.endsWith('.tmp'))) {
        yield* fs.remove(path.join(parent, entry), {force: true});
      }
    }
  }).pipe(Effect.ignore);
}

function syncDirectory(fs: FileSystem.FileSystem, directory: string): Effect.Effect<void, never> {
  return Effect.scoped(
    fs.open(directory, {flag: 'r'}).pipe(
      Effect.flatMap(file => file.sync),
      Effect.ignore,
    ),
  );
}

function escapesBoundary(relative: string, path: Path.Path): boolean {
  return (
    relative === '..' || Effect2.pipe(relative, EffectString.startsWith(`..${path.sep}`)) || path.isAbsolute(relative)
  );
}

function unsafe(resolved: ResolvedResourcePath, message: string): ResourcePathUnsafe {
  return ResourcePathUnsafe.make({message, path: resolved.path, uri: resolved.id.canonicalUri});
}

function pathForMessage(parent: string, child: string): string {
  return `${parent}/${child}`;
}

function isResourceStoreError(error: unknown): error is ResourceStoreError {
  return (
    Schema.is(InvalidResourceId)(error) ||
    Schema.is(ResourceAccessDenied)(error) ||
    Schema.is(ResourceAlreadyExists)(error) ||
    Schema.is(ResourceConflict)(error) ||
    Schema.is(ResourceIoFailed)(error) ||
    Schema.is(ResourceNotFound)(error) ||
    Schema.is(ResourcePathUnsafe)(error)
  );
}

type ResourceRemoveStage = 'verify' | 'fingerprint' | 'generation' | 'remove';
const REMOVE_PLATFORM_REASONS = [
  'AlreadyExists',
  'BadArgument',
  'BadResource',
  'Busy',
  'InvalidData',
  'NotFound',
  'PermissionDenied',
  'TimedOut',
  'UnexpectedEof',
  'Unknown',
  'WouldBlock',
  'WriteZero',
] as const;
const REMOVE_PLATFORM_CODES = [
  'EACCES',
  'EPERM',
  'EBUSY',
  'ENOTEMPTY',
  'ENOENT',
  'EEXIST',
  'EINVAL',
  'EIO',
  'EROFS',
  'ENOSPC',
] as const;

/** Only typed platform classification enters the message; the original cause stays intact. */
function resourceRemoveError(stage: ResourceRemoveStage, uri: string, error: unknown): ResourceStoreError {
  if (isResourceStoreError(error)) return error;
  const platform = PlatformError.isPlatformError(error) ? error.reason : undefined;
  const reason = Option.getOrElse(
    EffectArray.findFirst(REMOVE_PLATFORM_REASONS, value => value === platform?._tag),
    () => 'Unknown' as const,
  );
  let suppliedCode: unknown;
  try {
    const cause = platform instanceof PlatformError.SystemError ? platform.cause : undefined;
    suppliedCode = typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined;
  } catch {
    // Optional classification must never replace the original failure.
  }
  const code = Option.getOrElse(
    EffectArray.findFirst(REMOVE_PLATFORM_CODES, value => value === suppliedCode),
    () => 'Unknown' as const,
  );
  return ResourceIoFailed.make({
    cause: error,
    message: `Resource remove failed for ${uri}. Remove diagnostic: ${JSON.stringify({stage, reason, code})}`,
    operation: 'remove',
    uri,
  });
}

const SYSTEM_FAILURE_REASONS: ReadonlyMap<unknown, string> = new Map([
  ['ENOSPC', 'no space left on the disk'],
  ['EDQUOT', 'the disk quota is used up'],
  ['EROFS', 'the file system is read-only'],
  ['EACCES', 'permission denied'],
  ['EPERM', 'permission denied'],
]);

/** The causes that the user can correct, in plain words. Any other cause stays only in the error cause. */
function systemFailureReason(error: unknown): string | undefined {
  // Platform, lock and atomic write errors each hold the system error as a nested cause.
  let current = error;
  for (let depth = 0; depth < 8 && typeof current === 'object' && current !== null; depth++) {
    const reason = 'code' in current ? SYSTEM_FAILURE_REASONS.get(current.code) : undefined;
    if (reason !== undefined) return reason;
    current = 'cause' in current ? current.cause : undefined;
  }
  return undefined;
}

function mapIoError(operation: string, uri: string) {
  return <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, ResourceStoreError, R> =>
    effect.pipe(
      Effect.mapError(error => {
        if (isResourceStoreError(error)) return error;
        const reason = systemFailureReason(error);
        return ResourceIoFailed.make({
          cause: error,
          message: `Resource ${operation} failed for ${uri}${reason === undefined ? '' : `: ${reason}`}.`,
          operation,
          uri,
        });
      }),
    );
}
