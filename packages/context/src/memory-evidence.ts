import {Array as EffectArray, Option} from 'effect';
import {recallProjectIsEligible, type RecallProjectEligibility} from '@threadnote/recall/eligibility';
import {uriSegment} from '@threadnote/workspace/manifest';
/** Notes are stored, but the search found none for the task. The project itself can have no notes. */
export const CONTEXT_BRIEF_NO_MATCHING_PROJECT_MEMORY_GAP = 'no-project-memory-matches-task';
/** The same for a read without meaning scores, so a note in other words can exist. */
export const CONTEXT_BRIEF_NO_MATCHING_WORDS_GAP = 'no-project-memory-matches-task-words';
export const contextBriefNoMemoryMatched = (gap: string): boolean =>
  gap === CONTEXT_BRIEF_NO_MATCHING_PROJECT_MEMORY_GAP || gap === CONTEXT_BRIEF_NO_MATCHING_WORDS_GAP;
/** The search did not see each stored note. */
const INCOMPLETE_MEMORY_SEARCH_GAPS: readonly string[] = [
  'memory-project-scope-unavailable',
  'memory-recall-index-stale',
  'memory-workset-scope-unavailable',
];
export const CONTEXT_BRIEF_NO_STORED_NOTES_GAP = 'no-notes-stored-yet';
/** Each says why a resume brief shows a handoff that the task does not clearly name. */
export const CONTEXT_BRIEF_BRANCH_HANDOFF_GAP = 'resume-handoff-chosen-by-branch-and-time';
export const CONTEXT_BRIEF_WEAK_HANDOFF_GAP = 'resume-handoff-fits-only-in-part';
const OTHER_BRANCH_HANDOFF_GAP = 'resume-handoff-of-another-branch';

/** The name of the branch follows after a colon. A stored name with other characters stays out of the text. */
export const contextBriefOtherBranchHandoffGap = (branch = ''): string =>
  /^[\w./-]{1,64}$/u.test(branch) ? `${OTHER_BRANCH_HANDOFF_GAP}:${branch}` : OTHER_BRANCH_HANDOFF_GAP;

export const isContextBriefHandoffChoiceGap = EffectString.startsWith('resume-handoff-');

/** Whether the brief shows a handoff that can be of other work. */
export const contextBriefHandoffIsUnsure = (gaps: readonly string[]): boolean =>
  EffectArray.some(gaps, gap => isContextBriefHandoffChoiceGap(gap) && gap !== CONTEXT_BRIEF_BRANCH_HANDOFF_GAP);

/** Why this handoff, for a task that does not name it. Undefined when the words of the task chose it. */
export function contextBriefHandoffChoiceText(gaps: readonly string[]): string | undefined {
  const gap = EffectArray.findFirst(gaps, isContextBriefHandoffChoiceGap);
  if (Effect.Option.isNone(gap)) return undefined;
  if (gap.value === CONTEXT_BRIEF_BRANCH_HANDOFF_GAP)
    return 'No word of the task names a handoff, so this is the newest one of this checkout, chosen by branch and time.';
  if (gap.value === CONTEXT_BRIEF_WEAK_HANDOFF_GAP)
    return 'The task does not clearly name this handoff, so check that it is the right work.';
  const branch = EffectString.slice(OTHER_BRANCH_HANDOFF_GAP.length + 1)(gap.value);
  return branch === ''
    ? 'No handoff names this branch, so check that this one is the right work.'
    : `This branch has no handoff. This one is of branch ${branch}, so check that it is the right work.`;
}
/** Always next to `memory-recall-unavailable`: the index is missing or damaged. */
export const CONTEXT_BRIEF_MEMORY_INDEX_NOT_READY_GAP = 'memory-index-not-ready';
/** The memory read ended without an answer, so a fitting memory can exist. */
export const contextBriefMemoryWasNotRead = (gaps: readonly string[]): boolean =>
  gaps.includes('memory-recall-unavailable') || gaps.includes('memory-recall-budget-exhausted');
import {redactCredentialText, redactPrivateKeys} from '@threadnote/platform/scrubber';
import {CONTINUATION_CODE_MARK} from './projection_text.js';
import {sha256HexSync} from '@threadnote/platform/sha256';
import type {MemoryRecord} from '@threadnote/memory/document';
import {describeMemoryOutcome, memoryOutcomeRank, memoryOutcomeStatus} from '@threadnote/memory/outcome';
import {isMemoryId} from '@threadnote/memory/identity-alias';
import {consolidationSections} from '@threadnote/memory/consolidation';
import {
  hasTopicMaintenanceEnrollment,
  topicMaintenanceAcceptedCitation,
  validateTopicMaintenanceManifest,
} from '@threadnote/memory/topic-maintenance';

import type {
  ContextBriefFreshness,
  ContextBriefGraphEvidenceV1,
  ContextBriefLinkChange,
  ContextBriefMemoryCandidateV1,
  ContextBriefMemoryEvidenceV1,
  ContextBriefMemoryActionCardV1,
  ContextBriefContinuationCardV1,
  ContextBriefMemoryRetrievalV1,
  ContextBriefPreciseEvidenceStatus,
  ContextBriefSnapshotV1,
  ContextBriefTopicMaintenanceV1,
  ContextBriefLogicalResultV1,
} from './types.js';
import * as EffectRecord from 'effect/Record';
import {recallResumeWords} from '@threadnote/recall/task_words';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

const MEMORY_EXCERPT_BYTES = 240;
const CONTINUATION_FIELD_BYTES = {
  anchors: 320,
  attempted: 384,
  avoidRepeat: 256,
  blockers: 192,
  decisions: 512,
  graphQuery: 256,
  graphQuestion: 384,
  observations: 512,
  invariants: 320,
  nextStep: 384,
  rationale: 384,
  risks: 192,
  task: 192,
  unresolved: 384,
  verification: 512,
} as const;

const CONTINUATION_ELLIPSIS = '…';

const CONTINUATION_ELLIPSIS_BYTES = 3;

const RESUME_ALIGNMENT_STOP_WORDS = new Set([
  'active',
  'and',
  'continue',
  'continuation',
  'current',
  'for',
  'from',
  'handoff',
  'implementation',
  'implement',
  'into',
  'its',
  'next',
  'of',
  'on',
  'resume',
  'status',
  'step',
  'take',
  'task',
  'the',
  'this',
  'to',
  'while',
  'with',
  'work',
]);

const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

const CONTENT_HASH = /^[0-9a-f]{64}$/u;

const NODE_ID = /^cgs_(?:[0-9a-f]{32}|[0-9a-f]{40}|[0-9a-f]{64})$/u;

export interface ContextBriefPreciseCodeEvidenceV1 {
  readonly contentHash: string;
  readonly nodeId?: string;
  readonly path: string;
  readonly repositoryId: string;
  readonly sourceCommit: string;
}

export interface ContextBriefPreciseCodeObservationV1 {
  readonly contentHash?: string;
  readonly exists: boolean;
  readonly nodeId?: string;
  readonly path?: string;
  readonly repositoryId: string;
  readonly snapshotCommit: string;
}

