import {Array as EffectArray, Option as EffectOption} from 'effect';
export {
  bindSemanticContextSource,
  retrieveSemanticContextSourceEvidence,
  retrieveSemanticContextSymbol,
  selectSemanticContextSymbol,
  filterSemanticContextMemory,
  projectSemanticContextKnowledge,
  compactSemanticContextKnowledge,
  trimSemanticContextGraph,
} from './semantic_evidence.js';
import {Clock, DateTime, Effect, Schema} from 'effect';
import {
  isReadCleanupUnconfirmed,
  makeReadDeadline,
  ReadDeadlineExceeded,
  readDeadlineRemaining,
  withinReadDeadline,
  type ReadDeadline,
} from '@threadnote/platform/read_deadline';
import {succeedUndefined} from '@threadnote/platform/optional';
import type {ContextBriefGraphReadBudget} from './graph/evidence.js';
import type {VerifiedProcedureSelection} from './procedure/selection.js';
import {
  contextBriefResumeTaskAlignmentScore,
  contextBriefTaskGraphAnchors,
  unavailableContextBriefCodeLinkedMemoryEvidence,
  unavailableContextBriefMemoryEvidence,
  mergeContextBriefMemoryEvidence,
} from './memory-evidence.js';
import {assembleContextBriefLogicalResult, planContextBrief} from './planner.js';
import {projectContextBrief} from './projector.js';
import {
  budgetExhaustedContextBriefGraphEvidence,
  CONTEXT_BRIEF_GRAPH_BASE_SYMBOLS,
  unavailableContextBriefGraphEvidence,
} from './graph/evidence.js';
import {contextBriefContractUses} from './card_uses.js';
import {contextBriefTestScan, contextBriefTextTests} from './card_tests.js';
import {
  CONTEXT_BRIEF_LEXICAL_TEST_SCAN_GAP,
  contextBriefLexicalTaskWords,
  type ContextBriefLexicalMatch,
} from './lexical_evidence.js';
import {
  contextBriefLexicalAnchorPaths,
  contextBriefLiteralOwnerCard,
  contextBriefUseSiteRefs,
  withContextBriefUseSites,
  fuseContextBriefLexicalGraphCards,
  withContextBriefExampleMatchesLast,
  withContextBriefModuleCardsReplaced,
  withContextBriefLiteralCallers,
  withContextBriefWeakMatch,
} from './lexical_fusion.js';
import {
  CONTEXT_BRIEF_CITATION_VALIDATOR_VERSION,
  CONTEXT_BRIEF_DEFAULT_ESTIMATED_TOKENS,
  CONTEXT_BRIEF_GRAPH_STATUS_DEADLINE_GAP,
} from './types.js';
import type {
  ContextBriefGraphEvidenceV1,
  ContextBriefLexicalEvidenceV1,
  ContextBriefCitationValidationFenceV2,
  ContextBriefMemoryCandidateV1,
  ContextBriefMemoryRetrievalV1,
  ContextBriefLogicalResultV1,
  ContextBriefPlanV1,
  ContextBriefRequestV1,
  ContextBriefResponseFormat,
  ProjectedContextBriefV1,
} from './types.js';

export interface ContextBriefCompilerDependencies<
  GraphR = never,
  MemoryR = never,
  CitationR = never,
  ProjectR = never,
