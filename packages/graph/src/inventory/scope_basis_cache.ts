import {Array as EffectArray} from 'effect';
import {Effect, FileSystem, Option, Path, Schema} from 'effect';
import type {ProjectManifest} from '@threadnote/workspace/config';
import {getThreadnoteVersion} from '@threadnote/workspace/runtime-version';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {codeGraphCommittedContentHash} from '../content_identity.js';
import {extractorSetIdentity} from '../graph_identity.js';
import {
  codeGraphProjectScopeIdentity,
  createLanguagePackLruCache,
  type ResolvedCodeGraphIndexScope,
} from '../index_scope.js';
import {codeGraphLanguagePackProvenance, type CodeGraphLanguagePackRegistryShape} from '../languages/registry.js';
import {ensurePrivateCacheDirectory} from '../git/status_cache.js';
import {codeGraphRepositoryRoot} from '../layout.js';
import {codeGraphMaintenanceIntentActive} from '../maintenance/gate.js';
import {codeGraphScopeAdmitsPath} from '../scope/applicability.js';
import {readBoundedPrivateBytes, writePrivateBytesFile} from '../sharing/atomic.js';
import type {RepositoryIdentity} from '../types.js';
import {isZeroObjectId, policyExclusionsForEntries} from './committed_overlay_basis.js';
import type {CodeGraphCommittedScopeBasisCapture, CodeGraphInventory} from './models.js';
import type {GitTreeEntry, PolicyExclusionEntry} from './preview.js';
import {codeGraphInventoryReuseContract} from './reuse.js';

/** The committed half of a scoped status: everything that HEAD, the scope definition, and the ignore policy decide. */
export interface CommittedScopedBasis {
  readonly acceptedPaths: ReadonlySet<string>;
  readonly admissionProjectRoots: readonly string[];
  readonly admissionSourceRoots: readonly string[];
  readonly applicableGitignoreDigest: string;
  readonly catalogFingerprint: string;
  readonly committedDigestRows: readonly (readonly [string, string, string])[];
  readonly committedExtractorSet: string;
  readonly committedFiles: readonly {readonly contentHash: string; readonly path: string}[];
  readonly committedInventoryFingerprint: string;
  readonly scope: ResolvedCodeGraphIndexScope;
  readonly scopedCommittedPolicyExclusions: ReadonlyMap<string, PolicyExclusionEntry>;
  readonly scopedCommittedTreeEntries: ReadonlyMap<string, GitTreeEntry>;
}

const MEMORY_BASES_MAXIMUM = 8;
const FILE_BYTES_MAXIMUM = 4 * 1_048_576;
/** Measured: 5 to 8 heap bytes for each stored byte, the most with short paths. */
const MEMORY_BYTES_PER_STORED_BYTE = 8;
/** A file of the largest size still fits. */
const MEMORY_BYTES_MAXIMUM = FILE_BYTES_MAXIMUM * MEMORY_BYTES_PER_STORED_BYTE;
const memoryCache = createLanguagePackLruCache<CommittedScopedBasis>({
  maxBytes: MEMORY_BYTES_MAXIMUM,
  maxEntries: MEMORY_BASES_MAXIMUM,
});

/** The source of a compiled build; a run from source has none. */
declare const THREADNOTE_RUNTIME_SOURCE_IDENTITY: {readonly tree: string} | null;

/** Bump when the stored shape changes, or when scope resolution changes without a new Threadnote or pack version. */
const FILE_FORMAT = 'code-graph-scope-basis-v1';
/** One file holds one scope of one worktree, so this bounds the scopes of all worktrees of a repository. */
export const CODE_GRAPH_SCOPE_BASIS_FILES_MAXIMUM = 32;

const strings = Schema.Array(Schema.String);
/** The stored part of a basis; the remaining fields follow from the entries. */
const storedBasisFields = {
  /** Committed tree rows in the scope: path, mode, blob, size, and 0 (not accepted), 1 (accepted), or 2 (and read). */
  entries: Schema.Array(
    Schema.Tuple([Schema.String, Schema.String, Schema.String, Schema.Finite, Schema.Literals([0, 1, 2])]),
  ),
  values: Schema.Struct({
    admissionProjectRoots: strings,
    admissionSourceRoots: strings,
    applicableGitignoreDigest: Schema.String,
    catalogFingerprint: Schema.String,
    committedExtractorSet: Schema.String,
    committedInventoryFingerprint: Schema.String,
    scope: Schema.Struct({
      admittedPrefixes: strings,
      closureDigest: Schema.String,
      completeness: Schema.Literals(['complete', 'partial']),
      controlPaths: strings,
      definitionDigest: Schema.String,
      diagnostics: strings,
      includedProjectIds: strings,
      rootProjectIds: strings,
      scopeKey: Schema.String,
    }),
  }),
};
const StoredBasisSchema = Schema.Struct(storedBasisFields);
type StoredBasis = typeof StoredBasisSchema.Type;
const isStoredBasisFile = Schema.is(Schema.Struct({...storedBasisFields, key: Schema.String}));

