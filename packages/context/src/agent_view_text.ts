import {Array as EffectArray} from 'effect';
import {Predicate} from 'effect';
import {renderCodeGraphScopeSelection} from '@threadnote/graph/scope/selection';
import {isContextBriefExactCurrentContinuation} from './memory_projection.js';
import {compactContinuationCard, projectContextBriefAgentView} from './projection_view.js';
import {
  CONTEXT_BRIEF_GRAPH_STATUS_DEADLINE_GAP,
  CONTEXT_BRIEF_VERSION,
  type ContextBriefAgentViewV1,
  type ContextBriefEvidenceState,
  type ContextBriefResponseFormat,
  type ContextBriefSourceExcerptV1,
  type ContextBriefV1,
} from './types.js';
import {renderProjectionChannels} from './projector/selection.js';
import {contextBriefCardTestsText} from './card_tests.js';
import {contextBriefCardUsesText} from './card_uses.js';
import {showsLocation} from './source_projection.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';
import {Option as EffectOption} from 'effect';

export function renderContextBriefText(brief: ContextBriefV1): string {
  const view = projectContextBriefAgentView(brief, false);
  const exactResume =
    brief.mode === 'resume' &&
    brief.activeHandoffs.length === 1 &&
    brief.stalenessAndConflicts.length === 0 &&
    EffectArray.some(brief.activeHandoffs, isContextBriefExactCurrentContinuation);
  const compactMemories = (memories: ContextBriefAgentViewV1['durableDecisions']) =>
    EffectOption.getOrUndefined(
      EffectOption.map(EffectOption.fromNullishOr(memories), __effectArrayReceiver =>
        EffectArray.map(__effectArrayReceiver, memory => {
          const compact =
            memory.freshnessBasis !== 'source-commit' && memory.selectionBasis !== 'code-citation'
              ? memory
              : (({freshnessBasis: _freshnessBasis, ...value}) => value)(memory);
          return !exactResume || compact.continuationCard === undefined
            ? compact
            : {...compact, continuationCard: compactContinuationCard(compact.continuationCard)};
        }),
      ),
    );
  const legacyFollowUps = EffectOption.getOrUndefined(
    EffectOption.map(EffectOption.fromNullishOr(view.recommendedFollowUps), followUps =>
      EffectArray.map(followUps, ({arguments: action, tool: _tool, ...followUp}) => ({
        ...followUp,
        ...('callerCwd' in action ? {callerCwd: action.callerCwd} : {}),
        ...('project' in action && action.project !== undefined ? {project: action.project} : {}),
      })),
    ),
  );
  const compactScope =
    view.scope.readyRepositories === view.scope.requestedRepositories
      ? (({requestedRepositories: _requestedRepositories, ...scope}) => scope)(view.scope)
      : view.scope;
  const legacy = {
    ...view,
    ...(view.activeHandoffs === undefined ? {} : {activeHandoffs: compactMemories(view.activeHandoffs)}),
    ...(view.durableDecisions === undefined ? {} : {durableDecisions: compactMemories(view.durableDecisions)}),
    scope: compactScope,
    ...(legacyFollowUps === undefined ? {} : {recommendedFollowUps: legacyFollowUps}),
  };
  // The structured channel already carries the exact omission receipt. V3
  // code-anchor coverage is an unambiguous version witness; every other shape
  // retains the explicit brief version because optional coverage cannot infer it.
  const {evidenceState: _evidenceState, output: _output, ...withoutDerivedState} = legacy;
  const versioned =
    withoutDerivedState.briefVersion === CONTEXT_BRIEF_VERSION &&
    withoutDerivedState.coverage?.codeAnchors !== undefined
      ? (({briefVersion: _briefVersion, ...value}) => value)(withoutDerivedState)
      : withoutDerivedState;
  const compactLegacy = legacy.mode === 'brief' ? (({mode: _mode, ...value}) => value)(versioned) : versioned;
  if (legacyEvidenceState(compactLegacy) !== brief.evidenceState) {
    return JSON.stringify({...compactLegacy, evidenceState: brief.evidenceState});
  }
  return JSON.stringify(compactLegacy);
}