> {
  readonly graphEvidence: (
    plan: ContextBriefPlanV1['graph'],
    readBudget?: ContextBriefGraphReadBudget,
  ) => Effect.Effect<ContextBriefGraphEvidenceV1, unknown, GraphR>;
  readonly memoryEvidence: (
    plan: ContextBriefPlanV1['memory'],
    deadline?: ReadDeadline,
  ) => Effect.Effect<ContextBriefMemoryRetrievalV1, unknown, MemoryR>;
  /**
   * Live text matches for change sites the graph does not index. It runs only for a repository scope, beside the
   * graph read and inside the shared deadline, so it never makes the brief's deadline longer.
   */
  readonly lexicalEvidence?: (
    callerCwd: string,
    task: string,
    deadline: ReadDeadline,
  ) => Effect.Effect<ContextBriefLexicalEvidenceV1, unknown, GraphR>;
  /** Places in test files and in `paths` that hold one of the exact names. */
  readonly testNames?: (
    callerCwd: string,
    scan: {readonly names: readonly string[]; readonly paths: readonly string[]},
    deadline: ReadDeadline,
  ) => Effect.Effect<
    {readonly gaps: readonly string[]; readonly matches: readonly ContextBriefLexicalMatch[]},
    unknown,
    GraphR
  >;
  readonly procedureEvidence?: (
    plan: ContextBriefPlanV1,
    deadline?: ReadDeadline,
  ) => Effect.Effect<VerifiedProcedureSelection, unknown, MemoryR>;
  /**
   * The graph source ends repository status, and every read of a graph that earns no extra time, at the read
   * budget's `baseDeadline`. Only then may a large ready graph use time up to the maximum brief deadline.
   */
  readonly scaledGraphDeadline?: boolean;
  /** Internal callers may require source/target binding before any linked-memory read. */
  readonly codeLinkedMemoryAfterGraph?: boolean;
  readonly codeLinkedMemoryEvidence?: (
    plan: ContextBriefPlanV1['codeAnchors'],
    deadline?: ReadDeadline,
  ) => Effect.Effect<ContextBriefMemoryRetrievalV1, unknown, MemoryR>;
  /** Retrieve linked evidence and validate the exact merged lexical/linked set after graph completion. */
  readonly memoryEvidenceAfterGraph?: (
    plan: ContextBriefPlanV1,
    lexicalMemory: ContextBriefMemoryRetrievalV1,
    fence: ContextBriefCitationValidationFenceV2 | undefined,
    deadline: ReadDeadline,
  ) => Effect.Effect<ContextBriefMemoryRetrievalV1, unknown, MemoryR | CitationR>;
  readonly citationValidation?: (
    scope: ContextBriefPlanV1['scope'],
    candidates: ContextBriefMemoryRetrievalV1['candidates'],
    fence: ContextBriefCitationValidationFenceV2 | undefined,
    deadline?: ReadDeadline,
  ) => Effect.Effect<NonNullable<ContextBriefMemoryRetrievalV1['citationValidations']>, unknown, CitationR>;
  /** Set when the application already spent time of this request, so the compiler does not start the budget again. */
  readonly deadlines?: ContextBriefDeadlines;
  /** The graph project that the application chose from request evidence. `scope.project` of the request names it too. */
  readonly projectSelection?: ContextBriefPlanV1['projectSelection'];
  /** The configured graph project that `scope.project` selects. Read only when the graph evidence has no project. */
  readonly graphProject?: (requested: string) => Effect.Effect<string | undefined, never, GraphR>;
  readonly projection?: (
    logical: ContextBriefLogicalResultV1,
    maximumEstimatedTokens: number,
    responseFormat: ContextBriefResponseFormat,
  ) => Effect.Effect<ProjectedContextBriefV1, unknown, ProjectR>;
}

/** One shared elapsed read budget for every brief lane. */
export const CONTEXT_BRIEF_READ_MILLISECONDS = 5_000;

/**
 * Hard cap of a brief whose ready graph earns a size-scaled query deadline. The graph lane ends one citation
 * validation reserve before it, so the lanes that run after the graph keep that reserve.
 */
export const CONTEXT_BRIEF_MAXIMUM_READ_MILLISECONDS = 15_000;

/**
 * The ranking of the memories by meaning can use this much time after the shared deadline. A cold local model needs
 * seconds to score the meaning of a task on a busy computer, and only those scores put the right memories first.
 */
export const CONTEXT_BRIEF_MEMORY_EXTRA_MILLISECONDS = 3_000;

/**
 * Citation validation runs after memory recall and keeps at least this long after it: about 1 s plus the native read
 * boundary's 1.1 s cleanup-and-decode reserve.
 */
export const CONTEXT_BRIEF_CITATION_VALIDATION_RESERVE_MILLISECONDS = 2_100;

export interface ContextBriefDeadlines {
  readonly readDeadline: ReadDeadline;
  readonly maximumDeadline: ReadDeadline;
}

/** The two deadlines of one request. The caller that starts the request makes them once and passes them on. */
export const makeContextBriefDeadlines: Effect.Effect<ContextBriefDeadlines> = Effect.all({
  readDeadline: makeReadDeadline(CONTEXT_BRIEF_READ_MILLISECONDS),
  maximumDeadline: makeReadDeadline(CONTEXT_BRIEF_MAXIMUM_READ_MILLISECONDS),
});

/**
 * A lane that a brief cannot do without ends here at the latest, so the citation validation after it still fits inside
 * the maximum. Memory recall is one: a brief without its ranking by words has no memories.
 */
