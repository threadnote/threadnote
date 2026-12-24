import {it} from '@effect/vitest';
import {Array as EffectArray, Effect} from 'effect';
import {describe, expect} from 'vitest';
import {compileContextBriefWith} from '@threadnote/context/compiler';
import {unavailableContextBriefGraphEvidence} from '@threadnote/context/graph/evidence';
import type {
  ContextBriefLogicalResultV1,
  ContextBriefMemoryCandidateV1,
  ContextBriefV1,
} from '@threadnote/context/types';
import {memoryIdentityAlias} from '@threadnote/memory/identity-alias';
import {withContextBriefMemoryTitles} from '../../src/more_memories.js';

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

  it('does not name a decision again that the brief shows by its memory id', () => {
    const linked = {...decision(1), memoryId: 'tn_decision_1'};
    const logical = {durableDecisions: [linked, decision(2)]} as unknown as ContextBriefLogicalResultV1;
    const shown = {
      durableDecisions: [{uri: memoryIdentityAlias(linked.memoryId)}],
      mode: 'brief',
    } as unknown as ContextBriefV1;
    expect(withContextBriefMemoryTitles(shown, logical, () => true).moreDecisions).toEqual([
      {title: 'Decision 2', uri: decision(2).uri},
    ]);
  });
});
