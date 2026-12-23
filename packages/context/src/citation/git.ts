/**
 * Code citations from Git alone, for a runtime whose code graph is off. A citation names a path, a commit and the Git
 * blob of the file, in the same wire shape and with the same content hash as a graph citation, so each mode can
 * validate the citations that the other mode wrote.
 */
import {Array as EffectArray, DateTime, Effect, FileSystem, Path} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {codeGraphCitationSourceKey, readCodeGraphCitationSources} from '@threadnote/graph/citation/source';
import {codeGraphCommittedContentHash} from '@threadnote/graph/content_identity';
import {
  inspectContainedStableRegularFile,
  materializeContainedStableRegularFile,
} from '@threadnote/graph/inventory/contained_file';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import type {RepositoryIdentity} from '@threadnote/graph/types';
import {
  createMemoryCodeCitation,
  GIT_CITATION_EXTRACTOR_SET,
  MEMORY_CODE_CITATION_VERSION,
  type MemoryCodeCitationV1,
} from '@threadnote/memory/code/citation';
import {runCommandEffect} from '@threadnote/platform/command';
import {expandPath} from '@threadnote/platform/paths';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {requireWorkset} from '@threadnote/workspace/manifest';
import type {
  ContextBriefCitationValidationReceiptV2,
  ContextBriefMemoryCitationValidationV2,
  ContextBriefScopeV1,
  ContextHealthCitationSubjectV1,
} from '../types.js';
import {
  CITED_SOURCE_MAXIMUM_BYTES,
  citedSpanSource,
  citedTextSearch,
  findCitedSpan,
  isCitedSpan,
  type CitedSpanBudget,
} from './declaration.js';
import {
  citationEvidenceSource,
  citationSourceExcerpt,
  lastCoveredSymbolLine,
  type ContextHealthCitationSourceExcerptV1,
} from './evidence_excerpt.js';
import {CONTEXT_BRIEF_MAXIMUM_CITATION_VALIDATIONS, receipt, unknownReceipt} from './receipt.js';

const GIT_CITATION_TIMEOUT_MILLISECONDS = 10_000;

/** The blob id fills the snapshot field of the citation schema. No graph snapshot has this id. */
const gitSnapshotId = (blobId: string) => `cgsn_${EffectString.slice(0, 40)(blobId)}`;

/** The Git blob ids of regular files at a commit. An absent path has no entry. */
const committedBlobIds = Effect.fn('gitCitation.committedBlobIds')(function* (
  root: string,
  commit: string,
  paths: readonly string[],
) {
  const listed = yield* runCommandEffect(
    'git',
    ['-C', root, '--literal-pathspecs', 'ls-tree', '-z', '--full-tree', commit, '--', ...paths],
    {maxOutputBytes: 1_048_576, timeoutMs: GIT_CITATION_TIMEOUT_MILLISECONDS},
  );
  return new Map(
    EffectArray.flatMap(EffectString.split('\0')(listed.stdout), entry => {
      const match = /^100(?:644|755) blob ([0-9a-f]+)\t(.+)$/su.exec(entry);
      return match === null ? [] : [[match[2], match[1]] as const];
    }),
  );
});

/**
 * The blob ids of a readable regular file: with the content filters of Git, and of its plain bytes. A file that was
 * committed before its filters (for example with CRLF line endings) is unchanged when only the plain id matches.
 */
type WorktreeFile =
  {readonly blobId: string; readonly plainBlobId: string} | {readonly blobId?: undefined; readonly missing: boolean};

/** The blob id to record for a file: the committed one when the file still has that content. */
const observedBlobId = (file: WorktreeFile | undefined, committed: string | undefined) =>
  file?.blobId !== undefined && file.plainBlobId === committed ? committed : file?.blobId;

/** True also when a parent directory is now a file. */
const isMissing = (fs: FileSystem.FileSystem, path: Path.Path, target: string): Effect.Effect<boolean> =>
  fs.exists(target).pipe(
    Effect.map(exists => !exists),
    Effect.catch(() =>
      fs.stat(path.dirname(target)).pipe(
        Effect.map(parent => parent.type !== 'Directory'),
        Effect.catch(() => isMissing(fs, path, path.dirname(target))),
      ),
    ),
  );

