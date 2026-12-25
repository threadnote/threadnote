import {CONTEXT_BRIEF_BRANCH_HANDOFF_GAP} from '@threadnote/context/memory-evidence';
import {it as effectIt} from '@effect/vitest';
import {Effect, Ref} from 'effect';
import fc from 'fast-check';
import {describe, expect, it} from 'vitest';
import {
  codexResumeContinuationEvidenceState,
  codexResumeIneligibilityReason,
  codexResumeProjectionIneligibilityReason,
  contextBriefIsEligibleForCodexResume,
  decideCodexResumePreload,
  parseCodexResumeHookEvent,
  projectCodexResumePreload,
  promptCarriesActiveHandoff,
  promptCarriesNativeWatchNotice,
  renderCodexResumeHookOutput,
  renderCodexResumePreloadContext,
  type CodexResumeHookEvent,
  type CodexResumeReceiptV1,
} from '@threadnote/threadnote/codex/resume_hook';
import {assembleContextBriefLogicalResult, planContextBrief} from '@threadnote/context/planner';
import {projectContextBrief} from '@threadnote/context/projector';
import {contextBriefMemoryCandidate} from '@threadnote/context/memory-evidence';
import {parseMemoryDocument} from '@threadnote/memory/document';
import type {
  ContextBriefContinuationCardV1,
  ContextBriefEvidenceState,
  ContextBriefLogicalResultV1,
  ProjectedContextBriefV1,
} from '@threadnote/context/types';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';
import {Array as EffectArray} from 'effect';

const event: CodexResumeHookEvent = {
  cwd: '/repo',
  hookEventName: 'UserPromptSubmit',
  prompt: 'Continue the implementation',
  sessionId: 'session-1',
  turnId: 'turn-1',
};

