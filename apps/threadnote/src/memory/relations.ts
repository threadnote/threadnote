import {Array as EffectArray, Schedule, Schema} from 'effect';
import * as EffectRecord from 'effect/Record';
import {Effect} from 'effect';
import {ResourceNotFound, ResourceStore} from '@threadnote/store/resource-store';
import {makeResourceIdScopeChecker, parseResourceId} from '@threadnote/store/resource-id';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {
  isMemoryRelationType,
  MAX_MEMORY_RELATIONS,
  parseMemoryDocument,
  type MemoryRelation,
} from '@threadnote/memory/document';
import {
  isMemoryId,
  memoryIdentityAlias,
  memoryIdentityLockKey,
  memoryIdFromIdentityAlias,
} from '@threadnote/memory/identity-alias';
import {readMemoryWithRelocations} from '@threadnote/memory/relocation';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {
  RecallIdentityAdmissionBusy,
  RecallIndexSourceChanged,
  RecallReadyReadUnavailable,
} from '@threadnote/recall/index';
import {
  prepareMemoryIdentityAliases,
  resolveMemoryIdentityAliases,
  verifyResolvedMemoryIdentity,
  MemoryIdentityResolutionError,
} from '@threadnote/recall/memory/identity';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

export class MemoryRelationWriteError extends Schema.TaggedError<
  MemoryRelationWriteError,
  {readonly brand: unique symbol}
>()('MemoryRelationWriteError', {message: Schema.String}) {}

/** A save of any other memory makes the index stale for a moment. It says nothing about the memories that were read. */
export const isRecallIndexBusy = (cause: unknown) =>
  Schema.is(RecallIndexSourceChanged)(cause) ||
  Schema.is(RecallReadyReadUnavailable)(cause) ||
  Schema.is(RecallIdentityAdmissionBusy)(cause);

/**
 * Repeat a relation check, or a save that makes one, while other saves keep the index busy. Every check of a save runs
 * before its write, so an attempt that ends with a busy index stored nothing.
 */
export const repeatWhileRecallIndexBusy = <A, E, R>(attempt: Effect.Effect<A, E, R>) =>
  attempt.pipe(
    Effect.retry({
      schedule: Schedule.spaced('100 millis').pipe(Schedule.jittered, Schedule.upTo({duration: '5 seconds'})),
      while: isRecallIndexBusy,
    }),
    Effect.catchIf(isRecallIndexBusy, () =>
      Effect.fail(
        relationError(
          'Nothing was saved. Other notes are being saved, so the relations could not be checked. Send the same save again.',
        ),
      ),
    ),
  );

export interface AuthoredMemoryRelationTarget {
  readonly allowedUriScopes: readonly string[];
  readonly content: string;
  readonly memoryId?: string;
  readonly uri: string;
}

export interface OwnedActiveRelationArtifact {
  readonly memoryId: string;
  readonly revision: string;
  readonly state: 'active' | 'archived';
}

export interface ResolvedAuthoredMemoryRelations {
  readonly relations?: readonly MemoryRelation[];
  /** Canonical target snapshots rechecked atomically by the writer. */
  readonly targets: readonly AuthoredMemoryRelationTarget[];
}

type RelationTargetSnapshot = {
  readonly allowedUriScopes?: readonly string[];
  readonly content: string;
  readonly memoryId?: string;
  readonly uri: string;
};

export type AuthorizedOwnedMemoryIdProofs = ReadonlyMap<string, string | false>;