export interface CommittedScopedBasisLocation {
  readonly identity: RepositoryIdentity;
  readonly includeOpaqueCorpusAssets: boolean;
  readonly languagePacks: CodeGraphLanguagePackRegistryShape;
  /** Fingerprint of the Threadnote and Git exclude policy, observed before the scan. */
  readonly policyFingerprint: string;
  readonly project: Pick<ProjectManifest, 'graph' | 'uri'>;
  /** Without a home, the basis stays in this process. */
  readonly threadnoteHome?: string;
}

/** Everything that decides a basis, except the live ignore files. A file outlives the process, so this names the build. */
const committedScopedBasisKey = Effect.fn('codeGraph.committedScopedBasisKey')(function* (
  location: CommittedScopedBasisLocation,
) {
  const {identity, languagePacks} = location;
  if (isZeroObjectId(identity.headCommit)) return undefined;
  const {definitionDigest, scopeKey} = codeGraphProjectScopeIdentity(location.project);
  return sha256HexSync(
    JSON.stringify([
      FILE_FORMAT,
      yield* getThreadnoteVersion(),
      typeof THREADNOTE_RUNTIME_SOURCE_IDENTITY === 'undefined' ? null : THREADNOTE_RUNTIME_SOURCE_IDENTITY?.tree,
      identity.repoRoot,
      identity.gitCommonDirectory,
      identity.objectFormat,
      identity.headCommit,
      scopeKey,
      definitionDigest,
      location.policyFingerprint,
      codeGraphInventoryReuseContract(languagePacks, location.includeOpaqueCorpusAssets),
      EffectArray.map(languagePacks.packs, codeGraphLanguagePackProvenance),
    ]),
  );
});

export function committedScopedBasis(identity: RepositoryIdentity, stored: StoredBasis): CommittedScopedBasis {
  const treeEntries = EffectArray.map(stored.entries, ([path, mode, blobId, size]) => ({path, mode, blobId, size}));
  const accepted = EffectArray.filter(stored.entries, entry => entry[4] !== 0);
  return {
    ...stored.values,
    acceptedPaths: new Set(EffectArray.map(accepted, ([path]) => path)),
    committedDigestRows: EffectArray.map(accepted, ([path, mode, blobId]) => [path, mode, blobId] as const),
    committedFiles: EffectArray.map(
      EffectArray.filter(accepted, entry => entry[4] === 2),
      ([path, , blobId]) => ({contentHash: codeGraphCommittedContentHash(identity.objectFormat, blobId), path}),
    ),
    scopedCommittedPolicyExclusions: policyExclusionsForEntries(treeEntries),
    scopedCommittedTreeEntries: new Map(EffectArray.map(treeEntries, entry => [entry.path, entry])),
  };
}

export function storedCommittedScopedBasis(
  languagePacks: CodeGraphLanguagePackRegistryShape,
  captured: CodeGraphCommittedScopeBasisCapture,
  inventory: Pick<CodeGraphInventory, 'committedFiles' | 'scopeCommittedInventoryFingerprint'>,
  applicableGitignoreDigest: string,
): StoredBasis {
  const {catalog, scope} = captured.scopeObservation;
  const committedPaths = new Set(EffectArray.map(inventory.committedFiles, file => file.path));
  return {
    entries: EffectArray.map(
      EffectArray.filter(captured.allTreeEntries, entry => codeGraphScopeAdmitsPath(scope, entry.path)),
      entry => [
        entry.path,
        entry.mode,
        entry.blobId,
        entry.size,
        committedPaths.has(entry.path) ? 2 : captured.acceptedPaths.has(entry.path) ? 1 : 0,
      ],
    ),
    values: {
      admissionProjectRoots: captured.admissionProjectRoots,
      admissionSourceRoots: captured.admissionSourceRoots,
      applicableGitignoreDigest,
      catalogFingerprint: catalog.fingerprint,
      committedExtractorSet: extractorSetIdentity(inventory.committedFiles, languagePacks),
      committedInventoryFingerprint: inventory.scopeCommittedInventoryFingerprint!,
      scope,
    },
  };
}

/** A basis for the exact key from this process or an earlier one. The caller must still compare the ignore digest. */
export const readCommittedScopedBasis = Effect.fn('codeGraph.readCommittedScopedBasis')(function* (
  location: CommittedScopedBasisLocation,
) {
  const key = yield* committedScopedBasisKey(location);
  if (key === undefined) return undefined;
  const retained = yield* memoryCache.get(location.languagePacks, key);
  if (retained !== undefined) return retained;
  return yield* readStoredBasis(location, key).pipe(Effect.orElseSucceed(() => undefined));
});

