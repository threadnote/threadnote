import {Array as EffectArray} from 'effect';
import {Effect, FileSystem, Option, Path} from 'effect';
import type {ProjectManifest} from '@threadnote/workspace/config';
import type {
  CodeGraphCommittedScopeBasisCapture,
  CodeGraphInventory,
  CodeGraphInventoryOptions,
  CodeGraphRawDirtyOverlayPaths,
} from './models.js';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {extractorSetIdentity} from '../graph_identity.js';
import {worktreeStatusWithPrivateCache} from '../git/status_cache.js';
import {codeGraphScopeAdmitsPath, type CodeGraphScopeApplicabilityEvidence} from '../scope/applicability.js';
import type {RepositoryIdentity} from '../types.js';
import {
  resolveCodeGraphIndexScope,
  resolveCodeGraphWorkspaceCatalog,
  type CodeGraphWorkspaceCatalog,
  type ResolvedCodeGraphIndexScope,
} from '../index_scope.js';
import {BUILTIN_LANGUAGE_PACK_REGISTRY, type CodeGraphLanguagePackRegistryShape} from '../languages/registry.js';
import {compareCodeUnits} from '../ordering.js';
import {
  readThreadnoteIgnoreSources,
  compileThreadnoteIgnore,
  isIgnoredByThreadnote,
  isOverlayAdmissionControlPath,
} from '../threadnote_ignore.js';
import {CodeGraphInventoryError} from './error.js';
import type {PolicyExclusionEntry} from './preview.js';
import {readCodeGraphInventoryReuseEnvironment} from './reuse.js';
import {
  committedScopedBasis,
  keepCommittedScopedBasis,
  readCommittedScopedBasis,
  storedCommittedScopedBasis,
  type CommittedScopedBasisLocation,
} from './scope_basis_cache.js';
import {runCommandEffect} from '@threadnote/platform/command';
import {
  EMPTY_RAW_DIRTY_OVERLAY_PATHS,
  isZeroObjectId,
  observeRawDirtyOverlayPaths,
  parseGitTree,
  policyExclusionsForEntries,
  discoverDeclaredSourceRoots,
  ignoredPaths,
  inventoryRepository,
  readDirtyOverlay,
  type GitTreeEntry,
} from '../inventory.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

export function codeGraphInventoryScopeMetadata(
  observation: {readonly catalog: CodeGraphWorkspaceCatalog; readonly scope: ResolvedCodeGraphIndexScope} | undefined,
  options: CodeGraphInventoryOptions,
  accepted: readonly GitTreeEntry[],
  excluded: readonly GitTreeEntry[],
  overlay: string | undefined,
): Partial<CodeGraphInventory> {
  if (observation === undefined) return {};
  const committed = EffectArray.map(accepted, entry => [entry.path, entry.mode, entry.blobId]);
  return {
    scope: observation.scope,
    scopeProject: options.project,
    scopeIncludeOpaqueCorpusAssets: options.includeOpaqueCorpusAssets !== false,
    scopeIncludeOverlay: options.includeOverlay,
    scopeCatalogFingerprint: observation.catalog.fingerprint,
    ...(options.statusScopeObservationOnly
      ? {}
      : {
          scopeExclusions: {
            files: excluded.length,
            bytes: EffectArray.reduce(excluded, 0, (total, entry) => total + entry.size),
          },
        }),
    scopeInventoryFingerprint: sha256HexSync(JSON.stringify({committed, overlay: overlay ?? null})),
    scopeCommittedInventoryFingerprint: sha256HexSync(JSON.stringify({committed, overlay: null})),
  };
}

