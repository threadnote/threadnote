import {SystemInfo} from '@threadnote/platform/system';
import {maintenanceContentHash as contentHash} from './maintenance_policy.js';
import {readMaintenanceCandidateDecisions} from './maintenance_decisions.js';
import {readContextMaintenanceSourceEpoch as sourceGeneration} from './maintenance_evidence.js';
import {recordSourceRevision} from './maintenance_source.js';
import {TOPIC_MAINTENANCE_FAMILY, readTopicMaintenanceCasePacket} from './maintenance_topic.js';
import * as selectedMaintenance from './maintenance_refresh.js';
import type {ContextMaintenanceError} from './maintenance.js';
import {Array as EffectArray, Option as EffectOption} from 'effect';
import {Effect, FileSystem, Schema} from 'effect';
import {currentMemoryCodeCitations} from '@threadnote/memory/reviewed-support';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {canonicalMemoryDocumentContent, isSharedMemoryUri, type MemoryRecord} from '@threadnote/memory/document';
import {memoryCodeCitationAnchorId} from '@threadnote/memory/code/citation';
import {memoryIdFromIdentityAlias} from '@threadnote/memory/identity-alias';
import {localMemoryPathForUri} from '@threadnote/memory/local-path';
import {findContextHealthSemanticContradiction} from '@threadnote/context/health_semantic';
import {resolveContextHealthRelationTargetV2} from '@threadnote/context/health_maintenance';
import {readContextHealthCitationEvidence} from '@threadnote/context/citation_validation';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import {readTeamsFile} from '../../share/core.js';
import type {ContextMaintenanceCaseV2} from './maintenance.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';
import type {ContextMaintenanceRelationEvidence} from './maintenance_contracts.js';

class ContextMaintenancePacketError extends Schema.TaggedError<
  ContextMaintenancePacketError,
  {readonly brand: unique symbol}
>()('ContextMaintenancePacketError', {message: Schema.String}) {}

/** The request selects evidence that the case does not have. A new read of the same request cannot succeed. */
export class ContextMaintenanceSelectionError extends Schema.TaggedError<
  ContextMaintenanceSelectionError,
  {readonly brand: unique symbol}
>()('ContextMaintenanceSelectionError', {message: Schema.String}) {}

/**
 * The case subject that an old shared address names after its team folder was renamed: the only subject with the same
 * path in another team folder, when no file is at the old address.
 */
const movedSharedSubject = Effect.fn('contextMaintenance.movedSharedSubject')(function* (
  config: RuntimeConfig,
  subjects: readonly MemoryRecord[],
  uri: string,
) {
  const teamPath = (value: string) => /^(threadnote:\/\/user\/[^/]+\/memories\/shared\/)[^/]+\/(.+)$/u.exec(value);
  const old = teamPath(uri);
  if (old === null) return undefined;
  const matches = EffectArray.filter(subjects, subject => {
    const current = teamPath(subject.uri);
    return current?.[1] === old[1] && current[2] === old[2];
  });
  if (matches.length !== 1) return undefined;
  const file = yield* localMemoryPathForUri(config, uri);
  if (!file || (yield* (yield* FileSystem.FileSystem).exists(file))) return undefined;
  return matches[0];
});

export function withMaintenancePacketRevision<A, E, R, E2, R2>(
  assertCurrent: Effect.Effect<void, E, R>,
  read: Effect.Effect<A, E2, R2>,
) {
  return Effect.gen(function* () {
    yield* assertCurrent;
    const result = yield* read;
    yield* assertCurrent;
    return result;
  });
}

