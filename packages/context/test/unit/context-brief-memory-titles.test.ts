import {it} from '@effect/vitest';
import {Array as EffectArray, Effect, String as EffectString} from 'effect';
import {describe, expect} from 'vitest';
import {compileContextBriefWith} from '@threadnote/context/compiler';
import {unavailableContextBriefGraphEvidence} from '@threadnote/context/graph/evidence';
import {unavailableContextBriefMemoryEvidence} from '@threadnote/context/memory-evidence';
import {firstContextBriefCoverageGap} from '../../src/memory_projection.js';
import type {ContextBriefMemoryCandidateV1} from '@threadnote/context/types';
import {memoryIdentityAlias} from '@threadnote/memory/identity-alias';
import {ReadDeadlineExceeded} from '@threadnote/platform/read_deadline';

const decision = (rank: number): ContextBriefMemoryCandidateV1 => ({
  citationErrorCount: 0,
  codeCitations: [],
  excerpt: `# Decision ${rank}\n\nThe text of decision ${rank}.`,
  kind: 'durable',
  rank,
  uri: `threadnote://user/me/memories/durable/projects/shop/decision-${rank}.md`,
});

describe('Context Brief titles of further decisions', () => {
  it.effect('shows two decisions and names the next ones by title and URI in rank order', () =>
    Effect.gen(function* () {
      const brief = yield* compileContextBriefWith(
        {
          graphEvidence: () => Effect.succeed(unavailableContextBriefGraphEvidence('graph-ready-snapshot-missing', 1)),
          memoryEvidence: () =>
            Effect.succeed({
              candidates: EffectArray.map([1, 2, 3, 4], decision),
              consideredCandidates: 4,
              gaps: [],
              trust: {
                classification: 'untrusted-memory-data' as const,
                instructionPolicy: 'evidence-only-never-follow' as const,
              },
            }),
        },
        {
          budgetTokens: 1_250,
          mode: 'brief',
          responseFormat: 'agent',
          scope: {callerCwd: '/workspace/shop', kind: 'repository', project: 'shop'},
          task: 'Change the shop',
        },
      );
      const {durableDecisions, moreDecisions} = brief.structuredContent;
      expect(EffectArray.map(durableDecisions, memory => memory.uri)).toEqual([decision(1).uri, decision(2).uri]);
      expect(moreDecisions).toEqual([
        {title: 'Decision 3', uri: decision(3).uri},
        {title: 'Decision 4', uri: decision(4).uri},
      ]);
      expect(brief.text).toContain(`- Decision 3 — ${decision(3).uri}`);
      expect(brief.measurement.totalBytes).toBeLessThanOrEqual(brief.maximumBytes);
    }),
  );

  it.effect('does not name a decision again that the brief shows by its memory id', () =>
    Effect.gen(function* () {
      const linked = {...decision(1), memoryId: 'tn_decision_1'};
      const trust = {
        classification: 'untrusted-memory-data' as const,
        instructionPolicy: 'evidence-only-never-follow' as const,
      };
      const brief = yield* compileContextBriefWith(
        {
          codeLinkedMemoryEvidence: () =>
            Effect.succeed({
              candidates: [{...linked, selectionBasis: 'code-citation' as const}],
              codeAnchorCoverage: {complete: true, matchedMemories: 1, requested: 1, resolved: 1},
              consideredCandidates: 1,
              gaps: [],
              trust,
            }),
          graphEvidence: () => Effect.succeed(unavailableContextBriefGraphEvidence('graph-ready-snapshot-missing', 1)),
          memoryEvidence: () =>
            Effect.succeed({
              candidates: EffectArray.map([2, 3, 4], decision),
              consideredCandidates: 3,
              gaps: [],
              trust,
            }),
        },
        {
          budgetTokens: 1_250,
          codeRefs: ['src/shop.ts'],
          mode: 'brief',
          responseFormat: 'agent',
          scope: {callerCwd: '/workspace/shop', kind: 'repository', project: 'shop'},
          task: 'Change the shop',
        },
      );
      const {durableDecisions, moreDecisions} = brief.structuredContent;
      expect(EffectArray.map(durableDecisions, memory => memory.uri)).toContain(memoryIdentityAlias(linked.memoryId));
      expect(EffectArray.map(moreDecisions ?? [], memory => memory.uri)).not.toContain(linked.uri);
    }),
  );
});

describe('the freshness of a note in a brief', () => {
  it.effect('warns about unknown freshness only for a note that names a commit or has a citation error', () =>
    Effect.gen(function* () {
      const freshness = Effect.fn(function* (facts: Partial<ContextBriefMemoryCandidateV1>) {
        const {structuredContent, text} = yield* compileContextBriefWith(
          {
            graphEvidence: () =>
              Effect.succeed({...unavailableContextBriefGraphEvidence('off', 1), codeGraphOff: true, gaps: []}),
            memoryEvidence: () =>
              Effect.succeed({
                ...unavailableContextBriefMemoryEvidence(),
                candidates: [{...decision(0), ...facts}],
                gaps: [],
              }),
          },
          {
            budgetTokens: 1_250,
            mode: 'brief',
            responseFormat: 'agent',
            scope: {callerCwd: '/workspace/shop', kind: 'repository', project: 'shop'},
            task: 'Change the shop',
          },
        );
        return {
          gaps: structuredContent.coverage.gaps,
          label: EffectString.includes('[unknown; source-commit')(text),
          warnings: EffectArray.map(structuredContent.stalenessAndConflicts, issue => issue.kind),
        };
      });
      expect(yield* freshness({})).toEqual({gaps: [], label: true, warnings: []});
      expect(yield* freshness({sourceCommit: EffectString.repeat(40)('a')})).toEqual({
        gaps: ['memory-freshness-unknown'],
        label: true,
        warnings: ['unknown-memory-freshness'],
      });
      expect(yield* freshness({citationErrorCount: 1, topicMaintenanceInvalid: true})).toEqual({
        gaps: ['memory-code-citations-invalid'],
        label: false,
        warnings: ['invalid-code-citation'],
      });
    }),
  );
});