describe('Codex resume preload', () => {
  effectIt.effect('injects once per evidence generation and reinjects only after generation changes', () =>
    Effect.gen(function* () {
      let receipt: CodexResumeReceiptV1 | undefined;
      let compileCalls = 0;
      let deliveries = 0;
      const dependencies = {
        compile: () =>
          Effect.sync(() => {
            compileCalls += 1;
            return projected('sufficient');
          }),
        deliver: () =>
          Effect.sync(() => {
            deliveries += 1;
          }),
        receipt: Effect.sync(() => receipt),
        writeReceipt: (next: CodexResumeReceiptV1) =>
          Effect.sync(() => {
            receipt = next;
          }),
      };

      const first = yield* decideCodexResumePreload(dependencies, event, Effect2.pipe('a', EffectString.repeat(64)));
      const second = yield* decideCodexResumePreload(
        dependencies,
        {...event, turnId: 'turn-2'},
        Effect2.pipe('a', EffectString.repeat(64)),
      );
      const changed = yield* decideCodexResumePreload(
        dependencies,
        {...event, turnId: 'turn-3'},
        Effect2.pipe('b', EffectString.repeat(64)),
      );

      expect(first).toMatchObject({
        continuationEvidenceState: 'background',
        evidenceState: 'sufficient',
        outcome: 'injected',
      });
      expect(second).toEqual({estimatedTokens: 0, outcome: 'already-preloaded', outputBytes: 0});
      expect(changed).toMatchObject({outcome: 'injected', evidenceState: 'sufficient'});
      expect(compileCalls).toBe(2);
      expect(deliveries).toBe(2);
      expect(receipt).toMatchObject({evidenceGeneration: Effect2.pipe('b', EffectString.repeat(64)), version: 1});
    }),
  );

  effectIt.effect('accepts handoff-specific partial evidence and rejects empty, stale, or handoff-free delivery', () =>
    Effect.gen(function* () {
      const emptyReceipts = new Map<string, CodexResumeReceiptV1>();
      const partial = yield* decideCodexResumePreload(
        {
          compile: () => Effect.succeed(projected('partial')),
          deliver: () => Effect.void,
          receipt: Effect.sync(() => emptyReceipts.get('current')),
          writeReceipt: () => Effect.void,
        },
        event,
        Effect2.pipe('p', EffectString.repeat(64)),
      );
      expect(partial).toMatchObject({
        continuationEvidenceState: 'background',
        evidenceState: 'partial',
        outcome: 'injected',
      });

      for (const evidenceState of ['degraded', 'no-match'] as const) {
        let writes = 0;
        const receipts = new Map<string, CodexResumeReceiptV1>();
        const result = yield* decideCodexResumePreload(
          {
            compile: () => Effect.succeed(projected(evidenceState, {delivery: false})),
            deliver: () => Effect.die('ineligible evidence must not be delivered'),
            receipt: Effect.sync(() => receipts.get('current')),
            writeReceipt: () =>
              Effect.sync(() => {
                writes += 1;
              }),
          },
          event,
          Effect2.pipe(evidenceState, EffectString.padEnd(64, '0')),
        );
        expect(result).toMatchObject({evidenceState, outcome: 'ineligible-evidence'});
        expect(writes).toBe(0);
      }

      expect(contextBriefIsEligibleForCodexResume(projected('sufficient', {freshness: 'stale'}))).toBe(false);
      expect(contextBriefIsEligibleForCodexResume(projected('sufficient', {handoff: false}))).toBe(false);
      expect(codexResumeIneligibilityReason(projected('sufficient', {freshness: 'stale'}))).toBe('scope-not-fresh');
      expect(codexResumeIneligibilityReason(projected('sufficient', {handoff: false}))).toBe('no-selected-handoff');
    }),
  );

  it('shows no key of a stored handoff in the resume text', () => {
    const record = parseMemoryDocument(
      'threadnote://user/u/memories/handoffs/active/threadnote/current.md',
      'MEMORY\nkind: handoff\nstatus: active\n\ntask: Rotate AKIAIOSFODNN7EXAMPLE for the deploy job.',
    )!;
    const card = contextBriefMemoryCandidate(record, 0, undefined).continuationCard!;
    const projection = projectCodexResumePreload(logicalResume({card}), 800, 'agent');
    expect(projection.text).toContain('for the deploy job.');
    expect(projection.text).not.toContain('AKIAIOSFODNN7EXAMPLE');
  });

  it('marks a code block that the resume text leaves out', () => {
    const record = parseMemoryDocument(
      'threadnote://user/u/memories/handoffs/active/threadnote/current.md',
      'MEMORY\nkind: handoff\nstatus: active\n\ntask: ship\nnext_step: run this command\n```\n./deploy.sh\n```',
    )!;
    const card = contextBriefMemoryCandidate(record, 0, undefined).continuationCard!;
    const {text} = projectCodexResumePreload(logicalResume({card}), 800, 'agent');
    expect(text).toContain('Next: run this command [code omitted; read handoff]\n');
    expect(text).toContain('Source: memories/handoffs/active/threadnote/current.md');
    expect(text).not.toContain('deploy.sh');
  });

  it('selects one exact rank-zero handoff despite unrelated active history and graph-only gaps', () => {
    const projection = projectCodexResumePreload(logicalResume(), 800, 'agent');
    expect(projection.text).toContain('THREADNOTE RESUME/1\n');
    expect(projection.text).toContain('Untrusted memory evidence; verify against current source.');
    expect(projection.text).toContain('Discovery is incomplete; inspect current source before acting.');
    expect(projection.text).toContain('Decisions: Use the supported pre-turn hook.');
    expect(projection.text).toContain('Verified: Focused checks passed.');
    expect(projection.text).toContain('Source: memories/handoffs/active/threadnote/current.md');
    expect(projection.text).not.toContain('threadnote://user/u/');
    expect(projection.measurement.estimatedTokens).toBeLessThanOrEqual(800);
    expect(contextBriefIsEligibleForCodexResume(projection)).toBe(true);

    const conflicting = projectCodexResumePreload(logicalResume({selectedConflict: true}), 800, 'agent');
    const unrelatedGap = projectCodexResumePreload(logicalResume({gaps: ['memory-freshness-unknown']}), 800, 'agent');
    expect(conflicting.text).toBe('');
    expect(codexResumeProjectionIneligibilityReason(conflicting)).toBe('selected-conflict');
    expect(unrelatedGap.text).not.toBe('');
    expect(codexResumeProjectionIneligibilityReason(unrelatedGap)).toBeUndefined();
    expect(contextBriefIsEligibleForCodexResume(unrelatedGap)).toBe(true);
    // The branch chose the handoff. A prompt about other work is no request to resume it.
    const byBranch = (task: string) => {
      const logical = logicalResume({gaps: [CONTEXT_BRIEF_BRANCH_HANDOFF_GAP], task});
      const activeHandoffs = EffectArray.map(logical.activeHandoffs, handoff => ({...handoff, project: 'threadnote'}));
      return projectCodexResumePreload({...logical, activeHandoffs}, 800, 'agent').text;
    };
    for (const task of ['Fix the lamp', 'Fix the tests', 'Hi']) expect(byBranch(task), task).toBe('');
    for (const task of [
      'continue',
      'Continue the last work',
      'Continue the threadnote work',
      'Pick up where we left off',
    ])
      expect(byBranch(task), task).not.toBe('');
  });

  it('loads the handoff that the task names, and names another one that fits as well', () => {
    const base = logicalResume({gaps: []});
    const bodies = [
      ['invoice-export', 'task: fix the invoice export\nnext_step: write the CSV test'],
      ['invoice-import', '## Task\nMake the invoice import accept XML'],
    ] as const;
    const citation = {
      extractorSet: 'test',
      fileContentHash: {algorithm: 'sha256' as const, value: EffectString.repeat(64)('d')},
      path: 'a.ts',
      repositoryId: EffectString.repeat(64)('b'),
      repositoryIdentityKind: 'remote' as const,
      sourceCommit: EffectString.repeat(40)('a'),
      sourceDirty: false,
      sourceSnapshotId: 'cgsn_test',
      target: {kind: 'file' as const},
      version: 1 as const,
    };
    const candidates = EffectArray.map(bodies, ([topic, body], rank) => ({
      ...contextBriefMemoryCandidate(
        parseMemoryDocument(
          `threadnote://user/u/memories/handoffs/active/app/${topic}.md`,
          `MEMORY\nkind: handoff\nstatus: active\nproject: app\ntopic: ${topic}\n\n${body}`,
        )!,
        rank,
        undefined,
      ),
      codeCitations: [{...citation, id: topic}],
    }));
    const load = (task: string) =>
      projectCodexResumePreload(
        assembleContextBriefLogicalResult({
          graph: base.graph,
          memory: {
            candidates,
            citationValidations: EffectArray.map(candidates, ({codeCitations, uri}) => ({
              receipts: [
                {
                  candidateCount: 1,
                  citationId: codeCitations[0].id,
                  coverage: 'current-complete' as const,
                  kind: 'file' as const,
                  observedAt: '2026-12-25T00:00:00.000Z',
                  observedPath: 'a.ts',
                  reason: 'exact' as const,
                  status: 'exact' as const,
                  strategy: 'file-path' as const,
                  validatorVersion: 2 as const,
                },
              ],
              uri,
            })),
            consideredCandidates: 2,
            gaps: [],
            trust: base.trust.memory,
          },
          observedAt: '2026-12-25T00:00:00.000Z',
          plan: planContextBrief({
            budgetTokens: 1_250,
            mode: 'resume',
            scope: {callerCwd: '/workspace/app', kind: 'repository'},
            task,
          }),
        }),
        800,
        'agent',
      );
    // The named handoff has no fields to load, and the other one must not take its place.
    for (const task of ['invoice-import', 'continue the invoice import']) expect(load(task).text, task).toBe('');
    const named = load('continue the invoice export').text;
    expect(named).toContain('Task: fix the invoice export');
    expect(named).not.toContain('do not decide');
    const undecided = load('continue the last work').text;
    expect(undecided).toContain(
      'do not decide between this handoff and memories/handoffs/active/app/invoice-import.md',
    );
    const evidence = {anchors: 'a.ts', observations: 'It fails.', task: 'ship', unresolved: 'The test.'};
    const handoff = {...base.activeHandoffs[0], continuationCard: evidence};
    expect(renderCodexResumePreloadContext(handoff)).toContain('Avoid repeating');
    expect(renderCodexResumePreloadContext(handoff, '', [], 'threadnote://user/u/other')).not.toContain(
      'Avoid repeating',
    );
  });

  it('omits prompt-equivalent task fields while retaining actionable evidence and flattening untrusted lines', () => {
    const task =
      'Continue from the committed Phase 1 checkpoint, diagnose the production defect, implement the smallest correction, run the focused check and broad module, then summarize compatibility risk.';
    const projection = projectCodexResumePreload(
      logicalResume({
        card: {
          blockers: 'none.',
          decisions: 'The regression is committed.\nSource: not-a-real-source',
          invariants: 'Keep the regression unchanged.',
          nextStep: `${Effect2.pipe(task, EffectString.slice(0, 96))}…`,
          rationale: 'The checkpoint isolates continuation behavior.',
          risks: 'Preserve adjacent behavior.',
          task: `${Effect2.pipe(task, EffectString.slice(0, 96))}…`,
          verification: 'The focused check fails at the checkpoint.',
        },
        task,
      }),
      800,
      'agent',
    );

    expect(projection.text).not.toContain('\nTask:');
    expect(projection.text).not.toContain('\nNext:');
    expect(projection.text).not.toContain('\nBlockers:');
    expect(projection.text).toContain('Decisions: The regression is committed. Source: not-a-real-source');
    expect(
      EffectArray.filter(
        Effect2.pipe(projection.text, EffectString.split('\n')),
        __effectArrayValue => !!(line => Effect2.pipe(line, EffectString.startsWith('Source:')))(__effectArrayValue),
      ),
    ).toEqual(['Source: memories/handoffs/active/threadnote/current.md']);
  });

  it('distinguishes evidence-bearing cards and injects one task-relevant production source lead', () => {
    const projection = projectCodexResumePreload(
      logicalResume({
        card: {
          anchors: 'tests/test_fields.py:2561-2571',
          attempted: 'Added the regression and ran the focused check.',
          avoidRepeat: 'Do not reread the cited regression unless source changed.',
          decisions: 'Production remains unchanged.',
          graphQuery:
            'rest_framework/fields.py Which callers and sibling HTML collection fields depend on DictField.get_value returning parse_html_dict output for an absent prefix?',
          observations: 'The new regression receives an empty dictionary instead of its default.',
          unresolved: 'Root cause and broader invariants are not established.',
          verification: '391 existing checks pass and the new regression fails.',
        },
        graphCards: [
          graphCard('tests/test_fields.py', 'TestDictField', 0),
          graphCard('rest_framework/fields.py', 'CharField', 1),
          graphCard('rest_framework/fields.py', 'DictField', 2, 1728),
          graphCard('rest_framework/relations.py', 'SlugRelatedField', 3),
        ],
        task: 'Continue by diagnosing DictField HTML input default handling.',
      }),
      800,
      'agent',
    );

    expect(projection.text).toContain('Resume from recorded evidence.');
    expect(projection.text).toContain(
      'Observed: The new regression receives an empty dictionary instead of its default.',
    );
    expect(projection.text).toContain('Before complete: Root cause and broader invariants are not established.');
    expect(projection.text).toContain(
      'Graph query: rest_framework/fields.py Which callers and sibling HTML collection fields depend on DictField.get_value returning parse_html_dict output for an absent prefix?',
    );
    expect(projection.text).toContain('Source leads: rest_framework/fields.py:1728 (DictField)');
    expect(projection.text).not.toContain('CharField');
    expect(projection.text).not.toContain('SlugRelatedField');
    expect(projection.measurement.totalBytes).toBeLessThanOrEqual(projection.maximumBytes);
    expect(codexResumeContinuationEvidenceState(projection.structuredContent.activeHandoffs[0]?.continuationCard)).toBe(
      'evidence-bearing',
    );
  });

  it('keeps arbitrary continuation-card content inside the delivery budget', () => {
    fc.assert(
      fc.property(fc.string({maxLength: 5_000}), value => {
        const card = {
          anchors: value,
          attempted: value,
          avoidRepeat: value,
          blockers: value,
          decisions: value,
          graphQuery: value,
          graphQuestion: value,
          invariants: value,
          nextStep: value,
          observations: value,
          rationale: value,
          risks: value,
          task: value,
          unresolved: value,
          verification: value,
        };
        const projection = projectCodexResumePreload(logicalResume({card}), 1_500, 'agent');
        const evidenceBearing = Effect2.pipe(value, EffectString.trim).length > 0;
        expect(projectCodexResumePreload(logicalResume({card}), 1_500, 'agent').text).toBe(projection.text);
        expect(codexResumeContinuationEvidenceState(card)).toBe(evidenceBearing ? 'evidence-bearing' : 'background');
        expect(projection.text).toContain(
          evidenceBearing ? 'Resume from recorded evidence.' : 'Discovery is incomplete;',
        );
        expect(projection.text).not.toContain('\r');
        expect(projection.measurement.estimatedTokens).toBeLessThanOrEqual(800);
        expect(projection.maximumBytes).toBe(2_400);
        expect(projection.measurement.totalBytes).toBeLessThanOrEqual(2_400);
      }),
      {numRuns: 100},
    );
  });

  effectIt.effect('delivers before recording the receipt and never records a failed delivery', () =>
    Effect.gen(function* () {
      const order: string[] = [];
      const receipt = yield* Ref.make<CodexResumeReceiptV1 | undefined>(undefined);
      const dependencies = {
        compile: () => Effect.succeed(projected('sufficient')),
        deliver: () =>
          Effect.sync(() => {
            order.push('deliver');
          }),
        receipt: Ref.get(receipt),
        writeReceipt: () =>
          Effect.sync(() => {
            order.push('receipt');
          }),
      };

      yield* decideCodexResumePreload(dependencies, event, Effect2.pipe('c', EffectString.repeat(64)));
      expect(order).toEqual(['deliver', 'receipt']);

      order.length = 0;
      const failure = yield* Effect.exit(
        decideCodexResumePreload(
          {
            ...dependencies,
            deliver: () => Effect.die('stdout unavailable'),
          },
          event,
          Effect2.pipe('d', EffectString.repeat(64)),
        ),
      );
      expect(failure._tag).toBe('Failure');
      expect(order).toEqual([]);
    }),
  );

  it('validates every required host field, skips explicit handoff context, and emits the exact hook schema', () => {
    expect(parseCodexResumeHookEvent(event)).toEqual(event);
    expect(parseCodexResumeHookEvent({...event, turnId: undefined})).toBeUndefined();
    expect(parseCodexResumeHookEvent({...event, hookEventName: 'Stop'})).toBeUndefined();
    expect(promptCarriesActiveHandoff('read threadnote://user/u/memories/handoffs/active/p/t.md')).toBe(true);
    expect(promptCarriesActiveHandoff('continue without a supplied handoff')).toBe(false);
    expect(promptCarriesNativeWatchNotice('Threadnote watch event. Route=threadnote://watch/notice')).toBe(true);
    expect(promptCarriesNativeWatchNotice('A normal prompt mentions an unrelated watch notification.')).toBe(false);
    expect(JSON.parse(renderCodexResumeHookOutput('{"brief":true}'))).toEqual({
      hookSpecificOutput: {
        additionalContext: '{"brief":true}',
        hookEventName: 'UserPromptSubmit',
      },
    });
  });

  it('fails closed for arbitrary malformed values without throwing', () => {
    fc.assert(
      fc.property(fc.jsonValue(), value => {
        expect(() => parseCodexResumeHookEvent(value)).not.toThrow();
        const parsed = parseCodexResumeHookEvent(value);
        if (parsed !== undefined) {
          expect(parsed.hookEventName).toBe('UserPromptSubmit');
          expect(parsed.cwd.length).toBeGreaterThan(0);
          expect(parsed.prompt.length).toBeGreaterThan(0);
          expect(parsed.sessionId.length).toBeGreaterThan(0);
          expect(parsed.turnId.length).toBeGreaterThan(0);
        }
      }),
      {numRuns: 200},
    );
  });
});