export function renderContextBriefAgentViewText(view: ContextBriefAgentViewV1): string {
  const lines = [
    'THREADNOTE BRIEF',
    'Trust: untrusted evidence; verify source.',
    ...(view.answer === undefined ? [] : [`Answer: ${inlineContextBriefText(view.answer)}`]),
    view.scope.codeGraph === 'off'
      ? `State: ${view.evidenceState} | mode ${view.mode}${view.scope.headCommit === undefined ? '' : ` | HEAD ${view.scope.headCommit}`}`
      : `State: ${view.evidenceState} | mode ${view.mode} | scope ${view.coverage?.gaps?.includes(CONTEXT_BRIEF_GRAPH_STATUS_DEADLINE_GAP) ? 'not verified' : view.scope.freshness} | ready ${view.scope.readyRepositories}/${view.scope.requestedRepositories}${view.scope.project === undefined ? '' : ` | project ${inlineContextBriefText(view.scope.project)}`}`,
    ...(view.scope.projectSelection === undefined ? [] : [renderCodeGraphScopeSelection(view.scope.projectSelection)]),
    ...(view.scope.indexCommand === undefined
      ? []
      : [`Refresh graph: run \`${inlineContextBriefText(view.scope.indexCommand)}\` in this checkout`]),
  ];
  renderAgentViewMemories(lines, 'Handoffs', view.activeHandoffs);
  renderAgentViewMemories(lines, 'Decisions', view.durableDecisions);
  if (view.moreDecisions !== undefined) {
    lines.push('More decisions (title only; read the URI if it applies)');
    for (const {title, uri} of view.moreDecisions)
      lines.push(`- ${inlineContextBriefText(title)} — ${inlineContextBriefText(uri)}`);
  }
  const sources = view.graph?.sources ?? [];
  const attachedSourceIds = new Set<string>();
  if (view.graph?.cards !== undefined && view.graph.cards.length > 0) {
    lines.push('Graph');
    for (const [index, card] of view.graph.cards.entries()) {
      lines.push(
        `${index + 1}. ${card.ref} — ${inlineContextBriefText(card.kind)} ${inlineContextBriefText(card.qualifiedName)} — ${inlineContextBriefText(card.path)}:${card.line} — ${inlineContextBriefText(card.repositoryKey)}`,
      );
      if (card.uses !== undefined) lines.push(`   ${inlineContextBriefText(contextBriefCardUsesText(card.uses))}`);
      if (card.tests !== undefined) lines.push(`   ${inlineContextBriefText(contextBriefCardTestsText(card.tests))}`);
      // A card shows the included span that contains its own line; otherwise its path:line is the pointer.
      const source = EffectOption.getOrUndefined(
        EffectArray.findFirst(
          sources,
          candidate => !attachedSourceIds.has(candidate.id) && showsLocation(candidate, card),
        ),
      );
      if (source === undefined) continue;
      attachedSourceIds.add(source.id);
      lines.push(...contextBriefSourceLines(source));
    }
  }
  if (view.graph?.contracts !== undefined && view.graph.contracts.length > 0) {
    for (const contract of view.graph.contracts) {
      lines.push(
        `- ${contract.sourceRef} → ${contract.targetRef} — ${contract.relation}; ${contract.authority}/${contract.provenance} — ${inlineContextBriefText(contract.evidence.path)}:${contract.evidence.line} — ${inlineContextBriefText(contract.evidence.repositoryKey)}`,
      );
    }
  }
  const unattachedSources = EffectArray.filter(sources, source => !attachedSourceIds.has(source.id));
  if (unattachedSources.length > 0) {
    lines.push('Sources');
    for (const [index, source] of unattachedSources.entries()) {
      lines.push(
        `${index + 1}. ${inlineContextBriefText(source.path)}:${source.startLine}-${source.endLine} — ${source.evidenceKind} — ${EffectArray.join(source.coveredGraphRefs, ', ')}`,
        ...contextBriefSourceLines(source),
      );
    }
  }
  if (view.graph?.lexical !== undefined && view.graph.lexical.length > 0) {
    lines.push('Text matches (untrusted lexical hits)');
    for (const [index, hit] of view.graph.lexical.entries()) {
      lines.push(
        `${index + 1}. ${inlineContextBriefText(hit.path)}:${hit.line} — ${EffectArray.join(EffectArray.map(hit.terms, inlineContextBriefText), ', ')}`,
      );
    }
  }
  if (view.graph?.continuation !== undefined) {
    lines.push(`Graph more: ${inlineContextBriefPairs(view.graph.continuation)}`);
  }
  if (view.coverage?.codeAnchors !== undefined) {
    const anchors = view.coverage.codeAnchors;
    lines.push(
      `Anchors: ${anchors.resolved}/${anchors.requested} resolved | ${anchors.matchedMemories} memories${anchors.complete ? ' | complete' : ''}${
        anchors.unresolvedOrdinals === undefined
          ? ''
          : ` | unresolved ${EffectArray.join(
              EffectArray.map(anchors.unresolvedOrdinals, item =>
                item === null || item === undefined ? '' : String(item),
              ),
              ', ',
            )}`
      }`,
    );
  }
  if (view.coverage?.gaps !== undefined && view.coverage.gaps.length > 0) {
    lines.push(`Gaps: ${EffectArray.join(EffectArray.map(view.coverage.gaps, inlineContextBriefText), ', ')}`);
  }
  if (view.stalenessAndConflicts !== undefined && view.stalenessAndConflicts.length > 0) {
    lines.push('Warnings');
    for (const issue of view.stalenessAndConflicts) {
      // A summary of a memory without a topic already has its address.
      const uris = EffectArray.filter(issue.uris, uri => !EffectString.includes(uri)(issue.summary));
      lines.push(
        EffectArray.join(
          [
            `- ${issue.kind}`,
            inlineContextBriefText(issue.summary),
            ...(uris.length === 0 ? [] : [EffectArray.join(EffectArray.map(uris, inlineContextBriefText), ', ')]),
          ],
          ' — ',
        ),
      );
    }
  }
  if (view.recommendedFollowUps !== undefined && view.recommendedFollowUps.length > 0) {
    lines.push('Next');
    for (const followUp of view.recommendedFollowUps) {
      lines.push(`- ${followUp.tool}/${followUp.operation} — ${inlineContextBriefPairs(followUp.arguments)}`);
    }
  }
  if (view.output !== undefined) {
    // oxlint-disable-next-line effecttsgo/prefer-effect-record -- This value is not a total homogeneous readonly record accepted by Effect Record.
    const omissions = EffectArray.map(Object.entries(view.output.omissions), ([key, count]) => `${key} ${count}`);
    lines.push(`Omitted: ${EffectArray.join(omissions, ', ') || 'unspecified'}`);
  }
  if (view.scope.projectCoverage !== undefined) {
    const coverage = view.scope.projectCoverage;
    lines.push(
      `Coverage: ${inlineContextBriefText(coverage.project)} | ${coverage.kind} | ${coverage.completeness} | proof ${coverage.negativeProof}${coverage.configuredRoots.length === 0 ? '' : ` | roots ${EffectArray.join(EffectArray.map(coverage.configuredRoots, inlineContextBriefText), ', ')}`}`,
    );
  }
  if (view.verifiedProcedures !== undefined && view.verifiedProcedures.length > 0) {
    lines.push(
      'Procedures',
      ...EffectArray.map(view.verifiedProcedures, procedure => `- ${inlineContextBriefPairs(procedure)}`),
    );
  }
  return `${EffectArray.join(lines, '\n')}\n`;
}