export const contextBriefLatestLaneDeadline = ({
  maximumDeadline,
}: Pick<ContextBriefDeadlines, 'maximumDeadline'>): ReadDeadline =>
  Object.freeze({
    expiresAtNanos:
      maximumDeadline.expiresAtNanos - BigInt(CONTEXT_BRIEF_CITATION_VALIDATION_RESERVE_MILLISECONDS) * 1_000_000n,
  });

/** The ranking by meaning only improves the order, so a brief does not wait longer than this for it. */
const contextBriefMeaningDeadline = ({readDeadline}: ContextBriefDeadlines, latest: ReadDeadline): ReadDeadline => {
  const extended = readDeadline.expiresAtNanos + BigInt(CONTEXT_BRIEF_MEMORY_EXTRA_MILLISECONDS) * 1_000_000n;
  return extended < latest.expiresAtNanos ? Object.freeze({expiresAtNanos: extended}) : latest;
};

/** Move the shared deadline by the time that the lanes waited before they could start, inside the maximum. */
export const extendContextBriefDeadlines = (
  {maximumDeadline, readDeadline}: ContextBriefDeadlines,
  waitedNanos: bigint,
): ContextBriefDeadlines => {
  const extended = readDeadline.expiresAtNanos + waitedNanos;
  return {
    readDeadline:
      extended < maximumDeadline.expiresAtNanos ? Object.freeze({expiresAtNanos: extended}) : maximumDeadline,
    maximumDeadline,
  };
};

