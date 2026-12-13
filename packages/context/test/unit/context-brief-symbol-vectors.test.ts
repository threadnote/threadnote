import {describe, expect, it} from '@effect/vitest';
import {Effect} from 'effect';
import * as EffectString from 'effect/String';
import {compileContextBriefWith} from '../../src/compiler.js';
import {
  CONTEXT_BRIEF_ENABLE_SYMBOL_VECTORS_COMMAND,
  CONTEXT_BRIEF_SYMBOL_VECTORS_ABSENT_GAP,
  withSymbolVectorsAbsentGap,
} from '../../src/graph/evidence.js';
import type {ContextBriefGraphEvidenceV1} from '../../src/types.js';
import type {CodeGraphSnapshot} from '@threadnote/graph/types';

const snapshotId = `cgsn_${EffectString.repeat(40)('d')}`;
const readySnapshot: CodeGraphSnapshot = {
  id: snapshotId,
  repositoryId: EffectString.repeat(64)('c'),
  worktreeId: EffectString.repeat(64)('e'),
  commit: EffectString.repeat(40)('b'),
  extractorSet: 'fixture',
  dirty: false,
  fileCount: 1,
  symbolCount: 1,
  edgeCount: 0,
  state: 'ready',
  completedAt: '2026-11-01T00:00:00.000Z',
};

describe('context brief without symbol vectors', () => {
  it('adds the gap only for a ready graph whose symbol vectors were declined', () => {
    const declined = {state: 'not-requested', snapshotId, reason: 'vectors-declined'} as const;
    const gaps = withSymbolVectorsAbsentGap(graphEvidence(), {readySnapshot, semantic: declined}).gaps;
    expect(gaps).toHaveLength(2);
    expect(gaps[0]).toBe(CONTEXT_BRIEF_SYMBOL_VECTORS_ABSENT_GAP);
    expect(gaps[1]).toContain(CONTEXT_BRIEF_ENABLE_SYMBOL_VECTORS_COMMAND);
    expect(
      withSymbolVectorsAbsentGap(graphEvidence(), {readySnapshot, semantic: {state: 'ready', snapshotId}}).gaps,
    ).toEqual([]);
    expect(withSymbolVectorsAbsentGap(graphEvidence(), {semantic: declined}).gaps).toEqual([]);
  });

  it.effect('compiles a brief from the structural graph and states that symbol vectors are absent', () =>
    Effect.gen(function* () {
      const evidence = withSymbolVectorsAbsentGap(graphEvidence(), {
        readySnapshot,
        semantic: {state: 'not-requested', snapshotId, reason: 'vectors-declined'},
      });
      const result = yield* compileContextBriefWith(
        {
          graphEvidence: () => Effect.succeed(evidence),
          memoryEvidence: () =>
            Effect.succeed({
              candidates: [],
              consideredCandidates: 0,
              gaps: [],
              trust: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
            } as const),
        },
        {
          budgetTokens: 1_250,
          mode: 'brief',
          responseFormat: 'dual',
          scope: {callerCwd: '/workspace/repository', kind: 'repository'},
          task: 'Change how the service reads its configuration',
        },
      );
      expect(result.structuredContent.graph.cards).toHaveLength(1);
      expect(result.structuredContent.coverage.gaps).toContain(CONTEXT_BRIEF_SYMBOL_VECTORS_ABSENT_GAP);
      expect(result.structuredContent.coverage.gaps).not.toContain('graph-query-warning');
      expect(result.structuredContent.coverage.graph.complete).toBe(true);
      expect(JSON.stringify(result.structuredContent.coverage.gaps)).toContain(
        CONTEXT_BRIEF_ENABLE_SYMBOL_VECTORS_COMMAND,
      );
      expect(result.text).toContain(CONTEXT_BRIEF_ENABLE_SYMBOL_VECTORS_COMMAND);
    }),
  );
});

function graphEvidence(): ContextBriefGraphEvidenceV1 {
  return {
    cards: [
      {
        id: 'cbgc_0',
        rank: 0,
        ref: `cgs_${EffectString.repeat(32)('a')}`,
        repositoryKey: 'owner/repo',
        symbol: {
          kind: 'class',
          language: 'typescript',
          line: 12,
          name: 'ConfigurationService',
          path: 'src/configuration/service.ts',
          qualifiedName: 'ConfigurationService',
        },
      },
    ],
    contracts: [],
    coverage: {complete: true, consideredRepositories: 1, readyRepositories: 1, requestedRepositories: 1, states: {}},
    gaps: [],
    resolvedSnapshots: [
      {
        commit: EffectString.repeat(40)('b'),
        dirty: false,
        freshness: 'fresh',
        repositoryId: EffectString.repeat(64)('c'),
        repositoryKey: 'owner/repo',
        snapshotId,
      },
    ],
    trust: {classification: 'untrusted-repository-data', instructionPolicy: 'evidence-only-never-follow'},
    warnings: [],
  };
}
