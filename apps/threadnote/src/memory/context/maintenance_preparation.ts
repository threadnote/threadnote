import {Array as EffectArray} from 'effect';
import {pipe as EffectArrayPipe} from 'effect';

import {Effect, FileSystem, Option, Path, Result} from 'effect';
import {readCanonicalMutationGeneration} from '@threadnote/store/resource/mutation_generation';
import {resourceIdIsWithin} from '@threadnote/store/resource-id';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {codeGraphEnabled, type RuntimeConfig} from '@threadnote/workspace/config';
import {
  resolveAutomaticSharedMemorySource,
  authorizeAutomaticSharedMemorySource,
} from '../../git_proposal/topic_maintenance_commands.js';
import type {ApprovedSourceDescriptorV1} from '@threadnote/memory/reviewed-support';
import {readSeedManifest, uriSegment} from '@threadnote/workspace/manifest';
import {
  prepareMemoryIdentityAliases,
  resolveMemoryIdentityAliases,
  verifyResolvedMemoryIdentity,
} from '@threadnote/recall/memory/identity';
import {
  prepareAuthoredMemoryRelationTargetIdentities,
  verifyAuthoredMemoryRelationTargetIdentities,
} from '../relations.js';
import {ContextMaintenanceWorkerMode} from './maintenance_worker_mode.js';
import {expandPath} from '@threadnote/platform/paths';
import {
  isAgentArtifactUri,
  isSharedMemoryUri,
  MAX_MEMORY_RELATIONS,
  type MemoryRecord,
} from '@threadnote/memory/document';
import {MAX_MEMORY_CODE_CITATIONS} from '@threadnote/memory/code/citation';
import {
  automaticMaintenanceEvidenceId,
  automaticMaintenanceMemoryScope,
  automaticMaintenanceSections,
  MAX_AUTOMATIC_MAINTENANCE_V2_EVIDENCE,
  type AutomaticMaintenanceEvidenceV1,
  type AutomaticMaintenanceParagraph,
} from '@threadnote/memory/automatic-maintenance';
import {
  MAX_CONSOLIDATION_SOURCES,
  validateConsolidationProvenance,
  validateConsolidationProvenanceV2,
} from '@threadnote/memory/consolidation';
import {prepareMemoryMaintenanceBasis, memoryMaintenanceFragmentSource} from '@threadnote/context/memory_maintenance';
import {citationGraphScopes} from '@threadnote/context/citation/graph_scope';
import {readContextHealthCitationEvidence} from '@threadnote/context/citation_validation';
import {captureMemoryCodeCitations, memoryCodeCitationProjectScopeReceipt} from '@threadnote/context/citation/capture';
import {CodeGraphQueryService} from '@threadnote/graph/query';
import {CodeGraphStore} from '@threadnote/graph/store';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import {
  captureAutomaticCurrentSymbol,
  automaticSymbolSelectorKey,
  automaticSupportedSymbolMatchesExcerpt,
  retainAutomaticApprovedSymbolExcerpt,
  automaticInactiveCodeRootIds,
} from './maintenance_code_capture.js';
import {resolveRelationTarget, resolveMaintenanceRelationPolicy} from './maintenance_policy.js';
import {
  readContextMaintenanceCanonicalRecord,
  type prepareContextMaintenanceInventory,
} from './maintenance_inventory.js';
import {
  AUTOMATIC_PREPARATION_MAPPER,
  AUTOMATIC_PREPARATION_V2_MAX_CANDIDATES,
  selectAutomaticPreparationUris,
  readAutomaticPreparationCursor,
  writeAutomaticPreparationCursor,
  writeAutomaticPreparationFailure,
  writePreparedMemory,
  AutomaticPreparationError,
  type PreparedMemoryV1,
} from './maintenance_preparation_state.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

type InventorySnapshot = Effect.Success<ReturnType<typeof prepareContextMaintenanceInventory>>;
type Candidate = PreparedMemoryV1['candidates'][number];
type Read = PreparedMemoryV1['reads'][number];
/** Transient scheduling projection. It is never persisted or consumed as source authority. */
interface CodeGenerationProjection {
  readonly ignoredEvidenceIds: readonly string[];
  readonly omissions: readonly string[];
}
interface AutomaticCodeEvidence {
  readonly evidence: AutomaticMaintenanceEvidenceV1[];
  readonly candidates: Candidate[];
  readonly reads: Read[];
  readonly omissions: string[];
  readonly searchedScopes: string[];
  readonly generation?: CodeGenerationProjection;
}

const hash = (value: unknown) => sha256HexSync(JSON.stringify(value));
const RELATED_SOURCE_BUDGET = 8;
const SOURCE_SELECTOR_BUDGET = RELATED_SOURCE_BUDGET + MAX_CONSOLIDATION_SOURCES + MAX_MEMORY_RELATIONS;

function sharedMemoryScopeSegment(uri: string): string | undefined {
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- Native split indexing preserves the optional URI segment boundary.
  return uri.split('/shared/')[1]?.split('/')[0];
}

/** Match public memory reads, narrowed to the already eligible team for a shared target. */
export function automaticMemorySourceUriScopes(config: RuntimeConfig, record: MemoryRecord): readonly string[] {
  const root = `threadnote://user/${uriSegment(config.user)}/memories`;
  return [
    isSharedMemoryUri(record.uri)
      ? `${root}/shared/${Effect2.pipe(Effect2.pipe(record.uri, EffectString.split('/shared/'))[1], EffectString.split('/'))[0]}`
      : root,
  ];
}

/** Meaning-bearing policy only: incidental timestamps and other assessments cannot recursively churn support. */
export function automaticPreparationMemoryContext(record: MemoryRecord) {
  const m = record.metadata;
  return {
    uri: record.uri,
    memoryId: m.memoryId,
    kind: m.kind,
    status: m.status,
    project: m.project,
    schemaVersion: m.schemaVersion,
    authority: m.authority,
    trust: m.trust,
    visibility: m.visibility,
    owner: m.owner,
    validFrom: m.validFrom,
    validTo: m.validTo,
    workspaceScope: m.workspaceScope,
    citationErrors: m.citationErrors,
    consolidationError: m.consolidationError,
    topicMaintenanceError: m.topicMaintenanceError,
    sourceEvidenceError: m.sourceEvidenceError,
    obsidianEvidenceError: m.obsidianEvidenceError,
    supersedes: m.supersedes,
  };
}

function preservedOrigin(record: MemoryRecord): PreparedMemoryV1['origin'] {
  const receipt = record.metadata.consolidation;
  if (!receipt) return undefined;
  if (receipt.version === 2) validateConsolidationProvenanceV2(receipt, record.body);
  else validateConsolidationProvenance(receipt, record.body);
  return {receiptHash: hash(receipt), receipt};
}