/** Keep a basis for later calls and later processes. A file that cannot be written only costs a later process a scan. */
export const keepCommittedScopedBasis = Effect.fn('codeGraph.keepCommittedScopedBasis')(function* (
  location: CommittedScopedBasisLocation,
  stored: StoredBasis,
  basis: CommittedScopedBasis,
) {
  const key = yield* committedScopedBasisKey(location);
  if (key === undefined) return;
  const body = JSON.stringify({key, ...stored});
  yield* memoryCache.set(location.languagePacks, key, basis, body.length * MEMORY_BYTES_PER_STORED_BYTE);
  yield* writeStoredBasis(location, body).pipe(Effect.ignore);
});

const storedBasisFile = Effect.fn('codeGraph.storedScopeBasisFile')(function* (
  location: CommittedScopedBasisLocation,
  threadnoteHome: string,
) {
  const path = yield* Path.Path;
  const {scopeKey} = codeGraphProjectScopeIdentity(location.project);
  // A worktree keeps one basis for each scope: a new commit replaces the file.
  const name = sha256HexSync(JSON.stringify([location.identity.worktreeId, scopeKey]));
  const repositoryRoot = codeGraphRepositoryRoot(path, path.resolve(threadnoteHome), location.identity.checkoutId);
  return path.join(repositoryRoot, 'scope-basis', `${name}.json`);
});

const readStoredBasis = Effect.fn('codeGraph.readStoredScopeBasis')(function* (
  location: CommittedScopedBasisLocation,
  key: string,
) {
  if (location.threadnoteHome === undefined) return undefined;
  const file = yield* storedBasisFile(location, location.threadnoteHome);
  const bytes = yield* readBoundedPrivateBytes(file, FILE_BYTES_MAXIMUM);
  const basis = yield* Effect.try(() => {
    // The first line is the digest of the rest, so a damaged or cut file is never used.
    const digestBytes = 64;
    const body = bytes.subarray(digestBytes + 1);
    if (sha256HexSync(body) !== bytes.subarray(0, digestBytes).toString('latin1')) return undefined;
    const stored: unknown = JSON.parse(body.toString('utf8'));
    return isStoredBasisFile(stored) && stored.key === key
      ? committedScopedBasis(location.identity, stored)
      : undefined;
  });
  if (basis !== undefined)
    yield* memoryCache.set(location.languagePacks, key, basis, bytes.length * MEMORY_BYTES_PER_STORED_BYTE);
  return basis;
});

const writeStoredBasis = Effect.fn('codeGraph.writeStoredScopeBasis')(function* (
  location: CommittedScopedBasisLocation,
  body: string,
) {
  const {threadnoteHome} = location;
  if (threadnoteHome === undefined || (yield* getThreadnoteVersion()) === 'unknown') return;
  const bytes = new TextEncoder().encode(`${sha256HexSync(body)}\n${body}`);
  // Purge holds the maintenance intent while it removes the repository directory.
  if (bytes.byteLength > FILE_BYTES_MAXIMUM || (yield* codeGraphMaintenanceIntentActive(threadnoteHome))) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // The home itself may be a symbolic link; nothing below it may be one.
  const home = yield* fs.realPath(threadnoteHome);
  const file = yield* storedBasisFile(location, home);
  yield* ensurePrivateCacheDirectory(fs, path, home, path.dirname(file));
  yield* writePrivateBytesFile(file, bytes);
  yield* removeOldestStoredBases(file);
});

/** A stored basis, or the temporary file of one that is being written. */
const STORED_BASIS_NAME = /^[0-9a-f]{64}\.json(?:\.[0-9a-f-]{36}\.tmp)?$/u;

/** Also removes the files of deleted worktrees and the temporary files of stopped writers when they become the oldest. */
const removeOldestStoredBases = Effect.fn('codeGraph.removeOldestScopeBases')(function* (written: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.dirname(written);
  const names = EffectArray.filter(yield* fs.readDirectory(directory), name => STORED_BASIS_NAME.test(name));
  if (names.length <= CODE_GRAPH_SCOPE_BASIS_FILES_MAXIMUM) return;
  const files = yield* Effect.forEach(names, name => {
    const file = path.join(directory, name);
    return fs.stat(file).pipe(
      Effect.map(info => ({file, modifiedAt: Option.getOrUndefined(info.mtime)?.getTime() ?? 0})),
      Effect.orElseSucceed(() => ({file, modifiedAt: 0})),
    );
  });
  files.sort((left, right) => right.modifiedAt - left.modifiedAt);
  yield* Effect.forEach(
    EffectArray.filter(files.slice(CODE_GRAPH_SCOPE_BASIS_FILES_MAXIMUM), ({file}) => file !== written),
    ({file}) => fs.remove(file, {force: true}),
    {discard: true},
  );
});