/** Pure classification boundary shared by citation validation and focused tests. */
export function validateContextBriefPreciseCodeEvidence(input: {
  readonly evidence: ContextBriefPreciseCodeEvidenceV1;
  readonly observation?: ContextBriefPreciseCodeObservationV1;
}): ContextBriefPreciseEvidenceStatus {
  const evidence = parsePreciseEvidence(input.evidence);
  if (input.observation === undefined) return 'unknown';
  const observation = parsePreciseObservation(input.observation);
  if (observation.repositoryId !== evidence.repositoryId) return 'unknown';
  if (!observation.exists) return 'deleted';
  if (observation.contentHash === undefined) return 'unknown';
  if (observation.contentHash !== evidence.contentHash) return 'changed';
  if (observation.path === undefined) return 'unknown';
  if (observation.path !== evidence.path) return 'relocated';
  if (evidence.nodeId !== undefined) {
    if (observation.nodeId === undefined) return 'unknown';
    if (observation.nodeId !== evidence.nodeId) return 'relocated';
  }
  return 'exact';
}

/** Precise cited bytes supersede commit-only freshness; unknown evidence never guesses. */
export function reconcileContextBriefMemoryFreshness(
  coarse: ContextBriefFreshness,
  precise: ContextBriefPreciseEvidenceStatus,
): ContextBriefFreshness {
  switch (precise) {
    case 'changed':
    case 'deleted':
      return 'stale';
    case 'unknown':
      return 'unknown';
    case 'exact':
    case 'relocated':
      return 'fresh';
  }
}

/** Coarse freshness is intentionally unknown unless exactly one ready repository snapshot resolved. */
export function classifyMemoryFreshness(
  sourceCommit: string | undefined,
  resolvedSnapshots: readonly ContextBriefSnapshotV1[],
): ContextBriefFreshness {
  if (sourceCommit === undefined || !COMMIT.test(sourceCommit) || resolvedSnapshots.length !== 1) return 'unknown';
  const snapshot = resolvedSnapshots[0];
  if (snapshot.dirty || snapshot.freshness !== 'fresh') return 'unknown';
  return snapshot.commit === sourceCommit ? 'fresh' : 'stale';
}

const ACTION_CARD_LINES = 80;
const DOES_NOT_APPLY_LINE = 'does not apply when';

interface ActionCardLine {
  readonly key: string;
  readonly value: string;
}

/** The name and the value of an action-card line, in lower case and as written. */
function parseActionCardLine(line: string): ActionCardLine | undefined {
  // Without the spaces at the end, no part of the pattern can match the same text in two ways.
  const match = /^\s{0,3}(?:#{1,3}\s*)?(Applies to|Does not apply when|Invariant|Avoid|Verify):\s*(\S.*)$/iu.exec(
    EffectString.trimEnd(line),
  );
  return match === null ? undefined : {key: Effect.pipe(match[1], EffectString.toLowerCase), value: match[2]};
}

/** Each line of a Markdown text, and whether it belongs to a fenced block. The fence lines count as part of it. */
export function markdownLines(body: string): readonly {readonly fenced: boolean; readonly text: string}[] {
  let fence: MarkdownFence | undefined;
  return EffectArray.map(Effect.pipe(body, EffectString.split(/\r?\n/gu)), text => {
    const fenceLine = parseMarkdownFenceLine(text);
    if (fence !== undefined) {
      if (fenceLine !== undefined && closesMarkdownFence(fence, fenceLine)) fence = undefined;
      return {fenced: true, text};
    }
    if (fenceLine !== undefined && opensMarkdownFence(fenceLine)) {
      fence = {marker: fenceLine.marker, length: fenceLine.length};
      return {fenced: true, text};
    }
    return {fenced: false, text};
  });
}

/**
 * The lines of a text without its private keys. The original text decides which lines are fenced and which are in a key:
 * a key can contain the mark that opens a fence, and a fence can contain the mark that starts or ends a key.
 */
function markdownLinesWithoutKeys(body: string): ReturnType<typeof markdownLines> {
  const lines = markdownLines(body);
  return Effect.pipe(
    redactPrivateKeys(body, {keepLines: true}),
    EffectString.split(/\r?\n/gu),
    EffectArray.map((text, index) => ({fenced: lines[index].fenced, text})),
  );
}

/** The same text with an empty line for each fenced line. */
function unfencedTextWithoutKeys(body: string): string {
  return EffectArray.join(
    EffectArray.map(markdownLinesWithoutKeys(body), ({fenced, text}) => (fenced ? '' : text)),
    '\n',
  );
}

/** The first usable value of each action-card line, by its name in lower case. */
export function memoryActionCardFields(body: string): ReadonlyMap<string, string> {
  const fields = new Map<string, string>();
  for (const {fenced, text} of markdownLines(body).slice(0, ACTION_CARD_LINES)) {
    const line = fenced ? undefined : parseActionCardLine(text);
    if (line === undefined || fields.has(line.key)) continue;
    const value = Effect.pipe(line.value, EffectString.replace(/\s+/gu, ' '), EffectString.trim);
    if (
      value &&
      !EffectArray.some([...value], character => {
        const code =
          Effect.pipe(
            character,
            EffectString.codePointAt(0),
            Effect.Option.getOrElse(() => undefined),
          ) ?? 0;
        return code < 32 || code === 127;
      })
    )
      fields.set(line.key, utf8Prefix(redactCredentialText(value), 96)); // Before the cut: a cut key has no known form.
  }
  return fields;
}

/**
 * Only explicit single-line sections are promoted; arbitrary memory prose stays in the full read. The card has no
 * `Does not apply when` line.
 */
export function parseMemoryActionCard(body: string): ContextBriefMemoryActionCardV1 | undefined {
  const fields = memoryActionCardFields(body);
  const appliesTo = fields.get('applies to');
  const invariant = fields.get('invariant');
  if (!appliesTo || !invariant) return undefined;
  return {
    appliesTo,
    invariant,
    ...(fields.get('avoid') === undefined ? {} : {avoid: fields.get('avoid')}),
    ...(fields.get('verify') === undefined ? {} : {verify: fields.get('verify')}),
  };
}

/**
 * The complete lines of the action card in their order, also repeated ones, or undefined when the body has no card. A
 * value that wraps keeps its next lines until a blank line, a heading or a fence. `Does not apply when` comes directly
 * after `Applies to`, wherever the note has it, so a limit on the text cannot cut it alone.
 */