export function sharedMaintenanceOwnerProposal(
  record: MemoryRecord,
  sharedBase?: {readonly repositoryId: string; readonly commit: string},
  selectedEvidence?: ContextMaintenanceRelationEvidence,
) {
  // Neither a bounded lookup nor an arbitrary readable corpus proves target absence.
  const evidence = {
    completeness: selectedEvidence?.completeness ?? ('unknown' as const),
    provenance: selectedEvidence?.provenance ?? ('unobserved-relation-targets' as const),
    supportsAbsence: false as const,
  };
  const expectedContentHash = sha256HexSync(canonicalMemoryDocumentContent(record.content));
  return {
    readOnly: true as const,
    subjectUri: record.uri,
    expectedContentHash,
    sharedBase:
      sharedBase === undefined ? {state: 'unavailable' as const} : {state: 'available' as const, ...sharedBase},
    proposalRevision: sha256HexSync(
      JSON.stringify([
        record.uri,
        expectedContentHash,
        sharedBase,
        evidence,
        ...(selectedEvidence ? [selectedEvidence] : []),
      ]),
    ),
    selectedEdits: [],
    omittedEdits: 0,
    authority: 'shared-owner' as const,
    evidence,
    publication: {
      operations: ['review_session_context', 'list_memory_candidates', 'apply_memory_candidates', 'share_propose'],
      instructions:
        'The shared owner must verify the selected targets against team authority, review a Knowledge Delta containing only the selected shared record changes, explicitly approve and apply the candidate, then explicitly approve share_propose with the exact review revision and applied candidate IDs. share_propose binds the current shared Git base and target content. Refresh this packet if canonical content changed. Publication is separately reviewed; no personal context is selected or exported by this packet.',
    },
  };
}

const readSharedBase = Effect.fn('contextMaintenance.sharedBase')(function* (config: RuntimeConfig, uri: string) {
  const name = /^threadnote:\/\/user\/[^/]+\/memories\/shared\/([^/]+)\//u.exec(uri)?.[1];
  if (name === undefined) return undefined;
  const team = (yield* readTeamsFile(config)).teams[name];
  if (team === undefined) return undefined;
  const repository = yield* resolveRepositoryIdentity(team.worktree);
  return {repositoryId: repository.repositoryId, commit: repository.headCommit};
});