export function codeGraphInventoryScopeEvidence(
  inventory: CodeGraphInventory,
  identity: RepositoryIdentity,
  extractorSet: string,
  policyFingerprint: string,
): CodeGraphScopeApplicabilityEvidence | undefined {
  if (
    inventory.scope === undefined ||
    inventory.scopeInventoryFingerprint === undefined ||
    inventory.scopeCatalogFingerprint === undefined
  )
    return undefined;
  return {
    repositoryId: identity.repositoryId,
    worktreeId: identity.worktreeId,
    scopeKey: inventory.scope.scopeKey,
    definitionDigest: inventory.scope.definitionDigest,
    closureDigest: inventory.scope.closureDigest,
    inventoryFingerprint: inventory.scopeInventoryFingerprint,
    overlayFingerprint: inventory.overlayFingerprint,
    extractorSet,
    policyFingerprint,
    observedCommit: identity.headCommit,
    catalogFingerprint: inventory.scopeCatalogFingerprint,
  };
}

/** Preserve the historical clean-base inputs; a scoped commit keeps its resolved view metadata. */
export function committedCodeGraphInventory(inventory: CodeGraphInventory): CodeGraphInventory {
  return {
    ...(inventory.scope === undefined
      ? {}
      : {
          scope: inventory.scope,
          scopeProject: inventory.scopeProject,
          scopeIncludeOverlay: false,
          scopeIncludeOpaqueCorpusAssets: inventory.scopeIncludeOpaqueCorpusAssets,
          scopeExclusions: inventory.scopeExclusions,
          scopeCatalogFingerprint: inventory.scopeCatalogFingerprint,
          scopeInventoryFingerprint: inventory.scopeCommittedInventoryFingerprint,
          scopeCommittedInventoryFingerprint: inventory.scopeCommittedInventoryFingerprint,
          workspace: inventory.workspace,
        }),
    committedFiles: inventory.committedFiles,
    committedParsedFiles: inventory.committedParsedFiles,
    dirty: false,
    files: inventory.committedFiles,
    parsedFiles: inventory.committedParsedFiles,
    skipped: inventory.skipped,
  };
}