export function memoryActionCardLines(body: string): readonly string[] | undefined {
  if (parseMemoryActionCard(body) === undefined) return undefined;
  const parts: {readonly key: string; readonly lines: string[]}[] = [];
  let wraps = false;
  for (const [index, {fenced, text}] of markdownLines(body).entries()) {
    const line = fenced || index >= ACTION_CARD_LINES ? undefined : parseActionCardLine(text);
    if (line !== undefined) {
      wraps = true;
      parts.push({key: line.key, lines: []});
    } else if (fenced || EffectString.isEmpty(EffectString.trim(text)) || isMarkdownHeading(text)) wraps = false;
    if (wraps) parts.at(-1)?.lines.push(text);
  }
  const limits = EffectArray.filter(parts, ({key}) => key === DOES_NOT_APPLY_LINE);
  const first = Option.getOrUndefined(EffectArray.findFirst(parts, ({key}) => key === 'applies to'));
  return EffectArray.flatMap(parts, part => {
    const {key, lines} = part;
    if (key === DOES_NOT_APPLY_LINE) return [];
    return part === first ? [...lines, ...EffectArray.flatMap(limits, limit => limit.lines)] : lines;
  });
}

export function isMarkdownHeading(line: string): boolean {
  return /^ {0,3}#{1,6}(?:\s|$)/u.test(line);
}

/** Explicitly distinguish bounded inverse-search abstention from evidence of no backlink. */
export function contextBriefCodeLinkRecallGaps(
  complete: boolean,
  candidateCount: number,
  truncatedSelectorCount: number,
): readonly string[] {
  return stableUnique([
    ...(complete ? [] : ['code-anchors-unresolved']),
    ...(truncatedSelectorCount > 0 ? ['code-anchor-recall-truncated'] : []),
    ...(candidateCount === 0 ? ['code-anchor-recall-no-active-memory'] : []),
  ]);
}