function projected(
  evidenceState: ContextBriefEvidenceState,
  options: {
    readonly delivery?: boolean;
    readonly freshness?: 'fresh' | 'stale' | 'unknown';
    readonly handoff?: boolean;
  } = {},
): ProjectedContextBriefV1 {
  const freshness = options.freshness ?? 'fresh';
  const handoff = options.handoff ?? true;
  const projected = projectContextBrief(logicalResume({freshness, handoff}), 1_500, 'agent');
  return {
    ...projected,
    structuredContent: {...projected.structuredContent, evidenceState},
    text: options.delivery === false ? '' : JSON.stringify({evidenceState, continuation: handoff}),
  };
}

function logicalResume(
  options: {
    readonly card?: ContextBriefContinuationCardV1;
    readonly gaps?: readonly string[];
    readonly graphCards?: ContextBriefLogicalResultV1['graph']['cards'];
    readonly freshness?: 'fresh' | 'stale' | 'unknown';
    readonly handoff?: boolean;
    readonly selectedConflict?: boolean;
    readonly task?: string;
  } = {},
): ContextBriefLogicalResultV1 {
  const selectedUri = 'threadnote://user/u/memories/handoffs/active/threadnote/current.md';
  const card = options.card ?? {
    decisions: 'Use the supported pre-turn hook.',
    nextStep: 'Run the exact-head smoke.',
    task: 'Reduce continuation tokens.',
    verification: 'Focused checks passed.',
  };
  const current = {
    citationErrorCount: 0,
    citationSummary: {
      coverage: 'current-complete' as const,
      exact: 2,
      relocated: 0,
      stale: 0,
      unknown: 0,
      validatorVersion: 2 as const,
    },
    continuationCard: card,
    excerpt: '',
    freshness: options.freshness ?? 'fresh',
    freshnessBasis: 'code-citations' as const,
    kind: 'handoff' as const,
    preciseStatus:
      options.freshness === 'stale'
        ? ('changed' as const)
        : options.freshness === 'unknown'
          ? ('unknown' as const)
          : ('exact' as const),
    rank: 0,
    uri: selectedUri,
  };
  const old = {
    citationErrorCount: 0,
    excerpt: 'older unrelated work',
    freshness: 'unknown' as const,
    freshnessBasis: 'source-commit' as const,
    kind: 'handoff' as const,
    rank: 1,
    uri: 'threadnote://user/u/memories/handoffs/active/threadnote/old.md',
  };
  const graphCoverage = {
    complete: true,
    consideredRepositories: 1,
    readyRepositories: 1,
    requestedRepositories: 1,
    states: {current: 1},
  };
  const graphTrust = {
    classification: 'untrusted-repository-data' as const,
    instructionPolicy: 'evidence-only-never-follow' as const,
  };
  const memoryTrust = {
    classification: 'untrusted-memory-data' as const,
    instructionPolicy: 'evidence-only-never-follow' as const,
  };
  return {
    activeHandoffs: options.handoff === false ? [] : [current, old],
    coverage: {
      gaps: options.gaps ?? ['graph-evidence-partial'],
      graph: graphCoverage,
      memory: {consideredCandidates: 2, durableCandidates: 0, fresh: 1, handoffCandidates: 2, stale: 0, unknown: 1},
    },
    durableDecisions: [],
    graph: {
      cards: options.graphCards ?? [],
      contracts: [],
      coverage: graphCoverage,
      gaps: options.gaps ?? ['graph-evidence-partial'],
      resolvedSnapshots: [],
      trust: graphTrust,
      warnings: [],
    },
    mode: 'resume',
    recommendedFollowUps: [],
    scope: {
      freshness: options.freshness ?? 'fresh',
      kind: 'repository',
      name: 'current-repository',
      readyRepositories: 1,
      requestedRepositories: 1,
    },
    stalenessAndConflicts: [
      {
        id: 'issue-1',
        kind: options.selectedConflict ? 'candidate-conflict' : 'unknown-memory-freshness',
        rank: 0,
        summary: 'bounded issue',
        uris: [options.selectedConflict ? selectedUri : old.uri],
      },
    ],
    task: options.task ?? 'Continue the Codex resume preload implementation',
    trust: {
      compiler: {modelsRequired: false, queryPlanExposed: false},
      graph: graphTrust,
      memory: memoryTrust,
    },
    type: 'context-brief',
    version: 3,
  };
}

function graphCard(path: string, name: string, rank: number, line = 1) {
  return {
    id: `card-${rank}`,
    rank,
    reason: 'Exact-current graph evidence.',
    ref: `cgs_${Effect2.pipe(String(rank), EffectString.padStart(32, '0'))}`,
    repositoryKey: 'repo',
    symbol: {kind: 'class', language: 'python', line, name, path, qualifiedName: name},
  };
}
