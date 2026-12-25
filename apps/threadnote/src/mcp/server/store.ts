import {codeGraphEnabled} from '@threadnote/workspace/config';
import {compiledHandoffSaveIdentity, eligibleOwnedHandoff} from '../../memory/handoff_save_contract.js';
import {launchOwnedHandoffSave, inspectHandoffSaveOperation} from '../../memory/handoff_save_operation.js';
import type {McpToolCallContext} from '../../effect/ai/mcp.js';
import {Array as EffectArray} from 'effect';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {Cause, Console, DateTime, Effect, Schema} from 'effect';
import {EffectMcpServerRegistry, EffectMcpServerAdapter, McpInput} from '../../effect/ai/mcp.js';
import {enrichMemoryMetadataWithConfiguredLocalAi, normalizeManualMemoryKeywords} from '../../effect/ai/enrichment.js';
import {isInSharedNamespace, sharedTeamNameForUri} from '../../share/index.js';
import {
  MemoryCodeCitationCaptureError,
  type MemoryCodeCitationOrigin,
  renderMemoryCodeCitationOrigin,
} from '@threadnote/context/citation/capture';
import {MAX_MEMORY_CODE_CITATIONS, MEMORY_SCHEMA_VERSION} from '@threadnote/memory/code/citation';
import {
  memoryCodeCitationSharingBlocker,
  memoryCodeCitationSharingBlockerMessage,
} from '@threadnote/memory/code/citation-policy';
import {MAX_MEMORY_RELATIONS, MEMORY_RELATION_TYPES, type MemoryMetadata} from '@threadnote/memory/document';
import {
  tryResolveMemoryKeywordPlan,
  shouldEnrichForKeywordPlan,
  type MemoryKeywordPlan,
} from '../../memory/keywords.js';
import {resolveAuthoredReplacementTarget} from '../../memory/replacement_target.js';
import {
  relationsOfReplacement,
  repeatWhileRecallIndexBusy,
  resolveAuthoredMemoryRelations,
} from '../../memory/relations.js';
import {
  DEFAULT_DEFERRED_CODE_ANCHOR_FINALIZE_LIMIT,
  type DeferredCodeAnchorWriteRequest,
} from '../../memory/deferred/code_anchor.js';
import {finalizeDeferredCodeAnchorsWithDerivedIndexes} from '../../memory/deferred/code_anchor_finalization.js';
import {
  cursorCloudScopeRoots,
  cursorCloudScopeTeams,
  cursorCloudShareForTeam,
  cursorCloudShareForUri,
  cursorCloudUriWithinScope,
  type CursorCloudShareScope,
} from '../../cursor/cloud.js';
import {resourceIdIsWithin} from '@threadnote/store/resource-id';
import {withMissingNoteLineReceipt} from '../../memory/note_fields.js';
import {withRelatedNotesReceipt} from '../../memory/related_notes.js';
import {handoffBranchMetadata, startHandoffRetirement} from '../../memory/handoff_retirement.js';
import {resolveWorkspaceComponentContext} from '../../utils.js';
import {earlierProjectOnSave} from '../../memory/earlier_project.js';
import {olderNoteWithoutProject, resolveMemoryProject} from '../../memory/project_default.js';
import {replacementRefusal} from '../../memory/destination_guard.js';
import {topicOfReplacement} from '../../memory/note_address.js';
import {
  uncitedCodeRefs,
  withEarlierProjectReceipt,
  withOlderNoteReceipt,
  withUncitedCodeRefReceipt,
} from './store_receipts.js';
import {withCodeAnchorFinalizationAnonymousTelemetry} from '../../telemetry/code_anchor_finalization.js';
import {captureMemoryCodeCitationsForMcp} from '../memory_code_citation.js';
import {
  type RuntimeConfig,
  argumentError,
  mcpErrorResult,
  normalizeOptionalMetadata,
  optionalReplaceUri,
  optionalResourceUri,
  optionalResourceUriList,
  requiredText,
  uriSegment,
  withStaleVersionNotice,
} from './common.js';
import {callerCwdProblem, withCallerCwdNotice} from './caller_cwd.js';
import {readMemoryRecordsByUri, writeCursorCloudSharedMemory, writeDurableMemory} from './memory.js';
import {prepareSharedMemoryProposal} from './memory_proposal.js';
import type {ServedNotes} from './served_notes.js';
import {redactSensitiveText} from '@threadnote/platform/scrubber';
import {withCredentialWarning} from '../../memory/credential_warning.js';
import {
  memoryScopeForwardsWrites,
  memoryScopeServerReads,
  memoryScopeWriter,
  resolveMemoryScope,
  type MemoryScopeSource,
} from './cursor_cloud_memory.js';
import {MEMORY_OUTCOME_RESULTS, memoryOutcomeStatus} from '@threadnote/memory/outcome';
import {
  memoryOutcomeInputError,
  outcomeHostSessionId,
  resolveMemoryOutcome,
  type ResolvedMemoryOutcome,
} from '../../test_runs/outcome_match.js';
import {SystemInfo} from '@threadnote/platform/system';
import {teamMemoryWriterUnavailableResult} from '../../team_memory_server/forward.js';
import {
  teamMemoryWriteFailure,
  type TeamMemoryWriter,
  visibleTeamMemoryWriteStatus,
} from '../../team_memory_server/write_pipeline.js';
import {
  isTeamMemoryPerson,
  teamMemoryHandoffRight,
  teamMemoryCallerOf,
  teamMemoryDurableWrite,
  teamMemoryShareRight,
} from '../../team_memory_server/access.js';
import {teamMemorySourceAgentClient} from '../../team_memory_server/config.js';
import {TEAM_MEMORY_REFUSAL_SHARE_NONE} from '../../team_memory_server/metrics.js';
import {readScopedServerHandoff} from '../../team_memory_server/handoffs.js';
import type {SharedMemoryServerMode} from '../../effect/share/lock.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';
import {Option as EffectOption} from 'effect';