function reviewedOriginSupports(origin: PreparedMemoryV1['origin']) {
  const receipt = origin?.receipt.version === 2 ? origin.receipt.origin : origin?.receipt;
  return receipt
    ? EffectArrayPipe(receipt.reviews, __effectFlatMapValues =>
        EffectArray.flatMap(__effectFlatMapValues, (review, __effectFlatMapIndex) =>
          __effectFlatMapIndex in __effectFlatMapValues ? review.supports : [],
        ),
      ).sort((a, b) => Effect2.pipe(a.sourceUri, EffectString.localeCompare(b.sourceUri)) || a.fragment - b.fragment)
    : [];
}

/** Select references only; each reader still authorizes and fences distinct canonical sources. */
export function selectAutomaticMemorySourceReferences(record: MemoryRecord) {
  const origin = preservedOrigin(record);
  const original = origin?.receipt.version === 2 ? origin.receipt.origin : origin?.receipt;
  const refs = [
    ...new Set([
      ...EffectArrayPipe(record.metadata.reviewedSupport?.active.sources ?? [], __effectFlatMapValues =>
        EffectArray.flatMap(__effectFlatMapValues, (entry, __effectFlatMapIndex2) =>
          __effectFlatMapIndex2 in __effectFlatMapValues
            ? entry.source.kind === 'memory'
              ? [entry.source.uri]
              : []
            : [],
        ),
      ).sort(),
      ...EffectArray.map(reviewedOriginSupports(origin), support => support.sourceUri),
      ...EffectArray.map(original?.sources ?? [], source => source.uri).sort(),
      ...EffectArray.map(record.metadata.relations ?? [], relation => relation.uri).sort(),
    ]),
  ];
  // Reviewed-origin references are a subset of the validated receipt's source vector.
  return {
    refs: refs.slice(0, SOURCE_SELECTOR_BUDGET),
    omittedSources: Math.max(0, refs.length - SOURCE_SELECTOR_BUDGET),
  };
}

function codeRelevantRevision(candidates: readonly Candidate[], evidenceId: string, symbol: boolean) {
  return EffectArray.flatMap(candidates, (candidate, __effectFlatMapIndex) => {
    if (!(__effectFlatMapIndex in candidates)) return [];
    const excerpt = candidate.excerpt;
    if (candidate.evidenceId !== evidenceId || excerpt?.provenance !== 'current-verified') return [];
    return [
      {
        repositoryId: excerpt.source.repositoryId,
        path: excerpt.source.path,
        sourceDirty: excerpt.source.sourceDirty,
        // A bounded prefix cannot prove unchanged cited support; use the already verified full file hash.
        contentHash:
          symbol && !excerpt.truncated && excerpt.supportsCitation ? excerpt.excerptHash : excerpt.fileBytesHash,
        truncated: excerpt.truncated,
        supportsCitation: excerpt.supportsCitation,
      },
    ];
  }).sort((a, b) => Effect2.pipe(JSON.stringify(a), EffectString.localeCompare(JSON.stringify(b))));
}