export const buildAuthorizedOwnedMemoryIdProofs = Effect.fn('memory.buildOwnedMemoryIdProofs')(function* (
  config: Pick<RuntimeConfig, 'account' | 'agentContextHome' | 'manifestPath' | 'user'>,
  allowedUriScopes: readonly string[],
  ownedActiveArtifacts: Readonly<Record<string, OwnedActiveRelationArtifact>>,
) {
  const resourceIds = makeResourceIdScopeChecker();
  const proofs = new Map<string, string | false>();
  for (const [uri, artifact] of EffectRecord.toEntries(ownedActiveArtifacts)) {
    if (artifact.state !== 'active') continue;
    if (!EffectArray.some(allowedUriScopes, scope => resourceIds.isWithin(uri, scope))) continue;
    const live = yield* readMemoryWithRelocations(config, uri, {allowedUriScopes}).pipe(
      Effect.catchTag('MemoryPointerNotFound', () => Effect.void),
    );
    if (!live) continue;
    if (!EffectArray.some(allowedUriScopes, scope => resourceIds.isWithin(live.canonicalUri, scope))) continue;
    const record = parseMemoryDocument(live.canonicalUri, live.content);
    if (!record || record.metadata.status !== 'active') continue;
    const liveMemoryId = record.metadata.memoryId;
    if (liveMemoryId === undefined) continue;
    const existing = proofs.get(liveMemoryId);
    if (existing === false) continue;
    if (existing !== undefined) {
      if (existing !== live.canonicalUri) proofs.set(liveMemoryId, false);
    } else {
      proofs.set(liveMemoryId, live.canonicalUri);
    }
  }
  return proofs satisfies AuthorizedOwnedMemoryIdProofs;
});

export function memoryIdentityWriteLockKeys(
  sourceMemoryId: string | undefined,
  targets: readonly {readonly memoryId?: string}[],
): readonly string[] {
  return EffectArray.filter(
    [
      memoryIdentityLockKey(sourceMemoryId),
      ...EffectArray.map(targets, target => memoryIdentityLockKey(target.memoryId)),
    ],
    (key): key is string => key !== undefined,
  );
}

type RelationInput = Readonly<{readonly type: string; readonly uri: string}>;

/** Parse the repeatable CLI `--relation <type>=<threadnote://uri>` form. */
export function parseMemoryRelationOption(value: string): MemoryRelation {
  const separator = Effect2.pipe(
    value,
    EffectString.indexOf('='),
    Effect2.Option.getOrElse(() => -1),
  );
  if (separator <= 0) {
    throw relationError('Relation must use <type>=<threadnote://uri>.');
  }
  return normalizeMemoryRelationInputs([
    {
      type: Effect2.pipe(value, EffectString.slice(0, separator), EffectString.trim),
      uri: Effect2.pipe(value, EffectString.slice(separator + 1), EffectString.trim),
    },
  ])[0];
}

export function formatMemoryRelationOption(relation: MemoryRelation): string {
  return `${relation.type}=${relation.uri}`;
}

/**
 * Strict, pure authoring normalization. Imported documents remain tolerant;
 * only new explicit writes use this closed contract.
 */
export function normalizeMemoryRelationInputs(inputs: readonly RelationInput[]): readonly MemoryRelation[] {
  if (inputs.length > MAX_MEMORY_RELATIONS) {
    throw relationError(`A memory can declare at most ${MAX_MEMORY_RELATIONS} relations.`);
  }
  const normalized: MemoryRelation[] = [];
  const seen = new Set<string>();
  for (const input of inputs) {
    if (!isMemoryRelationType(input.type)) {
      throw relationError(`Unsupported memory relation type "${input.type}".`);
    }
    let uri: string;
    let resource: ReturnType<typeof parseResourceId>;
    try {
      resource = parseResourceId(Effect2.pipe(input.uri, EffectString.trim));
      uri = resource.canonicalUri;
    } catch {
      throw relationError('Relation targets must be canonical threadnote:// memory URIs or stable memory aliases.');
    }
    if (
      resource.anchor !== undefined ||
      (memoryIdFromIdentityAlias(uri) === undefined &&
        (resource.namespace !== 'user' || resource.segments[1] !== 'memories'))
    ) {
      throw relationError('Relation targets must identify Threadnote memories, not general resources.');
    }
    const key = `${input.type}\n${uri}`;
    if (seen.has(key)) {
      throw relationError('Duplicate memory relations are not allowed.');
    }
    seen.add(key);
    normalized.push({type: input.type, uri});
  }
  // Relation declarations are a set contract; canonical ordering keeps the
  // stored header and projection independent of CLI/MCP input ordering.
  return normalized.sort(compareRelation);
}