export function registerMemoryWriteStatusTool(
  server: EffectMcpServerRegistry,
  config: RuntimeConfig,
  writer?: TeamMemoryWriter,
  /** A reader: the reader routes the call to the writer, so the tool here only refuses it. */
  forwardsWrites = false,
  servedNotes?: ServedNotes,
): void {
  server.registerTool(
    'memory_write_status',
    {
      nativeFree: true,
      annotations: {readOnlyHint: false},
      description: `${writer || forwardsWrites ? 'Write status: pending, pushed, conflict, stuck, settled (finished, record compacted) or stored (server handoff); or owned handoff status. ' : 'Owned handoff status. '}Resubmit only when state=failed and retrySafe=true.`,
      inputSchema: {
        operationId: Schema.String,
        cancel: McpInput.boolean('Cancel before authorization'),
      },
    },
    ({operationId, cancel}, {requestContext}) =>
      Effect.gen(function* () {
        if (forwardsWrites) return teamMemoryWriterUnavailableResult();
        const status =
          writer === undefined
            ? undefined
            : visibleTeamMemoryWriteStatus(
                requestContext.identity,
                operationId,
                yield* writer.writeStatus(operationId),
              );
        if (status !== undefined) return status;
        const inspected = yield* inspectHandoffSaveOperation(config, operationId, cancel);
        servedNotes?.recordWorkerStatus(inspected);
        return inspected;
      }),
  );
}