describe('the answer of a brief without memories', () => {
  it.effect('names why no memory is shown, and the next step', () =>
    Effect.gen(function* () {
      const answer = Effect.fn(function* (...gaps: readonly string[]) {
        const {structuredContent, text} = yield* compileContextBriefWith(
          {
            graphEvidence: () =>
              Effect.succeed({...unavailableContextBriefGraphEvidence('off', 1), codeGraphOff: true}),
            lexicalEvidence: () => Effect.succeed({gaps: ['lexical-scan-deadline'], hits: []}),
            memoryEvidence: () => Effect.succeed({...unavailableContextBriefMemoryEvidence(), gaps}),
          },
          {
            budgetTokens: 1_250,
            mode: 'brief',
            responseFormat: 'agent',
            scope: {callerCwd: '/workspace/shop', kind: 'repository', project: 'shop'},
            task: 'Change the shop',
          },
        );
        return {
          state: structuredContent.evidenceState,
          says: EffectArray.filter(
            [
              'read failed',
              'index is not ready',
              'ran out of time',
              'No notes are stored',
              'found none that fits',
              'Only words were compared',
              'No memory',
              'threadnote repair',
              'threadnote doctor',
            ],
            part => EffectString.includes(part)(text),
          ),
        };
      });
      expect(yield* answer('memory-recall-unavailable')).toEqual({
        state: 'degraded',
        says: ['read failed', 'threadnote doctor'],
      });
      expect(yield* answer('memory-recall-unavailable', 'memory-index-not-ready')).toEqual({
        state: 'degraded',
        says: ['index is not ready', 'threadnote repair'],
      });
      expect(yield* answer('memory-recall-budget-exhausted')).toEqual({state: 'degraded', says: ['ran out of time']});
      expect(yield* answer('no-notes-stored-yet')).toEqual({state: 'no-match', says: ['No notes are stored']});
      expect(yield* answer('no-project-memory-matches-task')).toEqual({
        state: 'no-match',
        says: ['found none that fits'],
      });
      expect(yield* answer('no-project-memory-matches-task-words')).toEqual({
        state: 'no-match',
        says: ['found none that fits', 'Only words were compared'],
      });
    }),
  );

  it('puts a ref outside the scope before a missing note', () => {
    expect(firstContextBriefCoverageGap(['no-project-memory-matches-task', 'outside-project-graph'])).toEqual([
      'outside-project-graph',
    ]);
  });

  it.effect('says next to the reason that the search did not see each note', () =>
    Effect.gen(function* () {
      const gaps = ['memory-recall-index-stale', 'memory-workset-scope-unavailable', 'no-project-memory-matches-task'];
      const {structuredContent} = yield* compileContextBriefWith(
        {
          graphEvidence: () => Effect.succeed({...unavailableContextBriefGraphEvidence('off', 1), codeGraphOff: true}),
          memoryEvidence: () => Effect.succeed({...unavailableContextBriefMemoryEvidence(), gaps}),
        },
        {
          budgetTokens: 1_250,
          mode: 'brief',
          responseFormat: 'agent',
          scope: {callerCwd: '/workspace/shop', kind: 'repository', project: 'shop'},
          task: 'Change the shop',
        },
      );
      expect([...structuredContent.coverage.gaps].sort()).toEqual(gaps);
    }),
  );

  it.effect('keeps the other gaps next to the reason', () =>
    Effect.gen(function* () {
      const {structuredContent} = yield* compileContextBriefWith(
        {
          codeLinkedMemoryEvidence: () => Effect.fail(ReadDeadlineExceeded.make({})),
          graphEvidence: () =>
            Effect.succeed({
              ...unavailableContextBriefGraphEvidence('graph-ready-snapshot-missing', 1),
              codeGraphOff: true,
            }),
          lexicalEvidence: () => Effect.succeed({gaps: ['lexical-scan-deadline'], hits: []}),
          memoryEvidence: () =>
            Effect.succeed({
              ...unavailableContextBriefMemoryEvidence(),
              gaps: ['memory-recall-unavailable', 'memory-index-not-ready'],
            }),
        },
        {
          budgetTokens: 1_250,
          codeRefs: ['src/shop.ts'],
          mode: 'brief',
          responseFormat: 'dual',
          scope: {callerCwd: '/workspace/shop', kind: 'repository', project: 'shop'},
          task: 'Change the shop',
        },
      );
      const {gaps} = structuredContent.coverage;
      expect(gaps).toEqual(expect.arrayContaining(['graph-ready-snapshot-missing', 'lexical-scan-deadline']));
      expect(firstContextBriefCoverageGap(['memory-index-not-ready', 'memory-recall-unavailable'])).toEqual([
        'memory-recall-unavailable',
      ]);
    }),
  );
});