const worktreeFiles = Effect.fn('gitCitation.worktreeFiles')(function* (root: string, paths: readonly string[]) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const inspected = yield* Effect.forEach(
    paths,
    relative =>
      inspectContainedStableRegularFile(fs, path, root, relative).pipe(
        Effect.as('present' as const),
        Effect.catch(() =>
          isMissing(fs, path, path.join(root, relative)).pipe(
            Effect.map(missing => (missing ? ('missing' as const) : ('unreadable' as const))),
          ),
        ),
        Effect.map(state => ({relative, state})),
      ),
    {concurrency: 4},
  );
  const present = EffectArray.flatMap(inspected, ({relative, state}) => (state === 'present' ? [relative] : []));
  const hash = (...options: readonly string[]) =>
    present.length === 0
      ? Effect.succeed([])
      : runCommandEffect('git', ['-C', root, 'hash-object', ...options, '--', ...present], {
          maxOutputBytes: 1_048_576,
          timeoutMs: GIT_CITATION_TIMEOUT_MILLISECONDS,
        }).pipe(Effect.map(result => EffectString.split(/\r?\n/u)(result.stdout)));
  const [hashed, plain] = yield* Effect.all([hash(), hash('--no-filters')], {concurrency: 2});
  const blobIds = new Map(
    EffectArray.map(present, (relative, index) => [
      relative,
      {blobId: hashed[index] ?? '', plainBlobId: plain[index] ?? ''},
    ]),
  );
  return new Map(
    EffectArray.map(inspected, ({relative, state}): readonly [string, WorktreeFile] => {
      const ids = blobIds.get(relative);
      return [relative, ids?.blobId && ids.plainBlobId ? ids : {missing: state === 'missing'}];
    }),
  );
});

/** The cited files in request order. A path without a regular file comes back in `unresolved`. */
export const captureGitCodeCitations = Effect.fn('gitCitation.capture')(function* (
  callerCwd: string,
  paths: readonly string[],
  deliveredCommit?: string,
) {
  const identity = yield* resolveRepositoryIdentity(callerCwd);
  const commit = deliveredCommit ?? identity.headCommit;
  const unborn = /^0+$/u.test(commit);
  const committed = unborn ? new Map<string, string>() : yield* committedBlobIds(identity.repoRoot, commit, paths);
  const files =
    deliveredCommit === undefined ? yield* worktreeFiles(identity.repoRoot, paths) : new Map<string, WorktreeFile>();
  const citations: MemoryCodeCitationV1[] = [];
  const unresolved: string[] = [];
  for (const path of paths) {
    const blobId =
      deliveredCommit !== undefined ? committed.get(path) : observedBlobId(files.get(path), committed.get(path));
    if (blobId === undefined) {
      unresolved.push(path);
      continue;
    }
    citations.push(
      yield* Effect.try(() =>
        createMemoryCodeCitation({
          extractorSet: GIT_CITATION_EXTRACTOR_SET,
          fileContentHash: {algorithm: 'sha256', value: codeGraphCommittedContentHash(identity.objectFormat, blobId)},
          path,
          repositoryId: identity.repositoryId,
          repositoryIdentityKind: identity.remoteIdentity ? 'remote' : 'local',
          sourceCommit: commit,
          sourceDirty: committed.get(path) !== blobId,
          sourceSnapshotId: gitSnapshotId(blobId),
          target: {kind: 'file'},
          version: MEMORY_CODE_CITATION_VERSION,
        }),
      ),
    );
  }
  return {citations, identity, unresolved};
});