export function registerStoreTool(
  server: EffectMcpServerRegistry,
  config: RuntimeConfig,
  name: string,
  description: string,
  scopeSource?: MemoryScopeSource,
  servedNotes?: ServedNotes,
): void {
  if (name === 'remember_context' && scopeSource === undefined)
    registerMemoryWriteStatusTool(server, config, undefined, false, servedNotes);
  const profileLabel = scopeSource?.label ?? 'Personal Cursor Cloud';
  const writer = memoryScopeWriter(scopeSource);
  // A reader has the writer tool schema; its writes go to the writer and never reach this handler.
  const serverWrites = memoryScopeServerReads(scopeSource) !== undefined;
  const forwardsWrites = memoryScopeForwardsWrites(scopeSource);
  const handoffDescription =
    name === 'remember_context'
      ? ' Handoff: task; decisions/invariants; verification; blockers/risks; next_step. CodeRefs enable compact resume. Skip Knowledge Delta review.'
      : '';
  server.registerTool(
    name,
    {
      annotations: {readOnlyHint: false, destructiveHint: true},
      description: `${description}${handoffDescription} Never store secrets, credentials, customer data, or raw logs.`,
      inputSchema: {
        callerCwd: McpInput.string('Absolute cwd'),
        codeRefs: McpInput.stringOrStrings(
          `${codeGraphEnabled(config) ? 'Graph-indexed repo path/cgs_/cgr_' : 'Repo path, or path#name for one function'}; max ${MAX_MEMORY_CODE_CITATIONS}`,
          {maximumItems: MAX_MEMORY_CODE_CITATIONS},
        ),
        citationPolicy: McpInput.literals(['require-current', 'defer']),
        clearKeywords: McpInput.boolean('handoff/smoke allowed'),
        expectedContentHash: McpInput.string('hash from read/recall, or absent'),
        kind: McpInput.literals(['durable', 'handoff', 'incident', 'preference', 'smoke']),
        outcome: Schema.optionalKey(
          Schema.Struct({
            attempted: Schema.String,
            result: Schema.Literals(MEMORY_OUTCOME_RESULTS),
            verification: McpInput.string('Test command run'),
          }).annotate({description: 'durable only'}),
        ),
        keywords: McpInput.stringOrStrings('Keywords; no smoke', {
          maximumItems: 32,
        }),
        // The server does not read the caller's checkout, so it infers no project from callerCwd.
        project: McpInput.string(
          serverWrites
            ? 'Namespace; a handoff without it has no project'
            : 'Default: callerCwd repo; none for preference',
        ),
        references: McpInput.stringOrStrings('URIs'),
        relations: Schema.optionalKey(
          Schema.Array(
            Schema.Struct({
              type: Schema.Literals(MEMORY_RELATION_TYPES),
              uri: Schema.String,
            }),
          ).check(Schema.isMaxLength(MAX_MEMORY_RELATIONS)),
        ),
        replaceUri: McpInput.string(),
        regenerateKeywords: McpInput.boolean('no handoff/smoke'),
        text: McpInput.string('Durable with codeRefs: start with lines Applies to:, Invariant:'),
        sourceAgentClient: McpInput.string(),
        status: McpInput.literals(['active', 'archived', 'expired', 'superseded']),
        ...(serverWrites ? {share: McpInput.string('Target share for durable memory')} : {}),
        ...(scopeSource && !serverWrites
          ? {team: McpInput.string(`Target ${profileLabel} share for durable memory`)}
          : {}),
        topic: McpInput.string(),
      },
    },
    Effect.fn('mcp_server.store')(function* (
      {
        callerCwd,
        citationPolicy,
        clearKeywords,
        codeRefs,
        expectedContentHash,
        keywords,
        kind,
        outcome,
        project,
        references,
        regenerateKeywords,
        relations,
        replaceUri,
        share,
        sourceAgentClient,
        status,
        team,
        text,
        topic,
      },
      context: McpToolCallContext,
    ) {
      if (forwardsWrites) return teamMemoryWriterUnavailableResult();
      // On a server, callerCwd is a path on the client.
      const cwdProblem = serverWrites ? undefined : yield* callerCwdProblem(callerCwd);
      if (cwdProblem?.kind === 'file')
        return argumentError(
          `${name} ${cwdProblem.text} Nothing was saved. Pass the absolute path of the checkout that you work in.`,
        );
      const authoredTexts = [
        text,
        topic,
        project,
        sourceAgentClient,
        // The store redacts this text, and it does not store a keyword that is a known token.
        outcome && redactSensitiveText(outcome.attempted),
        ...normalizeManualMemoryKeywords(stringList(keywords)),
      ];
      if (outcome !== undefined) {
        const outcomeError =
          (kind ?? 'durable') === 'durable'
            ? memoryOutcomeInputError(outcome)
            : 'outcome is supported only for kind=durable.';
        if (outcomeError !== undefined) return argumentError(`${name} ${outcomeError}`);
      }
      // Accept the same compact memories/ pointers that recall returns and read_context resolves.
      const checkedReplaceUri = optionalReplaceUri(replaceUri, name, config.user);
      if (!checkedReplaceUri.ok) {
        return checkedReplaceUri.error;
      }
      const ownedArgs = {
        callerCwd,
        citationPolicy,
        clearKeywords,
        codeRefs,
        keywords,
        kind,
        project,
        references,
        regenerateKeywords,
        relations,
        replaceUri: checkedReplaceUri.value,
        sourceAgentClient,
        status,
        team,
        text,
        topic,
      };
      if (
        scopeSource === undefined &&
        context.requestContext.liveTransport &&
        expectedContentHash === undefined &&
        compiledHandoffSaveIdentity() &&
        eligibleOwnedHandoff(ownedArgs, config.user)
      )
        return yield* launchOwnedHandoffSave(
          config,
          ownedArgs,
          servedNotes?.forWrite([checkedReplaceUri.value]).expected,
        ).pipe(
          Effect.tap(result => Effect.sync(() => servedNotes?.recordWorkerSave(result, checkedReplaceUri.value))),
          Effect.tap(result => startHandoffRetirement(config, result, {callerCwd, project})),
          Effect.map(result => withCredentialWarning(config, result, authoredTexts)),
          Effect.flatMap(result => withCallerCwdNotice(result, callerCwd)),
        );
      // With a server writer, a caller without a share gets the write refusal below, not an error.
      const memoryScope = yield* resolveMemoryScope(
        scopeSource,
        context.requestContext.identity,
        kind === 'handoff' || writer !== undefined,
      );
      const checkedText = requiredText(text, name, 'text', {text: 'Durable engineering note...'});
      if (!checkedText.ok) {
        return checkedText.error;
      }
      const checkedReferences = optionalResourceUriList(references, name, {personalMemoryUser: config.user});
      if (!checkedReferences.ok) {
        return checkedReferences.error;
      }
      const memoryKind = kind ?? 'durable';
      // One live policy: the request identity. A call without an identity gets no write.
      const {identity} = context.requestContext;
      const canWriteShare = (id: string) => teamMemoryShareRight(identity, id) === 'write';
      const durableWrite = (id: string) => teamMemoryDurableWrite(identity, id);
      let proposes = false;
      let selectedShare: CursorCloudShareScope | undefined;
      const requestedTeam = typeof team === 'string' ? team : undefined;
      const shareWriteRefusal = (activeWriter: TeamMemoryWriter, id: string) =>
        Effect.as(
          activeWriter.recordWriteRefusal(id, 'token-read-only'),
          teamMemoryWriteFailure(
            'token-read-only',
            `You have no right to write to share ${id}${teamMemoryShareRight(identity, id) === 'propose' ? ', and it accepts no proposals' : ''}. Put the content in your final message. Do not retry this write.`,
            {retrySafe: false, share: id},
          ),
        );
      const closedWriteRefusal = (activeWriter: TeamMemoryWriter) =>
        Effect.gen(function* () {
          if (teamMemoryCallerOf(identity) === undefined)
            yield* Console.error(`Team memory writer refused a ${memoryKind} write: no request identity.`);
          // The rights of a person for the shares and for the handoffs differ, so the text names the refused kind.
          const person = isTeamMemoryPerson(context.requestContext.identity);
          const allowedShares = memoryScope === undefined ? [] : cursorCloudScopeTeams(memoryScope);
          // Without `share`, the replaced address names it. The scope has only readable shares, so a hidden share stays
          // unknown.
          const requestedShare =
            (typeof share === 'string' ? EffectString.trim(share) : '') ||
            ((memoryScope && checkedReplaceUri.value
              ? cursorCloudShareForUri(memoryScope, checkedReplaceUri.value)?.team
              : undefined) ??
              '');
          const knownShare = EffectArray.contains(allowedShares, requestedShare);
          if (person && knownShare && memoryKind === 'durable')
            return yield* shareWriteRefusal(activeWriter, requestedShare);
          const refusalShare = knownShare ? requestedShare : TEAM_MEMORY_REFUSAL_SHARE_NONE;
          yield* activeWriter.recordWriteRefusal(refusalShare, 'token-read-only');
          const hint =
            memoryKind === 'handoff'
              ? 'Put the handoff in your final message.'
              : 'Put the content in your final message.';
          return teamMemoryWriteFailure(
            'token-read-only',
            `This token allows no ${person ? `${memoryKind} ` : ''}writes. ${hint} Do not retry this write.`,
            {retrySafe: false, ...(knownShare ? {share: requestedShare} : {})},
          );
        });
      if (writer !== undefined && memoryKind === 'durable') {
        const allowedShares = memoryScope === undefined ? [] : cursorCloudScopeTeams(memoryScope);
        if (!EffectArray.some(allowedShares, id => canWriteShare(id) || durableWrite(id) !== undefined))
          return yield* closedWriteRefusal(writer);
        if (memoryScope !== undefined) {
          const routed = yield* writer.route({
            // A share that accepts neither a write nor a proposal of this caller is no target for a new project.
            accepts: durableWrite,
            allowedShares,
            project: normalizeOptionalMetadata(project),
            replaceShare: checkedReplaceUri.value
              ? (cursorCloudShareForUri(memoryScope, checkedReplaceUri.value)?.team ?? null)
              : undefined,
            requestedShare: typeof share === 'string' ? share : undefined,
          });
          if (routed._tag === 'rejected') return routed.result;
          // The routed share is the only candidate. A share that does not accept the memory is not replaced by another.
          const accepted = durableWrite(routed.share);
          if (accepted === undefined && !canWriteShare(routed.share))
            return yield* shareWriteRefusal(writer, routed.share);
          if (accepted === undefined) {
            yield* writer.recordWriteRefusal(routed.share, 'share-read-only');
            return teamMemoryWriteFailure(
              'share-read-only',
              `Share ${routed.share} does not accept durable writes from remote agents. Put the content in your final message or a handoff. Do not retry this write.`,
              {retrySafe: false, share: routed.share},
            );
          }
          proposes = accepted === 'propose';
          selectedShare = cursorCloudShareForTeam(memoryScope, routed.share);
        }
      } else {
        if (
          writer !== undefined &&
          memoryKind === 'handoff' &&
          teamMemoryHandoffRight(context.requestContext.identity) !== 'write'
        )
          return yield* closedWriteRefusal(writer);
        if (memoryScope) {
          const selection = yield* Effect.try({
            try: () => ({
              teamShare: Effect2.pipe(requestedTeam, effectOptionalString =>
                effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
              )
                ? cursorCloudShareForTeam(memoryScope, requestedTeam)
                : undefined,
              replaceShare: checkedReplaceUri.value
                ? cursorCloudShareForUri(memoryScope, checkedReplaceUri.value)
                : undefined,
            }),
            catch: error => (error instanceof Error ? error.message : String(error)),
          }).pipe(Effect.result);
          if (selection._tag === 'Failure') return argumentError(selection.failure);
          const {teamShare, replaceShare} = selection.success;
          if (
            Effect2.pipe(requestedTeam, effectOptionalString =>
              effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
            ) &&
            !teamShare
          ) {
            return argumentError(
              `${name} team must be one of: ${EffectArray.join(cursorCloudScopeTeams(memoryScope), ', ')}.`,
            );
          }
          if (memoryKind === 'durable' && checkedReplaceUri.value && !replaceShare) {
            return argumentError(`${name} replaceUri must stay within a configured ${profileLabel} share.`);
          }
          if (teamShare && replaceShare && teamShare.team !== replaceShare.team) {
            return argumentError(`${name} team must match the share containing replaceUri.`);
          }
          selectedShare = teamShare ?? replaceShare ?? cursorCloudShareForTeam(memoryScope, undefined);
          if (memoryKind === 'durable' && !selectedShare) {
            return argumentError(
              `${name} requires team when several ${profileLabel} shares are configured: ${EffectArray.join(cursorCloudScopeTeams(memoryScope), ', ')}.`,
            );
          }
        }
      }
      if (memoryScope && memoryKind !== 'durable' && memoryKind !== 'handoff') {
        return argumentError(
          `${name} supports durable shared memories and transient local handoffs in the ${memoryScope?.label ?? 'Cursor Cloud'} profile.`,
        );
      }
      if (memoryScope) {
        const outsideReference = EffectOption.getOrUndefined(
          EffectOption.map(EffectOption.fromNullishOr(checkedReferences.value), __effectArrayReceiver =>
            EffectOption.getOrUndefined(
              EffectArray.findFirst(__effectArrayReceiver, reference =>
                memoryKind === 'durable'
                  ? !resourceIdIsWithin(reference, selectedShare!.root)
                  : !cursorCloudUriWithinScope(memoryScope, reference),
              ),
            ),
          ),
        );
        if (outsideReference) {
          return argumentError(
            `${name} references must stay within ${memoryKind === 'durable' ? `the selected share ${selectedShare!.team}` : `the configured ${profileLabel} shares`}.`,
          );
        }
        const handoffRoot = `threadnote://user/${uriSegment(config.user)}/memories/handoffs`;
        if (
          memoryKind === 'handoff' &&
          checkedReplaceUri.value &&
          !resourceIdIsWithin(checkedReplaceUri.value, handoffRoot)
        ) {
          return argumentError(`${name} local handoff replaceUri must stay within ${handoffRoot}.`);
        }
      }
      // callerCwd is a path on the client. The team memory server never probes it on its own file system: it infers
      // no project and no workspace scope from it, and it cannot capture code references.
      const localCallerCwd = serverWrites ? undefined : callerCwd;
      if (serverWrites && stringList(codeRefs).length > 0)
        return argumentError(
          `${name} codeRefs are not supported by the team memory server: it cannot read the caller's checkout.`,
        );
      const resolvedOutcome =
        outcome === undefined
          ? undefined
          : yield* resolveMemoryOutcome(
              config.agentContextHome,
              outcome,
              localCallerCwd,
              outcomeHostSessionId(context.requestContext, (yield* SystemInfo).environment()),
            );
      const metadata: MemoryMetadata = {
        kind: memoryKind,
        ...(resolvedOutcome === undefined ? {} : {outcome: resolvedOutcome.outcome}),
        project: normalizeOptionalMetadata(project),
        references: checkedReferences.value,
        schemaVersion: MEMORY_SCHEMA_VERSION,
        // Server writes mark the client name as unverified, and name a verified person (R-PHASE1-IDENTITY).
        sourceAgentClient: writer
          ? teamMemorySourceAgentClient(context.requestContext.identity, sourceAgentClient)
          : (sourceAgentClient ?? 'mcp'),
        status: status ?? 'active',
        timestamp: DateTime.formatIso(yield* DateTime.now),
        topic: normalizeOptionalMetadata(topic),
        ...(memoryKind === 'handoff' && localCallerCwd !== undefined && cwdProblem === undefined
          ? yield* handoffBranchMetadata(localCallerCwd)
          : {}),
      };
      let savedProject = metadata.project;
      return yield* Effect.gen(function* () {
        const requestedCodeRefs = stringList(codeRefs);
        if (citationPolicy === 'defer' && requestedCodeRefs.length === 0) {
          return argumentError(`${name} citationPolicy=defer requires at least one codeRef.`);
        }
        if (citationPolicy === 'defer' && metadata.status !== 'active') {
          return argumentError(`${name} citationPolicy=defer requires status=active.`);
        }
        if (requestedCodeRefs.length > 0 && !callerCwd) {
          return argumentError(`${name} requires absolute callerCwd when codeRefs are provided.`);
        }
        const replacement =
          memoryScope === undefined && checkedReplaceUri.value
            ? yield* repeatWhileRecallIndexBusy(resolveAuthoredReplacementTarget(config, checkedReplaceUri.value))
            : undefined;
        // On the server, a handoff written with status archived replaces the active handoff of its project and topic.
        const archivedServerHandoff =
          writer &&
          memoryKind === 'handoff' &&
          metadata.status === 'archived' &&
          checkedReplaceUri.value === undefined &&
          metadata.project !== undefined &&
          metadata.topic !== undefined
            ? yield* readScopedServerHandoff(config, metadata.project, metadata.topic)
            : undefined;
        const replaceUri = replacement?.canonicalUri ?? checkedReplaceUri.value ?? archivedServerHandoff;
        const sharedTarget =
          (memoryScope !== undefined && memoryKind === 'durable') ||
          (replaceUri !== undefined && isInSharedNamespace(config, replaceUri));
        const effectiveCitationPolicy =
          citationPolicy ??
          (requestedCodeRefs.length > 0 && !sharedTarget && metadata.status === 'active' ? 'defer' : 'require-current');
        // Private defer cites the subset that resolves, as deferred finalization does.
        const citesPresentSubset = effectiveCitationPolicy === 'defer' && !sharedTarget;
        const captured = yield* captureMemoryCodeCitationsForMcp(
          config,
          {
            callerCwd: callerCwd!,
            ...(project === undefined ? {} : {project}),
            refs: requestedCodeRefs,
            omitUnresolved: citesPresentSubset,
            declarationNames: true,
          },
          name,
        );
        const deferredCodeAnchor: DeferredCodeAnchorWriteRequest | undefined =
          !captured.ok &&
          effectiveCitationPolicy === 'defer' &&
          Schema.is(MemoryCodeCitationCaptureError)(captured.failure) &&
          captured.failure.recovery
            ? {
                callerCwd: callerCwd!,
                codeRefs: requestedCodeRefs,
                ...(project === undefined ? {} : {project}),
                ...(captured.failure.labelNote === undefined ? {} : {labelNote: captured.failure.labelNote}),
                recovery: captured.failure.recovery,
              }
            : undefined;
        if (!captured.ok && !deferredCodeAnchor) return captured.error;
        if (deferredCodeAnchor && sharedTarget) {
          return argumentError(`${name} deferred code anchors are private-local and cannot write shared memory.`);
        }
        const codeCitations = captured.ok ? captured.citations : ([] as const);
        const workspaceComponent = localCallerCwd
          ? yield* resolveWorkspaceComponentContext({cwd: localCallerCwd, includeProcessCwd: false})
          : undefined;
        const replaced = replacement?.record;
        const [remoteReplaced] =
          replacement === undefined && replaceUri ? yield* readMemoryRecordsByUri(config, [replaceUri]) : [];
        const replaceTarget = replaced ?? remoteReplaced;
        let earlierProject: Effect.Success<ReturnType<typeof earlierProjectOnSave>>;
        if (!serverWrites) {
          savedProject = yield* resolveMemoryProject({
            callerCwd: localCallerCwd,
            kind: memoryKind,
            project,
            replaced: replaceTarget?.metadata,
          });
          const refusal = yield* replacementRefusal(
            config,
            replaceTarget,
            {...metadata, project: savedProject, topic: topicOfReplacement(replaceTarget, metadata.topic)},
            {callerCwd: localCallerCwd, project: normalizeOptionalMetadata(project)},
          );
          if (refusal !== undefined) return argumentError(refusal);
          earlierProject =
            memoryScope === undefined
              ? yield* earlierProjectOnSave(
                  config,
                  {...metadata, project: savedProject},
                  {callerCwd: localCallerCwd, project, replaceUri},
                )
              : undefined;
          if (earlierProject?.isRefusal) return argumentError(earlierProject.text);
        }
        const sharedTeam = replaceUri ? sharedTeamNameForUri(config, replaceUri) : undefined;
        const relationScopes = memoryScope
          ? memoryKind === 'durable'
            ? [selectedShare!.root]
            : cursorCloudScopeRoots(memoryScope)
          : [
              sharedTeam
                ? `threadnote://user/${uriSegment(config.user)}/memories/shared/${uriSegment(sharedTeam)}`
                : `threadnote://user/${uriSegment(config.user)}/memories`,
            ];
        const authoredRelations = yield* repeatWhileRecallIndexBusy(
          resolveAuthoredMemoryRelations(config, relations ?? [], {
            allowedUriScopes: relationScopes,
            sourceMemoryId: replaceTarget?.metadata.memoryId,
            sourceUri: replaceUri,
          }),
        );
        const replacementRelations = yield* relationsOfReplacement(
          replaceTarget?.metadata.relations,
          authoredRelations.relations,
        );
        const requestedKeywords = stringList(keywords);
        const keywordArguments = requestedKeywords.length > 0 || clearKeywords === true || regenerateKeywords === true;
        const keywordPlanOutcome = tryResolveMemoryKeywordPlan({
          keywords: requestedKeywords.length > 0 ? requestedKeywords : undefined,
          clearKeywords,
          regenerateKeywords,
          replacedKeywords: replaceTarget?.metadata.keywords,
          shared: sharedTarget,
          kind: memoryKind,
          surface: 'mcp',
        });
        if ('message' in keywordPlanOutcome) {
          return argumentError(keywordPlanOutcome.message);
        }
        const keywordPlan: MemoryKeywordPlan = keywordPlanOutcome.plan;
        const scopedMetadata = {
          ...metadata,
          ...(codeCitations.length === 0 ? {} : {codeCitations}),
          ...(keywordPlan.mode === 'explicit' || keywordPlan.mode === 'preserved'
            ? {keywords: keywordPlan.keywords}
            : {}),
          ...(replacementRelations.relations === undefined ? {} : {relations: replacementRelations.relations}),
          ...(commonCitationSourceCommit(codeCitations) === undefined
            ? {}
            : {sourceCommit: commonCitationSourceCommit(codeCitations)}),
          memoryId: replacement?.memoryId ?? replaceTarget?.metadata.memoryId,
          project: savedProject,
          workspaceScope: replaceTarget ? replaceTarget.metadata.workspaceScope : workspaceComponent?.scope,
        } satisfies MemoryMetadata;
        if (memoryScope && memoryKind === 'durable') {
          const citationBlocker = memoryCodeCitationSharingBlocker(scopedMetadata);
          if (citationBlocker) {
            return argumentError(
              `Refusing shared memory write: ${memoryCodeCitationSharingBlockerMessage(citationBlocker)}.`,
            );
          }
          const sharedWrite = {
            bodyText: checkedText.value,
            // A call that names the project selects the note of that project, also from another repository.
            callerCwd: normalizeOptionalMetadata(project) === undefined ? localCallerCwd : undefined,
            // The server writer updates the index after the journal append; see `TeamMemoryWriter.readConsistency`.
            deferRecallIndexRefresh: writer !== undefined,
            expectedContentHash,
            expectedSourceContent: authoredRelations.targets,
            keepCodeCitations: writer !== undefined,
            keywordArguments,
            metadata: scopedMetadata,
            replaceUri,
          };
          const writeShared = (server?: SharedMemoryServerMode) =>
            writeCursorCloudSharedMemory(config, selectedShare!, sharedWrite, server);
          const result = yield* writer === undefined
            ? writeShared()
            : proposes
              ? writer.propose(selectedShare!.team, readHead =>
                  prepareSharedMemoryProposal(config, selectedShare!, sharedWrite, readHead),
                )
              : writer.writeDurable(selectedShare!.team, expectedContentHash, writeShared, replaceUri);
          const sharedReceiptResult = withMemoryRelationReceipt(
            withClearedCodeCitationReceipt(
              withOutcomeReceipt(result, resolvedOutcome, replaceTarget?.metadata.outcome !== undefined),
              sharedWrite.keepCodeCitations ? 0 : replaceTarget?.metadata.codeCitations?.length,
              codeCitations.length,
            ),
            replacementRelations,
          );
          return keywordPlan.mode === 'cleared'
            ? withClearedKeywordReceipt(
                sharedReceiptResult,
                replaceTarget?.metadata.keywords?.length,
                scopedMetadata.keywords?.length ?? 0,
              )
            : sharedReceiptResult;
        }
        const enrichedMetadata =
          memoryScope ||
          (replaceUri && isInSharedNamespace(config, replaceUri)) ||
          !shouldEnrichForKeywordPlan(keywordPlan)
            ? scopedMetadata
            : yield* enrichMemoryMetadataWithConfiguredLocalAi(config, scopedMetadata, checkedText.value).pipe(
                // Keywords are optional: any enrichment failure, including busy local inference admission or a
                // model defect, keeps the write and its authored metadata.
                Effect.catchCauseIf(
                  cause => !Cause.hasInterrupts(cause),
                  cause =>
                    Effect.logWarning(
                      `Local AI memory enrichment skipped: ${EffectString.slice(0, 300)(Cause.pretty(cause))}`,
                    ).pipe(Effect.as(scopedMetadata)),
                ),
              );
        const result = yield* writeDurableMemory(config, {
          bodyText: checkedText.value,
          callerCwd: localCallerCwd,
          deferRecallIndexRefresh: writer !== undefined,
          deferredCodeAnchor,
          expectedContentHash,
          keywordArguments,
          expectedReplaceContent: replacement?.record?.content,
          expectedReplaceMemoryId: replacement?.memoryId,
          expectedSourceContent: authoredRelations.targets,
          metadata: enrichedMetadata,
          replaceUri,
          servedNote: servedNotes?.forWrite([replaceUri, checkedReplaceUri.value]),
          serverHandoff: writer !== undefined && memoryKind === 'handoff',
          // A server handoff gets a journal sequence in the URI locks and stays on the writer volume; it is never
          // committed to Git.
          ...(writer && memoryKind === 'handoff'
            ? {inUriLocks: (stored: CallToolResult) => writer.journalHandoff(stored, replaceUri)}
            : {}),
        });
        const projectedResult =
          memoryScope && memoryKind === 'handoff'
            ? {
                ...result,
                _meta: {
                  ...result._meta,
                  'threadnote.io/persistence': writer
                    ? {
                        durability: 'team-memory-server-volume',
                        note: 'This handoff is stored on the team memory server only.',
                        type: 'threadnote-cloud-persistence',
                        version: 1,
                      }
                    : {
                        durability: 'cloud-workspace-local',
                        note: 'This handoff may not survive a new Cursor Cloud session.',
                        type: 'threadnote-cloud-persistence',
                        version: 1,
                      },
                },
              }
            : result;
        const relationReceiptResult = withMemoryRelationReceipt(
          withOutcomeReceipt(projectedResult, resolvedOutcome, replaceTarget?.metadata.outcome !== undefined),
          replacementRelations,
        );
        const keywordReceiptResult =
          keywordPlan.mode === 'cleared'
            ? withClearedKeywordReceipt(
                relationReceiptResult,
                replaceTarget?.metadata.keywords?.length,
                enrichedMetadata.keywords?.length ?? 0,
              )
            : relationReceiptResult;
        const citationReceiptResult = deferredCodeAnchor
          ? withDeferredCodeAnchorWriteReceipt(keywordReceiptResult, deferredCodeAnchor)
          : withUncitedCodeRefReceipt(
              withCitationOriginReceipt(
                withClearedCodeCitationReceipt(
                  keywordReceiptResult,
                  replaceTarget?.metadata.codeCitations?.length,
                  codeCitations.length,
                ),
                captured.ok ? captured : undefined,
              ),
              citesPresentSubset ? uncitedCodeRefs(requestedCodeRefs, codeCitations, codeGraphEnabled(config)) : [],
            );
        const olderNote =
          memoryScope !== undefined || citationReceiptResult.isError === true
            ? undefined
            : yield* olderNoteWithoutProject(config, scopedMetadata, {callerCwd: localCallerCwd, project, replaceUri});
        return withHandoffResumeReceipt(
          withEarlierProjectReceipt(withOlderNoteReceipt(citationReceiptResult, olderNote), earlierProject?.text),
          {
            capturedCodeCitationCount: codeCitations.length,
            kind: memoryKind,
            pendingCodeRefCount: deferredCodeAnchor?.codeRefs.length ?? 0,
            status: metadata.status,
          },
        );
      }).pipe(
        Effect.tap(result =>
          memoryKind === 'handoff' && scopeSource === undefined && context.requestContext.liveTransport
            ? startHandoffRetirement(config, result, {
                callerCwd,
                project: savedProject,
              })
            : Effect.void,
        ),
        Effect.map(result =>
          withMissingNoteLineReceipt(result, {
            body: checkedText.value,
            codeRefCount: stringList(codeRefs).length,
            hasOutcome: outcome !== undefined,
            kind: memoryKind,
          }),
        ),
        Effect.flatMap(
          serverWrites
            ? Effect.succeed
            : result =>
                withRelatedNotesReceipt(
                  config,
                  withCredentialWarning(config, result, authoredTexts),
                  memoryScope && cursorCloudScopeRoots(memoryScope),
                ),
        ),
        // On a server, callerCwd is a path on the client.
        Effect.flatMap(result => withCallerCwdNotice(result, serverWrites ? undefined : callerCwd)),
        Effect.flatMap(withStaleVersionNotice),
      );
    }),
  );
}