/** Deterministic compiler core with injected read boundaries for focused tests and alternate clients. */
export const compileContextBriefWith = Effect.fn('contextBrief.compileWith')(function* <
  GraphR = never,
  MemoryR = never,
  CitationR = never,
  ProjectR = never,
>(
  dependencies: ContextBriefCompilerDependencies<GraphR, MemoryR, CitationR, ProjectR>,
  input: ContextBriefRequestV1 | unknown,
) {
  const plan: ContextBriefPlanV1 = {
    ...planContextBrief(input),
    ...(dependencies.projectSelection === undefined ? {} : {projectSelection: dependencies.projectSelection}),
  };
  const ordinaryTaskAnchors =
    plan.scope.kind === 'repository' &&
    (plan.mode === 'brief' || plan.mode === 'explain') &&
    plan.graph.codeRefs.length === 0;
  const {readDeadline, maximumDeadline} = dependencies.deadlines ?? (yield* makeContextBriefDeadlines);
  const latestLaneDeadline = contextBriefLatestLaneDeadline({maximumDeadline});
  const meaningDeadline = contextBriefMeaningDeadline({maximumDeadline, readDeadline}, latestLaneDeadline);
  const scaledGraph = dependencies.scaledGraphDeadline === true;
  const graphDeadline = scaledGraph ? latestLaneDeadline : readDeadline;
  const readBudget: ContextBriefGraphReadBudget = {
    remaining: 2,
    primaryRemaining: 17,
    deadline: graphDeadline,
    ...(scaledGraph ? {baseDeadline: readDeadline} : {}),
  };
  // Lanes after the graph keep the shared deadline unless a large graph or slow memory recall used extended time.
  let afterGraphDeadline = readDeadline;
  let graphExpired = false;
  const readGraph = (graphPlan: ContextBriefPlanV1['graph']) =>
    withinReadDeadline(
      readBudget.deadline!,
      Effect.suspend(() => dependencies.graphEvidence(graphPlan, readBudget)),
    ).pipe(
      Effect.catchIf(Schema.is(ReadDeadlineExceeded), () =>
        Effect.sync(() => {
          graphExpired = true;
        }).pipe(
          Effect.as(
            plan.scope.kind !== 'repository'
              ? unavailableContextBriefGraphEvidence('graph-read-budget-exhausted', 0)
              : readBudget.statusObserved === true
                ? budgetExhaustedContextBriefGraphEvidence(
                    readBudget.statusReady === true,
                    readBudget.statusStale === true,
                  )
                : unavailableContextBriefGraphEvidence(CONTEXT_BRIEF_GRAPH_STATUS_DEADLINE_GAP, 1),
          ),
        ),
      ),
    );
  // Citations that expire with the deadline are only unknown; the brief must still say that the budget ended them.
  let citationBudgetExhausted = false;
  const expiredCitations = (candidates: ContextBriefMemoryRetrievalV1['candidates']) => {
    const expired = budgetExpiredCitationValidations(candidates, observedAt);
    if (expired.length > 0) citationBudgetExhausted = true;
    return expired;
  };
  const withCitationBudgetGap = (memory: ContextBriefMemoryRetrievalV1): ContextBriefMemoryRetrievalV1 =>
    citationBudgetExhausted
      ? {...memory, gaps: [...new Set([...memory.gaps, 'memory-citation-budget-exhausted'])]}
      : memory;
  const readCitations = (
    candidates: ContextBriefMemoryRetrievalV1['candidates'],
    fence: ContextBriefCitationValidationFenceV2 | undefined,
  ) =>
    dependencies.citationValidation === undefined
      ? succeedUndefined
      : withinReadDeadline(
          afterGraphDeadline,
          Effect.suspend(() => dependencies.citationValidation!(plan.scope, candidates, fence, afterGraphDeadline)),
        ).pipe(Effect.catchIf(Schema.is(ReadDeadlineExceeded), () => Effect.sync(() => expiredCitations(candidates))));
  const observedAt = DateTime.formatIso(yield* DateTime.now);
  const codeLinkedMemory =
    plan.codeAnchors.codeRefs.length === 0
      ? succeedUndefined
      : dependencies.codeLinkedMemoryEvidence === undefined
        ? Effect.succeed(unavailableContextBriefCodeLinkedMemoryEvidence(plan.codeAnchors.codeRefs.length))
        : Effect.suspend(() =>
            withinReadDeadline(
              afterGraphDeadline,
              Effect.suspend(() => dependencies.codeLinkedMemoryEvidence!(plan.codeAnchors, afterGraphDeadline)),
            ),
          ).pipe(
            Effect.catchIf(Schema.is(ReadDeadlineExceeded), () =>
              Effect.succeed(
                unavailableContextBriefCodeLinkedMemoryEvidence(
                  plan.codeAnchors.codeRefs.length,
                  'code-anchor-read-budget-exhausted',
                ),
              ),
            ),
          );
  const scope = plan.scope;
  const lexicalScan =
    dependencies.lexicalEvidence === undefined || scope.kind !== 'repository' || plan.mode === 'resume'
      ? succeedUndefined
      : withinReadDeadline(
          readDeadline,
          Effect.suspend(() => dependencies.lexicalEvidence!(scope.callerCwd, plan.task, readDeadline)),
        ).pipe(
          // An owned git process whose exit is unconfirmed still fails the brief, like every other read.
          Effect.catchIf(
            error => !isReadCleanupUnconfirmed(error),
            error =>
              Effect.succeed<ContextBriefLexicalEvidenceV1>({
                gaps: [Schema.is(ReadDeadlineExceeded)(error) ? 'lexical-scan-deadline' : 'lexical-scan-unavailable'],
                hits: [],
              }),
          ),
        );
  const [eagerGraph, lexicalMemory, linkedMemory, procedureEvidence, lexical] = yield* Effect.all(
    [
      plan.mode === 'resume' ? succeedUndefined : readGraph(plan.graph),
      withinReadDeadline(
        latestLaneDeadline,
        Effect.suspend(() => dependencies.memoryEvidence(plan.memory, meaningDeadline)),
      ).pipe(
        Effect.catchIf(Schema.is(ReadDeadlineExceeded), () =>
          Effect.succeed({...unavailableContextBriefMemoryEvidence(), gaps: ['memory-recall-budget-exhausted']}),
        ),
        // Memories that come late bring one citation validation reserve for the lanes after them. A resume brief reads
        // its graph only then.
        Effect.tap(() =>
          Effect.map(citationReserveFromNow(maximumDeadline), reserved => {
            if (reserved.expiresAtNanos <= afterGraphDeadline.expiresAtNanos) return;
            afterGraphDeadline = reserved;
            if (plan.mode !== 'resume') return;
            if (scaledGraph) readBudget.baseDeadline = reserved;
            else readBudget.deadline = reserved;
          }),
        ),
      ),
      dependencies.memoryEvidenceAfterGraph || dependencies.codeLinkedMemoryAfterGraph
        ? succeedUndefined
        : codeLinkedMemory,
      dependencies.procedureEvidence === undefined
        ? Effect.succeed({gaps: [], procedures: []})
        : withinReadDeadline(
            readDeadline,
            Effect.suspend(() => dependencies.procedureEvidence!(plan, readDeadline)),
          ).pipe(
            Effect.catchIf(Schema.is(ReadDeadlineExceeded), () =>
              Effect.succeed({gaps: ['procedure-evidence-unavailable'] as const, procedures: []}),
            ),
          ),
      lexicalScan,
    ],
    {concurrency: 5},
  );
  const initialGraph =
    eagerGraph ??
    (yield* readGraph(withResumeMemoryGraphAnchors(plan.graph, lexicalMemory, plan.codeAnchors.candidateLimit)));
  // A graph moves the lanes after it past the shared deadline only if it is large enough to earn size-scaled time.
  if (scaledGraph && !graphExpired && (readBudget.readySymbolCount ?? 0) > CONTEXT_BRIEF_GRAPH_BASE_SYMBOLS)
    afterGraphDeadline = yield* deadlineAfterGraph(afterGraphDeadline, maximumDeadline);
  if (scaledGraph) {
    // A follow-up read only adds detail to evidence the brief already has, so it never waits for size-scaled time.
    readBudget.deadline = readDeadline;
    delete readBudget.baseDeadline;
  }
  // A scaled source ends status at the shared deadline, so a later graph read can only expire: keep the first read.
  const followUpGraphRead = Effect.map(readDeadlineRemaining(readDeadline), remaining => !scaledGraph || remaining > 0);
  const fallbackMemory = () =>
    mergeContextBriefMemoryEvidence(
      lexicalMemory,
      plan.codeAnchors.codeRefs.length === 0
        ? undefined
        : unavailableContextBriefCodeLinkedMemoryEvidence(
            plan.codeAnchors.codeRefs.length,
            'code-anchor-read-budget-exhausted',
          ),
      plan.memory.candidateLimit,
      plan.codeAnchors.candidateLimit,
    );
  const memory = dependencies.memoryEvidenceAfterGraph
    ? yield* withinReadDeadline(
        afterGraphDeadline,
        Effect.suspend(() =>
          dependencies.memoryEvidenceAfterGraph!(
            plan,
            lexicalMemory,
            initialGraph.citationValidationFence,
            afterGraphDeadline,
          ),
        ),
      ).pipe(
        Effect.catchIf(Schema.is(ReadDeadlineExceeded), () =>
          Effect.sync(() => {
            const fallback = fallbackMemory();
            return {...fallback, citationValidations: expiredCitations(fallback.candidates)};
          }),
        ),
      )
    : mergeContextBriefMemoryEvidence(
        lexicalMemory,
        dependencies.codeLinkedMemoryAfterGraph ? yield* codeLinkedMemory : linkedMemory,
        plan.memory.candidateLimit,
        plan.codeAnchors.candidateLimit,
      );
  const initialValidations = dependencies.memoryEvidenceAfterGraph
    ? memory.citationValidations
    : dependencies.citationValidation
      ? yield* readCitations(memory.candidates, initialGraph.citationValidationFence)
      : memory.citationValidations;
  let graph = initialGraph;
  let validatedMemory =
    initialValidations === undefined ? memory : {...memory, citationValidations: initialValidations};
  const codeGraphOff = initialGraph.codeGraphOff === true;
  if (ordinaryTaskAnchors && !codeGraphOff) {
    const codeRefs = contextBriefTaskGraphAnchors(plan.graph.query, lexicalMemory, initialGraph, 8);
    if (codeRefs.length > 0) {
      const anchored = (yield* followUpGraphRead) ? yield* readGraph({...plan.graph, codeRefs}) : undefined;
      // Locators are hints. An unresolved locator must never erase the truthful task-only read.
      if (
        anchored !== undefined &&
        anchored.citationValidationFence?.kind === 'repository' &&
        initialGraph.citationValidationFence?.kind === 'repository' &&
        anchored.citationValidationFence.repositoryId === initialGraph.citationValidationFence.repositoryId &&
        EffectArray.some(anchored.resolvedSnapshots, snapshot => snapshot.freshness === 'fresh') &&
        EffectArray.some(anchored.cards, card => codeRefs.includes(card.symbol.path)) &&
        (plan.graph.detail !== 'source' ||
          EffectOption.getOrUndefined(
            EffectOption.map(EffectOption.fromNullishOr(anchored.sourceExcerpts), __effectArrayReceiver =>
              EffectArray.some(
                __effectArrayReceiver,
                __effectArrayValue => !!(source => codeRefs.includes(source.path))(__effectArrayValue),
              ),
            ),
          ))
      ) {
        graph = anchored;
        if (!sameGraphValidationFence(initialGraph, graph)) {
          const validations = dependencies.citationValidation
            ? yield* readCitations(memory.candidates, graph.citationValidationFence)
            : undefined;
          validatedMemory = {...memory, citationValidations: validations};
        }
      } else {
        graph = {...initialGraph, gaps: [...new Set([...initialGraph.gaps, 'task-anchor-source-unavailable'])]};
      }
    } else {
      graph = {...initialGraph, gaps: [...new Set([...initialGraph.gaps, 'task-anchor-locators-unavailable'])]};
    }
  }
  if (plan.mode === 'resume' && plan.graph.codeRefs.length === 0 && !codeGraphOff) {
    const initialLogical = assembleContextBriefLogicalResult({
      graph,
      memory: withCitationBudgetGap(validatedMemory),
      observedAt,
      plan,
      verifiedProcedureGaps: procedureEvidence.gaps,
      verifiedProcedures: procedureEvidence.procedures,
    });
    const selected = EffectOption.getOrUndefined(
      EffectArray.findFirst(memory.candidates, candidate => candidate.uri === initialLogical.activeHandoffs[0]?.uri),
    );
    const selectedPlan = withSelectedResumeGraphAnchors(plan.graph, selected, plan.codeAnchors.candidateLimit);
    const initialPlan = withResumeMemoryGraphAnchors(plan.graph, lexicalMemory, plan.codeAnchors.candidateLimit);
    if (!sameCodeRefs(selectedPlan.codeRefs, initialPlan.codeRefs) && (yield* followUpGraphRead)) {
      graph = yield* readGraph(selectedPlan);
      if (!sameGraphValidationFence(initialGraph, graph)) {
        const refreshedValidations = dependencies.citationValidation
          ? yield* readCitations(memory.candidates, graph.citationValidationFence)
          : undefined;
        validatedMemory =
          refreshedValidations === undefined
            ? {...memory, citationValidations: undefined}
            : {...memory, citationValidations: refreshedValidations};
      }
      const refreshedLogical = assembleContextBriefLogicalResult({
        graph,
        memory: withCitationBudgetGap(validatedMemory),
        observedAt,
        plan,
        verifiedProcedureGaps: procedureEvidence.gaps,
        verifiedProcedures: procedureEvidence.procedures,
      });
      const refreshedSelected = EffectOption.getOrUndefined(
        EffectArray.findFirst(
          memory.candidates,
          candidate => candidate.uri === refreshedLogical.activeHandoffs[0]?.uri,
        ),
      );
      if (
        !sameCodeRefs(
          selectedPlan.codeRefs,
          withSelectedResumeGraphAnchors(plan.graph, refreshedSelected, plan.codeAnchors.candidateLimit).codeRefs,
        )
      ) {
        // A generation change can alter the selected handoff. Do not publish cards from the
        // now unrelated anchored read as if they supported that continuation.
        graph = {
          ...graph,
          cards: [],
          contracts: [],
          coverage: {...graph.coverage, complete: false},
          gaps: [...graph.gaps, 'resume-anchor-validation-changed'],
          sourceExcerpts: [],
        };
      }
    }
  }
  if (
    lexical !== undefined &&
    lexical.hits.length > 0 &&
    (plan.mode === 'brief' || plan.mode === 'locate') &&
    plan.graph.codeRefs.length === 0 &&
    graph.citationValidationFence?.kind === 'repository'
  ) {
    // Fuse the text scan into the graph lane: resolve the best text matches to indexed files, then order cards
    // by both lanes. A failed or foreign follow-up read only leaves the task read's cards in fused order.
    const {named, terms} = contextBriefLexicalTaskWords(plan.task);
    const anchorPaths = contextBriefLexicalAnchorPaths(graph, lexical.hits);
    const taskGraph = graph;
    const anchored =
      anchorPaths.length > 0 && (yield* followUpGraphRead)
        ? yield* readGraph({...plan.graph, codeRefs: anchorPaths, detail: 'compact', mode: 'locate'})
        : undefined;
    const resolved = anchored !== undefined && sameGraphValidationFence(taskGraph, anchored) ? anchored : undefined;
    graph = fuseContextBriefLexicalGraphCards(taskGraph, resolved, lexical.hits, terms);
    const fused = graph;
    const impactOf = Effect.fnUntraced(function* (codeRefs: readonly string[]) {
      if (codeRefs.length === 0 || !(yield* followUpGraphRead)) return undefined;
      const impact = yield* readGraph({...plan.graph, codeRefs, detail: 'compact', mode: 'impact'});
      return sameGraphValidationFence(fused, impact) ? impact : undefined;
    });
    // The callables around the uses of a named identifier are the likely change sites, with the files that call them.
    const useSites = contextBriefUseSiteRefs(fused, lexical.hits, named);
    const uses = yield* impactOf(useSites);
    if (uses !== undefined) graph = withContextBriefUseSites(fused, useSites, uses, terms);
    // Without such a callable, a card that encloses a text match owns the literal; its direct callers are the sites.
    const owner = graph === fused ? contextBriefLiteralOwnerCard(fused, lexical.hits) : undefined;
    const calls = owner === undefined ? undefined : yield* impactOf([owner.ref]);
    if (owner !== undefined) graph = withContextBriefLiteralCallers(fused, owner, calls);
    graph = {
      ...graph,
      incomingUses: EffectArray.flatMap([uses, calls], read => read?.incomingUses ?? []),
      followUpExcerpts: EffectArray.flatMap([resolved, uses, calls], read => read?.sourceExcerpts ?? []),
    };
  }
  // A weak match drops its relationships below; the uses that they show stay with the cards. A workset has no such
  // line: it names no repository, and a relationship can come from another one than the card.
  if (plan.graph.scope.kind === 'repository')
    graph = {...graph, incomingUses: [...(graph.incomingUses ?? []), ...contextBriefContractUses(graph.contracts)]};
  graph = withContextBriefWeakMatch(graph, plan.mode === 'brief' || plan.mode === 'locate' ? lexical : undefined);
  if (lexical !== undefined) graph = withLexicalEvidence(graph, lexical);
  const taskBrief = scope.kind === 'repository' && (plan.mode === 'brief' || plan.mode === 'locate');
  if (taskBrief) {
    const {terms} = contextBriefLexicalTaskWords(plan.task);
    graph = withContextBriefExampleMatchesLast(graph, terms);
    // In a smaller budget fewer cards fit, and a longer card in the place of a module card takes a `used in` line.
    if (plan.outputBudgetTokens >= CONTEXT_BRIEF_DEFAULT_ESTIMATED_TOKENS)
      graph = withContextBriefModuleCardsReplaced(graph, terms);
  }
  // A text scan with a match and no gap proves a usable checkout that is not too large for a scan of its test files.
  const testScan =
    taskBrief && lexical !== undefined && lexical.hits.length > 0 && lexical.gaps.length === 0
      ? contextBriefTestScan(graph, plan.task)
      : undefined;
  if (dependencies.testNames !== undefined && scope.kind === 'repository' && (testScan?.names.length ?? 0) > 0) {
    const {gaps, matches} = yield* withinReadDeadline(
      afterGraphDeadline,
      Effect.suspend(() => dependencies.testNames!(scope.callerCwd, testScan!, afterGraphDeadline)),
    ).pipe(
      Effect.catchIf(
        error => !isReadCleanupUnconfirmed(error),
        () => Effect.succeed({gaps: [CONTEXT_BRIEF_LEXICAL_TEST_SCAN_GAP], matches: []}),
      ),
    );
    graph = {
      ...graph,
      gaps: [...graph.gaps, ...gaps],
      textTests: contextBriefTextTests(graph, plan.task, matches),
    };
  }
  const unresolvedProject =
    plan.projectSelection === undefined && graph.projectCoverage === undefined && !codeGraphOff
      ? plan.scope.project
      : undefined;
  const graphProject =
    unresolvedProject === undefined
      ? undefined
      : yield* dependencies.graphProject?.(unresolvedProject) ?? succeedUndefined;
  const logical = assembleContextBriefLogicalResult({
    graph: {...graph, cards: EffectArray.map(graph.cards, ({endLine: _endLine, ...card}) => card)},
    memory: withCitationBudgetGap(validatedMemory),
    observedAt,
    plan: graphProject === undefined ? plan : {...plan, graphProject},
    verifiedProcedureGaps: procedureEvidence.gaps,
    verifiedProcedures: procedureEvidence.procedures,
  });
  return yield* dependencies.projection
    ? dependencies.projection(logical, plan.outputBudgetTokens, plan.responseFormat)
    : Effect.sync(() => projectContextBrief(logical, plan.outputBudgetTokens, plan.responseFormat));
});