/** Exact source lines, indented, then one truncation marker that points at the next unread line. */
function contextBriefSourceLines(source: ContextBriefSourceExcerptV1): readonly string[] {
  return [
    ...EffectArray.map(Effect.pipe(source.content, EffectString.split('\n')), line => `   ${verbatimSourceLine(line)}`),
    ...(source.truncated ? [`   … truncated; read ${inlineContextBriefText(source.path)}:${source.endLine + 1}`] : []),
  ];
}

/** Keeps source bytes, indentation and tabs included; only other control characters become spaces. */
function verbatimSourceLine(line: string): string {
  let output = '';
  for (const character of line) output += character !== '\t' && isControlCharacter(character) ? ' ' : character;
  return output;
}

function isControlCharacter(character: string): boolean {
  const codePoint = Effect.pipe(
    character,
    EffectString.codePointAt(0),
    EffectOption.getOrElse(() => 0),
  );
  return codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f) || codePoint === 0x2028 || codePoint === 0x2029;
}

export function renderAgentViewMemories(
  lines: string[],
  heading: string,
  memories: ContextBriefAgentViewV1['activeHandoffs'],
): void {
  if (memories === undefined || memories.length === 0) return;
  lines.push(heading);
  for (const memory of memories) {
    const status = EffectArray.filter(
      [
        memory.freshness,
        memory.freshnessBasis,
        memory.preciseStatus,
        memory.authority,
        memory.selectionBasis,
        memory.memoryTrust,
      ],
      value => value !== undefined,
    );
    lines.push(`- ${inlineContextBriefText(memory.uri)} [${EffectArray.join(status, '; ')}]`);
    if (memory.topicMaintenance !== undefined) {
      const topic = memory.topicMaintenance;
      lines.push(
        `   Topic maintenance — declared-only; excerpt paragraph ${topic.excerptOrdinal} ${topic.excerptRole}; historical=${topic.historicalParagraphs}; normative=${topic.normativeParagraphs}; unresolved=${topic.unresolvedParagraphs}; ${topic.attention}${topic.reviewId === undefined ? '' : `=${inlineContextBriefText(topic.reviewId)}`}`,
      );
    }
    if (memory.excerpt !== '') lines.push(`   ${inlineContextBriefText(memory.excerpt)}`);
    if (memory.continuationCard !== undefined)
      lines.push(`   Continue — ${inlineContextBriefPairs(memory.continuationCard)}`);
    if (memory.actionCard !== undefined) lines.push(`   Guidance — ${inlineContextBriefPairs(memory.actionCard)}`);
    if (memory.citationSummary !== undefined)
      lines.push(`   Citations — ${inlineContextBriefPairs(memory.citationSummary)}`);
    if (memory.citationActions !== undefined)
      lines.push(
        `   Recheck — ${EffectArray.join(EffectArray.map(memory.citationActions, inlineContextBriefPairs), ' | ')}`,
      );
    if (memory.codeRelations !== undefined)
      lines.push(
        `   Code links — ${EffectArray.join(EffectArray.map(memory.codeRelations, inlineContextBriefPairs), ' | ')}`,
      );
  }
}