export function buildContextMaintenancePacket<E, R>(
  config: RuntimeConfig,
  input: {
    readonly item: ContextMaintenanceCaseV2;
    readonly record: MemoryRecord;
    readonly corpus: readonly MemoryRecord[];
    readonly callerCwd: string;
    readonly selection?: {
      readonly citationId?: string;
      readonly memoryUri?: string;
      readonly startLine?: number;
      readonly maximumLines?: number;
    };
  },
  assertCurrent: Effect.Effect<void, E, R>,
) {
  return Effect.gen(function* () {
    const {item, callerCwd} = input;
    const citationRecord = (record: MemoryRecord) => ({
      ...record,
      metadata: {...record.metadata, codeCitations: currentMemoryCodeCitations(record)},
    });
    const record = citationRecord(input.record);
    const corpus = EffectArray.map(input.corpus, citationRecord);
    if (
      (input.selection?.startLine !== undefined &&
        (!Number.isSafeInteger(input.selection.startLine) || input.selection.startLine < 1)) ||
      (input.selection?.maximumLines !== undefined &&
        (!Number.isSafeInteger(input.selection.maximumLines) ||
          input.selection.maximumLines < 1 ||
          input.selection.maximumLines > 24))
    )
      return yield* ContextMaintenanceSelectionError.make({
        message: 'Choose a positive source line and 1 to 24 excerpt lines.',
      });
    const scopedRecords = EffectArray.filter(
      corpus,
      (candidate, __effectArrayIndex) =>
        __effectArrayIndex in corpus &&
        Boolean(
          candidate.uri === record.uri ||
          EffectOption.getOrUndefined(
            EffectOption.map(EffectOption.fromNullishOr(item.subjectContentHashes), __effectArrayReceiver =>
              EffectArray.some(__effectArrayReceiver, subject => subject.uri === candidate.uri),
            ),
          ),
        ),
    );
    const selectedUri = input.selection?.memoryUri;
    const selectedRecord =
      selectedUri === undefined
        ? record
        : (EffectOption.getOrUndefined(
            EffectArray.findFirst(scopedRecords, candidate => candidate.uri === selectedUri),
          ) ?? (yield* movedSharedSubject(config, scopedRecords, selectedUri)));
    if (selectedRecord === undefined)
      return yield* ContextMaintenanceSelectionError.make({
        message: 'Select evidence from the exact maintenance case subjects.',
      });
    const citations = selectedRecord.metadata.codeCitations ?? [];
    const selectedCitationId = input.selection?.citationId ?? item.citationId;
    const matches = EffectArray.filter(citations, citation =>
      selectedCitationId === undefined
        ? item.slot === `anchor:${memoryCodeCitationAnchorId(citation)}`
        : citation.id === selectedCitationId,
    );
    const citation = matches.length === 1 ? matches[0] : undefined;
    if (input.selection?.citationId !== undefined && citation === undefined)
      return yield* ContextMaintenanceSelectionError.make({
        message: 'Select an exact citation from the scoped memory.',
      });
    const evidenceSelectors = EffectArray.flatMap(scopedRecords, candidate =>
      EffectArray.map(candidate.metadata.codeCitations ?? [], value => ({
        caseId: item.caseId,
        memoryUri: candidate.uri,
        citationId: value.id,
        anchorId: memoryCodeCitationAnchorId(value),
      })),
    );
    const shared = isSharedMemoryUri(record.uri);
    const approvedSupport =
      record.metadata.reviewedSupport !== undefined &&
      ['citation', 'citation-coverage', 'current-support'].includes(item.family);
    const canReviewRetirement =
      !approvedSupport &&
      !shared &&
      item.citationId !== undefined &&
      ['deleted', 'changed', 'unknown'].includes(item.anchorEvidence?.status ?? '') &&
      ['waiting-evidence', 'needs-decision', 'historical'].includes(item.disposition);

    return yield* withMaintenancePacketRevision(
      assertCurrent,
      Effect.gen(function* () {
        const sharedBase = shared
          ? yield* readSharedBase(config, record.uri).pipe(Effect.orElseSucceed(() => undefined))
          : undefined;
        const evidence =
          citation === undefined
            ? undefined
            : yield* readContextHealthCitationEvidence(
                config,
                {callerCwd, kind: 'repository', project: item.project},
                citation,
                {
                  maximumBytes: 4_000,
                  maximumLines: input.selection?.maximumLines ?? 24,
                  startLine: input.selection?.startLine,
                },
              );
        const canRetire =
          canReviewRetirement &&
          citation?.id === item.citationId &&
          !EffectOption.getOrUndefined(
            EffectOption.map(EffectOption.fromNullishOr(evidence?.excerpts), __effectArrayReceiver =>
              EffectArray.some(
                __effectArrayReceiver,
                __effectArrayValue =>
                  !!(excerpt => excerpt.provenance === 'current-verified' && excerpt.supportsCitation)(
                    __effectArrayValue,
                  ),
              ),
            ),
          );
        if (sharedBase !== undefined) {
          const after = yield* readSharedBase(config, record.uri);
          if (after?.commit !== sharedBase.commit || after.repositoryId !== sharedBase.repositoryId)
            return yield* ContextMaintenancePacketError.make({
              message: 'The shared base changed. Refresh the owner proposal.',
            });
        }
        const ownerProposal =
          shared && !approvedSupport
            ? sharedMaintenanceOwnerProposal(record, sharedBase, item.relationEvidence)
            : undefined;
        return {
          version: 2 as const,
          caseId: item.caseId,
          project: item.project,
          family: item.family,
          slot: item.slot,
          callerCwd,
          memoryUri: record.uri,
          memoryId: item.memoryId,
          evidenceRevision: item.evidenceRevision,
          expectedContentHash: sha256HexSync(canonicalMemoryDocumentContent(record.content)),
          reason: item.reason,
          ...(item.family === 'semantic-contradiction'
            ? {
                semanticEvidence:
                  scopedRecords.length === 2
                    ? findContextHealthSemanticContradiction(
                        scopedRecords,
                        undefined,
                        Effect2.pipe(item.slot, EffectString.split(':')),
                      )
                    : undefined,
              }
            : {}),
          disposition: item.disposition,
          relatedMemories: EffectArray.map((item.subjectContentHashes ?? []).slice(0, 32), subject => ({
            uri: subject.uri,
            expectedContentHash: subject.hash,
          })),
          omittedRelatedMemories: Math.max(0, (item.subjectContentHashes?.length ?? 0) - 32),
          sourceRevision: item.sourceSnapshot,
          ...(item.relationEvidence ? {relationEvidence: item.relationEvidence} : {}),
          subject: {kind: 'memory' as const, uri: record.uri, memoryId: item.memoryId},
          caseTarget: {family: item.family, slot: item.slot, citationId: item.citationId},
          target:
            citation === undefined
              ? {
                  kind: item.family,
                  slot: item.slot,
                  relations: EffectArray.filter(
                    record.metadata.relations ?? [],
                    relation =>
                      item.family === 'shared-owner-proposal' ||
                      relation.uri === item.slot ||
                      memoryIdFromIdentityAlias(relation.uri) === item.slot ||
                      resolveContextHealthRelationTargetV2(corpus, relation.uri).record?.metadata.memoryId ===
                        item.slot,
                  ).slice(0, 32),
                }
              : {
                  kind: 'citation' as const,
                  memoryUri: selectedRecord.uri,
                  citationId: citation.id,
                  anchorId: memoryCodeCitationAnchorId(citation),
                  originalCitation: citation,
                },
          attempts: {
            count: item.attemptCount,
            events: item.events,
            attemptedRecoverySteps: evidence?.attemptedSteps ?? [],
          },
          policy: {
            sharedCanonicalReadOnly: shared,
            historicalEvidenceIsCurrentProof: false,
            requireRevisionCheck: true,
          },
          budget: {maximumExcerptBytes: 4_000, maximumExcerptLines: 24, maximumSelectedEdits: 32},
          ...(evidence === undefined ? {} : {evidence}),
          ...(ownerProposal === undefined ? {} : {ownerProposal}),
          ...(approvedSupport
            ? {
                reviewRoute: {
                  operation: 'context_maintenance_review' as const,
                  action: 'automatic-preview' as const,
                  uri: record.uri,
                  expectedContentHash: sha256HexSync(canonicalMemoryDocumentContent(record.content)),
                  sourceCwd: callerCwd,
                  manualAction: 'manual-preview',
                  publicationOperation: shared ? 'share_propose' : undefined,
                },
              }
            : {}),
          ...(canRetire
            ? {
                retirement: {
                  operation: 'context_maintain',
                  action: 'retire-anchor',
                  caseId: item.caseId,
                  evidenceRevision: item.evidenceRevision,
                  expectedContentHash: sha256HexSync(canonicalMemoryDocumentContent(record.content)),
                  instructions:
                    'Explicitly review historicalizing this unsupported current anchor; unavailable evidence is not proof of permanent loss. The service rechecks bounded current/historical evidence and rejects recovered current support. Original canonical citation, body and historical provenance are preserved. Active durable and smoke records still require a current-support claim decision.',
                },
              }
            : {}),
          evidenceSelectors: evidenceSelectors.slice(0, 8),
          omittedEvidenceSelectors: Math.max(0, evidenceSelectors.length - 8),
          evidenceRead: {
            operation: 'context_maintenance_packet',
            caseId: item.caseId,
            selectorFields: ['citationId', 'memoryUri', 'startLine', 'maximumLines'],
            instructions:
              'Read exact citation IDs from the selected memory pointer, then request this case packet with that citationId and memoryUri. Excerpts are bounded to 4000 bytes; maximumLines is at most 24. Original case and subject revisions are checked before and after the read.',
          },
          choices: approvedSupport
            ? [
                'Read current code and the exact approved paragraph support',
                'Request the full ordinary-memory review preview',
                'Approve the exact update, or explicitly author a manual support-aware edit',
              ]
            : shared
              ? [
                  'Inspect the exact selected canonical edits',
                  'Ask the shared owner to review the proposal',
                  'Keep valid historical relations',
                ]
              : item.family === 'review-overdue'
                ? [
                    'Review the current claim and supporting evidence',
                    'Update the review date through a reviewed metadata change',
                    'Archive a superseded claim after review',
                  ]
                : item.family === 'semantic-contradiction'
                  ? [
                      'Read both source claims, inherited context, and exact revisions',
                      'Compare overlapping scope, validity, and descriptive or policy roles',
                      'Preserve compatible rules and history; review any correction explicitly',
                    ]
                  : citation === undefined
                    ? [
                        'Review the current record and exact target',
                        'Preview an exact reviewed repair',
                        'Keep valid historical evidence',
                      ]
                    : [
                        'Compare the current claim with bounded current and historical source',
                        'Preserve verified historical provenance',
                        'Review retirement of an unsupported anchor or claim',
                      ],
          allowedOperations: item.relationEvidence
            ? ['read_context', 'context_maintenance_packet']
            : approvedSupport
              ? [
                  'read_context',
                  'context_maintenance_packet',
                  'context_maintenance_review',
                  ...(shared ? ['share_propose'] : []),
                ]
              : shared
                ? [
                    'read_context',
                    'review_session_context',
                    'list_memory_candidates',
                    'apply_memory_candidates',
                    'share_propose',
                  ]
                : [
                    'read_context',
                    'context_health_repair_preview',
                    'context_health_repair_apply',
                    ...(canRetire ? ['context_maintain'] : []),
                  ],
          instructions: item.relationEvidence
            ? 'This packet inspects only the selected readable evidence. Unreadable or unresolved targets remain unknown; no absence or repair authority is established. Review the exact memory and target identities, restore supported source access, then refresh this selection. Shared owners must separately verify team authority and approve any repair and publication.'
            : approvedSupport
              ? 'Compare the approved paragraph mapping with exact current evidence. Request context_maintenance_review action=automatic-preview with this exact URI and baseline hash; use manual-preview with the full user-authored desiredBody for a manual edit. Review the full document, role/support changes and source bindings before explicit approval. Shared owners separately review and approve share_propose. Immutable root citations remain history.'
              : shared
                ? ownerProposal!.publication.instructions
                : 'Read the exact memory and target. Current excerpts support the citation only when supportsCitation is true; historical excerpts preserve original provenance only. A new hash cannot validate old prose. Preview and apply only a supported exact revision within the authorized personal scope.',
        };
      }),
    );
  });
}

