import {Array as EffectArray} from 'effect';
import {Effect, Path, Result, Schema} from 'effect';
import {EffectMcpServerRegistry, McpInput} from '../../../effect/ai/mcp.js';
import {codeGraphEnabled, type RuntimeConfig} from '@threadnote/workspace/config';
import {SystemInfo} from '@threadnote/platform/system';
import {
  readContextMaintenanceStatus,
  readContextMaintenancePacket,
  renderContextMaintenanceStatus,
  runContextMaintenance,
  setContextMaintenancePaused,
  undoContextMaintenance,
  retireContextMaintenanceAnchor,
} from '../../../memory/context/maintenance.js';
import {argumentError, mcpErrorResult} from '../common.js';
import {refreshContextMaintenanceCase} from '../../../memory/context/maintenance_refresh.js';
import {ContextMaintenanceBusy, contextMaintenanceBusyResult} from '../../../memory/context/maintenance_contracts.js';
import {captureTopicObsidianEvidence} from '../../../memory/context/maintenance_obsidian.js';
import {
  readTopicMaintenanceDraft,
  requestAutomaticMemoryReview,
  requestAutomaticMemoryDraft,
  setAutomaticDraftBackgroundPolicy,
} from '../../../memory/context/maintenance_draft.js';
import {
  projectTopicReviewDecisionAcknowledgement,
  projectAutomaticMemoryReview,
} from '../../../memory/context/maintenance_review_projection.js';
import {requestTopicMaintenanceDraft} from '../../../memory/context/maintenance_draft.js';
import {MAX_TOPIC_MAINTENANCE_BYTES} from '@threadnote/memory/topic-maintenance';
import {MAX_TOPIC_MAINTENANCE_DRAFT_BYTES} from '@threadnote/memory/topic-maintenance-draft';
import {
  inspectTopicEnrollment,
  previewTopicEnrollment,
  applyTopicEnrollment,
} from '../../../memory/maintenance/topic_enrollment.js';
import {managerTopicReviewCaseIdentity, projectManagerTopicReview} from '../../../manager/topic_review.js';
import {loadCandidateReview} from '@threadnote/memory/candidate';
import {registerTopicDependencyExpansionTools} from './topic_expansion.js';

class InvalidTopicEnrollmentJson extends Schema.TaggedError<
  InvalidTopicEnrollmentJson,
  {readonly brand: unique symbol}
>()('InvalidTopicEnrollmentJson', {}) {}
import {
  applyTopicMaintenanceReview,
  decideTopicMaintenanceReview,
  prepareTopicMaintenanceReview,
} from '../../../memory/context/maintenance_review.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

export type ContextMaintenanceToolRegistrar = Pick<EffectMcpServerRegistry, 'registerTool'>;