/** The checkouts that a scope can read, by repository. Two checkouts of one repository in a workset are ambiguous. */
const scopeCheckouts = Effect.fn('gitCitation.scopeCheckouts')(function* (
  config: RuntimeConfig,
  scope: ContextBriefScopeV1,
) {
  const directories =
    scope.kind === 'repository'
      ? [scope.callerCwd]
      : yield* Effect.forEach((yield* requireWorkset(config.manifestPath, scope.name)).projects, project =>
          expandPath(project.path),
        );
  const identities = yield* Effect.forEach(directories, cwd => resolveRepositoryIdentity(cwd).pipe(Effect.option), {
    concurrency: 4,
  });
  const checkouts = new Map<string, RepositoryIdentity | 'ambiguous'>();
  for (const identity of EffectArray.getSomes(identities)) {
    const known = checkouts.get(identity.repositoryId);
    checkouts.set(
      identity.repositoryId,
      known === undefined || (known !== 'ambiguous' && known.repoRoot === identity.repoRoot) ? identity : 'ambiguous',
    );
  }
  return checkouts;
});

/** One read of a cited file: the plain SHA-256 of its bytes, and its text when a function link needs it. */
const readWorktreeSource = Effect.fn('gitCitation.readWorktreeSource')(function* (
  root: string,
  relative: string,
  withText: boolean,
  budget?: CitedSpanBudget,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* materializeContainedStableRegularFile(
    fs,
    path,
    root,
    relative,
    size => !withText || size > CITED_SOURCE_MAXIMUM_BYTES,
  ).pipe(
    Effect.map(({bytes, contentHash}) => ({
      contentHash,
      spans: bytes === undefined ? undefined : citedSpanSource(bytes, budget),
    })),
    Effect.orElseSucceed(() => undefined),
  );
});

const hasCitedContent = (
  {objectFormat}: RepositoryIdentity,
  file: {readonly blobId: string; readonly plainBlobId: string},
  citation: MemoryCodeCitationV1,
) =>
  EffectArray.some(
    [file.blobId, file.plainBlobId],
    blobId => codeGraphCommittedContentHash(objectFormat, blobId) === citation.fileContentHash.value,
  );

const checkRepositoryCitations = Effect.fn('gitCitation.checkRepository')(function* (
  identity: RepositoryIdentity,
  citations: readonly MemoryCodeCitationV1[],
  observedAt: string,
  budget?: CitedSpanBudget,
) {
  const byPath = EffectRecord.toEntries(EffectArray.groupBy(citations, citation => citation.path));
  const files = yield* worktreeFiles(
    identity.repoRoot,
    EffectArray.map(byPath, ([path]) => path),
  );
  const hasSymbol = EffectArray.some(citations, citation => citation.target.kind === 'symbol');
  const check = Effect.fn('gitCitation.checkFile')(function* (
    path: string,
    fileCitations: readonly MemoryCodeCitationV1[],
  ) {
    const file = files.get(path);
    // Files are read only when their Git blob changed, and one time for all their citations.
    const readSource = yield* Effect.cached(
      readWorktreeSource(
        identity.repoRoot,
        path,
        EffectArray.some(fileCitations, citation => citation.target.kind === 'symbol'),
        budget,
      ),
    );
    return yield* Effect.forEach(fileCitations, citation =>
      Effect.gen(function* () {
        const {target} = citation;
        const result = (
          status: 'changed' | 'deleted' | 'exact',
          reason: 'exact' | 'source-changed' | 'source-deleted',
          blobId: string,
          observedSpan = status === 'exact' && target.kind === 'symbol' ? target.span : undefined,
        ) =>
          receipt(
            citation,
            {commit: identity.headCommit, id: gitSnapshotId(blobId)},
            status,
            reason,
            {
              candidateCount: status === 'deleted' ? 0 : 1,
              coverage: 'current-complete',
              ...(status === 'deleted' ? {} : {observedPath: citation.path}),
              ...(observedSpan === undefined ? {} : {observedSpan}),
              strategy: 'file-path',
            },
            observedAt,
          );
        const checked = (value: ContextBriefCitationValidationReceiptV2) => [citation, value] as const;
        if (file?.blobId === undefined)
          return checked(
            file?.missing === true
              ? result('deleted', 'source-deleted', identity.headCommit)
              : unknownReceipt(citation, 'validation-error', observedAt),
          );
        if (hasCitedContent(identity, file, citation)) return checked(result('exact', 'exact', file.blobId));
        const source = yield* readSource;
        // Citations from before the Git blob hash hold the plain SHA-256 of an uncommitted file.
        if (source?.contentHash === citation.fileContentHash.value)
          return checked(result('exact', 'exact', file.blobId));
        if (target.kind === 'file') return checked(result('changed', 'source-changed', file.blobId));
        if (source?.spans === undefined) return checked(unknownReceipt(citation, 'validation-error', observedAt));
        const found = yield* findCitedSpan(source.spans, target, budget);
        return checked(
          found === 'limit'
            ? unknownReceipt(citation, 'citation-limit', observedAt)
            : found === 'changed'
              ? result('changed', 'source-changed', file.blobId)
              : result('exact', 'exact', file.blobId, found),
        );
      }),
    );
  });
  // One file at a time gives a fixed order, so the same links reach the limit in each check.
  const checked = yield* Effect.forEach(byPath, ([path, fileCitations]) => check(path, fileCitations), {
    concurrency: hasSymbol ? 1 : 4,
  });
  return EffectArray.flatten(checked);
});