/**
 * A graph read that returned evidence after the shared deadline used size-scaled time: the lanes after it get one
 * citation validation reserve from now, never past the hard cap. Every other brief keeps the given deadline.
 */
const deadlineAfterGraph = (shared: ReadDeadline, maximum: ReadDeadline) =>
  Effect.flatMap(readDeadlineRemaining(shared), remaining =>
    remaining > 0 ? Effect.succeed(shared) : citationReserveFromNow(maximum),
  );

/** One citation validation reserve from now, never past the hard cap. */
const citationReserveFromNow = (maximum: ReadDeadline) =>
  Clock.monotonicTimeNanos.pipe(
    Effect.map((now): ReadDeadline => {
      const reserved = now + BigInt(CONTEXT_BRIEF_CITATION_VALIDATION_RESERVE_MILLISECONDS) * 1_000_000n;
      return Object.freeze({
        expiresAtNanos: reserved < maximum.expiresAtNanos ? reserved : maximum.expiresAtNanos,
      });
    }),
  );

function withLexicalEvidence(
  graph: ContextBriefGraphEvidenceV1,
  lexical: ContextBriefLexicalEvidenceV1,
): ContextBriefGraphEvidenceV1 {
  return {
    ...graph,
    gaps: [...new Set([...graph.gaps, ...lexical.gaps])],
    ...(lexical.hits.length === 0 ? {} : {lexicalHits: lexical.hits}),
  };
}

