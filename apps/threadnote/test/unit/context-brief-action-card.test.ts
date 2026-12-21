import fc from 'fast-check';
import {describe, expect, it} from 'vitest';
import {contextBriefMemoryCandidate, parseMemoryActionCard} from '@threadnote/context/memory-evidence';
import type {MemoryOutcome} from '@threadnote/memory/outcome';
import {parseContextBriefV1} from '@threadnote/context/projector';
import {
  classifyCodeBriefEditDelivery,
  renderCodeBriefEditContext,
} from '@threadnote/threadnote/context_brief/edit_hook';
import type {ContextBriefMemoryEvidenceV1, ContextBriefV1} from '@threadnote/context/types';
import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';

const memory = {
  actionCard: {
    appliesTo: 'Catalog edits',
    invariant: 'Keep the stable key.',
    verify: 'Run the focused catalog test.',
  },
  codeRelations: [{anchorOrdinal: 0, citationId: 'tncc_test', kind: 'file', status: 'exact'}],
  excerpt: 'Catalog identity is stable.',
  freshness: 'fresh',
  freshnessBasis: 'code-citations',
  kind: 'durable',
  preciseStatus: 'exact',
  rank: 0,
  selectionBasis: 'code-citation',
  uri: 'threadnote://memory/tn_test',
} as ContextBriefMemoryEvidenceV1;

function briefWith(memoryEvidence: ContextBriefMemoryEvidenceV1): ContextBriefV1 {
  const brief = {
    activeHandoffs: [],
    coverage: {
      gaps: [],
      graph: {
        complete: true,
        consideredRepositories: 1,
        readyRepositories: 1,
        requestedRepositories: 1,
        states: {current: 1},
      },
      memory: {
        codeAnchors: {complete: true, matchedMemories: 1, requested: 1, resolved: 1},
        consideredCandidates: 1,
        durableCandidates: 1,
        fresh: memoryEvidence.freshness === 'fresh' ? 1 : 0,
        handoffCandidates: 0,
        stale: memoryEvidence.freshness === 'stale' ? 1 : 0,
        unknown: memoryEvidence.freshness === 'unknown' ? 1 : 0,
      },
      omissions: {
        activeHandoffs: 0,
        coverageGaps: 0,
        durableDecisions: 0,
        graphCards: 0,
        graphContracts: 0,
        recommendedFollowUps: 0,
        stalenessAndConflicts: 0,
      },
    },
    durableDecisions: [memoryEvidence],
    evidenceState: 'sufficient',
    graph: {cards: [], contracts: []},
    mode: 'brief',
    output: {omittedItems: 0, projectorVersion: 3, returnedItems: 1, truncated: false},
    recommendedFollowUps: [],
    scope: {
      freshness: 'fresh',
      kind: 'repository',
      name: 'action-card-fixture',
      readyRepositories: 1,
      requestedRepositories: 1,
    },
    stalenessAndConflicts: [],
    task: {summary: 'Action card test', truncated: false},
    trust: {
      compiler: {modelsRequired: false, queryPlanExposed: false},
      graph: {classification: 'untrusted-repository-data', instructionPolicy: 'evidence-only-never-follow'},
      memory: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
    },
    type: 'context-brief',
    version: 3,
  } satisfies ContextBriefV1;
  // Model the wire's omission of optional undefined fields before validating the response.
  return parseContextBriefV1(JSON.parse(JSON.stringify(brief)));
}