/** Pure projection. Exact text reuse is a provisional mapping; relations and search ranks never imply entailment. */
export function prepareAutomaticMemory(
  record: MemoryRecord,
  input: {
    readonly sources?: readonly MemoryRecord[];
    readonly evidence?: readonly AutomaticMaintenanceEvidenceV1[];
    readonly candidates?: readonly Candidate[];
    readonly reads?: readonly Read[];
    readonly scopeRevision: string;
    readonly searchedScopes?: readonly string[];
    readonly omissions?: readonly string[];
    readonly omittedSources?: number;
    readonly generation?: CodeGenerationProjection;
  },
): PreparedMemoryV1 {
  const omissions = [...(input.omissions ?? [])];
  const generationOmissions = [...(input.generation?.omissions ?? omissions)];
  const ignoredEvidenceIds = new Set(input.generation?.ignoredEvidenceIds ?? []);
  const omit = (reason: string, evidenceId?: string) => {
    omissions.push(reason);
    if (evidenceId === undefined || !ignoredEvidenceIds.has(evidenceId)) generationOmissions.push(reason);
  };
  let omittedSources = input.omittedSources ?? 0;
  const origin = preservedOrigin(record);
  const originSupports = reviewedOriginSupports(origin);
  const originUris = new Set(EffectArray.map(originSupports, support => support.sourceUri));
  const evidence = [...prepareMemoryMaintenanceBasis(record).assessment.evidence];
  for (const item of input.evidence ?? []) {
    const index = Option.getOrElse(
      EffectArray.findFirstIndex(evidence, prior => prior.id === item.id),
      () => -1,
    );
    if (index < 0) evidence.push(item);
    else evidence[index] = item;
  }
  const candidates = [...(input.candidates ?? [])];
  const evidenceBudget = record.metadata.reviewedSupport
    ? MAX_AUTOMATIC_MAINTENANCE_V2_EVIDENCE
    : MAX_MEMORY_CODE_CITATIONS;
  const candidateBudget = record.metadata.reviewedSupport ? AUTOMATIC_PREPARATION_V2_MAX_CANDIDATES : 16;
  const sourceContexts: unknown[] = [];
  const sections = automaticMaintenanceSections(record.body);
  if (!sections) omit('target-paragraph-bounds');
  for (const source of [...(input.sources ?? [])].sort(
    (a, b) =>
      Number(originUris.has(b.uri)) - Number(originUris.has(a.uri)) ||
      Effect2.pipe(a.uri, EffectString.localeCompare(b.uri)),
  )) {
    const sourceSections = automaticMaintenanceSections(source.body);
    if (!sourceSections) {
      omit('source-paragraph-bounds');
      omittedSources++;
      continue;
    }
    sourceContexts.push(automaticPreparationMemoryContext(source));
    const preferred: number[] = [];
    const receipt = origin?.receipt.version === 2 ? origin.receipt.origin : origin?.receipt;
    for (const support of EffectArray.filter(
      originSupports,
      (item, __effectArrayIndex) => __effectArrayIndex in originSupports && item.sourceUri === source.uri,
    )) {
      const captured = Effect2.Option.getOrUndefined(
        Effect2.Option.map(Effect2.Option.fromNullishOr(receipt), __effectReceipt =>
          Effect2.Option.getOrUndefined(
            EffectArray.findFirst(__effectReceipt.sources, item => item.uri === support.sourceUri),
          ),
        ),
      )?.fragments[support.fragment];
      if (captured !== undefined && sourceSections[support.fragment] === captured) preferred.push(support.fragment);
      else {
        const matches = EffectArray.flatMap(sourceSections, (text, ordinal) =>
          ordinal in sourceSections ? (text === captured ? [ordinal] : []) : [],
        );
        if (matches.length === 1) preferred.push(matches[0]);
        else {
          omit(matches.length ? 'origin-current-fragment-ambiguous' : 'origin-current-fragment-unresolved');
          if (support.fragment < sourceSections.length) preferred.push(support.fragment);
        }
      }
    }
    const ordinals = [...new Set([...preferred, ...sourceSections.keys()])];
    for (const ordinal of ordinals) {
      const text = sourceSections[ordinal];
      const descriptor = memoryMaintenanceFragmentSource(source, ordinal);
      const id = automaticMaintenanceEvidenceId(descriptor);
      const existing = Option.getOrElse(
        EffectArray.findFirstIndex(evidence, item => item.id === id),
        () => -1,
      );
      if ((existing < 0 && evidence.length >= evidenceBudget) || candidates.length >= candidateBudget) {
        omit('evidence-budget');
        omittedSources++;
        break;
      }
      if (existing >= 0) {
        evidence[existing] = {...evidence[existing], availability: 'available'};
        candidates.push({evidenceId: id, text});
        continue;
      }
      evidence.push({
        id,
        source: descriptor,
        scope: automaticMaintenanceMemoryScope(source.uri),
        authority: 'provisional',
        availability: 'available',
      });
      candidates.push({evidenceId: id, text});
    }
  }
  const inferences = EffectArray.map(sections ?? [], (section, ordinal) => {
    const ids = EffectArray.map(
      EffectArray.filter(
        candidates,
        (candidate, __effectArrayIndex4) =>
          __effectArrayIndex4 in candidates &&
          candidate.text === section &&
          EffectArray.some(
            evidence,
            item =>
              item.id === candidate.evidenceId && item.source.kind === 'memory' && item.availability === 'available',
          ),
      ),
      candidate => candidate.evidenceId,
    );
    const approved = record.metadata.reviewedSupport?.active.paragraphs[ordinal];
    const retained =
      approved &&
      approved.evidenceIds.length > 0 &&
      EffectArray.every(approved.evidenceIds, id => {
        const descriptor = Option.getOrUndefined(
          EffectArray.findFirst(record.metadata.reviewedSupport!.active.sources, source => source.id === id),
        );
        if (!descriptor) return false;
        return EffectArray.some(candidates, candidate => {
          if (candidate.evidenceId !== id) return false;
          if (descriptor.source.kind === 'memory')
            return (
              EffectArray.some(evidence, item => item.id === id && item.availability === 'available') &&
              sha256HexSync(candidate.text) === descriptor.source.fragment.hash
            );
          if (descriptor.source.kind === 'code')
            return (
              candidate.excerpt?.provenance === 'current-verified' &&
              candidate.excerpt.supportsCitation &&
              !candidate.excerpt.truncated &&
              (candidate.excerpt.source.fileContentHash === descriptor.source.citation.fileContentHash.value ||
                candidate.excerpt.fileBytesHash === descriptor.source.citation.fileContentHash.value) &&
              candidate.excerpt.source.sourceDirty === descriptor.source.citation.sourceDirty
            );
          return false;
        });
      });
    return {
      ordinal,
      role: 'unknown' as const,
      support: retained ? approved.support : ids.length ? ('direct' as const) : ('unresolved' as const),
      currentEvidenceIds: retained ? approved.evidenceIds : [...new Set(ids)].sort(),
    };
  });
  if (
    record.metadata.citationErrors?.length ||
    record.metadata.consolidationError ||
    record.metadata.sourceEvidenceError
  )
    omit('malformed-recorded-evidence');
  for (const candidate of candidates) {
    const excerpt = candidate.excerpt;
    if (
      excerpt?.provenance !== 'current-verified' ||
      !EffectArray.some(evidence, item => item.id === candidate.evidenceId && item.source.kind === 'code')
    )
      continue;
    if (excerpt.truncated) omit('current-code-excerpt-truncated', candidate.evidenceId);
    if (!excerpt.supportsCitation) omit('current-code-citation-unsupported', candidate.evidenceId);
  }
  const uniqueOmissions = [...new Set(omissions)].sort();
  omittedSources += EffectArray.filter(
    evidence,
    (item, __effectArrayIndex) => __effectArrayIndex in evidence && item.availability !== 'available',
  ).length;
  const assessment = prepareMemoryMaintenanceBasis(record, {
    readOnly: isSharedMemoryUri(record.uri) || record.metadata.visibility === 'external',
    evidence,
    inferences,
    coverage: {
      outcome: uniqueOmissions.length || omittedSources ? 'partial' : 'complete',
      scope: input.searchedScopes?.length ? 'bounded-search' : evidence.length ? 'recorded-only' : 'none',
      searchedScopes: [...new Set(input.searchedScopes ?? [])].sort(),
      omittedSources,
    },
  }).assessment;
  // Evidence IDs include whole canonical hashes. Generation suppression instead binds selected text and relevant policy.
  const semanticEvidence = EffectArray.map(
    EffectArrayPipe(assessment.evidence, __effectArrayValues =>
      EffectArray.filter(
        __effectArrayValues,
        (item, __effectArrayIndex3) => __effectArrayIndex3 in __effectArrayValues && !ignoredEvidenceIds.has(item.id),
      ),
    ),
    item => {
      const candidate = Option.getOrUndefined(EffectArray.findFirst(candidates, entry => entry.evidenceId === item.id));
      const source = item.source;
      return {
        availability: item.availability,
        authority: item.authority,
        scope: item.scope,
        source:
          source.kind === 'memory'
            ? {
                kind: source.kind,
                uri: source.uri,
                memoryId: source.memoryId,
                fragment: {ordinal: source.fragment.ordinal, hash: source.fragment.hash},
              }
            : source.kind === 'code'
              ? {
                  kind: source.kind,
                  repositoryId: source.citation.repositoryId,
                  path: source.citation.path,
                  target: source.citation.target.kind === 'symbol' ? source.citation.target.qualifiedName : 'file',
                  current: codeRelevantRevision(candidates, item.id, source.citation.target.kind === 'symbol'),
                }
              : source,
        textHash: source.kind !== 'code' && candidate ? sha256HexSync(candidate.text) : null,
      };
    },
  ).sort((a, b) => Effect2.pipe(JSON.stringify(a), EffectString.localeCompare(JSON.stringify(b))));
  const relevantRevision = hash({
    mapper: AUTOMATIC_PREPARATION_MAPPER,
    target: automaticPreparationMemoryContext(record),
    body: assessment.target.bodyHash,
    relations: [...(record.metadata.relations ?? [])].sort((a, b) =>
      Effect2.pipe(JSON.stringify(a), EffectString.localeCompare(JSON.stringify(b))),
    ),
    preparation: assessment.preparation,
    origin: origin?.receiptHash,
    scopeRevision: input.scopeRevision,
    sources: sourceContexts,
    semanticEvidence,
    omissions: [...new Set(generationOmissions)].sort(),
    paragraphs: EffectArray.map(assessment.paragraphs, p => ({
      ordinal: p.ordinal,
      hash: p.hash,
      role: p.role,
      roleAuthority: p.roleAuthority,
      support: p.currentSupport,
      scope: p.scope,
      validity: p.validity,
    })),
  });
  const paragraphs: readonly AutomaticMaintenanceParagraph[] = assessment.paragraphs;
  return {
    version: 1,
    mapper: AUTOMATIC_PREPARATION_MAPPER,
    assessment,
    reads: [...(input.reads ?? [{uri: record.uri, hash: sha256HexSync(record.content)}])].sort((a, b) =>
      Effect2.pipe(a.uri, EffectString.localeCompare(b.uri)),
    ),
    scopeRevision: input.scopeRevision,
    relevantRevision,
    candidates,
    ...(origin ? {origin} : {}),
    omissions: uniqueOmissions,
    state: EffectArray.some(paragraphs, p => p.role === 'unknown' || p.currentSupport === 'unresolved')
      ? 'waiting-mapping'
      : 'assessed',
  };
}