export function registerFinalizeCodeRefsTool(server: EffectMcpServerAdapter, config: RuntimeConfig): void {
  server.registerTool(
    'finalize_code_refs',
    {
      annotations: {readOnlyHint: false, destructiveHint: true, idempotentHint: true},
      description:
        'Finalize deferred private code citations from ready graphs. Never indexes. Omit uri to finalize up to 25 pending personal memories.',
      inputSchema: {
        uri: McpInput.string('Pending memory URI'),
      },
    },
    ({uri}) =>
      Effect.gen(function* () {
        const checkedUri = optionalResourceUri(uri, 'finalize_code_refs', 'uri', {personalMemoryUser: config.user});
        if (!checkedUri.ok) return checkedUri.error;
        const receipt = yield* withCodeAnchorFinalizationAnonymousTelemetry(
          'explicit',
          finalizeDeferredCodeAnchorsWithDerivedIndexes(config, {
            limit: DEFAULT_DEFERRED_CODE_ANCHOR_FINALIZE_LIMIT,
            ...(checkedUri.value === undefined ? {} : {uris: [checkedUri.value]}),
          }),
        );
        const summary = EffectArray.join(
          [
            `Deferred code anchors: ${receipt.finalizedCount} finalized, ${receipt.pendingCount} pending, ${receipt.conflictCount} conflict, ${receipt.failedCount} failed.`,
            ...(receipt.derivedIndexes
              ? [
                  `Derived indexes: ${receipt.derivedIndexes.state}${receipt.derivedIndexes.state === 'deferred' ? ' · repair needed' : ''}.`,
                ]
              : []),
            ...EffectArray.map(
              receipt.items,
              item =>
                `- ${item.memoryUri ?? 'invalid intent'}: ${item.state}` +
                (item.code ? ` [${item.code}]` : '') +
                (item.reason ? ` (${item.reason})` : '') +
                (item.recoveryAction ? ` · next: ${item.recoveryAction}` : '') +
                (item.citationCount === undefined ? '' : ` · ${item.citationCount} citation(s)`) +
                (item.graphProjects === undefined
                  ? ''
                  : ` · graph project ${EffectArray.join(item.graphProjects, ', ')}`),
            ),
          ],
          '\n',
        );
        return {content: [{type: 'text' as const, text: summary}], structuredContent: receipt};
      }).pipe(Effect.catch(error => Effect.succeed(mcpErrorResult(error)))),
  );
}