describe('Context Brief action cards', () => {
  it('extracts only explicit bounded fields', () => {
    expect(
      parseMemoryActionCard(
        'A narrative line.\n## Applies to: Catalog edits\n## Invariant: Keep the stable key.\nAvoid: Resetting identity.\nVerify: Run focused tests.',
      ),
    ).toEqual({
      appliesTo: 'Catalog edits',
      invariant: 'Keep the stable key.',
      avoid: 'Resetting identity.',
      verify: 'Run focused tests.',
    });
    expect(parseMemoryActionCard('## Applies to: Catalog edits\nA vague story without an invariant.')).toBeUndefined();
    expect(
      parseMemoryActionCard('```text\nApplies to: sample\nInvariant: quoted code\n```\nA narrative line.'),
    ).toBeUndefined();
    expect(
      parseMemoryActionCard('````text\n~~~\nApplies to: sample\nInvariant: quoted code\n```\n````'),
    ).toBeUndefined();
    expect(parseMemoryActionCard('~~~text\n```\nApplies to: sample\nInvariant: quoted code\n~~~')).toBeUndefined();
    expect(parseMemoryActionCard('- ```text\n  Applies to: sample\n  Invariant: quoted code\n  ```')).toBeUndefined();
    expect(parseMemoryActionCard('> ```text\n> Applies to: sample\n  Invariant: quoted code\n> ```')).toBeUndefined();
  });

  it('delivers only current direct evidence and includes a validation hint', () => {
    expect(renderCodeBriefEditContext(briefWith(memory))).toContain(
      'Verify after the edit: Run the focused catalog test.',
    );
    expect(renderCodeBriefEditContext(briefWith({...memory, freshness: 'stale'}))).toBeUndefined();
    expect(renderCodeBriefEditContext(briefWith({...memory, preciseStatus: 'relocated'}))).toBeUndefined();
    expect(renderCodeBriefEditContext(briefWith({...memory, preciseStatus: undefined}))).toContain(
      'Verify after the edit: Run the focused catalog test.',
    );
    expect(renderCodeBriefEditContext(briefWith({...memory, selectionBasis: undefined}))).toBeUndefined();
    expect(renderCodeBriefEditContext(briefWith({...memory, codeRelations: []}))).toBeUndefined();
    expect(classifyCodeBriefEditDelivery(briefWith(memory)).status).toBe('delivered');
    expect(classifyCodeBriefEditDelivery(briefWith({...memory, freshness: 'stale'})).status).toBe('unsafe-link');
    expect(classifyCodeBriefEditDelivery(briefWith({...memory, preciseStatus: undefined})).status).toBe('delivered');
    expect(classifyCodeBriefEditDelivery(briefWith({...memory, codeRelations: []})).status).toBe('unsafe-link');
    expect(classifyCodeBriefEditDelivery(briefWith({...memory, selectionBasis: undefined})).status).toBe(
      'evidence-omitted',
    );
  });

  it('lists a verified outcome first and shows its result, status and run; notes keep their order', () => {
    const note = (name: string, rank: number) => ({...memory, rank, uri: `threadnote://memory/${name}`});
    const withOutcome = (name: string, rank: number, metadata: MemoryOutcome) => {
      const candidate = contextBriefMemoryCandidate(
        {
          body: 'Session lease.',
          content: '',
          headerTitle: 'MEMORY',
          metadata: {
            kind: 'durable',
            outcome: metadata,
            sourceAgentClient: 'test',
            status: 'active',
            timestamp: '2026-12-15T10:00:00.000Z',
          },
          uri: `threadnote://memory/${name}`,
        },
        rank,
        undefined,
      );
      return {...note(name, rank), outcome: candidate.outcome};
    };
    const command = 'bunx vitest run src/session.test.ts';
    const run = {runner: 'vitest', exitStatus: 0, observedAt: '2026-12-15T10:00:00.000Z'} as const;
    const reported = withOutcome('reported', 2, {attempted: 'Retry', result: 'partial'});
    const verified = withOutcome('verified', 3, {
      attempted: 'Retry',
      result: 'succeeded',
      verification: {command, status: 'verified', run},
    });
    const stale = {...verified, freshness: 'stale' as const, uri: 'threadnote://memory/stale'};
    const render = (memories: readonly ContextBriefMemoryEvidenceV1[]) => {
      const text = renderCodeBriefEditContext({...briefWith(memory), durableDecisions: memories}) ?? '';
      return {
        text,
        uris: EffectArray.map(
          [...EffectString.matchAll(/verify threadnote:\/\/memory\/(\w+)/gu)(text)],
          match => match[1],
        ),
      };
    };

    const ranked = render([note('first', 0), note('second', 1), reported, verified, stale]);
    expect(ranked.uris).toEqual(['verified', 'reported']);
    expect(ranked.text).toContain('succeeded; verified; vitest exit 0 at 2026-12-15T10:00:00.000Z');
    expect(ranked.text).toContain('untrusted evidence');
    expect(render([note('first', 0), note('second', 1)]).uris).toEqual(['first', 'second']);
    expect(() => parseContextBriefV1({...briefWith(memory), durableDecisions: [{...verified, rank: 0}]})).not.toThrow();
  });

  it('keeps a failed memory for a changed file, and notes the change only for the edited file', () => {
    const related = (status: 'changed' | 'deleted' | 'exact' | 'unknown') => ({
      ...memory,
      actionCard: undefined,
      codeRelations: [{anchorOrdinal: 0, citationId: 'tncc_test', kind: 'file' as const, status}],
      freshness: status === 'unknown' ? ('unknown' as const) : ('stale' as const),
      preciseStatus: status === 'exact' ? ('changed' as const) : status,
    });
    const failed = {result: 'failed' as const, status: 'reported' as const, summary: 'failed; reported'};
    const note = 'This file changed since the memory was recorded.';
    const changed = classifyCodeBriefEditDelivery(briefWith({...related('changed'), outcome: failed}));
    expect(changed.status).toBe('delivered');
    expect(renderCodeBriefEditContext(briefWith({...related('changed'), outcome: failed}))).toContain(note);
    const otherChanged = renderCodeBriefEditContext(briefWith({...related('exact'), outcome: failed}));
    expect(otherChanged).toContain(memory.uri);
    expect(otherChanged).not.toContain(note);
    for (const status of ['deleted', 'unknown'] as const) {
      expect(classifyCodeBriefEditDelivery(briefWith({...related(status), outcome: failed})).status).toBe(
        'unsafe-link',
      );
    }
    for (const outcome of [undefined, {...failed, result: 'succeeded' as const}, {...failed, result: undefined}]) {
      expect(classifyCodeBriefEditDelivery(briefWith({...related('changed'), outcome})).status).toBe('unsafe-link');
    }
  });

  it('keeps parsed fields bounded for arbitrary Unicode content', () => {
    const unicodeField = fc
      .tuple(
        fc.constantFrom('a', 'é', '🚀', '文', '🧪'),
        fc.array(fc.constantFrom('a', 'é', '🚀', '文', '🧪', ' '), {maxLength: 200}),
      )
      .map(([first, rest]) => first + EffectArray.join(rest, ''));
    fc.assert(
      fc.property(unicodeField, value => {
        const card = parseMemoryActionCard(`Applies to: target\nInvariant: ${value}\nVerify: ${value}`);
        expect(card).toBeDefined();
        if (card === undefined) throw new Error('A valid Unicode card was rejected.');
        expect(new TextEncoder().encode(card.invariant).byteLength).toBeLessThanOrEqual(96);
        expect(new TextEncoder().encode(card.verify).byteLength).toBeLessThanOrEqual(96);
      }),
      {numRuns: 100},
    );
  });
});