export const readAutomaticCodeEvidence = Effect.fn('automaticPreparation.readCodeEvidence')(function* (
  config: RuntimeConfig,
  record: MemoryRecord,
  configuredRoot: string | undefined,
) {
  const evidence: AutomaticMaintenanceEvidenceV1[] = [];
  const candidates: Candidate[] = [];
  const reads: Read[] = [];
  const omissions: string[] = [];
  const searchedScopes: string[] = [];
  const query = yield* Effect.serviceOption(CodeGraphQueryService);
  if (Option.isNone(query)) {
    const unavailable: AutomaticCodeEvidence = {
      evidence,
      candidates,
      reads,
      omissions: ['code-service-unavailable'],
      searchedScopes,
    };
    return unavailable;
  }
  // Recorded repository routes are independent of configured uncited discovery roots.
  const citations = [...(record.metadata.codeCitations ?? [])];
  for (const descriptor of record.metadata.reviewedSupport?.active.sources ?? []) {
    const source = descriptor.source;
    if (source.kind === 'code' && !EffectArray.some(citations, citation => citation.id === source.citation.id))
      citations.push(source.citation);
  }
  const recordedIds = new Set(EffectArray.map(citations, citation => citation.id));
  const roots = record.metadata.codeCitations ?? [];
  const active = EffectArrayPipe(record.metadata.reviewedSupport?.active.sources ?? [], __effectFlatMapValues =>
    EffectArray.flatMap(__effectFlatMapValues, (descriptor, __effectFlatMapIndex2) =>
      __effectFlatMapIndex2 in __effectFlatMapValues
        ? descriptor.source.kind === 'code'
          ? [descriptor.source.citation]
          : []
        : [],
    ),
  );
  const activeIds = new Set(EffectArray.map(active, citation => citation.id));
  const ignoredRootIds = new Set<string>();
  const readOmissions = new Map<string, string[]>();
  if (
    codeGraphEnabled(config) &&
    citations.length === 0 &&
    configuredRoot &&
    record.metadata.project &&
    config.manifestSource !== 'bundled-example'
  ) {
    const discovered = yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(configuredRoot);
      const status = yield* query.value.status(config.agentContextHome, root, {
        project: record.metadata.project,
        manifestPath: config.manifestPath,
        requestMaintenance: false,
        observeWorktree: true,
      });
      if (
        status.stale ||
        status.freshness !== 'current' ||
        !status.readySnapshot ||
        status.projectCoverage?.project !== record.metadata.project
      ) {
        omissions.push('code-graph-not-ready');
        return [];
      }
      const selector = Effect2.pipe(
        EffectArray.join(
          EffectArray.map([...(record.metadata.topic ?? record.body)], character =>
            Effect2.pipe(
              character,
              EffectString.charCodeAt(0),
              Effect2.Option.getOrElse(() => NaN),
            ) < 32 ||
            Effect2.pipe(
              character,
              EffectString.charCodeAt(0),
              Effect2.Option.getOrElse(() => NaN),
            ) === 127
              ? ' '
              : character,
          ),
          '',
        ),
        EffectString.trim,
        EffectString.slice(0, 512),
      );
      if (!selector) {
        omissions.push('code-query-empty');
        return [];
      }
      const store = yield* CodeGraphStore;
      // General graph queries can embed lexical misses. Use its bounded lexical primitive under a ready-snapshot
      // lease, then let existing exact-current capture fence repository, project, source bytes and symbol identity.
      const groups = yield* store.withSession(
        status.databasePath,
        Effect.acquireUseRelease(
          store.acquireSnapshotLease(status.databasePath, status.readySnapshot.id, 60_000),
          () => store.searchSymbolsMany(status.databasePath, status.readySnapshot!.id, [selector], 3),
          token => store.releaseSnapshotLease(status.databasePath, token).pipe(Effect.ignore),
        ),
      );
      const nodes = groups.flat();
      searchedScopes.push(`project:${record.metadata.project}`);
      omissions.push('bounded-code-search');
      if (status.projectCoverage?.completeness !== 'complete') omissions.push('project-coverage-partial');
      if (!nodes.length) return [];
      const captured = yield* captureMemoryCodeCitations(config, {
        callerCwd: root,
        project: record.metadata.project,
        expectedCallerIdentity: status.identity,
        expectedProjectScope: memoryCodeCitationProjectScopeReceipt(status) ?? {kind: 'full'},
        planOnly: true,
        refs: EffectArray.map(nodes.slice(0, 3), node => node.id),
      });
      return [...captured];
    }).pipe(
      Effect.orElseSucceed(() => {
        omissions.push('code-discovery-unavailable');
        return [];
      }),
    );
    citations.push(...discovered);
  } else if (citations.length === 0) omissions.push('code-project-unbound');
  // Reviewed records may retain eight immutable roots and eight distinct active pins.
  const codeBudget = record.metadata.reviewedSupport ? MAX_MEMORY_CODE_CITATIONS * 2 : 4;
  if (citations.length > codeBudget) omissions.push('code-source-budget');
  const read = citations.slice(0, codeBudget);
  const codeScope = {kind: 'repository' as const, callerCwd: configuredRoot ?? config.agentContextHome};
  const scopeOf =
    read.length === 0
      ? undefined
      : yield* citationGraphScopes(config, codeScope, read).pipe(Effect.orElseSucceed(() => undefined));
  for (const citation of read) {
    const result = yield* readContextHealthCitationEvidence(config, codeScope, citation, {
      maximumBytes: 4096,
      maximumLines: 24,
      symbolSpanOnly: true,
      scopeOf,
    }).pipe(Effect.result);
    const id = automaticMaintenanceEvidenceId({kind: 'code', citation});
    const recorded = recordedIds.has(citation.id);
    const current = Result.isSuccess(result)
      ? Option.getOrUndefined(
          EffectArray.findFirst(result.success.excerpts, item => item.provenance === 'current-verified'),
        )
      : undefined;
    evidence.push({
      id,
      source: {kind: 'code', citation},
      scope: 'repository',
      authority: recorded ? 'recorded' : 'provisional',
      availability: current ? 'available' : 'unknown',
    });
    if (Result.isSuccess(result)) {
      for (const excerpt of result.success.excerpts)
        if (recorded || excerpt.provenance === 'current-verified')
          candidates.push({evidenceId: id, text: excerpt.content, excerpt});
      reads.push({
        uri: `code:${citation.repositoryId}:${citation.id}`,
        hash: hash({
          generation: result.success.generation,
          excerpts: EffectArray.map(result.success.excerpts, excerpt => [
            excerpt.provenance,
            excerpt.fileBytesHash,
            excerpt.excerptHash,
          ]),
        }),
      });
      if (!result.success.routesComplete) readOmissions.set(citation.id, ['code-routes-partial']);
    }
    if (!current)
      readOmissions.set(citation.id, [...(readOmissions.get(citation.id) ?? []), 'current-code-evidence-unavailable']);
  }
  if (citations.length > codeBudget) omissions.push('code-evidence-budget');
  // Historical pins keep their original validation outcome. A declared symbol selector may independently
  // capture a new current pin, including when the historical extractor cannot validate the old symbol.
  const selectors = new Set<string>();
  for (const citation of citations.slice(0, codeBudget)) {
    if (!configuredRoot || citation.target.kind !== 'symbol') continue;
    const selector = automaticSymbolSelectorKey(citation)!;
    if (selectors.has(selector)) continue;
    selectors.add(selector);
    // Proving a retained root irrelevant requires a fresh unique current capture even when its active pin reads.
    const needsFreshRootProof =
      EffectArray.filter(active, pin => automaticSymbolSelectorKey(pin) === selector).length === 1 &&
      EffectArray.some(roots, pin => !activeIds.has(pin.id) && automaticSymbolSelectorKey(pin) === selector);
    // An unrelated commit/snapshot must not replace a still-supported canonical source identity.
    if (
      !needsFreshRootProof &&
      EffectArray.some(candidates, candidate =>
        Boolean(
          candidate.excerpt &&
          EffectArray.some(
            evidence,
            item =>
              item.id === candidate.evidenceId &&
              item.source.kind === 'code' &&
              automaticSymbolSelectorKey(item.source.citation) === selector &&
              automaticSupportedSymbolMatchesExcerpt(item.source.citation, candidate.excerpt!),
          ),
        ),
      )
    )
      continue;
    const current = yield* captureAutomaticCurrentSymbol(
      config,
      configuredRoot,
      citation,
      record.metadata.project,
    ).pipe(Effect.option);
    if (Option.isNone(current) || current.value === undefined) {
      omissions.push('current-symbol-capture-unavailable');
      continue;
    }
    const captured = current.value;
    // Only a genuinely approved active pin can retain its identity across changed graph/extractor context.
    // The independently captured current source must prove every immutable file and typed-symbol field.
    const activeSources = record.metadata.reviewedSupport?.active.sources ?? [];
    const retained = EffectArrayPipe(activeSources, __effectFlatMapValues =>
      EffectArray.flatMap(__effectFlatMapValues, (descriptor, __effectFlatMapIndex) => {
        if (!(__effectFlatMapIndex in __effectFlatMapValues) || descriptor.source.kind !== 'code') return [];
        const approved = descriptor.source.citation;
        const excerpt = retainAutomaticApprovedSymbolExcerpt(approved, captured.citation, captured.excerpt);
        return excerpt ? [{approved, excerpt}] : [];
      }),
    );
    if (retained.length === 1) {
      const {approved, excerpt} = retained[0];
      const approvedId = automaticMaintenanceEvidenceId({kind: 'code', citation: approved});
      const item = Option.getOrUndefined(EffectArray.findFirst(evidence, entry => entry.id === approvedId));
      const read = Option.getOrUndefined(
        EffectArray.findFirst(reads, entry => entry.uri === `code:${approved.repositoryId}:${approved.id}`),
      );
      const ownCandidates = EffectArray.filter(
        candidates,
        (candidate, __effectArrayIndex) => __effectArrayIndex in candidates && candidate.evidenceId === approvedId,
      ).length;
      if (
        item &&
        read &&
        candidates.length - ownCandidates <
          (record.metadata.reviewedSupport ? AUTOMATIC_PREPARATION_V2_MAX_CANDIDATES : 16)
      ) {
        evidence[evidence.indexOf(item)] = {...item, availability: 'available'};
        for (let i = candidates.length - 1; i >= 0; i--)
          if (candidates[i].evidenceId === approvedId) candidates.splice(i, 1);
        candidates.push({evidenceId: approvedId, text: excerpt.content, excerpt});
        reads[reads.indexOf(read)] = {...read, hash: hash({generation: captured.generation, current: excerpt})};
        readOmissions.delete(approved.id);
        for (const id of automaticInactiveCodeRootIds(roots, active, captured.citation, captured.excerpt))
          ignoredRootIds.add(id);
        continue;
      }
    }
    const id = automaticMaintenanceEvidenceId({kind: 'code', citation: captured.citation});
    if (EffectArray.some(evidence, item => item.id === id)) continue;
    if (
      evidence.length >=
        (record.metadata.reviewedSupport ? MAX_AUTOMATIC_MAINTENANCE_V2_EVIDENCE : MAX_MEMORY_CODE_CITATIONS) ||
      candidates.length >= (record.metadata.reviewedSupport ? AUTOMATIC_PREPARATION_V2_MAX_CANDIDATES : 16) ||
      reads.length >= (record.metadata.reviewedSupport ? 32 : 16)
    ) {
      omissions.push('code-evidence-budget');
      continue;
    }
    evidence.push({
      id,
      source: {kind: 'code', citation: captured.citation},
      scope: 'repository',
      authority: 'provisional',
      availability: 'available',
    });
    candidates.push({evidenceId: id, text: captured.excerpt.content, excerpt: captured.excerpt});
    reads.push({
      uri: `code:${captured.citation.repositoryId}:${captured.citation.id}`,
      hash: hash({generation: captured.generation, current: captured.excerpt}),
    });
  }
  // Keep citation attribution until after scheduling projection: another active failure with the same reason remains.
  const generationOmissions = [
    ...omissions,
    ...EffectArray.flatMap(
      EffectArray.filter([...readOmissions], ([id]) => !ignoredRootIds.has(id)),
      ([, reasons]: [string, string[]]) => reasons,
    ),
  ];
  omissions.push(...[...readOmissions.values()].flat());
  const result: AutomaticCodeEvidence = {
    evidence,
    candidates,
    reads,
    omissions,
    searchedScopes,
    generation: {
      ignoredEvidenceIds: EffectArray.map(
        EffectArray.filter(
          evidence,
          (item, __effectArrayIndex2) =>
            __effectArrayIndex2 in evidence &&
            item.source.kind === 'code' &&
            ignoredRootIds.has(item.source.citation.id),
        ),
        item => item.id,
      ),
      omissions: generationOmissions,
    },
  };
  return result;
});

