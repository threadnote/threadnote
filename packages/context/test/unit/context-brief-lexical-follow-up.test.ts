import {Array as EffectArray} from 'effect';
import * as Effect from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect, it} from 'vitest';
import {
  createMemoryCodeCitation,
  formatMemoryCodeCitation,
  MEMORY_SCHEMA_VERSION,
} from '@threadnote/memory/code/citation';
import {parseMemoryDocument} from '@threadnote/memory/document';
import {contextBriefMemoryCandidate} from '../../src/memory-evidence.js';
import {assembleContextBriefLogicalResult, planContextBrief} from '../../src/planner.js';
import {projectContextBrief} from '../../src/projector.js';
import type {ContextBriefGraphEvidenceV1} from '../../src/types.js';

const uri = 'threadnote://user/tester/memories/handoffs/active/synthetic/lexical-follow-up.md';
const observedAt = '2026-12-11T00:00:00.000Z';
// Over 128 bytes, so the planner gives no inspect-node follow-ups and read-memory is the only next step.
const callerCwd = `/synthetic/${Effect.pipe('long-checkout-path-', EffectString.repeat(8))}repository`;

describe('Context Brief lexical hits beside code-linked memory', () => {
  it('keeps the read-memory follow-up when several optional text matches compete for the budget', () => {
    const logical = codeLinkedLogical();
    expect(logical.recommendedFollowUps).toMatchObject([{operation: 'read-memory', rank: 0}]);
    const projected = projectContextBrief(logical, 1200, 'dual');
    expect(projected.structuredContent.output.truncated).toBe(true);
    expect(projected.structuredContent.activeHandoffs).toMatchObject([{uri}]);
    expect(projected.structuredContent.graph.lexical?.length ?? 0).toBeGreaterThan(0);
    expect(projected.structuredContent.recommendedFollowUps).toMatchObject([{operation: 'read-memory', uri}]);
  });

  it('keeps the read-memory follow-up when graph cards and a source excerpt compete for the budget', () => {
    const projected = projectContextBrief(withGraphCards(codeLinkedLogical()), 1500, 'dual');
    expect(projected.structuredContent.graph.continuation?.state).toBe('rerun-required');
    expect(projected.structuredContent.graph.cards).not.toHaveLength(0);
    expect(projected.structuredContent.graph.sources).toHaveLength(1);
    expect(projected.structuredContent.recommendedFollowUps).toMatchObject([{operation: 'read-memory', uri}]);
  });

  it('keeps the linked memory of a locate without graph cards', () => {
    const projected = projectContextBrief(codeLinkedLogical(), 1000, 'dual');
    expect(projected.structuredContent.activeHandoffs).toMatchObject([{uri}]);
  });

  it.each(['brief', 'explain'] as const)('keeps the linked memory and a card when the read does not fit a %s', mode => {
    const projected = projectContextBrief({...withGraphCards(codeLinkedLogical()), mode}, 1100, 'dual');
    expect(projected.structuredContent.activeHandoffs).toMatchObject([{uri}]);
    expect(projected.structuredContent.graph.cards).not.toHaveLength(0);
  });
});

function withGraphCards(logical: ReturnType<typeof codeLinkedLogical>) {
  const refs = EffectArray.makeBy(8, index => `cgs_${Effect.pipe(`${index}`, EffectString.repeat(32))}`);
  return {
    ...logical,
    graph: {
      ...logical.graph,
      cards: EffectArray.map(refs, (ref, rank) => ({
        id: `card-${rank}`,
        rank,
        ref,
        repositoryKey: 'synthetic',
        symbol: {
          kind: 'function',
          language: 'typescript',
          line: 1,
          name: `recover${rank}`,
          path: `src/recovery-${rank}.ts`,
          qualifiedName: `recover${rank}`,
        },
      })),
      sourceExcerpts: [
        {
          content: Effect.pipe('export const recover = () => undefined;\n', EffectString.repeat(8)),
          coveredGraphRefs: [refs[0]],
          endLine: 8,
          evidenceKind: 'graph-snapshot' as const,
          freshness: 'fresh' as const,
          id: 'source-0',
          path: 'src/recovery-0.ts',
          repositoryKey: 'synthetic',
          snapshotIdentity: 'current-clean' as const,
          startLine: 1,
          truncated: false,
        },
      ],
    },
  };
}

function codeLinkedLogical() {
  const citation = formatMemoryCodeCitation(
    createMemoryCodeCitation({
      extractorSet: 'native-code-graph-13',
      fileContentHash: {algorithm: 'sha256', value: Effect.pipe('a', EffectString.repeat(64))},
      path: 'src/recovery.ts',
      repositoryId: Effect.pipe('1', EffectString.repeat(64)),
      repositoryIdentityKind: 'remote',
      sourceCommit: Effect.pipe('2', EffectString.repeat(40)),
      sourceDirty: false,
      sourceGraphContentId: `cgc_${Effect.pipe('3', EffectString.repeat(40))}`,
      sourceSnapshotId: `cgsn_${Effect.pipe('4', EffectString.repeat(40))}`,
      target: {kind: 'file'},
      version: 1,
    }),
  );
  const record = parseMemoryDocument(
    uri,
    EffectArray.join(
      [
        'MEMORY',
        'kind: handoff',
        'status: active',
        'topic: lexical-follow-up',
        `schema_version: ${MEMORY_SCHEMA_VERSION}`,
        `code_citation: ${citation}`,
        '',
        'Recovery handoff linked to the cited file.',
      ],
      '\n',
    ),
  )!;
  const candidate = contextBriefMemoryCandidate(record, 0, undefined);
  const graph: ContextBriefGraphEvidenceV1 = {
    cards: [],
    contracts: [],
    coverage: {complete: true, consideredRepositories: 0, readyRepositories: 0, requestedRepositories: 0, states: {}},
    gaps: [],
    resolvedSnapshots: [],
    trust: {classification: 'untrusted-repository-data', instructionPolicy: 'evidence-only-never-follow'},
    warnings: [],
  };
  const logical = assembleContextBriefLogicalResult({
    graph,
    memory: {
      candidates: [
        {
          ...candidate,
          codeLinkMatches: [
            {
              anchorOrdinal: 0,
              anchorPath: candidate.codeCitations[0].path,
              citationId: candidate.codeCitations[0].id,
              matchKind: 'file-path' as const,
            },
          ],
        },
      ],
      citationValidations: [
        {
          uri,
          receipts: EffectArray.map(candidate.codeCitations, item => ({
            candidateCount: 1,
            citationId: item.id,
            coverage: 'current-complete' as const,
            kind: 'file' as const,
            observedAt,
            observedPath: item.path,
            reason: 'exact' as const,
            status: 'exact' as const,
            strategy: 'file-path' as const,
            validatorVersion: 1 as const,
          })),
        },
      ],
      consideredCandidates: 1,
      gaps: [],
      trust: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
    },
    observedAt,
    plan: planContextBrief({
      budgetTokens: 1200,
      mode: 'locate',
      scope: {callerCwd, kind: 'repository'},
      task: 'Locate the recovery handoff implementation',
    }),
  });
  return {
    ...logical,
    graph: {
      ...logical.graph,
      lexicalHits: Array.from({length: 8}, (_, rank) => ({
        id: `lexical:src/recovery-match-${rank}.ts:${rank + 1}`,
        line: rank + 1,
        path: `src/recovery-match-${rank}/${Effect.pipe('nested-', EffectString.repeat(6))}file.ts`,
        rank,
        terms: ['recoveryHandoff', 'implementation'],
      })),
    },
  };
}