/**
 * Compare each cited file with the working tree. A link to a function is exact while the file still has the text of
 * that function, on any lines.
 */
export const validateGitCodeCitations = Effect.fn('gitCitation.validate')(function* (
  config: RuntimeConfig,
  scope: ContextBriefScopeV1,
  candidates: readonly ContextHealthCitationSubjectV1[],
  budget?: CitedSpanBudget,
) {
  const observedAt = DateTime.formatIso(yield* DateTime.now);
  const citations = EffectArray.flatMap(candidates, candidate => candidate.codeCitations);
  if (citations.length === 0) return [] as readonly ContextBriefMemoryCitationValidationV2[];
  const checkouts = yield* scopeCheckouts(config, scope).pipe(
    Effect.orElseSucceed((): Effect.Success<ReturnType<typeof scopeCheckouts>> => new Map()),
  );
  const admitted = EffectArray.groupBy(
    citations.slice(0, CONTEXT_BRIEF_MAXIMUM_CITATION_VALIDATIONS),
    citation => citation.repositoryId,
  );
  const receipts = new Map<MemoryCodeCitationV1, ContextBriefCitationValidationReceiptV2>();
  for (const repositoryCitations of EffectRecord.values(admitted)) {
    const checkout = checkouts.get(repositoryCitations[0].repositoryId);
    const checked =
      checkout === undefined || checkout === 'ambiguous'
        ? EffectArray.map(
            repositoryCitations,
            citation =>
              [
                citation,
                unknownReceipt(
                  citation,
                  checkout === undefined ? 'repository-unavailable' : 'repository-ambiguous',
                  observedAt,
                ),
              ] as const,
          )
        : yield* checkRepositoryCitations(checkout, repositoryCitations, observedAt, budget).pipe(
            Effect.orElseSucceed(() =>
              EffectArray.map(
                repositoryCitations,
                citation => [citation, unknownReceipt(citation, 'validation-error', observedAt)] as const,
              ),
            ),
          );
    for (const [citation, result] of checked) receipts.set(citation, result);
  }
  const validations: readonly ContextBriefMemoryCitationValidationV2[] = EffectArray.flatMap(candidates, candidate =>
    candidate.codeCitations.length === 0
      ? []
      : [
          {
            receipts: EffectArray.map(candidate.codeCitations, (citation): ContextBriefCitationValidationReceiptV2 => {
              const result = receipts.get(citation) ?? unknownReceipt(citation, 'citation-limit', observedAt);
              return {...result, provenance: result.status === 'exact' ? 'current-verified' : 'unverified'};
            }),
            uri: candidate.uri,
          },
        ],
  );
  return validations;
});