/** @internal Restore requested-ref ordinals after unresolved anchors are omitted from the reverse lookup. */
export function mapContextBriefCodeLinkMatches(
  matches: readonly {
    readonly anchorOrdinal: number;
    readonly citationId: string;
    readonly matchKind: NonNullable<ContextBriefMemoryCandidateV1['codeLinkMatches']>[number]['matchKind'];
    readonly uri: string;
  }[],
  resolvedAnchors: readonly {
    readonly anchorNodeId?: string;
    readonly anchorOrdinal: number;
    readonly anchorPath: string;
  }[],
): ReadonlyMap<string, NonNullable<ContextBriefMemoryCandidateV1['codeLinkMatches']>> {
  const matchesByUri = new Map<string, NonNullable<ContextBriefMemoryCandidateV1['codeLinkMatches']>>();
  const seen = new Set<string>();
  for (const match of matches) {
    const anchor = resolvedAnchors[match.anchorOrdinal];
    if (anchor === undefined) continue;
    const identity = `${match.uri}\u0000${anchor.anchorOrdinal}\u0000${match.citationId}\u0000${match.matchKind}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    const uriMatches = matchesByUri.get(match.uri) ?? [];
    matchesByUri.set(match.uri, [
      ...uriMatches,
      {
        ...(anchor.anchorNodeId === undefined ? {} : {anchorNodeId: anchor.anchorNodeId}),
        anchorOrdinal: anchor.anchorOrdinal,
        anchorPath: anchor.anchorPath,
        citationId: match.citationId,
        matchKind: match.matchKind,
      },
    ]);
  }
  for (const [uri, uriMatches] of matchesByUri) {
    matchesByUri.set(
      uri,
      [...uriMatches].sort(
        (left, right) =>
          left.anchorOrdinal - right.anchorOrdinal ||
          contextBriefCodeLinkMatchPriority(left.matchKind) - contextBriefCodeLinkMatchPriority(right.matchKind) ||
          compareText(left.citationId, right.citationId),
      ),
    );
  }
  return matchesByUri;
}

function contextBriefCodeLinkMatchPriority(
  matchKind: NonNullable<ContextBriefMemoryCandidateV1['codeLinkMatches']>[number]['matchKind'],
): number {
  switch (matchKind) {
    case 'symbol-node':
      return 0;
    case 'symbol-locator':
      return 1;
    case 'file-path':
      return 2;
    case 'file-content':
      return 3;
  }
}

/** Why a brief shows no memory, and the next step. Fixed text only. Undefined when no gap names a reason. */
export function contextBriefMissingMemoryText(gaps: readonly string[]): string | undefined {
  if (gaps.includes(CONTEXT_BRIEF_NO_STORED_NOTES_GAP)) return 'You have no notes yet.';
  if (gaps.includes('memory-recall-budget-exhausted'))
    return 'The memory read ran out of time, so a fitting note can exist. Call recall_context.';
  if (gaps.includes(CONTEXT_BRIEF_MEMORY_INDEX_NOT_READY_GAP))
    return 'The memory index is not ready, so a fitting note can exist. It is built in the background: try again in about 15 seconds. If it is still not ready, run `threadnote repair`.';
  if (contextBriefMemoryWasNotRead(gaps))
    return 'The memory read failed; the index can be busy. A fitting note can exist, so call recall_context. If that fails too, run `threadnote doctor --dry-run`.';
  if (gaps.includes(CONTEXT_BRIEF_NO_MATCHING_WORDS_GAP))
    return 'Notes are stored, but the search found none that fits this task. Only words were compared, so a note in other words can exist: try recall_context with other words.';
  if (gaps.includes(CONTEXT_BRIEF_NO_MATCHING_PROJECT_MEMORY_GAP))
    return 'Notes are stored, but the search found none that fits this task.';
  return undefined;
}

/** The gaps that say why a brief shows no memory. With no fitting note, also that the search did not see each note. */
export function contextBriefMissingMemoryGaps(gaps: readonly string[]): readonly string[] {
  const noneFits = EffectArray.some(gaps, contextBriefNoMemoryMatched);
  return EffectArray.filter(
    gaps,
    gap =>
      contextBriefMissingMemoryText([gap]) !== undefined || (noneFits && INCOMPLETE_MEMORY_SEARCH_GAPS.includes(gap)),
  );
}

export function unavailableContextBriefMemoryEvidence(
  gap = 'memory-recall-unavailable',
): ContextBriefMemoryRetrievalV1 {
  return {
    candidates: [],
    consideredCandidates: 0,
    gaps: [gap],
    trust: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
  };
}

export function unavailableContextBriefCodeLinkedMemoryEvidence(
  requested: number,
  gap = 'code-anchor-recall-unavailable',
  resolvedOrdinals: readonly number[] = [],
): ContextBriefMemoryRetrievalV1 {
  const unresolvedOrdinals = unresolvedContextBriefCodeAnchorOrdinals(requested, resolvedOrdinals);
  return {
    codeAnchorCoverage: {
      complete: unresolvedOrdinals.length === 0,
      matchedMemories: 0,
      requested,
      resolved: requested - unresolvedOrdinals.length,
      ...(unresolvedOrdinals.length === 0 ? {} : {unresolvedOrdinals}),
    },
    candidates: [],
    consideredCandidates: 0,
    gaps: [gap],
    trust: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
  };
}

/** Preserve successful anchor resolution when inverse recall or canonical reads abstain. */
export function unavailableContextBriefCodeLinkedMemoryEvidenceAfterCapture(
  requested: number,
  resolvedOrdinals: readonly number[],
  gap: string,
  additionalGaps: readonly string[] = [],
): ContextBriefMemoryRetrievalV1 {
  const evidence = unavailableContextBriefCodeLinkedMemoryEvidence(requested, gap, resolvedOrdinals);
  return {
    ...evidence,
    gaps: stableUnique([
      ...evidence.gaps,
      ...additionalGaps,
      ...(evidence.codeAnchorCoverage?.complete === false ? ['code-anchors-unresolved'] : []),
    ]),
  };
}

/** Return a deterministic, privacy-safe complement of resolved request positions. */
export function unresolvedContextBriefCodeAnchorOrdinals(
  requested: number,
  resolvedOrdinals: readonly number[],
): readonly number[] {
  const resolved = new Set(
    EffectArray.filter(
      resolvedOrdinals,
      (ordinal, __effectArrayIndex) =>
        __effectArrayIndex in resolvedOrdinals && Number.isSafeInteger(ordinal) && ordinal >= 0 && ordinal < requested,
    ),
  );
  return EffectArray.filter(
    Array.from({length: requested}, (_, ordinal) => ordinal),
    ordinal => !resolved.has(ordinal),
  );
}

/** Keep direct citation matches ahead of topical recall without mixing their ranking semantics. */
export function mergeContextBriefMemoryEvidence(
  lexical: ContextBriefMemoryRetrievalV1,
  codeLinked: ContextBriefMemoryRetrievalV1 | undefined,
  candidateLimit: number,
  directCandidateLimit = candidateLimit,
): ContextBriefMemoryRetrievalV1 {
  if (codeLinked === undefined) return lexical;
  const candidates: ContextBriefMemoryCandidateV1[] = [];
  const seen = new Set<string>();
  const lexicalUris = new Set(EffectArray.map(lexical.candidates, candidate => candidate.uri));
  const boundedDirectCandidateLimit = Math.max(0, Math.min(candidateLimit, directCandidateLimit));
  for (const candidate of codeLinked.candidates) {
    if (candidates.length >= boundedDirectCandidateLimit) break;
    if (seen.has(candidate.uri)) continue;
    seen.add(candidate.uri);
    candidates.push({
      ...candidate,
      ...(lexicalUris.has(candidate.uri) ? {lexicallySelected: true as const} : {}),
      rank: candidates.length,
    });
    if (candidates.length >= candidateLimit) break;
  }
  for (const candidate of lexical.candidates) {
    if (candidates.length >= candidateLimit) break;
    if (seen.has(candidate.uri)) continue;
    seen.add(candidate.uri);
    candidates.push({...candidate, rank: candidates.length});
    if (candidates.length >= candidateLimit) break;
  }
  return {
    ...(codeLinked.codeAnchorCoverage === undefined ? {} : {codeAnchorCoverage: codeLinked.codeAnchorCoverage}),
    ...(lexical.chosenHandoffUri === undefined ? {} : {chosenHandoffUri: lexical.chosenHandoffUri}),
    candidates,
    consideredCandidates: lexical.consideredCandidates + codeLinked.consideredCandidates,
    gaps: stableUnique([...lexical.gaps, ...codeLinked.gaps]),
    trust: lexical.trust,
  };
}

/** The caller resolves memory project tags; navigation project roots are a different identity. */
export type ContextBriefNavigationMemoryProjects = Exclude<RecallProjectEligibility, {readonly mode: 'unrestricted'}>;

/** Applicability only: canonical citations and backlinks must name an actual selected route anchor. */
export function selectContextBriefNavigationMemory(input: {
  readonly memory: ContextBriefMemoryRetrievalV1;
  readonly anchors: readonly {readonly nodeId: string; readonly path: string; readonly repositoryId: string}[];
  readonly repositoryIdentityKind: 'local' | 'remote';
  readonly memoryProjects?: ContextBriefNavigationMemoryProjects;
}): ContextBriefMemoryRetrievalV1 {
  const candidates = EffectArray.flatMap(input.memory.candidates, candidate => {
    if (input.memoryProjects === undefined || !recallProjectIsEligible(input.memoryProjects, candidate.project))
      return [];
    const matches = EffectArray.filter(candidate.codeLinkMatches ?? [], match =>
      EffectArray.some(
        input.anchors,
        anchor =>
          match.anchorNodeId === anchor.nodeId &&
          match.anchorPath === anchor.path &&
          EffectArray.some(
            candidate.codeCitations,
            citation =>
              citation.id === match.citationId &&
              citation.path === anchor.path &&
              citation.repositoryId === anchor.repositoryId &&
              citation.repositoryIdentityKind === input.repositoryIdentityKind &&
              (citation.target.kind === 'file' || citation.target.nodeId === anchor.nodeId),
          ),
      ),
    );
    return matches.length === 0 ? [] : [{...candidate, codeLinkMatches: matches}];
  });
  return {
    ...input.memory,
    candidates,
    ...(input.memory.codeAnchorCoverage === undefined
      ? {}
      : {
          codeAnchorCoverage: {...input.memory.codeAnchorCoverage, matchedMemories: candidates.length},
        }),
    // Shared bounded recall lanes cannot establish exhaustive absence after selection.
    gaps: stableUnique([
      ...input.memory.gaps,
      'navigation-memory-coverage-incomplete',
      ...(input.memoryProjects === undefined ? ['memory-project-scope-unavailable'] : []),
    ]),
  };
}

/** Restrict code backlinks to the current user's canonical memory namespace before SQL bounds apply. */
export function contextBriefMemoryUriScope(user: string): string {
  return `threadnote://user/${uriSegment(user)}/memories`;
}

export function contextBriefMemoryRecordIsEligible(record: MemoryRecord | undefined): record is MemoryRecord {
  return (
    record !== undefined &&
    record.metadata.status === 'active' &&
    (record.metadata.kind === 'durable' || record.metadata.kind === 'handoff')
  );
}

export function contextBriefMemoryCandidate(
  record: MemoryRecord,
  rank: number,
  codeLinkMatches: ContextBriefMemoryCandidateV1['codeLinkMatches'],
  memoryIdentityResolvable = true,
  topicAttention: Pick<ContextBriefTopicMaintenanceV1, 'attention' | 'reviewId'> = {attention: 'none'},
): ContextBriefMemoryCandidateV1 {
  if (record.metadata.kind !== 'durable' && record.metadata.kind !== 'handoff') {
    throw new Error('Context Brief memory candidate must be durable or handoff.');
  }
  const sourceCommit = boundedSourceCommit(record.metadata.sourceCommit);
  const outcomeStatus = memoryOutcomeStatus(record.metadata.outcome);
  const topic = contextBriefTopicProjection(record, topicAttention);
  const codeCitations = topic?.citations ?? record.metadata.codeCitations ?? [];
  const citationIds = new Set(EffectArray.map(codeCitations, citation => citation.id));
  const currentCodeLinkMatches = Effect.pipe(
    Effect.Option.fromNullishOr(codeLinkMatches),
    Effect.Option.map(matches =>
      EffectArray.filter(matches, (match, index) => index in matches && citationIds.has(match.citationId)),
    ),
    Effect.Option.getOrUndefined,
  );
  const actionCard =
    record.metadata.kind === 'durable' && topic === undefined
      ? parseMemoryActionCard(unfencedTextWithoutKeys(record.body))
      : undefined;
  const continuationCard =
    record.metadata.kind === 'handoff' ? parseContextBriefContinuationCard(record.body) : undefined;
  return {
    ...(actionCard === undefined ? {} : {actionCard}),
    ...(continuationCard === undefined ? {} : {continuationCard}),
    ...(record.metadata.authority === undefined ? {} : {authority: record.metadata.authority}),
    citationErrorCount: (record.metadata.citationErrors?.length ?? 0) + (topic?.invalid ? 1 : 0),
    codeCitations,
    ...(currentCodeLinkMatches === undefined || currentCodeLinkMatches.length === 0
      ? {}
      : {codeLinkMatches: currentCodeLinkMatches}),
    excerpt:
      record.metadata.kind === 'handoff'
        ? handoffEvidenceExcerpt(record.body, continuationCard)
        : (topic?.excerpt ?? memoryEvidenceExcerpt(record.body)),
    kind: record.metadata.kind,
    ...(memoryIdentityResolvable && record.metadata.memoryId !== undefined && isMemoryId(record.metadata.memoryId)
      ? {memoryId: record.metadata.memoryId}
      : {}),
    ...(outcomeStatus === undefined || record.metadata.outcome === undefined
      ? {}
      : {
          outcome: {
            ...(record.metadata.outcome.result === 'failed' ? {result: 'failed' as const} : {}),
            status: outcomeStatus,
            summary: describeMemoryOutcome(record.metadata.outcome),
          },
        }),
    ...(record.metadata.project === undefined ? {} : {project: redactCredentialText(record.metadata.project)}),
    rank,
    ...(sourceCommit === undefined ? {} : {sourceCommit}),
    ...(record.metadata.topic === undefined ? {} : {topic: redactCredentialText(record.metadata.topic)}),
    ...(topic?.status === undefined ? {} : {topicMaintenance: topic.status}),
    ...(topic?.invalid ? {topicMaintenanceInvalid: true as const} : {}),
    ...(record.metadata.trust === undefined ? {} : {trust: record.metadata.trust}),
    uri: record.uri,
  };
}

/**
 * A recorded failure stays a warning after its cited file changes. Undefined when this is no failed memory, or when
 * its link to the file is not verified (deleted or unknown).
 */
export function contextBriefFailureWarning(
  memory: Pick<ContextBriefMemoryEvidenceV1, 'codeRelations' | 'outcome' | 'selectionBasis'>,
): 'changed' | 'current' | undefined {
  if (memory.selectionBasis !== 'code-citation' || memory.outcome?.result !== 'failed') return undefined;
  const statuses = EffectArray.map(memory.codeRelations ?? [], relation => relation.status);
  if (statuses.includes('exact') || statuses.includes('relocated')) return 'current';
  return statuses.includes('changed') ? 'changed' : undefined;
}

type ContextBriefCodeLinkedMemory = Pick<
  ContextBriefMemoryEvidenceV1,
  'codeRelations' | 'freshness' | 'linkChange' | 'outcome' | 'selectionBasis'
>;

/**
 * What a code-linked memory can tell an agent before an edit, or undefined when its links are not proven. It
 * does not read `preciseStatus`, which some compactions of the brief drop. The relationship bundle also drops
 * `codeRelations`: `linkChange` still tells a changed memory there, but a current one looks unproven.
 */
export function contextBriefCodeLinkState(
  memory: ContextBriefCodeLinkedMemory,
): 'failed' | 'current' | ContextBriefLinkChange | undefined {
  if (memory.selectionBasis !== 'code-citation') return undefined;
  if (memory.outcome?.result === 'failed') {
    return contextBriefFailureWarning(memory) === undefined ? undefined : 'failed';
  }
  if (memory.linkChange !== undefined) return memory.linkChange;
  return memory.freshness === 'fresh' &&
    EffectArray.some(memory.codeRelations ?? [], ({status}) => status === 'exact' || status === 'relocated')
    ? 'current'
    : undefined;
}

const CODE_LINK_STATE_ORDER = ['failed', 'current', 'other-file', 'this-file', undefined] as const;

/** Orders code-linked memories by state, then by outcome. Use it with a stable sort to keep the lookup order. */
export function compareContextBriefCodeLinks(
  left: ContextBriefCodeLinkedMemory,
  right: ContextBriefCodeLinkedMemory,
): number {
  const state = (memory: ContextBriefCodeLinkedMemory) =>
    CODE_LINK_STATE_ORDER.indexOf(contextBriefCodeLinkState(memory));
  return (
    state(left) - state(right) || memoryOutcomeRank(left.outcome?.status) - memoryOutcomeRank(right.outcome?.status)
  );
}

/** The memories that the edit hook shows, at most two. The brief uses it to keep them when its budget is small. */
export function selectContextBriefEditMemories<Memory extends ContextBriefCodeLinkedMemory>(brief: {
  readonly activeHandoffs: readonly Memory[];
  readonly durableDecisions: readonly Memory[];
}): readonly Memory[] {
  return EffectArray.filter(
    [...brief.durableDecisions, ...brief.activeHandoffs],
    memory => contextBriefCodeLinkState(memory) !== undefined,
  )
    .sort(compareContextBriefCodeLinks)
    .slice(0, 2);
}

/** Compare accepted pins only; historical origin citations remain in canonical storage. */
export function contextBriefTopicProjection(
  record: MemoryRecord,
  attention: Pick<ContextBriefTopicMaintenanceV1, 'attention' | 'reviewId'> = {attention: 'none'},
):
  | {
      readonly citations: ContextBriefMemoryCandidateV1['codeCitations'];
      readonly excerpt?: string;
      readonly invalid?: true;
      readonly status?: ContextBriefTopicMaintenanceV1;
    }
  | undefined {
  if (!hasTopicMaintenanceEnrollment(record)) return undefined;
  try {
    const manifest = validateTopicMaintenanceManifest(record.metadata.topicMaintenance, record);
    const first = manifest.paragraphs[0];
    const ids = [
      ...new Set([
        ...EffectArray.flatMap(
          EffectArray.filter<(typeof manifest.paragraphs)[number]>(
            manifest.paragraphs,
            paragraph => paragraph.role !== 'historical',
          ),
          paragraph => paragraph.citationIds,
        ),
        ...EffectArray.map(manifest.additionalDependencies, dependency => dependency.citationId),
      ]),
    ].sort();
    const accepted = EffectArray.map(ids, id => topicMaintenanceAcceptedCitation(record, id));
    return {
      citations: [...new Map(EffectArray.map(accepted, citation => [citation.id, citation])).values()].sort((a, b) =>
        Effect.pipe(a.id, EffectString.localeCompare(b.id)),
      ),
      // A key marker can be in a later paragraph, so redact keys before the split.
      excerpt: memoryEvidenceExcerpt(consolidationSections(redactPrivateKeys(record.body))[0]),
      status: {
        coverage: 'declared-only',
        excerptOrdinal: first.ordinal + 1,
        excerptRole: first.role,
        historicalParagraphs: EffectArray.filter(manifest.paragraphs, paragraph => paragraph.role === 'historical')
          .length,
        normativeParagraphs: EffectArray.filter(manifest.paragraphs, paragraph => paragraph.role === 'normative')
          .length,
        unresolvedParagraphs: EffectArray.filter(manifest.paragraphs, paragraph => paragraph.support === 'unresolved')
          .length,
        ...attention,
      },
    };
  } catch {
    return {citations: [], invalid: true};
  }
}

/**
 * The conflict that names another handoff that fits a resume task about as well as the first one. It has one address.
 * Memories of one topic that disagree have two or more.
 */
export const contextBriefUndecidedHandoff = (brief: Pick<ContextBriefLogicalResultV1, 'stalenessAndConflicts'>) =>
  Option.getOrUndefined(
    EffectArray.findFirst(
      brief.stalenessAndConflicts,
      issue => issue.kind === 'candidate-conflict' && issue.uris.length === 1,
    ),
  );

type ResumeTaskCandidate = Pick<ContextBriefMemoryCandidateV1, 'continuationCard' | 'topic'>;

/** The task of the card. The words of the mark are not words of the task. */
const cardTaskOf = ({continuationCard}: ResumeTaskCandidate): string =>
  Effect.pipe(continuationCard?.task ?? '', EffectString.replace(CONTINUATION_CODE_MARK, ''));

/**
 * What a task shares with the topic and the card of a memory, without a look at the prose of its body. A number such as
 * the one of "phase 3" counts only with `shortNumbers`: it tells two handoffs apart, but it selects no graph anchor.
 */
function sharedResumeTerms(task: string, candidate: ResumeTaskCandidate, shortNumbers: boolean) {
  const query = resumeAlignmentTerms(task, shortNumbers);
  const fields = [
    {terms: resumeAlignmentTerms(candidate.topic ?? '', shortNumbers), weight: 3},
    {terms: resumeAlignmentTerms(cardTaskOf(candidate), shortNumbers), weight: 2},
  ];
  const matchedWords = new Set<string>();
  let matchedPhrases = 0;
  let score = 0;
  for (const field of fields) {
    for (const word of field.terms.words) {
      if (!query.words.has(word)) continue;
      matchedWords.add(word);
      score += field.weight;
    }
    for (const phrase of field.terms.phrases) {
      if (!query.phrases.has(phrase)) continue;
      matchedPhrases += 1;
      score += field.weight * 3;
    }
  }
  const topicWords = [...fields[0].terms.words];
  return {
    isWholeTopic: topicWords.length > 0 && EffectArray.every(topicWords, word => query.words.has(word)),
    score,
    sharesTwoWords: matchedPhrases > 0 || matchedWords.size >= 2,
  };
}

/**
 * How well a handoff fits a resume task. The score orders handoffs. `inPart` says that the handoff shares at most one of
 * the several words that say what work it is.
 */
export function contextBriefResumeTaskFit(
  task: string,
  candidate: ResumeTaskCandidate & Pick<ContextBriefMemoryCandidateV1, 'project'>,
): {readonly inPart: boolean; readonly score: number} {
  const naming = recallResumeWords(task, candidate.project);
  const handoffWords = new Set(
    recallResumeWords(`${candidate.topic ?? ''} ${cardTaskOf(candidate)}`, candidate.project),
  );
  const named = EffectArray.filter(naming, word => handoffWords.has(word)).length;
  const {isWholeTopic, score, sharesTwoWords} = sharedResumeTerms(task, candidate, true);
  const sharesMoreThanOne = isWholeTopic || sharesTwoWords;
  // "Fix the tests of the lamp" does not mean the topic `fix-tests`. "The file rename bug" can mean `file-rename`, so the
  // score is close enough to the one of a shared word to name both handoffs.
  if (naming.length > 0 && named === 0) return {inPart: true, score: sharesMoreThanOne ? 0.5 : 0};
  // A longer topic that contains the named one can match more words, at most about twice as much with its card.
  if (isWholeTopic) return {inPart: false, score: 4 * score};
  // One shared word is the weakest fit, and a word such as "fix" is none.
  return {
    inPart: naming.length > 1 && named <= 1,
    score: sharesMoreThanOne ? score : Math.min(named, 1),
  };
}

export const contextBriefResumeTaskAlignmentScore = (...input: Parameters<typeof contextBriefResumeTaskFit>): number =>
  contextBriefResumeTaskFit(...input).score;

function resumeAlignmentTerms(
  value: string,
  shortNumbers: boolean,
): {
  readonly phrases: ReadonlySet<string>;
  readonly words: ReadonlySet<string>;
} {
  const orderedWords = EffectArray.filter(
    Effect.pipe(value, __effectPipeInput => {
      const __effectPipeStage0 = Effect.pipe(__effectPipeInput, EffectString.normalize('NFKC'));
      const __effectPipeStage1 = Effect.pipe(__effectPipeStage0, EffectString.toLowerCase);
      const __effectPipeStage2 = Effect.pipe(
        __effectPipeStage1,
        EffectString.match(/[\p{L}\p{N}]+/gu),
        Effect.Option.getOrElse(() => null),
      );
      return __effectPipeStage2;
    }) ?? [],
    word => (word.length >= 3 || (shortNumbers && /\p{N}/u.test(word))) && !RESUME_ALIGNMENT_STOP_WORDS.has(word),
  );
  return {
    phrases: new Set(EffectArray.map(orderedWords.slice(1), (word, index) => `${orderedWords[index]}\u0000${word}`)),
    words: new Set(orderedWords),
  };
}

/** A bounded prefix ends with the `…` truncation marker. */
export function memoryEvidenceExcerpt(body: string): string {
  // Redact before the cut: a cut key has no known form.
  return utf8Prefix(Effect.pipe(redactCredentialText(body), EffectString.trim), MEMORY_EXCERPT_BYTES);
}

/** A handoff without a continuation card keeps its first three normalized lines, not its raw stored text. */
function handoffProseExcerpt(body: string): string {
  // A removed key can leave a handoff without its card. Then the fenced text that the card leaves out stays out here.
  const text = redactPrivateKeys(body) === body ? body : unfencedTextWithoutKeys(body);
  // Split the lines first, then redact: a value found over line ends can take a fence or a field name.
  const lines = EffectArray.filter(
    EffectArray.map(Effect.pipe(text, EffectString.split(/\r?\n/gu)), line =>
      Effect.pipe(line, EffectString.replace(/^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)/u, ''), EffectString.trim),
    ),
    line => Boolean(line) && !Effect.pipe(line, EffectString.startsWith('```')),
  ).slice(0, 3);
  const evidence = Effect.pipe(
    redactCredentialText(EffectArray.join(lines, '\n')),
    EffectString.replace(/\s+/gu, ' '),
    EffectString.trim,
  );
  return utf8Prefix(evidence, MEMORY_EXCERPT_BYTES);
}