/** Budget expiry is missing proof, never a current/changed citation verdict. */
function budgetExpiredCitationValidations(
  candidates: ContextBriefMemoryRetrievalV1['candidates'],
  observedAt: string,
): NonNullable<ContextBriefMemoryRetrievalV1['citationValidations']> {
  return EffectArray.flatMap(candidates, candidate =>
    candidate.codeCitations.length === 0
      ? []
      : [
          {
            uri: candidate.uri,
            receipts: EffectArray.map(candidate.codeCitations, citation => ({
              candidateCount: 0,
              citationId: citation.id,
              coverage: 'incomplete' as const,
              kind: citation.target.kind,
              observedAt,
              reason: 'citation-limit' as const,
              repositoryId: citation.repositoryId,
              sourcePath: citation.path,
              status: 'unknown' as const,
              strategy: 'none' as const,
              validatorVersion: CONTEXT_BRIEF_CITATION_VALIDATOR_VERSION,
            })),
          },
        ],
  );
}

function withResumeMemoryGraphAnchors(
  graphPlan: ContextBriefPlanV1['graph'],
  memory: ContextBriefMemoryRetrievalV1,
  maximumRefs: number,
): ContextBriefPlanV1['graph'] {
  if (graphPlan.codeRefs.length > 0) return graphPlan;
  const handoff = EffectArray.filter(
    [...memory.candidates],
    candidate => candidate.kind === 'handoff' && candidate.continuationCard !== undefined,
  ).sort(
    (left, right) =>
      contextBriefResumeTaskAlignmentScore(graphPlan.query, right) -
        contextBriefResumeTaskAlignmentScore(graphPlan.query, left) ||
      left.rank - right.rank ||
      (left.uri === right.uri ? 0 : left.uri < right.uri ? -1 : 1),
  )[0];
  return withSelectedResumeGraphAnchors(graphPlan, handoff, maximumRefs);
}