/** Called under the existing maintenance state lock; no provider/model readiness or generation path is referenced. */
export const advanceAutomaticPreparation = Effect.fn('automaticPreparation.advance')(function* <E, R>(
  config: RuntimeConfig,
  snapshot: InventorySnapshot,
  roots: ReadonlyMap<string, string>,
  readCode: (
    record: MemoryRecord,
    root: string | undefined,
  ) => Effect.Effect<Effect.Success<ReturnType<typeof readAutomaticCodeEvidence>>, E, R>,
  options: {readonly project?: string; readonly maxRecords?: number} = {},
) {
  const cursor = yield* readAutomaticPreparationCursor(config, options.project);
  const uris = selectAutomaticPreparationUris(
    EffectArray.map(
      EffectArrayPipe(snapshot.records, __effectArrayValues2 =>
        EffectArray.filter(
          __effectArrayValues2,
          (record, __effectArrayIndex5) =>
            __effectArrayIndex5 in __effectArrayValues2 &&
            record.metadata.status === 'active' &&
            !isAgentArtifactUri(record.uri) &&
            (options.project === undefined || (record.metadata.project ?? 'unscoped') === options.project),
        ),
      ),
      record => record.uri,
    ),
    cursor.lastUri,
    options.maxRecords ?? 1,
  );
  let prepared = 0;
  let failed = 0;
  for (const uri of uris) {
    // Cursor persistence precedes a potentially interrupted read: even a permanently bad target advances fairly.
    yield* writeAutomaticPreparationCursor(config, options.project, uri);
    const attempt = yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const openingGeneration = yield* readCanonicalMutationGeneration(
        fs,
        path,
        config.agentContextHome,
        config.account,
      );
      const target = yield* readContextMaintenanceCanonicalRecord(config, uri);
      if (target.record.metadata.status !== 'active') return;
      const sources: MemoryRecord[] = [];
      const reads: Read[] = [{uri, hash: target.hash}];
      const omissions: string[] = snapshot.complete ? [] : ['inventory-partial'];
      const {refs, omittedSources: omittedSelectors} = selectAutomaticMemorySourceReferences(target.record);
      let omittedSources = omittedSelectors;
      const visited = new Set([uri]);
      if (omittedSelectors) omissions.push('related-source-budget');
      for (const ref of refs) {
        const resolved = resolveRelationTarget(snapshot.records, ref);
        if (resolved.state === 'conflicted') {
          omissions.push('related-source-ambiguous');
          omittedSources++;
          continue;
        }
        const relation = Option.getOrUndefined(
          Option.map(Option.fromNullishOr(target.record.metadata.relations), findArray =>
            Option.getOrUndefined(EffectArray.findFirst(findArray, item => item.uri === ref)),
          ),
        );
        const policy = relation
          ? resolveMaintenanceRelationPolicy(target.record, relation, snapshot.records, snapshot.complete)
          : undefined;
        if (policy?.state === 'ambiguous') {
          omissions.push('related-successor-ambiguous');
          omittedSources++;
          continue;
        }
        if (policy?.successor && (policy.lineage?.length ?? 0) > 2) {
          omissions.push('related-successor-hop-boundary');
          omittedSources++;
          continue;
        }
        const projected = policy?.successor ?? resolved.record;
        if (policy?.successor) omissions.push('related-successor-candidate');
        if (!projected) {
          omissions.push(snapshot.complete ? 'related-source-unavailable' : 'related-source-unknown');
          omittedSources++;
          continue;
        }
        if (visited.has(projected.uri)) continue;
        visited.add(projected.uri);
        if (visited.size - 1 > RELATED_SOURCE_BUDGET) {
          omissions.push('related-source-budget');
          omittedSources++;
          continue;
        }
        if (projected.metadata.status !== 'active') {
          omissions.push('related-source-inactive');
          omittedSources++;
          continue;
        }
        if (
          (target.record.metadata.project ?? '') !== (projected.metadata.project ?? '') ||
          (isSharedMemoryUri(uri) &&
            (!isSharedMemoryUri(projected.uri) ||
              sharedMemoryScopeSegment(uri) !== sharedMemoryScopeSegment(projected.uri))) ||
          projected.metadata.visibility === 'external' ||
          projected.metadata.trust === 'untrusted' ||
          projected.metadata.authority === 'external' ||
          projected.metadata.citationErrors?.length ||
          projected.metadata.consolidationError ||
          projected.metadata.topicMaintenanceError
        ) {
          omissions.push('related-source-policy');
          omittedSources++;
          continue;
        }
        const source = yield* readContextMaintenanceCanonicalRecord(config, projected.uri).pipe(Effect.result);
        if (Result.isFailure(source)) {
          omissions.push('related-source-unreadable');
          omittedSources++;
          continue;
        }
        if (
          JSON.stringify(automaticPreparationMemoryContext(source.success.record)) !==
          JSON.stringify(automaticPreparationMemoryContext(projected))
        ) {
          omissions.push('related-source-changed');
          omittedSources++;
          continue;
        }
        sources.push(source.success.record);
        reads.push({uri: projected.uri, hash: source.success.hash});
      }
      const root = target.record.metadata.project ? roots.get(target.record.metadata.project) : undefined;
      const codeResult = yield* readCode(target.record, root).pipe(Effect.timeoutOption(2_000));
      const code: AutomaticCodeEvidence = Option.getOrElse(codeResult, () => ({
        evidence: [],
        candidates: [],
        reads: [],
        omissions: ['code-evidence-time-boundary'],
        searchedScopes: [],
      }));
      const scopeRevision = hash({
        project: target.record.metadata.project,
        root: root ?? null,
        sourcePolicy: 'same-project-and-shared-team-v1',
        mapper: AUTOMATIC_PREPARATION_MAPPER,
      });
      const result = yield* Effect.try(() =>
        prepareAutomaticMemory(target.record, {
          sources,
          evidence: code.evidence,
          candidates: code.candidates,
          reads: [...reads, ...code.reads],
          scopeRevision,
          searchedScopes: code.searchedScopes,
          omissions: [...omissions, ...code.omissions],
          ...(code.generation
            ? {generation: {...code.generation, omissions: [...omissions, ...code.generation.omissions]}}
            : {}),
          omittedSources,
        }),
      );
      for (const read of reads) {
        const closing = yield* readContextMaintenanceCanonicalRecord(config, read.uri);
        if (closing.hash !== read.hash) return yield* AutomaticPreparationError.make({reason: 'memory-fence-changed'});
      }
      if (code.reads.length) {
        const closingCode = yield* readCode(target.record, root).pipe(Effect.timeoutOption(2_000));
        if (Option.isNone(closingCode) || hash(closingCode.value.reads) !== hash(code.reads))
          return yield* AutomaticPreparationError.make({reason: 'code-fence-changed'});
      }
      if (
        openingGeneration !==
        (yield* readCanonicalMutationGeneration(fs, path, config.agentContextHome, config.account))
      )
        return yield* AutomaticPreparationError.make({reason: 'memory-fence-changed'});
      yield* writePreparedMemory(config, result);
      prepared++;
    }).pipe(Effect.result);
    if (Result.isFailure(attempt)) {
      failed++;
      yield* writeAutomaticPreparationFailure(config, uri, 'target-preparation-unavailable');
    }
  }
  return {attempted: uris.length, prepared, failed, complete: snapshot.complete};
});