/** Select only explicit handoff workflow fields; local paths and raw diffs stay out of the brief. */
export function handoffEvidenceExcerpt(
  body: string,
  parsedCard: ContextBriefContinuationCardV1 | undefined = parseContextBriefContinuationCard(body),
): string {
  const card = parsedCard;
  if (card === undefined) return handoffProseExcerpt(body);
  return utf8Prefix(
    EffectArray.join(
      EffectArray.filter(
        [
          card.task === undefined ? undefined : `task: ${card.task}`,
          card.decisions === undefined ? undefined : `decisions: ${card.decisions}`,
          card.graphQuestion === undefined ? undefined : `graph_question: ${card.graphQuestion}`,
          card.graphQuery === undefined ? undefined : `graph_query: ${card.graphQuery}`,
          card.observations === undefined ? undefined : `observed: ${card.observations}`,
          card.anchors === undefined ? undefined : `anchors: ${card.anchors}`,
          card.attempted === undefined ? undefined : `attempted: ${card.attempted}`,
          card.invariants === undefined ? undefined : `invariants: ${card.invariants}`,
          card.rationale === undefined ? undefined : `rationale: ${card.rationale}`,
          card.verification === undefined ? undefined : `verification: ${card.verification}`,
          card.unresolved === undefined ? undefined : `unresolved: ${card.unresolved}`,
          card.avoidRepeat === undefined ? undefined : `avoid_repeat: ${card.avoidRepeat}`,
          card.blockers === undefined ? undefined : `blockers: ${card.blockers}`,
          card.risks === undefined ? undefined : `risks: ${card.risks}`,
          card.nextStep === undefined ? undefined : `next_step: ${card.nextStep}`,
        ],
        (value): value is string => value !== undefined,
      ),
      ' ',
    ),
    MEMORY_EXCERPT_BYTES,
  );
}