/**
 * Resolve every target inside an explicit authorized scope, verify live bytes,
 * reject identity conflicts/self-links, and persist stable identity aliases when
 * the target has a memory_id. Active authorized memories without an identity keep
 * their canonical projection URI.
 */
export const resolveAuthoredMemoryRelations = Effect.fn('memory.resolveAuthoredRelations')(function* (
  config: Pick<RuntimeConfig, 'account' | 'agentContextHome' | 'manifestPath' | 'user'>,
  inputs: readonly RelationInput[],
  options: {
    readonly allowedUriScopes: readonly string[];
    /** Direct verification also needs ownedMemoryIdProofs; artifacts alone take the recall identity check. */
    readonly ownedActiveArtifacts?: Readonly<Record<string, OwnedActiveRelationArtifact>>;
    readonly ownedMemoryIdProofs?: AuthorizedOwnedMemoryIdProofs;
    readonly sourceMemoryId?: string;
    readonly sourceUri?: string;
  },
) {
  const resourceIds = makeResourceIdScopeChecker();
  const relations = yield* Effect.try({
    catch: cause =>
      Schema.is(MemoryRelationWriteError)(cause)
        ? cause
        : relationError(cause instanceof Error ? cause.message : 'Memory relation input is invalid.'),
    try: () => normalizeMemoryRelationInputs(inputs),
  });
  const sourceUri = yield* Effect.try({
    catch: cause =>
      Schema.is(MemoryRelationWriteError)(cause)
        ? cause
        : relationError(cause instanceof Error ? cause.message : 'Relation source URI is invalid.'),
    try: () => (options.sourceUri === undefined ? undefined : resourceIds.parse(options.sourceUri).canonicalUri),
  });
  if (relations.length === 0) return {relations: undefined, targets: []} satisfies ResolvedAuthoredMemoryRelations;
  const allowedUriScopes = EffectArray.map(options.allowedUriScopes, scope => resourceIds.parse(scope).canonicalUri);
  if (allowedUriScopes.length === 0) {
    return yield* relationError('Relation resolution requires an explicit authorized memory scope.');
  }
  for (const relation of relations) {
    if (
      memoryIdFromIdentityAlias(relation.uri) === undefined &&
      !EffectArray.some(allowedUriScopes, scope => resourceIds.isWithin(relation.uri, scope))
    ) {
      return yield* relationError('Relation targets must stay inside the authorized memory scope.');
    }
  }

  const initiallyResolved = yield* prepareMemoryIdentityAliases(
    config,
    EffectArray.map(relations, relation => relation.uri),
    allowedUriScopes,
  );
  const liveTargets = yield* Effect.forEach(initiallyResolved, (resolved, index) =>
    Effect.gen(function* () {
      const live = yield* readMemoryWithRelocations(config, resolved.canonicalUri, {allowedUriScopes});
      if (!EffectArray.some(allowedUriScopes, scope => resourceIds.isWithin(live.canonicalUri, scope))) {
        return yield* relationError('Relation target does not resolve inside the authorized active memory scope.');
      }
      yield* verifyResolvedMemoryIdentity(resolved, live.canonicalUri, live.content);
      const record = parseMemoryDocument(live.canonicalUri, live.content);
      if (!record || record.metadata.status !== 'active') {
        return yield* relationError('Relation targets must resolve to one active canonical memory.');
      }
      const memoryId = record.metadata.memoryId;
      if (memoryId !== undefined && !isMemoryId(memoryId)) {
        return yield* relationError('Relation targets must resolve to one active, identity-bearing canonical memory.');
      }
      return {
        content: live.content,
        memoryId,
        relation: relations[index],
        uri: live.canonicalUri,
      };
    }),
  );

  const identityBearing = EffectArray.filter(
    liveTargets,
    (target): target is (typeof liveTargets)[number] & {readonly memoryId: string} => target.memoryId !== undefined,
  );
  const directlyVerifiedOwnedTargets = new Set<(typeof liveTargets)[number]>();
  const recallIdentityTargets: typeof identityBearing = [];
  for (const target of identityBearing) {
    const owned = options.ownedActiveArtifacts?.[target.uri];
    if (
      owned !== undefined &&
      owned.state === 'active' &&
      memoryIdFromIdentityAlias(target.relation.uri) === undefined &&
      target.uri === target.relation.uri &&
      owned.memoryId === target.memoryId &&
      sha256HexSync(target.content) === owned.revision &&
      options.ownedMemoryIdProofs?.get(target.memoryId) === target.uri
    ) {
      directlyVerifiedOwnedTargets.add(target);
      continue;
    }
    recallIdentityTargets.push(target);
  }
  const identityChecks =
    recallIdentityTargets.length === 0
      ? []
      : yield* prepareMemoryIdentityAliases(
          config,
          EffectArray.map(recallIdentityTargets, target => memoryIdentityAlias(target.memoryId)),
          allowedUriScopes,
        );
  const identityByMemoryId = new Map(
    EffectArray.map(recallIdentityTargets, (target, index) => [target.memoryId, identityChecks[index]] as const),
  );
  const output: MemoryRelation[] = [];
  const targets = new Map<string, AuthoredMemoryRelationTarget>();
  const seen = new Set<string>();
  for (const target of liveTargets) {
    if (target.memoryId !== undefined && !directlyVerifiedOwnedTargets.has(target)) {
      const identity = identityByMemoryId.get(target.memoryId);
      if (identity === undefined || identity.canonicalUri !== target.uri) {
        return yield* relationError('Relation target identity changed during validation; refresh memory and retry.');
      }
      yield* verifyResolvedMemoryIdentity(identity, target.uri, target.content);
    }
    if (
      (options.sourceMemoryId !== undefined && target.memoryId === options.sourceMemoryId) ||
      (sourceUri !== undefined && target.uri === sourceUri)
    ) {
      return yield* relationError('A memory cannot relate to itself.');
    }
    const uri = target.memoryId === undefined ? target.uri : memoryIdentityAlias(target.memoryId);
    const key = `${target.relation.type}\n${uri}`;
    if (seen.has(key)) {
      return yield* relationError('Duplicate memory relations are not allowed.');
    }
    seen.add(key);
    output.push({type: target.relation.type, uri});
    targets.set(target.uri, {
      allowedUriScopes,
      content: target.content,
      ...(target.memoryId === undefined ? {} : {memoryId: target.memoryId}),
      uri: target.uri,
    });
  }
  return {
    relations: output.sort(compareRelation),
    targets: [...targets.values()].sort((left, right) => compareText(left.uri, right.uri)),
  } satisfies ResolvedAuthoredMemoryRelations;
});