function stringList(value: string | readonly string[] | undefined): readonly string[] {
  return typeof value === 'string' ? [value] : (value ?? []);
}

function commonCitationSourceCommit(citations: readonly {readonly sourceCommit: string}[]): string | undefined {
  const commits = new Set(EffectArray.map(citations, citation => citation.sourceCommit));
  return commits.size === 1 ? citations[0]?.sourceCommit : undefined;
}

function withOutcomeReceipt(
  result: CallToolResult,
  resolved: ResolvedMemoryOutcome | undefined,
  replacedOutcome: boolean,
): CallToolResult {
  if (result.isError === true || (resolved === undefined && !replacedOutcome)) return result;
  const status = memoryOutcomeStatus(resolved?.outcome);
  const reason = resolved?.reason;
  const note =
    status === undefined
      ? 'Cleared the prior outcome; provide outcome to record it again.'
      : `Outcome recorded as ${status}${reason === undefined ? '' : `: ${reason}`}.`;
  return {
    ...result,
    content: [...result.content, {type: 'text', text: note}],
    structuredContent: {
      ...(result.structuredContent ?? {}),
      ...(status === undefined
        ? {clearedOutcome: true}
        : {outcome: {status, ...(reason === undefined ? {} : {reason})}}),
    },
  };
}