/** Keep configured-source preparation out of the scheduler; selected-case refresh retains its existing lane. */
export const prepareAutomaticMaintenance = Effect.fn('automaticPreparation.prepareConfigured')(function* (
  config: RuntimeConfig,
  snapshot: InventorySnapshot,
  options: {readonly project?: string; readonly caseId?: string},
) {
  const manifest = yield* readSeedManifest(config.manifestPath).pipe(Effect.result);
  const roots = new Map<string, string>();
  if (Result.isSuccess(manifest)) {
    for (const project of manifest.success.projects) {
      const root = yield* expandPath(project.path).pipe(Effect.result);
      if (Result.isSuccess(root)) roots.set(project.name, root.success);
    }
  }
  const automaticRoots = new Map(roots);
  if (Result.isSuccess(manifest)) {
    const names = EffectArray.map(manifest.success.projects, project => project.name);
    for (const name of names) if (names.indexOf(name) !== names.lastIndexOf(name)) automaticRoots.delete(name);
  }
  if (options.caseId === undefined)
    yield* advanceAutomaticPreparation(
      config,
      snapshot,
      automaticRoots,
      (record, root) =>
        record.metadata.topicMaintenance
          ? Effect.succeed({
              evidence: [],
              candidates: [],
              reads: [],
              omissions: ['legacy-topic-observation-owned'],
              searchedScopes: [],
            })
          : readAutomaticCodeEvidence(config, record, root),
      {project: options.project, maxRecords: 1},
    );
  return roots;
});