const verifyAuthoredMemoryRelationTargetIdentitiesInternal = Effect.fn('memory.verifyRelationTargetIdentities')(
  function* (
    config: Pick<RuntimeConfig, 'account' | 'agentContextHome' | 'manifestPath' | 'user'>,
    targets: readonly RelationTargetSnapshot[],
    prepare: boolean,
  ) {
    yield* verifyAuthoredMemoryRelationTargetText(config, targets);
    const grouped = new Map<string, typeof targets>();
    for (const target of targets) {
      if (!target.memoryId || !target.allowedUriScopes?.length) continue;
      const key = JSON.stringify(target.allowedUriScopes);
      grouped.set(key, [...(grouped.get(key) ?? []), target]);
    }
    for (const targetsInScope of grouped.values()) {
      const allowedUriScopes = targetsInScope[0].allowedUriScopes!;
      const resolved = yield* (prepare ? prepareMemoryIdentityAliases : resolveMemoryIdentityAliases)(
        config,
        EffectArray.map(targetsInScope, target => memoryIdentityAlias(target.memoryId!)),
        allowedUriScopes,
        {validateNow: true},
      ).pipe(
        Effect.mapError(error =>
          Schema.is(MemoryIdentityResolutionError)(error)
            ? relationError('A relation target identity became ambiguous or moved during the write; refresh and retry.')
            : error,
        ),
      );
      for (const [index, target] of targetsInScope.entries()) {
        const identity = resolved[index];
        if (identity.canonicalUri !== target.uri) {
          return yield* relationError(
            'A relation target identity became ambiguous or moved during the write; refresh and retry.',
          );
        }
        yield* verifyResolvedMemoryIdentity(identity, target.uri, target.content).pipe(
          Effect.mapError(() =>
            relationError('A relation target identity changed during the write; refresh and retry.'),
          ),
        );
      }
    }
  },
);