function withClearedCodeCitationReceipt(
  result: CallToolResult,
  previousCount: number | undefined,
  currentCount: number,
): CallToolResult {
  if (result.isError === true || !previousCount || currentCount > 0) return result;
  const note = `Cleared ${previousCount} prior code citation(s); provide codeRefs to recapture them.`;
  return {
    ...result,
    content: [...result.content, {type: 'text', text: note}],
    structuredContent: {
      ...(result.structuredContent ?? {}),
      clearedCodeCitations: previousCount,
    },
  };
}

function withCitationOriginReceipt(
  result: CallToolResult,
  origin: MemoryCodeCitationOrigin | undefined,
): CallToolResult {
  const text = origin === undefined ? undefined : renderMemoryCodeCitationOrigin(origin);
  if (result.isError === true || origin === undefined || text === undefined) return result;
  return {
    ...result,
    content: [...result.content, {type: 'text', text}],
    structuredContent: {
      ...(result.structuredContent ?? {}),
      citationGraphProjects: origin.projects,
      ...(origin.labelNote === undefined ? {} : {citationProjectNote: origin.labelNote}),
    },
  };
}

function withHandoffResumeReceipt(
  result: CallToolResult,
  memory: {
    readonly capturedCodeCitationCount: number;
    readonly kind: MemoryMetadata['kind'];
    readonly pendingCodeRefCount: number;
    readonly status: MemoryMetadata['status'];
  },
): CallToolResult {
  if (
    result.isError === true ||
    memory.kind !== 'handoff' ||
    memory.status !== 'active' ||
    memory.capturedCodeCitationCount > 0
  ) {
    return result;
  }
  const pending = memory.pendingCodeRefCount > 0;
  const reason = pending ? 'pending-code-refs' : 'missing-code-refs';
  const note = pending
    ? 'CodeRefs pending: compact exact-current resume remains unavailable until citations finalize.'
    : 'No codeRefs: compact exact-current resume is unavailable for this handoff.';
  return {
    ...result,
    content: [...result.content, {type: 'text', text: note}],
    structuredContent: {
      ...(result.structuredContent ?? {}),
      exactCurrentResume: {eligible: false, reason},
    },
  };
}