/**
 * Deterministic Markdown projection; fenced code is evidence-free and aliases collapse into stable fields. A field with
 * fenced code ends with a mark.
 */
export function parseContextBriefContinuationCard(body: string): ContextBriefContinuationCardV1 | undefined {
  // Redact each field after the parse: a value found over line ends can take a field name.
  const values = new Map<keyof ContextBriefContinuationCardV1, string[]>();
  const withCode = new Set<keyof ContextBriefContinuationCardV1>();
  let current: keyof ContextBriefContinuationCardV1 | undefined;
  const append = (key: keyof ContextBriefContinuationCardV1, value: string) => {
    if (Effect.pipe(value, EffectString.trim) === '') return;
    const lines = values.get(key);
    if (lines === undefined) values.set(key, [value]);
    else lines.push(value);
  };
  for (const {fenced, text: rawLine} of markdownLinesWithoutKeys(body)) {
    if (fenced) {
      if (current !== undefined) withCode.add(current);
      continue;
    }
    const match = Effect.pipe(
      rawLine,
      EffectString.match(
        /^\s{0,3}(?:#{1,6}\s*)?(task|decisions|graph_query|graph query|graph_question|graph question|observed|observations|findings|anchors|attempted|tried|avoid_repeat|avoid repeat|constraints|invariants|rationale|verification|untested_invariant|untested invariant|unresolved|unknowns|blockers|risks|next_step|next step)\s*:\s*(.*)$/iu,
      ),
      Effect.Option.getOrElse(() => null),
    );
    if (match !== null) {
      const key = continuationKey(match[1]);
      if (key === undefined) {
        current = undefined;
        continue;
      }
      current = key;
      append(key, match[2]);
      continue;
    }
    if (current !== undefined) append(current, Effect.pipe(rawLine, EffectString.replace(/^\s*[-*+]\s+/u, '')));
  }
  const card: {-readonly [Key in keyof ContextBriefContinuationCardV1]: ContextBriefContinuationCardV1[Key]} = {};
  let hasValue = false;
  for (const [key, lines] of values) {
    // Join before compaction: path omission can break a key that has slashes.
    const redacted = redactCredentialText(EffectArray.join(lines, '\n'));
    const text = utf8Prefix(compactContinuationText(redacted), CONTINUATION_FIELD_BYTES[key]);
    if (text === '') continue;
    // Add the mark after the redaction: between a label and its value it can hide the value from the redaction.
    // It does not count in the limit, so the task match sees the same text with and without a code block.
    card[key] = withCode.has(key) ? `${text} ${CONTINUATION_CODE_MARK}` : text;
    hasValue = true;
  }
  // The next step is often only a command in a code block. Without the mark the card shows no next step at all.
  if (hasValue && withCode.has('nextStep')) card.nextStep ??= CONTINUATION_CODE_MARK;
  return hasValue ? card : undefined;
}

interface MarkdownFence {
  readonly length: number;
  readonly marker: string;
}

interface MarkdownFenceLine extends MarkdownFence {
  readonly suffix: string;
}

/** Match CommonMark-style fences, including nested block quote and list prefixes. */
function parseMarkdownFenceLine(line: string): MarkdownFenceLine | undefined {
  const match = /^ {0,3}(?:(?:>|[-+*]|\d+[.)])[ \t]+)*(`{3,}|~{3,})(.*)$/u.exec(line);
  return match === null ? undefined : {length: match[1].length, marker: match[1][0], suffix: match[2]};
}

function closesMarkdownFence(fence: MarkdownFence, line: MarkdownFenceLine): boolean {
  return (
    line.marker === fence.marker && line.length >= fence.length && Effect.pipe(line.suffix, EffectString.trim) === ''
  );
}

function opensMarkdownFence(line: MarkdownFenceLine): boolean {
  return line.marker === '~' || !Effect.pipe(line.suffix, EffectString.includes('`'));
}

function utf8CharacterBytes(character: string): number {
  const code =
    Effect.pipe(
      character,
      EffectString.codePointAt(0),
      Effect.Option.getOrElse(() => undefined),
    ) ?? 0;
  return code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
}

function continuationKey(value: string): keyof ContextBriefContinuationCardV1 | undefined {
  switch (Effect.pipe(value, EffectString.toLowerCase, EffectString.replace(/\s+/gu, '_'))) {
    case 'task':
      return 'task';
    case 'decisions':
      return 'decisions';
    case 'graph_query':
      return 'graphQuery';
    case 'graph_question':
      return 'graphQuestion';
    case 'observed':
    case 'findings':
    case 'observations':
      return 'observations';
    case 'anchors':
      return 'anchors';
    case 'tried':
    case 'attempted':
      return 'attempted';
    case 'avoid_repeat':
      return 'avoidRepeat';
    case 'constraints':
    case 'invariants':
      return 'invariants';
    case 'rationale':
      return 'rationale';
    case 'verification':
      return 'verification';
    case 'untested_invariant':
    case 'unresolved':
    case 'unknowns':
      return 'unresolved';
    case 'blockers':
      return 'blockers';
    case 'risks':
      return 'risks';
    case 'next_step':
      return 'nextStep';
    default:
      return undefined;
  }
}

function compactContinuationText(value: string): string {
  return Effect.pipe(
    value,
    EffectString.replace(/(?:^|\s)(?:\/[\w.~-]+){2,}/gu, ' [path omitted]'),
    EffectString.replace(/\s+/gu, ' '),
    EffectString.trim,
  );
}

function parsePreciseEvidence(value: ContextBriefPreciseCodeEvidenceV1): ContextBriefPreciseCodeEvidenceV1 {
  exactKeys(value, ['contentHash', 'nodeId', 'path', 'repositoryId', 'sourceCommit'], 'precise evidence');
  if (!CONTENT_HASH.test(value.contentHash)) throw invalid('contentHash');
  if (value.nodeId !== undefined && !NODE_ID.test(value.nodeId)) throw invalid('nodeId');
  repositoryPath(value.path);
  if (!CONTENT_HASH.test(value.repositoryId)) throw invalid('repositoryId');
  if (!COMMIT.test(value.sourceCommit)) throw invalid('sourceCommit');
  return value;
}

function parsePreciseObservation(value: ContextBriefPreciseCodeObservationV1): ContextBriefPreciseCodeObservationV1 {
  exactKeys(
    value,
    ['contentHash', 'exists', 'nodeId', 'path', 'repositoryId', 'snapshotCommit'],
    'precise observation',
  );
  if (value.contentHash !== undefined && !CONTENT_HASH.test(value.contentHash)) throw invalid('observed contentHash');
  if (typeof value.exists !== 'boolean') throw invalid('exists');
  if (value.nodeId !== undefined && !NODE_ID.test(value.nodeId)) throw invalid('observed nodeId');
  if (value.path !== undefined) repositoryPath(value.path);
  if (!CONTENT_HASH.test(value.repositoryId)) throw invalid('observed repositoryId');
  if (!COMMIT.test(value.snapshotCommit)) throw invalid('snapshotCommit');
  return value;
}

function exactKeys(value: object, allowed: readonly string[], label: string): void {
  const keys = EffectRecord.keys(value);
  const extras = EffectArray.filter(keys, key => !allowed.includes(key));
  if (extras.length > 0) throw new Error(`Invalid Context Brief ${label}: unsupported field ${extras.sort()[0]}.`);
}

function repositoryPath(value: string): void {
  if (
    !value ||
    new TextEncoder().encode(value).byteLength > 4_096 ||
    Effect.pipe(value, EffectString.startsWith('/')) ||
    Effect.pipe(value, EffectString.includes('\\')) ||
    EffectArray.some(
      Effect.pipe(value, EffectString.split('/')),
      segment => !segment || segment === '.' || segment === '..',
    )
  ) {
    throw invalid('repository-relative path');
  }
}

function boundedSourceCommit(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const normalized = Effect.pipe(value, EffectString.normalize('NFKC'), EffectString.trim);
  return normalized && new TextEncoder().encode(normalized).byteLength <= 128 ? normalized : undefined;
}

function utf8Prefix(value: string, maximumBytes: number): string {
  if (new TextEncoder().encode(value).byteLength <= maximumBytes) return value;
  return `${utf8PrefixWithoutEllipsis(value, maximumBytes - CONTINUATION_ELLIPSIS_BYTES)}${CONTINUATION_ELLIPSIS}`;
}

function utf8PrefixWithoutEllipsis(value: string, maximumBytes: number): string {
  let output = '';
  let byteLength = 0;
  for (const character of value) {
    const characterBytes = utf8CharacterBytes(character);
    if (byteLength + characterBytes > maximumBytes) break;
    output += character;
    byteLength += characterBytes;
  }
  return output;
}

export function stableUnique(values: readonly string[]): readonly string[] {
  return [...new Set(values)].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function invalid(field: string): Error {
  return new Error(`Invalid Context Brief precise code evidence ${field}.`);
}

/** Stable identity helper for future structured-evidence receipts. */
export function contextBriefPreciseEvidenceId(evidence: ContextBriefPreciseCodeEvidenceV1): string {
  const value = parsePreciseEvidence(evidence);
  return `cbpe_${Effect.pipe(
    sha256HexSync(
      `${value.repositoryId}\u0000${value.sourceCommit}\u0000${value.path}\u0000${value.nodeId ?? ''}\u0000${value.contentHash}`,
    ),
    EffectString.slice(0, 24),
  )}`;
}

/** Select locators only from already admitted recall evidence, independently of citation freshness. */
export function contextBriefTaskGraphAnchors(
  task: string,
  memory: ContextBriefMemoryRetrievalV1,
  graph: ContextBriefGraphEvidenceV1,
  maximumRefs: number,
): readonly string[] {
  const repositoryId =
    graph.citationValidationFence?.kind === 'repository' ? graph.citationValidationFence.repositoryId : undefined;
  if (repositoryId === undefined) return [];
  // Generic verification language cannot by itself make a candidate task-aligned.
  const specific = (text: string) =>
    Effect.pipe(
      text,
      EffectString.replace(
        /\b(?:verify|verification|installed|contracts?|source|replacement|baseline|test|tests|check|checks|support)\b/giu,
        ' ',
      ),
    );
  const eligible = EffectArray.filter(
    EffectArray.map(memory.candidates, candidate => ({
      candidate,
      shared: sharedResumeTerms(
        specific(task),
        {
          topic: specific(candidate.topic ?? ''),
          ...(candidate.continuationCard === undefined
            ? {}
            : {
                continuationCard: {
                  ...candidate.continuationCard,
                  task: specific(candidate.continuationCard.task ?? ''),
                },
              }),
        },
        false,
      ),
      paths: [
        ...new Set(
          EffectArray.map(
            EffectArray.filter(
              candidate.codeCitations,
              (citation, __effectArrayIndex) =>
                __effectArrayIndex in candidate.codeCitations &&
                citation.repositoryId === repositoryId &&
                canonicalTaskAnchorPath(citation.path),
            ),
            citation => citation.path,
          ),
        ),
      ].sort(),
    })),
    item => item.shared.sharesTwoWords && item.paths.length > 0,
  ).sort(
    (left, right) =>
      right.shared.score - left.shared.score ||
      left.candidate.rank - right.candidate.rank ||
      compareText(left.candidate.uri, right.candidate.uri),
  );
  return eligible[0]?.paths.slice(0, Math.min(8, maximumRefs)) ?? [];
}

function canonicalTaskAnchorPath(path: string): boolean {
  return (
    path.length > 0 &&
    Effect.pipe(path, EffectString.trim) === path &&
    new TextEncoder().encode(path).byteLength <= 4096 &&
    !/^(?:[a-z]:|\/|cgs_|cgr_)/iu.test(path) &&
    !Effect.pipe(path, EffectString.includes('\\')) &&
    !EffectArray.some(
      [...path],
      character =>
        Effect.pipe(
          character,
          EffectString.charCodeAt(0),
          Effect.Option.getOrElse(() => NaN),
        ) < 32 ||
        Effect.pipe(
          character,
          EffectString.charCodeAt(0),
          Effect.Option.getOrElse(() => NaN),
        ) === 127,
    ) &&
    EffectArray.every(
      Effect.pipe(path, EffectString.split('/')),
      segment => segment !== '' && segment !== '.' && segment !== '..',
    )
  );
}
