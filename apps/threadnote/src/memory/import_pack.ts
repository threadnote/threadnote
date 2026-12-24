import {Array as EffectArray, Clock, Console, Effect, FileSystem} from 'effect';
import * as EffectString from 'effect/String';
import {withMemoryUriLocks} from '@threadnote/memory/lock';
import type {MemoryRecord} from '@threadnote/memory/hygiene';
import {parseMemoryDocument} from '@threadnote/memory/document';
import {discardMemoryRelocation} from '@threadnote/memory/relocation';
import {errorMessage} from '@threadnote/platform/errors';
import {expandPath} from '@threadnote/platform/paths';
import {resourceIdIsManagedMemoryNamespace} from '@threadnote/store/resource-id';
import {ResourceStore, type ResourceStoreMutation} from '@threadnote/store/resource-store';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import type {PackOptions} from '../types.js';
import {discardDeferredCodeAnchorIntent} from './deferred/code_anchor.js';
import {attemptSync, MemoryOperationError, resourceStoreLocation} from './migrations.js';
import {canonicalPackRoot, packTargetForCurrentUser, parseThreadnotePack} from './pack.js';
import {assertImportedMemoryAssociation, validateImportedMemory} from './pack_validation.js';

interface PlannedResource {
  readonly content: string;
  readonly uri: string;
}

/**
 * Compares the time of the text in the pack with the later time of the stored note. A change of only the metadata sets
 * `updatedAt`, so that time of the pack says nothing about its text. A stored note without a time and a pack time in the
 * future prove nothing.
 */
function isNewerNote(uri: string, stored: string, packed: MemoryRecord | undefined, now: number): boolean {
  const current = parseMemoryDocument(uri, stored);
  if (current === undefined || packed === undefined) return false;
  const {timestamp, updatedAt} = current.metadata;
  const storedTime = Math.max(Date.parse(timestamp) || 0, Date.parse(updatedAt ?? '') || 0);
  const packedTime = Date.parse(packed.metadata.timestamp);
  return storedTime > 0 && packedTime > storedTime && packedTime <= now;
}

/** Imports a pack. A stored text that differs stays, unless both are memories and the one of the pack is newer. */
export const runImportPack = Effect.fn('runImportPack')(function* (config: RuntimeConfig, options: PackOptions) {
  if (!options.path) {
    return yield* MemoryOperationError.make({message: 'Provide --path for import-pack.'});
  }
  const inputPath = yield* expandPath(options.path);
  const fs = yield* FileSystem.FileSystem;
  const rawPack = yield* fs.readFileString(inputPath);
  const pack = yield* Effect.try({
    try: () => parseThreadnotePack(rawPack),
    catch: cause =>
      MemoryOperationError.make({message: `Invalid Threadnote pack ${inputPath}: ${errorMessage(cause)}`, cause}),
  });
  const targetUri = options.targetUri
    ? canonicalPackRoot(options.targetUri)
    : packTargetForCurrentUser(pack.sourceUri, config.user);
  const planned: readonly PlannedResource[] = EffectArray.map(pack.resources, resource => ({
    content: resource.content,
    uri: canonicalPackRoot(`${EffectString.replace(/\/+$/, '')(targetUri)}/${resource.relativeUri}`),
  }));
  const destinations = new Set<string>();
  for (const {uri} of planned) {
    const collisionKey = EffectString.toLocaleLowerCase()(EffectString.normalize('NFC')(uri));
    if (destinations.has(collisionKey)) {
      return yield* MemoryOperationError.make({
        message: `Threadnote pack contains colliding destination URIs: ${uri}.`,
      });
    }
    destinations.add(collisionKey);
  }
  // Only the managed addresses are here.
  const incoming = new Map(
    yield* Effect.forEach(
      EffectArray.filter(planned, ({uri}) => resourceIdIsManagedMemoryNamespace(uri)),
      ({content, uri}) => attemptSync(() => [uri, validateImportedMemory(uri, content)] as const),
    ),
  );
  const store = yield* ResourceStore;
  const location = resourceStoreLocation(config);
  const dryRun = options.dryRun === true;

  const decide = Effect.fn('importPack.decide')(function* ({content, uri}: PlannedResource) {
    const stored = yield* store.read(location, uri).pipe(Effect.catchTag('ResourceNotFound', () => Effect.void));
    const write = (writeOptions: Extract<ResourceStoreMutation, {type: 'write'}>['options']) =>
      ({content, options: writeOptions, type: 'write', uri}) as const;
    if (stored === undefined) return {action: 'import', mutation: write({mode: 'create'}), uri} as const;
    if (stored === content) return {action: 'unchanged', uri} as const;
    if (!isNewerNote(uri, stored, incoming.get(uri), yield* Clock.currentTimeMillis))
      return {action: 'keep', uri} as const;
    yield* attemptSync(() => assertImportedMemoryAssociation(uri, stored, incoming.get(uri)));
    const expectedFingerprint = yield* store.fingerprint(stored);
    return {action: 'replace', mutation: write({expectedFingerprint, mode: 'replace'}), uri} as const;
  });
  const importAll = Effect.gen(function* () {
    // A note can change until the locks are held, so the decisions and the writes are under the same locks.
    const decisions = yield* Effect.forEach(planned, decide);
    if (dryRun) return decisions;
    const writes = EffectArray.flatMap(decisions, decision =>
      decision.mutation === undefined ? [] : [decision.mutation],
    );
    yield* store.mutate(location, writes);
    yield* Effect.forEach(
      EffectArray.filter(decisions, ({action, uri}) => action !== 'keep' && incoming.has(uri)),
      ({action, uri}) =>
        // An interrupted import can leave the relocation of a note that it wrote, so an unchanged note is cleaned too.
        (action === 'unchanged' ? Effect.void : discardDeferredCodeAnchorIntent(config, uri)).pipe(
          Effect.andThen(discardMemoryRelocation(config, uri)),
        ),
      {concurrency: 4, discard: true},
    );
    return decisions;
  });
  const decisions = yield* dryRun
    ? importAll
    : withMemoryUriLocks(fs, config.agentContextHome, [...incoming.keys()], importAll);

  const urisOf = (action: (typeof decisions)[number]['action']) =>
    EffectArray.flatMap(decisions, decision => (decision.action === action ? [decision.uri] : []));
  const [imported, replaced, kept] = [urisOf('import'), urisOf('replace'), urisOf('keep')];
  const lines = [
    ...(dryRun ? EffectArray.map(imported, uri => `Would import: ${uri}`) : []),
    ...EffectArray.map(replaced, uri => `${dryRun ? 'Would replace' : 'Replaced'}: ${uri} (the pack has a newer note)`),
    ...EffectArray.map(kept, uri => `${dryRun ? 'Would keep' : 'Kept'}: ${uri} (the text of the pack is different)`),
    ...(kept.length === 0
      ? []
      : [
          'To use the text of the pack for a kept address, run threadnote forget <address>. Then import the pack again.',
        ]),
    `${dryRun ? 'Dry run of' : 'Import of'} ${inputPath}. ${dryRun ? 'Would import' : 'Imported'}: ${imported.length + replaced.length}. Unchanged: ${urisOf('unchanged').length}. ${dryRun ? 'Would keep' : 'Kept'}: ${kept.length}.`,
  ];
  yield* Console.log(EffectArray.join(lines, '\n'));
});