/** Read only resolution manifests across the repository before selecting ordinary sources. */
export const observeCodeGraphIndexScope = Effect.fn('codeGraph.observeIndexScope')(function* (
  identity: RepositoryIdentity,
  project: Pick<ProjectManifest, 'graph' | 'uri'>,
  options: {
    readonly includeOverlay?: boolean;
    readonly languagePacks?: CodeGraphLanguagePackRegistryShape;
    readonly cachedCatalog?: CodeGraphWorkspaceCatalog;
    readonly overlayObservation?: CodeGraphRawDirtyOverlayPaths;
    readonly committed?: {
      readonly entries: readonly GitTreeEntry[];
      readonly policyExcluded?: ReadonlyMap<string, PolicyExclusionEntry>;
      readonly treeEntries?: ReadonlyMap<string, GitTreeEntry>;
      readonly declared: Effect.Success<ReturnType<typeof discoverDeclaredSourceRoots>>;
      readonly ignoreSources: {readonly committed: string; readonly local: string};
    };
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const languagePacks = options.languagePacks ?? BUILTIN_LANGUAGE_PACK_REGISTRY;
  const entries =
    options.committed?.entries ??
    (isZeroObjectId(identity.headCommit)
      ? []
      : parseGitTree(
          (yield* runCommandEffect('git', ['-C', identity.repoRoot, 'ls-tree', '-r', '-l', '-z', identity.headCommit], {
            maxOutputBytes: 0,
            timeoutMs: 0,
          })).stdout,
        ));
  const policyExcluded = options.committed?.policyExcluded ?? policyExclusionsForEntries(entries);
  const declared =
    options.committed?.declared ??
    (yield* discoverDeclaredSourceRoots(
      identity,
      EffectArray.filter(entries, entry => !policyExcluded.has(entry.path)),
      languagePacks,
    ));
  const ignoreSources =
    options.committed?.ignoreSources ?? (yield* readThreadnoteIgnoreSources(fs, path, identity.repoRoot));
  const ignoreRules = compileThreadnoteIgnore(ignoreSources.committed, ignoreSources.local);
  const ignored = yield* ignoredPaths(identity.repoRoot, [...declared.files.keys()]);
  const files = new Map(
    EffectArray.filter(
      [...declared.files],
      ([relative]) => !ignored.has(relative) && !isIgnoredByThreadnote(relative, ignoreRules),
    ),
  );
  if (options.includeOverlay !== false) {
    const rawOverlay = options.overlayObservation ?? (yield* observeRawDirtyOverlayPaths(identity));
    const hasResolutionOverlay = EffectArray.some([...rawOverlay.changedPaths, ...rawOverlay.deletedPaths], relative =>
      languagePacks.isResolutionContext(relative),
    );
    if (hasResolutionOverlay) {
      const committedTreeEntries =
        options.committed?.treeEntries !== undefined && options.committed.treeEntries.size > 0
          ? options.committed.treeEntries
          : new Map(EffectArray.map(entries, entry => [entry.path, entry]));
      const overlay = yield* readDirtyOverlay(
        identity,
        path,
        ignoreSources,
        ignoreRules,
        new Set(),
        languagePacks,
        declared.projectRoots,
        declared.sourceRoots,
        policyExcluded,
        committedTreeEntries,
        undefined,
        true,
        undefined,
        undefined,
        rawOverlay,
        relative => languagePacks.isResolutionContext(relative),
      );
      for (const relative of overlay.changed) files.delete(relative);
      for (const file of overlay.files) files.set(file.path, file);
    }
  }
  const catalog = yield* resolveCodeGraphWorkspaceCatalog(
    [...files.values()],
    languagePacks,
    options.cachedCatalog ?? declared.catalog,
  );
  const scope = yield* Effect.try({
    try: () => resolveCodeGraphIndexScope(project, catalog),
    catch: error =>
      CodeGraphInventoryError.of(error instanceof Error ? error.message : 'Unable to resolve graph scope.'),
  });
  return {catalog, scope};
});

/** A changed manifest or ignore file in the worktree can change the scope itself, not only the files inside it. */
function changesScopeOrIgnoreControl(
  overlay: CodeGraphRawDirtyOverlayPaths,
  languagePacks: CodeGraphLanguagePackRegistryShape,
): boolean {
  return EffectArray.some(
    [...overlay.changedPaths, ...overlay.deletedPaths],
    relative =>
      languagePacks.isResolutionContext(relative) ||
      isOverlayAdmissionControlPath(relative) ||
      /(?:^|\/)\.gitignore$/iu.test(relative),
  );
}

const IGNORE_FILE_READS_MAXIMUM = 16;

/** Identifies one version of a file, also when a later write restores its earlier content. */
const fileVersion = (fs: FileSystem.FileSystem, file: string) =>
  fs.stat(file).pipe(
    Effect.map(info =>
      // Other programs write to `/dev/null`, which can be the configured excludes file.
      info.type === 'File'
        ? `${Option.getOrUndefined(info.ino)}:${Option.getOrUndefined(info.mtime)?.getTime()}:${info.size}`
        : 'not a regular file',
    ),
    Effect.orElseSucceed(() => 'missing'),
  );

/** The content digest of the live `.gitignore` files; `versions` also tells a restored file from an untouched one. */
const observeLiveGitignoreFiles = Effect.fn('codeGraph.observeLiveGitignoreFiles')(function* (
  identity: RepositoryIdentity,
) {
  // A file system that ignores case also reads `.GITIGNORE`.
  const pathspec = ':(glob,icase)**/.gitignore';
  const [observed, ignoredUntracked] = yield* Effect.all(
    [
      runCommandEffect('git', ['-C', identity.repoRoot, 'ls-files', '-co', '-z', '--exclude-standard', pathspec], {
        maxOutputBytes: 4 * 1_048_576,
        timeoutMs: 120_000,
      }),
      runCommandEffect(
        'git',
        ['-C', identity.repoRoot, 'ls-files', '-o', '-i', '-z', '--directory', '--exclude-standard', pathspec],
        {allowFailure: true, maxOutputBytes: 4 * 1_048_576, timeoutMs: 120_000},
      ),
    ],
    {concurrency: 2},
  );
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const records: Array<{readonly content: string; readonly path: string}> = [];
  const versions: string[] = [];
  yield* Effect.forEach(
    [
      ...Effect2.pipe(observed.stdout, EffectString.split('\0'), EffectArray.filter(Boolean)),
      ...(ignoredUntracked.exitCode === 0
        ? Effect2.pipe(ignoredUntracked.stdout, EffectString.split('\0'), EffectArray.filter(Boolean))
        : []),
    ],
    raw =>
      Effect.gen(function* () {
        const fullPath = path.join(identity.repoRoot, raw);
        if (Option.isSome(yield* fs.readLink(fullPath).pipe(Effect.option))) return;
        versions.push(`${raw}:${yield* fileVersion(fs, fullPath)}`);
        const content = yield* fs.readFileString(fullPath).pipe(Effect.option);
        if (Option.isSome(content)) records.push({content: content.value, path: raw});
      }),
    {concurrency: IGNORE_FILE_READS_MAXIMUM, discard: true},
  );
  records.sort((left, right) => compareCodeUnits(left.path, right.path));
  return {
    digest: sha256HexSync(JSON.stringify(EffectArray.map(records, ({content, path}) => ({content, path})))),
    versions: versions.sort(compareCodeUnits),
  };
});

type IgnorePolicy = Effect.Success<ReturnType<typeof readCodeGraphInventoryReuseEnvironment>>;
type LiveGitignoreFiles = Effect.Success<ReturnType<typeof observeLiveGitignoreFiles>>;

/**
 * Content and file versions of every ignore input, so that a change that is reverted later also shows. The Git index
 * shows a switch to another branch and back. An untracked ignore file that exists only during the scan does not show.
 */
const ignoreInputsVersion = Effect.fn('codeGraph.ignoreInputsVersion')(function* (
  policy: IgnorePolicy,
  gitignore: LiveGitignoreFiles,
  gitIndex: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return JSON.stringify([
    policy.fingerprint,
    yield* Effect.forEach([...policy.files, gitIndex], file => fileVersion(fs, file)),
    gitignore,
  ]);
});

/**
 * Scan the repository and keep the committed basis for later calls and processes. The scan reads the ignore files some
 * time after the caller did, so the basis is kept only if no ignore input changed until the scan finished.
 */
const scanCommittedScopedBasis = Effect.fn('codeGraph.scanCommittedScopedBasis')(function* (
  location: CommittedScopedBasisLocation,
  policy: IgnorePolicy,
  gitignore: LiveGitignoreFiles,
  options: CodeGraphInventoryOptions,
) {
  const {identity, includeOpaqueCorpusAssets, languagePacks, project} = location;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // A linked worktree has its own index outside the worktree. Without its path, the basis is not kept.
  const gitIndex = yield* runCommandEffect('git', ['-C', identity.repoRoot, 'rev-parse', '--git-path', 'index'], {
    maxOutputBytes: 16_384,
    timeoutMs: 30_000,
  }).pipe(
    Effect.map(result => path.resolve(identity.repoRoot, Effect2.pipe(result.stdout, EffectString.trim))),
    Effect.orElseSucceed(() => undefined),
  );
  // `git diff` can refresh the index, but the caller observes the overlay before this.
  const before = gitIndex === undefined ? undefined : yield* ignoreInputsVersion(policy, gitignore, gitIndex);
  let captured: CodeGraphCommittedScopeBasisCapture | undefined;
  const inventory = yield* inventoryRepository(identity, {
    ...options,
    includeOpaqueCorpusAssets,
    languagePacks,
    onCommittedScopeBasis: value => {
      captured = value;
    },
    project,
    scopeObservationOnly: true,
  });
  const stored = storedCommittedScopedBasis(languagePacks, captured!, inventory, gitignore.digest);
  const basis = committedScopedBasis(identity, stored);
  if (gitIndex !== undefined) {
    const after = yield* Effect.all(
      [readCodeGraphInventoryReuseEnvironment(identity, fs, path), observeLiveGitignoreFiles(identity)],
      {concurrency: 2},
    ).pipe(
      Effect.flatMap(inputs => ignoreInputsVersion(...inputs, gitIndex)),
      Effect.orElseSucceed(() => undefined),
    );
    if (after === before) yield* keepCommittedScopedBasis(location, stored, basis);
  }
  return {basis, inventory};
});

/**
 * The scope observation that starts an index run. Its scan is the one that a later status needs, so it also keeps the
 * committed basis. Status reads without opaque corpus assets; an index run that includes them has a different basis.
 */
export const inventoryIndexScope = Effect.fn('codeGraph.inventoryIndexScope')(function* (
  identity: RepositoryIdentity,
  project: Pick<ProjectManifest, 'graph' | 'uri'>,
  options: Omit<CommittedScopedBasisLocation, 'identity' | 'policyFingerprint' | 'project'> & {
    readonly includeOverlay?: boolean;
  },
) {
  const {includeOpaqueCorpusAssets, includeOverlay, languagePacks, threadnoteHome} = options;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const overlayObservation = includeOverlay === false ? undefined : yield* observeRawDirtyOverlayPaths(identity);
  const inputs =
    includeOpaqueCorpusAssets ||
    (overlayObservation !== undefined && changesScopeOrIgnoreControl(overlayObservation, languagePacks))
      ? Option.none()
      : yield* Effect.all(
          [readCodeGraphInventoryReuseEnvironment(identity, fs, path), observeLiveGitignoreFiles(identity)],
          {concurrency: 2},
        ).pipe(Effect.option);
  if (Option.isNone(inputs))
    return yield* inventoryRepository(identity, {
      project,
      includeOverlay,
      includeOpaqueCorpusAssets,
      languagePacks,
      overlayObservation,
      scopeObservationOnly: true,
    });
  const [policy, gitignore] = inputs.value;
  const location = {
    identity,
    includeOpaqueCorpusAssets,
    languagePacks,
    policyFingerprint: policy.fingerprint,
    project,
    threadnoteHome,
  };
  return (yield* scanCommittedScopedBasis(location, policy, gitignore, {includeOverlay, overlayObservation})).inventory;
});

/**
 * Observe scoped applicability for status/query freshness without repeating
 * repo-wide tree or manifest hydration on warm commits.
 */
export const observeCodeGraphStatusScope = Effect.fn('codeGraph.observeStatusScope')(function* (
  identity: RepositoryIdentity,
  project: Pick<ProjectManifest, 'graph' | 'uri'>,
  options: {
    readonly includeOpaqueCorpusAssets?: boolean;
    readonly languagePacks?: CodeGraphLanguagePackRegistryShape;
    readonly preobservedWorktreeChanged?:
      boolean | Effect.Effect<boolean | undefined, unknown, FileSystem.FileSystem | Path.Path>;
    readonly threadnoteHome?: string;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const languagePacks = options.languagePacks ?? BUILTIN_LANGUAGE_PACK_REGISTRY;
  const includeOpaqueCorpusAssets = options.includeOpaqueCorpusAssets !== false;
  const reuseEnvironment = yield* readCodeGraphInventoryReuseEnvironment(identity, fs, path);
  const preobserved = Effect.isEffect(options.preobservedWorktreeChanged)
    ? yield* options.preobservedWorktreeChanged
    : options.preobservedWorktreeChanged;
  const worktreeClean =
    preobserved === false
      ? true
      : preobserved === true || isZeroObjectId(identity.headCommit)
        ? false
        : (yield* worktreeStatusWithPrivateCache(identity, options.threadnoteHome, [
            'status',
            '--porcelain=v1',
            '-z',
            '--untracked-files=normal',
          ])).stdout.length === 0;
  const rawOverlayPaths = worktreeClean ? EMPTY_RAW_DIRTY_OVERLAY_PATHS : yield* observeRawDirtyOverlayPaths(identity);
  if (!worktreeClean && changesScopeOrIgnoreControl(rawOverlayPaths, languagePacks)) {
    const inventory = yield* inventoryRepository(identity, {
      project,
      languagePacks,
      includeOpaqueCorpusAssets,
      scopeObservationOnly: true,
      statusScopeObservationOnly: true,
      overlayObservation: rawOverlayPaths,
    });
    return {
      scope: inventory.scope,
      evidence: codeGraphInventoryScopeEvidence(
        inventory,
        identity,
        extractorSetIdentity(inventory.files, languagePacks),
        reuseEnvironment.fingerprint,
      ),
    };
  }
  const location = {
    identity,
    includeOpaqueCorpusAssets,
    languagePacks,
    policyFingerprint: reuseEnvironment.fingerprint,
    project,
    threadnoteHome: options.threadnoteHome,
  };
  const gitignore = yield* observeLiveGitignoreFiles(identity);
  const kept = yield* readCommittedScopedBasis(location);
  const basis =
    kept?.applicableGitignoreDigest === gitignore.digest
      ? kept
      : (yield* scanCommittedScopedBasis(location, reuseEnvironment, gitignore, {
          includeOverlay: false,
          statusScopeObservationOnly: true,
        })).basis;

  const hasInScopeOverlayCandidate =
    !worktreeClean &&
    EffectArray.some([...rawOverlayPaths.changedPaths, ...rawOverlayPaths.deletedPaths], relative =>
      codeGraphScopeAdmitsPath(basis.scope, relative),
    );
  if (!hasInScopeOverlayCandidate) {
    return {
      scope: basis.scope,
      evidence: {
        repositoryId: identity.repositoryId,
        worktreeId: identity.worktreeId,
        scopeKey: basis.scope.scopeKey,
        definitionDigest: basis.scope.definitionDigest,
        closureDigest: basis.scope.closureDigest,
        inventoryFingerprint: basis.committedInventoryFingerprint,
        overlayFingerprint: undefined,
        extractorSet: basis.committedExtractorSet,
        policyFingerprint: reuseEnvironment.fingerprint,
        observedCommit: identity.headCommit,
        catalogFingerprint: basis.catalogFingerprint,
      } satisfies CodeGraphScopeApplicabilityEvidence,
    };
  }

  const ignoreRules = compileThreadnoteIgnore(
    reuseEnvironment.threadnoteIgnore,
    reuseEnvironment.threadnoteIgnoreLocal,
  );
  const overlay = yield* readDirtyOverlay(
    identity,
    path,
    {
      committed: reuseEnvironment.threadnoteIgnore,
      local: reuseEnvironment.threadnoteIgnoreLocal,
    },
    ignoreRules,
    new Set(),
    languagePacks,
    basis.admissionProjectRoots,
    basis.admissionSourceRoots,
    basis.scopedCommittedPolicyExclusions,
    basis.scopedCommittedTreeEntries,
    basis.acceptedPaths,
    includeOpaqueCorpusAssets,
    undefined,
    undefined,
    rawOverlayPaths,
    relative => codeGraphScopeAdmitsPath(basis.scope, relative),
  );
  const filesByPath = new Map(EffectArray.map(basis.committedFiles, file => [file.path, file]));
  for (const changed of overlay.changed) filesByPath.delete(changed);
  for (const file of overlay.files) {
    filesByPath.set(file.path, {contentHash: file.contentHash, path: file.path});
  }
  const files = [...filesByPath.values()].sort((left, right) => compareCodeUnits(left.path, right.path));
  const inventoryFingerprint =
    overlay.fingerprint === undefined
      ? basis.committedInventoryFingerprint
      : sha256HexSync(JSON.stringify({committed: basis.committedDigestRows, overlay: overlay.fingerprint}));
  return {
    scope: basis.scope,
    evidence: {
      repositoryId: identity.repositoryId,
      worktreeId: identity.worktreeId,
      scopeKey: basis.scope.scopeKey,
      definitionDigest: basis.scope.definitionDigest,
      closureDigest: basis.scope.closureDigest,
      inventoryFingerprint,
      overlayFingerprint: overlay.fingerprint,
      extractorSet:
        overlay.changed.size === 0 && overlay.files.length === 0
          ? basis.committedExtractorSet
          : extractorSetIdentity(files, languagePacks),
      policyFingerprint: reuseEnvironment.fingerprint,
      observedCommit: identity.headCommit,
      catalogFingerprint: basis.catalogFingerprint,
    } satisfies CodeGraphScopeApplicabilityEvidence,
  };
});