/** Ready-only identity recheck, safe for legacy checked writes; never refresh under their locks. */
export const verifyAuthoredMemoryRelationTargetIdentities = (
  config: Pick<RuntimeConfig, 'account' | 'agentContextHome' | 'manifestPath' | 'user'>,
  targets: readonly RelationTargetSnapshot[],
) => verifyAuthoredMemoryRelationTargetIdentitiesInternal(config, targets, false);

/** Explicit preparation before memory locks. Prepared admission checks the resulting cut at the write fence. */
export const prepareAuthoredMemoryRelationTargetIdentities = (
  config: Pick<RuntimeConfig, 'account' | 'agentContextHome' | 'manifestPath' | 'user'>,
  targets: readonly RelationTargetSnapshot[],
) => verifyAuthoredMemoryRelationTargetIdentitiesInternal(config, targets, true);

/**
 * Target text recheck for a writer whose prepared identity proof is still current. Some callers give the text of the
 * file and others the trimmed text of a parsed memory, so white space at the start and the end is no change.
 */
export const verifyAuthoredMemoryRelationTargetText = Effect.fn('memory.verifyRelationTargetText')(function* (
  config: Pick<RuntimeConfig, 'account' | 'agentContextHome' | 'user'>,
  targets: readonly RelationTargetSnapshot[],
) {
  const store = yield* ResourceStore;
  for (const target of targets) {
    const changed = relationError(`Memory ${target.uri} changed during the write. Refresh and retry.`);
    const live = yield* store
      .read({account: config.account, home: config.agentContextHome, user: config.user}, target.uri)
      .pipe(Effect.mapError(error => (Schema.is(ResourceNotFound)(error) ? changed : error)));
    if (EffectString.trim(live) !== EffectString.trim(target.content)) return yield* changed;
  }
});

function relationError(message: string): MemoryRelationWriteError {
  return MemoryRelationWriteError.make({message});
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * The relations that a replacement stores. The supersedes links of the replaced version stay, so an edit of a rule
 * does not bring back the rule that it replaced. Supersedes links of the caller take their place.
 */
export const relationsOfReplacement = Effect.fn('memory.relationsOfReplacement')(function* (
  replaced: readonly MemoryRelation[] | undefined,
  authored: readonly MemoryRelation[] | undefined,
) {
  const isSupersedes = (relation: MemoryRelation) => relation.type === 'supersedes';
  const kept = EffectArray.some(authored ?? [], isSupersedes) ? [] : EffectArray.filter(replaced ?? [], isSupersedes);
  const keptUris = EffectArray.join(
    EffectArray.map(kept, relation => relation.uri),
    ', ',
  );
  if (kept.length > 0 && (authored?.length ?? 0) + kept.length > MAX_MEMORY_RELATIONS)
    return yield* relationError(
      `A memory can declare at most ${MAX_MEMORY_RELATIONS} relations, and the replaced version supersedes ${keptUris}. Give fewer relations.`,
    );
  return {
    clearedCount: authored?.length ? 0 : (replaced?.length ?? 0) - kept.length,
    /** Tells the caller about links that they did not give. */
    keptNote: kept.length === 0 ? undefined : `Kept the supersedes relation(s) of the replaced version: ${keptUris}`,
    relations: kept.length === 0 ? authored : [...(authored ?? []), ...kept].sort(compareRelation),
  };
});

function compareRelation(left: MemoryRelation, right: MemoryRelation): number {
  const type = compareText(left.type, right.type);
  return type === 0 ? compareText(left.uri, right.uri) : type;
}