function withSelectedResumeGraphAnchors(
  graphPlan: ContextBriefPlanV1['graph'],
  handoff: ContextBriefMemoryCandidateV1 | undefined,
  maximumRefs: number,
): ContextBriefPlanV1['graph'] {
  if (handoff === undefined || graphPlan.codeRefs.length > 0) return graphPlan;
  const codeRefs = [
    ...new Set(
      EffectArray.map(handoff.codeCitations, citation =>
        citation.target.kind === 'symbol' && /^cgs_[0-9a-f]{32}$/u.test(citation.target.nodeId)
          ? citation.target.nodeId
          : citation.path,
      ),
    ),
  ].slice(0, maximumRefs);
  return codeRefs.length === 0 ? graphPlan : {...graphPlan, codeRefs};
}

function sameCodeRefs(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && EffectArray.every(left, (ref, index) => ref === right[index]);
}

function sameGraphValidationFence(left: ContextBriefGraphEvidenceV1, right: ContextBriefGraphEvidenceV1): boolean {
  const a = left.citationValidationFence;
  const b = right.citationValidationFence;
  if (a?.kind !== b?.kind) return false;
  if (a?.kind === 'repository' && b?.kind === 'repository') {
    return a.repositoryId === b.repositoryId && a.snapshotId === b.snapshotId;
  }
  if (a?.kind === 'workset' && b?.kind === 'workset') {
    return (
      a.workset === b.workset && a.generation.id === b.generation.id && a.generation.digest === b.generation.digest
    );
  }
  return JSON.stringify(left.resolvedSnapshots) === JSON.stringify(right.resolvedSnapshots);
}