export function registerContextMaintenanceTools(server: ContextMaintenanceToolRegistrar, config: RuntimeConfig): void {
  const graph = codeGraphEnabled(config);
  if (graph) registerTopicDependencyExpansionTools(server, config);
  server.registerTool(
    'context_topic_enrollment',
    {
      annotations: {readOnlyHint: false, destructiveHint: true, idempotentHint: false},
      description:
        'Inspect an existing personal durable topic or preview/apply explicit enrollment with exact content hash and proposal revision.',
      inputSchema: {
        action: McpInput.literals(['inspect', 'preview', 'enroll'], 'Exact topic enrollment action'),
        uri: McpInput.string('Personal durable memory URI or stable memory ID'),
        callerCwd: McpInput.string('Absolute selected repository checkout for preview/enroll'),
        project: McpInput.string(
          `Configured ${graph ? 'graph ' : ''}project name or root for preview/enroll; otherwise infer from callerCwd`,
        ),
        inputJson: McpInput.string('Closed paragraph support and dependency decisions, JSON, at most 32 KiB'),
        expectedContentHash: McpInput.string('Exact previewed target content hash for enroll'),
        revision: McpInput.string('Exact previewed proposal revision for enroll'),
        approved: McpInput.boolean('Explicit enrollment approval'),
      },
    },
    input =>
      Effect.gen(function* () {
        if (input.action !== 'inspect' && input.action !== 'preview' && input.action !== 'enroll')
          return argumentError('Choose inspect, preview, or enroll explicitly.');
        if (typeof input.uri !== 'string' || !input.uri || input.uri.length > 4096)
          return argumentError('Select a bounded personal topic URI.');
        if (input.action === 'inspect') {
          const result = yield* inspectTopicEnrollment(config, input.uri);
          return {content: [{type: 'text' as const, text: JSON.stringify(result)}], structuredContent: result};
        }
        const cwd = input.callerCwd;
        if (cwd !== undefined && !(yield* Path.Path).isAbsolute(cwd))
          return argumentError('Topic enrollment callerCwd must be absolute.');
        if (
          input.project !== undefined &&
          (!Effect2.pipe(input.project, EffectString.trim) || new TextEncoder().encode(input.project).byteLength > 256)
        )
          return argumentError(`Select a ${graph ? 'graph ' : ''}project name or root within 256 bytes.`);
        if (
          typeof input.inputJson !== 'string' ||
          new TextEncoder().encode(input.inputJson).byteLength > MAX_TOPIC_MAINTENANCE_BYTES
        )
          return argumentError('Topic enrollment JSON must be within 32 KiB.');
        const inputJson = input.inputJson;
        const parsed = yield* Effect.try({
          try: (): unknown => JSON.parse(inputJson),
          catch: () => InvalidTopicEnrollmentJson.make({}),
        }).pipe(Effect.result);
        if (Result.isFailure(parsed)) return argumentError('Topic enrollment input must be valid JSON.');
        if (
          input.action === 'enroll' &&
          (input.approved !== true ||
            typeof input.expectedContentHash !== 'string' ||
            !/^[a-f0-9]{64}$/u.test(input.expectedContentHash) ||
            typeof input.revision !== 'string' ||
            !/^[a-f0-9]{64}$/u.test(input.revision))
        )
          return argumentError('Enroll requires explicit approval and the exact preview hash and revision.');
        const options = {uri: input.uri, callerCwd: cwd, project: input.project, input: parsed.success};
        const result =
          input.action === 'preview'
            ? yield* previewTopicEnrollment(config, options)
            : yield* applyTopicEnrollment(config, {
                ...options,
                expectedContentHash: input.expectedContentHash ?? '',
                revision: input.revision ?? '',
                approved: input.approved === true,
              });
        return {content: [{type: 'text' as const, text: JSON.stringify(result)}], structuredContent: result};
      }).pipe(Effect.catch(error => Effect.succeed(mcpErrorResult(error)))),
  );
  server.registerTool(
    'context_maintenance_capture',
    {
      annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true},
      description:
        'Explicitly approve and retain one exact inspected fragment for a private imported topic. Retry reuses the original retention deadline.',
      inputSchema: {
        caseId: McpInput.string('Exact imported maintenance case'),
        expectedContentHash: McpInput.string('Exact inspected target hash'),
        observationRevision: McpInput.string('Exact observation revision'),
        inspectionDigest: McpInput.string('Exact inspected source digest'),
        fragmentStart: McpInput.integer('UTF16 start offset', {minimum: 0}),
        fragmentEnd: McpInput.integer('UTF16 end offset', {minimum: 1}),
        retentionDays: McpInput.integer('Retention days; default 90', {minimum: 1, maximum: 365}),
        approved: McpInput.boolean('Explicit capture approval'),
      },
    },
    input =>
      Effect.gen(function* () {
        const review = yield* captureTopicObsidianEvidence(config, {
          caseId: input.caseId ?? '',
          expectedContentHash: input.expectedContentHash ?? '',
          observationRevision: input.observationRevision ?? '',
          inspectionDigest: input.inspectionDigest ?? '',
          fragmentStart: input.fragmentStart ?? -1,
          fragmentEnd: input.fragmentEnd ?? -1,
          retentionDays: input.retentionDays,
          approved: input.approved === true,
        });
        const result = {reviewId: review.reviewId, revision: review.revision, state: review.maintenanceCapture?.stage};
        return {content: [{type: 'text' as const, text: JSON.stringify(result)}], structuredContent: result};
      }).pipe(Effect.catch(error => Effect.succeed(mcpErrorResult(error)))),
  );
  server.registerTool(
    'context_maintenance_draft',
    {
      annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: false},
      description:
        'Explicitly generate or regenerate a private topic proposal from one exact ready maintenance case and selected text model. Accepted memory is unchanged.',
      inputSchema: {
        uri: McpInput.string('Exact ordinary-memory target URI instead of an enrolled topic case'),
        expectedContentHash: McpInput.string('Exact current ordinary-memory content hash'),
        sourceCwd: McpInput.string('Optional exact configured source checkout for ordinary generation'),
        caseId: McpInput.string('Exact topic maintenance case ID'),
        backend: McpInput.literals(['local-ai', 'effect-ai'], 'Explicit text-only backend'),
        modelId: McpInput.string('Exact installed or configured model ID'),
        regenerate: McpInput.boolean('Explicitly regenerate instead of reusing an unchanged review'),
      },
    },
    input =>
      Effect.gen(function* () {
        if (typeof input.uri === 'string') {
          if (
            (input.backend !== 'local-ai' && input.backend !== 'effect-ai') ||
            typeof input.modelId !== 'string' ||
            !Effect2.pipe(input.modelId, EffectString.trim) ||
            typeof input.expectedContentHash !== 'string' ||
            !/^[a-f0-9]{64}$/u.test(input.expectedContentHash)
          )
            return argumentError('Ordinary generation requires an exact target baseline and selected model.');
          const review = yield* requestAutomaticMemoryDraft(config, {
            uri: input.uri,
            expectedContentHash: input.expectedContentHash,
            sourceCwd: input.sourceCwd,
            backend: input.backend,
            modelId: input.modelId,
          });
          const result = projectAutomaticMemoryReview(review)!;
          return {content: [{type: 'text' as const, text: JSON.stringify(result)}], structuredContent: result};
        }
        if (
          typeof input.caseId !== 'string' ||
          !/^health-case-[a-f0-9]{40}$/u.test(input.caseId) ||
          (input.backend !== 'local-ai' && input.backend !== 'effect-ai') ||
          typeof input.modelId !== 'string' ||
          !Effect2.pipe(input.modelId, EffectString.trim) ||
          new TextEncoder().encode(input.modelId).byteLength > 256 ||
          EffectArray.some(
            [...input.modelId],
            character =>
              Effect2.pipe(
                character,
                EffectString.charCodeAt(0),
                Effect2.Option.getOrElse(() => NaN),
              ) < 32 ||
              Effect2.pipe(
                character,
                EffectString.charCodeAt(0),
                Effect2.Option.getOrElse(() => NaN),
              ) === 127,
          )
        )
          return argumentError('Select an exact ready topic case, backend, and model.');
        const review = yield* requestTopicMaintenanceDraft(config, {
          caseId: input.caseId,
          backend: input.backend,
          modelId: input.modelId,
          regenerate: input.regenerate === true,
        });
        const result = projectManagerTopicReview(review, yield* managerTopicReviewCaseIdentity(config, review))!;
        return {content: [{type: 'text' as const, text: JSON.stringify(result)}], structuredContent: result};
      }).pipe(Effect.catch(error => Effect.succeed(mcpErrorResult(error)))),
  );
  server.registerTool(
    'context_maintenance_review',
    {
      annotations: {readOnlyHint: false, destructiveHint: true, idempotentHint: false},
      description:
        'Read, preview, decide, or apply one exact private topic-maintenance review. Applying requires approved=true, the preview revision, and its full-document digest.',
      inputSchema: {
        action: McpInput.literals(
          ['view', 'preview', 'automatic-preview', 'manual-preview', 'apply', 'reject', 'defer', 'resume'],
          'Exact review action',
        ),
        uri: McpInput.string('Exact ordinary memory URI for automatic-preview or manual-preview'),
        expectedContentHash: McpInput.string('Exact current canonical content hash for an ordinary preview'),
        draftJson: McpInput.string('Closed automatic V2 role/support proposal; omit to inspect its prepared basis'),
        desiredBody: McpInput.string(
          'Full explicit user-authored desired body for manual-preview; no model or automatic operations',
        ),
        reviewId: McpInput.string('Exact private topic review ID'),
        caseId: McpInput.string('Exact topic maintenance case for model review decisions'),
        revision: McpInput.integer('Exact private review or approval revision', {minimum: 1}),
        sourceCwd: McpInput.string('Absolute local evidence checkout for preview/apply'),
        editedDraftJson: McpInput.string('Optional edited closed topic-draft JSON for preview only'),
        approvalDigest: McpInput.string('Exact approved preview digest for apply'),
        approved: McpInput.boolean('Explicit human approval for apply'),
      },
    },
    input =>
      Effect.gen(function* () {
        if (input.action === 'automatic-preview' || input.action === 'manual-preview') {
          if (
            typeof input.uri !== 'string' ||
            !Effect2.pipe(input.uri, EffectString.startsWith('threadnote://')) ||
            typeof input.expectedContentHash !== 'string' ||
            !/^[a-f0-9]{64}$/u.test(input.expectedContentHash) ||
            (input.action === 'manual-preview' && typeof input.desiredBody !== 'string')
          )
            return argumentError(
              'Ordinary preview requires the exact target URI and current content hash; manual-preview also requires the complete user-authored desiredBody.',
            );
          const requested = yield* requestAutomaticMemoryReview(config, {
            uri: input.uri,
            expectedContentHash: input.expectedContentHash,
            sourceCwd: input.sourceCwd,
            draftJson: input.action === 'automatic-preview' ? input.draftJson : undefined,
            desiredBody: input.action === 'manual-preview' ? input.desiredBody : undefined,
            reviewId: input.reviewId,
            revision: input.revision,
          });
          if (!('reviewId' in requested))
            return {content: [{type: 'text' as const, text: JSON.stringify(requested)}], structuredContent: requested};
          const reviewed = yield* prepareTopicMaintenanceReview(config, {
            reviewId: requested.reviewId,
            revision: requested.revision,
            sourceCwd: input.sourceCwd,
          });
          const result = projectAutomaticMemoryReview(reviewed)!;
          return {content: [{type: 'text' as const, text: JSON.stringify(result)}], structuredContent: result};
        }
        if (
          input.action !== 'view' &&
          input.action !== 'preview' &&
          input.action !== 'apply' &&
          input.action !== 'reject' &&
          input.action !== 'defer' &&
          input.action !== 'resume'
        )
          return argumentError('Choose an exact topic review action.');
        if (typeof input.reviewId !== 'string' || !/^review-[a-f0-9]{24}$/u.test(input.reviewId))
          return argumentError('Select an exact topic review ID.');
        if (input.action !== 'view' && (!Number.isSafeInteger(input.revision) || (input.revision ?? 0) < 1))
          return argumentError('Select the exact positive review revision.');
        if (
          input.action === 'preview' &&
          input.editedDraftJson !== undefined &&
          new TextEncoder().encode(input.editedDraftJson).byteLength > MAX_TOPIC_MAINTENANCE_DRAFT_BYTES
        )
          return argumentError('Edited topic draft JSON exceeds 32 KiB.');
        if (
          input.action === 'apply' &&
          (input.approved !== true ||
            typeof input.approvalDigest !== 'string' ||
            !/^[a-f0-9]{64}$/u.test(input.approvalDigest))
        )
          return argumentError('Apply requires approved=true and the exact preview digest.');
        if (
          (input.action === 'reject' || input.action === 'defer' || input.action === 'resume') &&
          input.caseId !== undefined &&
          !/^health-case-[a-f0-9]{40}$/u.test(input.caseId)
        )
          return argumentError('Select an exact topic maintenance case.');
        const selectedVersion =
          input.action === 'preview' || input.action === 'apply'
            ? (yield* loadCandidateReview(config.agentContextHome, input.reviewId)).maintenance?.version
            : undefined;
        const cwd =
          input.action === 'preview' || input.action === 'apply'
            ? selectedVersion === 3
              ? input.sourceCwd
              : (input.sourceCwd ?? (yield* SystemInfo).currentDirectory())
            : undefined;
        if (
          (input.action === 'preview' || input.action === 'apply') &&
          cwd !== undefined &&
          !(yield* Path.Path).isAbsolute(cwd)
        )
          return argumentError('Topic review sourceCwd must be absolute.');
        const result =
          input.action === 'view'
            ? yield* readTopicMaintenanceDraft(config, input.reviewId ?? '', input.sourceCwd)
            : input.action === 'preview'
              ? yield* prepareTopicMaintenanceReview(config, {
                  reviewId: input.reviewId ?? '',
                  revision: input.revision ?? 0,
                  sourceCwd: cwd,
                  editedDraftJson: input.editedDraftJson,
                })
              : input.action === 'apply'
                ? yield* applyTopicMaintenanceReview(config, {
                    reviewId: input.reviewId ?? '',
                    revision: input.revision ?? 0,
                    sourceCwd: cwd,
                    approvalDigest: input.approvalDigest ?? '',
                    approved: input.approved === true,
                  })
                : yield* decideTopicMaintenanceReview(config, {
                    reviewId: input.reviewId ?? '',
                    revision: input.revision ?? 0,
                    action: input.action,
                    caseId: input.caseId,
                  });
        const projection =
          projectTopicReviewDecisionAcknowledgement(result, input.action, input.caseId) ??
          projectAutomaticMemoryReview(result) ??
          projectManagerTopicReview(result, yield* managerTopicReviewCaseIdentity(config, result));
        if (!projection) return argumentError('The selected review is not a topic maintenance proposal.');
        return {content: [{type: 'text' as const, text: JSON.stringify(projection)}], structuredContent: projection};
      }).pipe(Effect.catch(error => Effect.succeed(mcpErrorResult(error)))),
  );
  server.registerTool(
    'context_maintenance_status',
    {
      annotations: {readOnlyHint: true, destructiveHint: false},
      description:
        'Read persistent local maintenance progress, grouped evidence cases and bounded automatic repair receipts. Does not run maintenance.',
      inputSchema: {
        project: McpInput.string('Optional project selection'),
        caseCursor: McpInput.string('Generation-bound next case page'),
        receiptCursor: McpInput.string('Generation-bound next receipt page'),
        caseId: McpInput.string('Exact retained case selector'),
        receiptId: McpInput.string('Exact retained receipt selector'),
        limit: McpInput.integer('Page size', {minimum: 1, maximum: 100}),
      },
    },
    input =>
      readContextMaintenanceStatus(config, input.project, input).pipe(
        Effect.map(result => ({
          content: [
            {
              type: 'text' as const,
              text: 'version' in result ? renderContextMaintenanceStatus(result) : JSON.stringify(result),
            },
          ],
          structuredContent: result,
        })),
        Effect.catch(error => Effect.succeed(mcpErrorResult(error))),
      ),
  );
  server.registerTool(
    'context_maintain',
    {
      annotations: {readOnlyHint: false, destructiveHint: true, idempotentHint: false},
      description:
        'Run one bounded local maintenance tick, refresh one exact decision without changing canonical memories, pause/resume default automatic work, or CAS-undo an exact retained repair receipt. Shared canonical knowledge remains review controlled; no network or scheduler installation occurs.',
      inputSchema: {
        action: McpInput.literals(
          [
            'run',
            'refresh',
            'pause',
            'resume',
            'undo',
            'retire-anchor',
            'background-status',
            'background-pause',
            'background-resume',
            'background-provider',
            'background-budget',
          ],
          'Defaults to run',
        ),
        backend: McpInput.literals(['local-ai', 'effect-ai'], 'Explicit global background provider'),
        modelId: McpInput.string('Exact configured remote model for an explicit background grant'),
        unitsPerHour: McpInput.integer('Explicit remote background logical-unit grant, zero revokes', {
          minimum: 0,
          maximum: 4,
        }),
        callerCwd: McpInput.string('Absolute local repository/worktree evidence root'),
        project: McpInput.string('Optional project; omitted work uses fair home-wide scheduling'),
        maxRecords: McpInput.integer('Bounded work tasks', {minimum: 1, maximum: 100}),
        receiptId: McpInput.string('Exact retained receipt for undo'),
        caseId: McpInput.string(
          'Exact case to refresh with action refresh, citation case for run, or reviewed anchor to retire',
        ),
        evidenceRevision: McpInput.string('Exact reviewed anchor evidence revision'),
        expectedContentHash: McpInput.string('Exact reviewed subject hash for anchor retirement'),
      },
    },
    input =>
      Effect.gen(function* () {
        if (typeof input.action === 'string' && Effect2.pipe(input.action, EffectString.startsWith('background-'))) {
          const status = yield* setAutomaticDraftBackgroundPolicy(config, {
            action: input.action,
            backend: input.backend,
            modelId: input.modelId,
            unitsPerHour: input.unitsPerHour,
          });
          return {content: [{type: 'text' as const, text: JSON.stringify(status)}], structuredContent: status};
        }
        const cwd = input.callerCwd ?? (yield* SystemInfo).currentDirectory();
        if (!(yield* Path.Path).isAbsolute(cwd)) return argumentError('context_maintain callerCwd must be absolute.');
        if (input.action === 'refresh' && (!input.project || !input.caseId))
          return argumentError('context_maintain refresh requires project and caseId.');
        const result =
          input.action === 'refresh'
            ? yield* refreshContextMaintenanceCase(config, {
                project: input.project!,
                caseId: input.caseId!,
                cwd,
                sourceCwd: input.callerCwd,
              })
            : input.action === 'retire-anchor'
              ? yield* retireContextMaintenanceAnchor(config, {
                  caseId: input.caseId ?? '',
                  evidenceRevision: input.evidenceRevision ?? '',
                  expectedContentHash: input.expectedContentHash ?? '',
                })
              : input.action === 'pause' || input.action === 'resume'
                ? yield* setContextMaintenancePaused(config, input.action === 'pause')
                : input.action === 'undo'
                  ? yield* undoContextMaintenance(config, input.receiptId ?? '')
                  : yield* runContextMaintenance(config, {
                      cwd,
                      project: input.project,
                      maxRecords: input.maxRecords,
                      caseId: input.caseId,
                    });
        return {
          content: [
            {
              type: 'text' as const,
              text: 'version' in result ? renderContextMaintenanceStatus(result) : JSON.stringify(result),
            },
          ],
          structuredContent: result,
        };
      }).pipe(
        Effect.catch(error => {
          if (!Schema.is(ContextMaintenanceBusy)(error)) return Effect.succeed(mcpErrorResult(error));
          const busy = contextMaintenanceBusyResult();
          return Effect.succeed({
            content: [{type: 'text' as const, text: JSON.stringify(busy)}],
            structuredContent: busy,
            isError: true,
          });
        }),
      ),
  );
  server.registerTool(
    'context_maintenance_packet',
    {
      annotations: {readOnlyHint: true, destructiveHint: false},
      description:
        'Read one exact, bounded maintenance decision packet with canonical memory/evidence revisions and reviewed allowable operations.',
      inputSchema: {
        caseId: McpInput.string('Exact case ID from context_maintenance_status'),
        citationId: McpInput.string('Exact citation within case subject evidence selectors'),
        memoryUri: McpInput.string('Exact case subject URI'),
        startLine: McpInput.integer('First excerpt line', {minimum: 1, maximum: 1000000}),
        maximumLines: McpInput.integer('Bounded excerpt lines', {minimum: 1, maximum: 24}),
      },
    },
    ({caseId, ...selection}) =>
      readContextMaintenancePacket(config, caseId ?? '', selection).pipe(
        Effect.map(result => ({
          content: [{type: 'text' as const, text: JSON.stringify(result)}],
          structuredContent: result,
        })),
        Effect.catch(error => Effect.succeed(mcpErrorResult(error))),
      ),
  );
}