function withMemoryRelationReceipt(
  result: CallToolResult,
  {clearedCount, keptNote}: Effect.Success<ReturnType<typeof relationsOfReplacement>>,
): CallToolResult {
  if (result.isError === true) return result;
  const notes = [
    ...(clearedCount === 0
      ? []
      : [`Cleared ${clearedCount} prior memory relation(s); provide relations to author the replacement edges.`]),
    ...(keptNote === undefined ? [] : [keptNote]),
  ];
  return {
    ...result,
    content: [...result.content, ...EffectArray.map(notes, text => ({type: 'text' as const, text}))],
    ...(clearedCount === 0
      ? {}
      : {structuredContent: {...(result.structuredContent ?? {}), clearedMemoryRelations: clearedCount}}),
  };
}

function withClearedKeywordReceipt(
  result: CallToolResult,
  previousCount: number | undefined,
  currentCount: number,
): CallToolResult {
  if (result.isError === true || !previousCount || currentCount > 0) return result;
  const note = `Cleared ${previousCount} prior keyword(s); provide keywords to set them explicitly.`;
  return {
    ...result,
    content: [...result.content, {type: 'text', text: note}],
    structuredContent: {
      ...(result.structuredContent ?? {}),
      clearedKeywords: previousCount,
    },
  };
}