/** Current and historical source text of one citation, from the working tree and from the cited commit. */
export const readGitCitationEvidence = Effect.fn('gitCitation.readEvidence')(function* (
  config: RuntimeConfig,
  scope: ContextBriefScopeV1,
  citation: MemoryCodeCitationV1,
  options: {
    readonly maximumBytes?: number;
    readonly maximumLines?: number;
    readonly startLine?: number;
    readonly symbolSpanOnly?: boolean;
    readonly purpose?: 'both' | 'historical' | 'current';
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const checkout = (yield* scopeCheckouts(config, scope)).get(citation.repositoryId);
  const excerpts: ContextHealthCitationSourceExcerptV1[] = [];
  const attemptedSteps: string[] = [];
  const target = citation.target.kind === 'symbol' ? citation.target : undefined;
  const rangeOf = (span = target?.span) => ({
    ...options,
    startLine: options.startLine ?? span?.line ?? 1,
    ...(options.symbolSpanOnly === true && span !== undefined ? {endLine: lastCoveredSymbolLine(span)} : {}),
  });
  if (checkout !== undefined && checkout !== 'ambiguous') {
    if (options.purpose !== 'historical') {
      attemptedSteps.push('current-source');
      const file = (yield* worktreeFiles(checkout.repoRoot, [citation.path])).get(citation.path);
      const bytes =
        file?.blobId === undefined
          ? undefined
          : yield* materializeContainedStableRegularFile(
              fs,
              path,
              checkout.repoRoot,
              citation.path,
              size => size > CITED_SOURCE_MAXIMUM_BYTES,
            ).pipe(
              Effect.map(source => source.bytes),
              Effect.orElseSucceed(() => undefined),
            );
      if (file?.blobId !== undefined && bytes !== undefined) {
        const unchanged = hasCitedContent(checkout, file, citation);
        // In a changed file, a function link shows the lines where its text is now.
        const found = unchanged || target === undefined ? undefined : yield* citedTextSearch(bytes)(target);
        const span = isCitedSpan(found) ? found : target?.span;
        const exact = unchanged || isCitedSpan(found);
        const committed = yield* committedBlobIds(checkout.repoRoot, checkout.headCommit, [citation.path]).pipe(
          Effect.map(blobs => blobs.get(citation.path)),
          Effect.orElseSucceed(() => undefined),
        );
        const blobId = observedBlobId(file, committed) ?? file.blobId;
        // The old lines of a function whose text changed prove nothing.
        const excerpt =
          options.symbolSpanOnly === true && target !== undefined && !exact
            ? undefined
            : citationSourceExcerpt(
                bytes,
                {
                  ...citationEvidenceSource(citation),
                  extractorSet: GIT_CITATION_EXTRACTOR_SET,
                  fileContentHash: codeGraphCommittedContentHash(checkout.objectFormat, blobId),
                  sourceCommit: checkout.headCommit,
                  sourceDirty: committed !== blobId,
                  sourceSnapshotId: gitSnapshotId(blobId),
                },
                'current-verified',
                exact,
                rangeOf(span),
              );
        if (excerpt !== undefined) excerpts.push(excerpt);
      }
    }
    if (options.purpose !== 'current' && !citation.sourceDirty) {
      attemptedSteps.push('exact-clean-git');
      const request = {
        expectedContentHash: citation.fileContentHash.value,
        repositoryPath: citation.path,
        requireBytes: true,
      };
      const sources = yield* readCodeGraphCitationSources({
        commitOnly: true,
        objectFormat: checkout.objectFormat,
        repositoryRoot: checkout.repoRoot,
        retainedBytesLimit: CITED_SOURCE_MAXIMUM_BYTES,
        sourceCommit: citation.sourceCommit,
        sources: [request],
      }).pipe(Effect.orElseSucceed(() => new Map<string, Uint8Array>()));
      const bytes = sources.get(codeGraphCitationSourceKey(request));
      const excerpt =
        bytes === undefined
          ? undefined
          : citationSourceExcerpt(bytes, citationEvidenceSource(citation), 'historical-verified', true, rangeOf());
      if (excerpt !== undefined) excerpts.push(excerpt);
    }
  }
  return {
    attemptedSteps,
    citationId: citation.id,
    coverage:
      excerpts.length > 0
        ? ('available' as const)
        : checkout === 'ambiguous'
          ? ('ambiguous' as const)
          : ('unavailable' as const),
    excerpts,
    generation: 'git',
    routesComplete: true,
  };
});