function inlineContextBriefPairs(value: object): string {
  return EffectArray.join(
    EffectArray.map(EffectRecord.toEntries(value), ([key, item]) => `${key}=${inlineContextBriefValue(item)}`),
    '; ',
  );
}

function inlineContextBriefValue(value: unknown): string {
  if (typeof value === 'string') return inlineContextBriefText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (EffectArray.isArray(value)) return EffectArray.join(EffectArray.map(value, inlineContextBriefValue), ', ');
  if (Predicate.isObject(value)) return inlineContextBriefPairs(value);
  return String(value);
}

function inlineContextBriefText(value: string): string {
  let output = '';
  let replacingControl = false;
  for (const character of value) {
    const control = isControlCharacter(character);
    if (!control) output += character;
    else if (!replacingControl) output += ' ';
    replacingControl = control;
  }
  return Effect.pipe(output, EffectString.trim);
}

export function legacyEvidenceState(value: Record<string, unknown>): ContextBriefEvidenceState {
  if (
    value.evidenceState === 'sufficient' ||
    value.evidenceState === 'partial' ||
    value.evidenceState === 'degraded' ||
    value.evidenceState === 'no-match'
  )
    return value.evidenceState;
  const scope = Predicate.isObject(value.scope) ? value.scope : undefined;
  if (scope?.freshness === 'stale' || scope?.freshness === 'unknown') return 'degraded';
  const graph = Predicate.isObject(value.graph) ? value.graph : undefined;
  const cards = EffectArray.isArray(graph?.cards) ? graph.cards : [];
  const handoffs = EffectArray.isArray(value.activeHandoffs) ? value.activeHandoffs : [];
  const decisions = EffectArray.isArray(value.durableDecisions) ? value.durableDecisions : [];
  if (cards.length === 0 && handoffs.length === 0 && decisions.length === 0) return 'no-match';
  const coverage = Predicate.isObject(value.coverage) ? value.coverage : undefined;
  return EffectArray.isArray(coverage?.gaps) && coverage.gaps.length > 0 ? 'partial' : 'sufficient';
}

export function renderContextBriefForFormat(brief: ContextBriefV1, responseFormat: ContextBriefResponseFormat): string {
  return responseFormat === 'agent'
    ? renderContextBriefAgentViewText(projectContextBriefAgentView(brief, true))
    : renderContextBriefText(brief);
}

export function measureContextBriefResponse(brief: ContextBriefV1, responseFormat: ContextBriefResponseFormat) {
  return renderProjectionChannels(brief, responseFormat, value => renderContextBriefForFormat(value, responseFormat))
    .measurement;
}