function withDeferredCodeAnchorWriteReceipt(
  result: CallToolResult,
  request: DeferredCodeAnchorWriteRequest,
): CallToolResult {
  if (result.isError === true) return result;
  const memoryUri = (result.structuredContent as {readonly memoryUri?: unknown} | undefined)?.memoryUri;
  const labelNote = request.labelNote === undefined ? '' : ` (${request.labelNote})`;
  if (request.recovery.recovery === 'retry-capture') {
    const recovery = {
      action: 'retry-capture',
      automaticRetry: ['next-code-linked-context-brief'] as const,
      cliCommand: 'threadnote finalize-code-refs',
      replaceUri: typeof memoryUri === 'string' ? memoryUri : undefined,
      retry: 'replace-stored-memory',
      retryCondition: 'after-writer-available',
    };
    return {
      ...result,
      content: [
        ...result.content,
        {
          type: 'text',
          text: `Memory stored with ${request.codeRefs.length} pending code reference(s)${labelNote}. Retry finalization after the graph writer is available, or run threadnote finalize-code-refs.`,
        },
      ],
      structuredContent: {
        ...(result.structuredContent ?? {}),
        citationsFinalized: false,
        citationPolicy: 'defer',
        graph: request.recovery.observedGraph,
        memoryStored: true,
        memoryUri,
        pendingCodeRefs: request.codeRefs.length,
        recovery,
        type: 'memory-code-citation-write-receipt',
        version: 1,
      },
    };
  }
  const preparation = request.recovery.preparation;
  const recovery = {
    action: preparation.action,
    arguments: preparation.arguments,
    automaticRetry:
      preparation.target === 'callerCwd'
        ? (['after-graph-index', 'next-code-linked-context-brief'] as const)
        : (['after-workset-prepare'] as const),
    command: preparation.command,
    cliCommand: 'threadnote finalize-code-refs',
    replaceUri: typeof memoryUri === 'string' ? memoryUri : undefined,
    retry: 'replace-stored-memory',
    runFrom: preparation.target === 'callerCwd' ? 'callerCwd' : 'any-directory',
    target: preparation.target,
  };
  const note = EffectArray.join(
    [
      'Memory stored now without finalized code citations.',
      `${request.codeRefs.length} code reference(s) are pending in a private local outbox${labelNote}.`,
      preparation.target === 'callerCwd'
        ? 'After the graph is prepared, Threadnote retries automatically during graph indexing and the next code-linked Context Brief.'
        : 'After the Workset is prepared, Threadnote retries automatically.',
      typeof memoryUri === 'string'
        ? `If it remains pending, call remember_context with the same content and replaceUri: "${memoryUri}", or run threadnote finalize-code-refs.`
        : 'If it remains pending, replace the stored memory with the same content and codeRefs, or run threadnote finalize-code-refs.',
    ],
    ' ',
  );
  return {
    ...result,
    content: [...result.content, {type: 'text', text: note}],
    structuredContent: {
      ...(result.structuredContent ?? {}),
      citationsFinalized: false,
      citationPolicy: 'defer',
      graph: request.recovery.observedGraph,
      memoryStored: true,
      memoryUri,
      pendingCodeRefs: request.codeRefs.length,
      recovery,
      type: 'memory-code-citation-write-receipt',
      version: 1,
    },
  };
}