/** Explicit review reconstructs preparation from authorized canonical reads, never from the disposable cache. */
export const readLiveAutomaticPreparation = Effect.fn('automaticPreparation.readLiveReview')(function* (
  config: RuntimeConfig,
  uri: string,
  sourceCwd?: string,
) {
  const target = yield* readContextMaintenanceCanonicalRecord(config, uri);
  const record = target.record;
  if (record.metadata.status !== 'active' || isAgentArtifactUri(uri))
    return yield* AutomaticPreparationError.make({reason: 'memory-fence-changed'});
  const manifest = yield* readSeedManifest(config.manifestPath).pipe(Effect.result);
  let root: string | undefined;
  if (Result.isSuccess(manifest)) {
    const matches = EffectArrayPipe(manifest.success.projects, __effectFilterValues =>
      EffectArray.filter(
        __effectFilterValues,
        (project, __effectFilterIndex) =>
          __effectFilterIndex in __effectFilterValues && project.name === record.metadata.project,
      ),
    );
    if (matches.length === 1) root = yield* expandPath(matches[0].path);
  }
  if (sourceCwd !== undefined) {
    const path = yield* Path.Path;
    if (!path.isAbsolute(sourceCwd)) return yield* AutomaticPreparationError.make({reason: 'code-fence-changed'});
    if (
      root &&
      (yield* (yield* FileSystem.FileSystem).realPath(root)) !==
        (yield* (yield* FileSystem.FileSystem).realPath(sourceCwd))
    )
      return yield* AutomaticPreparationError.make({reason: 'code-fence-changed'});
    root = sourceCwd;
  }
  const {refs, omittedSources: omittedSelectors} = selectAutomaticMemorySourceReferences(record);
  const workerMode = yield* ContextMaintenanceWorkerMode;
  const resolveIdentityAliases = workerMode ? resolveMemoryIdentityAliases : prepareMemoryIdentityAliases;
  const verifyRelationTargetIdentities = workerMode
    ? verifyAuthoredMemoryRelationTargetIdentities
    : prepareAuthoredMemoryRelationTargetIdentities;
  const sources: MemoryRecord[] = [];
  const locators = new Map<string, ApprovedSourceDescriptorV1['locator']>();
  const portableReads = new Map<
    string,
    {
      readonly source: Extract<
        import('@threadnote/memory/automatic-maintenance').AutomaticMaintenanceSourceV1,
        {kind: 'memory'}
      >;
      readonly locator: ApprovedSourceDescriptorV1['locator'];
    }
  >();
  const reads: Read[] = [{uri, hash: target.hash}];
  // Approved paths and authored aliases can name the same source. Resolve the
  // bounded selectors before spending the budget on distinct canonical reads.
  const allowedUriScopes = automaticMemorySourceUriScopes(config, record);
  const relationTarget = (sourceUri: string, source: MemoryRecord) => ({
    content: source.content,
    memoryId: source.metadata.memoryId,
    uri: sourceUri,
    allowedUriScopes,
  });
  const visited = new Set([uri]);
  const liveSources = new Map<string, MemoryRecord>();
  let omittedSources = omittedSelectors;
  const omissions: string[] = omittedSources ? ['related-source-budget'] : [];
  for (const ref of refs) {
    const stored = Option.getOrUndefined(
      Option.map(Option.fromNullishOr(record.metadata.reviewedSupport?.active.sources), findArray2 =>
        Option.getOrUndefined(
          EffectArray.findFirst(findArray2, entry => entry.source.kind === 'memory' && entry.source.uri === ref),
        ),
      ),
    );
    const portable =
      stored?.source.kind === 'memory' && stored.locator
        ? yield* resolveAutomaticSharedMemorySource(config, stored.source, stored.locator)
        : undefined;
    const route = portable
      ? undefined
      : yield* resolveIdentityAliases(config, [ref], allowedUriScopes, {validateNow: true}).pipe(Effect.result);
    if (route && Result.isFailure(route)) {
      omittedSources++;
      omissions.push('related-source-unreadable');
      continue;
    }
    const identity = route && Result.isSuccess(route) ? route.success[0] : undefined;
    const actualUri = portable ? portable.uri : identity!.canonicalUri;
    if (
      !portable &&
      isSharedMemoryUri(uri) &&
      !EffectArray.some(allowedUriScopes, scope => resourceIdIsWithin(actualUri, scope))
    ) {
      omittedSources++;
      omissions.push('related-source-policy');
      continue;
    }
    if (visited.has(actualUri)) {
      const prior = liveSources.get(actualUri);
      if (identity && prior) {
        const verified = yield* verifyResolvedMemoryIdentity(identity, actualUri, prior.content).pipe(Effect.result);
        if (Result.isFailure(verified)) {
          omittedSources++;
          omissions.push('related-source-unreadable');
        }
      }
      continue;
    }
    visited.add(actualUri);
    if (visited.size - 1 > RELATED_SOURCE_BUDGET) {
      omittedSources++;
      omissions.push('related-source-budget');
      continue;
    }
    const selected = portable
      ? Result.succeed({
          record: {...portable.record, uri: ref},
          hash: sha256HexSync(portable.record.content),
          actualUri,
        })
      : yield* readContextMaintenanceCanonicalRecord(config, actualUri).pipe(
          Effect.tap(value => verifyResolvedMemoryIdentity(identity!, actualUri, value.record.content)),
          Effect.map(value => ({...value, actualUri})),
          Effect.result,
        );
    if (Result.isFailure(selected)) {
      omittedSources++;
      omissions.push('related-source-unreadable');
      continue;
    }
    const source = selected.success.record;
    if (source.uri === uri) continue;
    if (
      source.metadata.status !== 'active' ||
      (source.metadata.project ?? '') !== (record.metadata.project ?? '') ||
      source.metadata.visibility === 'external' ||
      source.metadata.trust === 'untrusted' ||
      source.metadata.authority === 'external' ||
      source.metadata.citationErrors?.length ||
      source.metadata.consolidationError ||
      source.metadata.topicMaintenanceError ||
      source.metadata.reviewedSupportError ||
      (isSharedMemoryUri(uri) &&
        (!isSharedMemoryUri(source.uri) || sharedMemoryScopeSegment(uri) !== sharedMemoryScopeSegment(source.uri)))
    ) {
      omittedSources++;
      omissions.push('related-source-policy');
      continue;
    }
    if (
      workerMode &&
      !portable &&
      Result.isFailure(
        yield* verifyRelationTargetIdentities(config, [relationTarget(selected.success.actualUri, source)]).pipe(
          Effect.result,
        ),
      )
    ) {
      omittedSources++;
      omissions.push('related-source-unreadable');
      continue;
    }
    if (isSharedMemoryUri(source.uri)) {
      const descriptor = memoryMaintenanceFragmentSource(source, 0);
      const locator = portable?.locator ?? (yield* authorizeAutomaticSharedMemorySource(config, descriptor));
      locators.set(source.uri, locator);
    }
    if (portable && stored?.source.kind === 'memory')
      portableReads.set(selected.success.actualUri, {source: stored.source, locator: portable.locator});
    sources.push(source);
    liveSources.set(selected.success.actualUri, source);
    reads.push({uri: selected.success.actualUri, hash: selected.success.hash});
  }
  const code: AutomaticCodeEvidence =
    record.metadata.codeCitations?.length || record.metadata.reviewedSupport?.active.sources.length || root
      ? yield* readAutomaticCodeEvidence(config, record, root)
      : {evidence: [], candidates: [], reads: [], omissions: [], searchedScopes: []};
  const scopeRevision = hash({
    project: record.metadata.project,
    root: root ?? null,
    sourcePolicy: 'same-project-and-shared-team-v1',
    mapper: AUTOMATIC_PREPARATION_MAPPER,
  });
  const prepared = yield* Effect.try(() =>
    prepareAutomaticMemory(record, {
      sources,
      evidence: code.evidence,
      candidates: code.candidates,
      reads: [...reads, ...code.reads],
      scopeRevision,
      searchedScopes: code.searchedScopes,
      omissions: [...omissions, ...code.omissions],
      ...(code.generation
        ? {generation: {...code.generation, omissions: [...omissions, ...code.generation.omissions]}}
        : {}),
      omittedSources,
    }),
  );
  for (const read of reads) {
    const portable = portableReads.get(read.uri);
    const actual = portable
      ? sha256HexSync(
          (yield* resolveAutomaticSharedMemorySource(config, portable.source, portable.locator)).record.content,
        )
      : (yield* readContextMaintenanceCanonicalRecord(config, read.uri)).hash;
    if (actual !== read.hash) return yield* AutomaticPreparationError.make({reason: 'memory-fence-changed'});
  }
  yield* verifyRelationTargetIdentities(
    config,
    EffectArray.flatMap([...liveSources], ([sourceUri, source]) =>
      portableReads.has(sourceUri) ? [] : [relationTarget(sourceUri, source)],
    ),
  );
  const identity =
    root && EffectArray.some(code.candidates, candidate => candidate.excerpt?.provenance === 'current-verified')
      ? yield* resolveRepositoryIdentity(root)
      : undefined;
  const repositoryIdentity = identity
    ? {repositoryId: identity.repositoryId, kind: identity.remoteIdentity ? ('remote' as const) : ('local' as const)}
    : undefined;
  return {record, prepared, root, locators, repositoryIdentity};
});