export function makeContextMaintenancePacketReader(
  readState: typeof import('./maintenance.js').readState,
  fail: (message: string) => ContextMaintenanceError,
) {
  return function* (
    config: RuntimeConfig,
    caseId: string,
    selection: {
      readonly citationId?: string;
      readonly memoryUri?: string;
      readonly startLine?: number;
      readonly maximumLines?: number;
    } = {},
    selectedRecords?: readonly MemoryRecord[],
  ) {
    const state = yield* readState(config);
    const item = EffectOption.getOrUndefined(EffectArray.findFirst(state.cases, item => item.caseId === caseId));
    if (item === undefined) return yield* fail('The selected maintenance case changed or expired.');
    if (item.family === 'candidate') {
      const current = EffectOption.getOrUndefined(
        EffectArray.findFirst(
          yield* readMaintenanceCandidateDecisions(config, item.project),
          decision => decision.candidate.candidateId === item.slot,
        ),
      );
      if (current === undefined || current.revision !== item.evidenceRevision)
        return yield* fail('The candidate review changed or completed. Refresh maintenance and the review inbox.');
      return {
        version: 2 as const,
        caseId: item.caseId,
        project: item.project,
        subject: {
          kind: 'candidate-review' as const,
          reviewId: current.review.reviewId,
          candidateId: item.slot,
          revision: current.review.revision,
        },
        memoryUri: current.candidate.targetUri,
        memoryId: item.memoryId,
        evidenceRevision: item.evidenceRevision,
        expectedContentHash: current.revision,
        disposition: item.disposition,
        reason: item.reason,
        choices: [
          'Preview the exact candidate review',
          'Approve an explicitly reviewed candidate',
          'Defer or reject the candidate',
        ],
        allowedOperations: ['list_memory_candidates', 'apply_memory_candidates'],
        reviewInbox: {
          reviewId: current.review.reviewId,
          candidateId: item.slot,
          command: `threadnote closeout preview --review-id ${current.review.reviewId} --candidate-id ${item.slot} --json`,
        },
        instructions:
          'Preview this exact review revision before choosing approve, defer, or reject. Approval and destructive replacement require explicit user authorization. Candidate decisions use the review inbox, not context-health memory repair.',
      };
    }
    const corpus = yield* selectedMaintenance.readPacketRecords(config, item, selectedRecords);
    const relatedMemories = ['semantic-contradiction', 'repository-recovery'].includes(item.family)
      ? EffectArray.filter(
          corpus,
          record =>
            EffectOption.getOrUndefined(
              EffectOption.map(EffectOption.fromNullishOr(item.subjectContentHashes), findArray =>
                EffectArray.some(findArray, subject => subject.uri === record.uri),
              ),
            ) === true,
        )
      : [];
    const record =
      EffectOption.getOrUndefined(
        EffectArray.findFirst(corpus, record => (record.metadata.memoryId ?? record.uri) === item.memoryId),
      ) ?? relatedMemories[0];
    if (record === undefined) return yield* fail('The selected memory is unavailable.');
    const stale =
      item.subjectContentHashes === undefined ||
      EffectArray.some(
        item.subjectContentHashes,
        subject =>
          contentHash(
            EffectOption.getOrUndefined(EffectArray.findFirst(corpus, record => record.uri === subject.uri))?.content ??
              '',
          ) !== subject.hash,
      );
    if (stale)
      return yield* fail(
        'The selected maintenance case is stale. Use context maintain --action refresh --project <project> --case-id <case-id> --json to refresh this exact decision.',
      );
    if (item.family === TOPIC_MAINTENANCE_FAMILY) {
      const assertTopicCaseCurrent = Effect.gen(function* () {
        const latest = EffectOption.getOrUndefined(
          EffectArray.findFirst((yield* readState(config)).cases, current => current.caseId === item.caseId),
        );
        if (
          latest?.evidenceRevision !== item.evidenceRevision ||
          latest.disposition !== item.disposition ||
          latest.reason !== item.reason
        )
          return yield* fail('The enrolled topic case changed. Refresh maintenance.');
      });
      return yield* readTopicMaintenanceCasePacket(
        config,
        item,
        record,
        state.topicCheckpoints?.[item.caseId],
        selection,
        assertTopicCaseCurrent,
      );
    }
    if (
      item.sourceSnapshot !== undefined &&
      ((yield* sourceGeneration(config, item.sourceSnapshot.cwd)) !== item.sourceSnapshot.generation ||
        (yield* recordSourceRevision(config, record, item.sourceSnapshot.cwd)) !== item.sourceSnapshot.revision)
    )
      return yield* fail(
        'The selected maintenance case is stale. Source evidence changed; use context maintain --action refresh --project <project> --case-id <case-id> --json to check this exact decision.',
      );
    const assertCurrent = Effect.gen(function* () {
      const latest = EffectOption.getOrUndefined(
        EffectArray.findFirst((yield* readState(config)).cases, current => current.caseId === item.caseId),
      );
      if (latest?.evidenceRevision !== item.evidenceRevision || latest.disposition !== item.disposition)
        return yield* fail('The selected maintenance case changed. Refresh its packet.');
      const subjects = yield* selectedMaintenance.readPacketSubjects(config, item, latest);
      if (
        EffectOption.getOrUndefined(
          EffectOption.map(EffectOption.fromNullishOr(item.subjectContentHashes), findArray =>
            EffectArray.some(
              findArray,
              subject =>
                contentHash(
                  EffectOption.getOrUndefined(EffectArray.findFirst(subjects, record => record.uri === subject.uri))
                    ?.content ?? '',
                ) !== subject.hash,
            ),
          ),
        )
      )
        return yield* fail('The selected maintenance subject changed. Refresh its packet.');
      for (const source of item.sourceSnapshots ?? []) {
        const subject = EffectOption.getOrUndefined(
          EffectArray.findFirst(subjects, record => record.uri === source.uri),
        );
        if (
          subject === undefined ||
          (yield* sourceGeneration(config, source.cwd)) !== source.generation ||
          (yield* recordSourceRevision(config, subject, source.cwd)) !== source.revision
        )
          return yield* fail('The selected repository recovery source changed. Refresh its packet.');
      }
      if (
        item.sourceSnapshot !== undefined &&
        ((yield* sourceGeneration(config, item.sourceSnapshot.cwd)) !== item.sourceSnapshot.generation ||
          (yield* recordSourceRevision(config, record, item.sourceSnapshot.cwd)) !== item.sourceSnapshot.revision)
      )
        return yield* fail('The selected maintenance source changed. Refresh its packet.');
    });
    const callerCwd = item.sourceSnapshot?.cwd ?? (yield* SystemInfo).currentDirectory();
    return yield* buildContextMaintenancePacket(config, {item, record, corpus, callerCwd, selection}, assertCurrent);
  };
}
