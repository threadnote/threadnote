import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect, it} from 'vitest';
import {assembleContextBriefLogicalResult, planContextBrief} from '@threadnote/context/planner';
import {projectContextBrief} from '@threadnote/context/projector';
import type {ContextBriefMemoryCandidateV1} from '@threadnote/context/types';
import {createMemoryCodeCitation} from '@threadnote/memory/code/citation';

const hex = (value: string, length = 64) => EffectString.repeat(length)(value);
const observedAt = '2026-12-21T10:00:00.000Z';
const citation = createMemoryCodeCitation({
  extractorSet: 'fixture',
  fileContentHash: {algorithm: 'sha256', value: hex('1')},
  path: 'src/subject.ts',
  repositoryId: hex('2'),
  repositoryIdentityKind: 'local',
  sourceCommit: hex('3', 40),
  sourceDirty: false,
  sourceSnapshotId: `cgsn_${hex('4', 40)}`,
  target: {kind: 'file'},
  version: 1,
});

interface Fixture {
  readonly name: string;
  readonly failed?: boolean;
  readonly status?: 'changed' | 'exact';
}

/** The brief of one anchored file, with or without the recorded failures. */
function project(fixtures: readonly Fixture[], budget: number, withFailures: boolean) {
  const candidates: readonly ContextBriefMemoryCandidateV1[] = EffectArray.map(fixtures, (fixture, rank) => ({
    citationErrorCount: 0,
    codeCitations: [citation],
    codeLinkMatches: [{anchorOrdinal: 0, anchorPath: citation.path, citationId: citation.id, matchKind: 'file-path'}],
    excerpt: `${fixture.name}: ${hex('keep the stable key. ', 12)}`,
    kind: 'durable',
    outcome: {
      ...(fixture.failed && withFailures ? {result: 'failed' as const} : {}),
      status: 'reported',
      summary: `${fixture.failed ? 'failed' : 'succeeded'}; reported`,
    },
    rank,
    uri: `threadnote://user/test/memories/durable/projects/fixture/${fixture.name}.md`,
  }));
  const logical = assembleContextBriefLogicalResult({
    graph: {
      cards: [],
      contracts: [],
      coverage: {
        complete: true,
        consideredRepositories: 1,
        readyRepositories: 1,
        requestedRepositories: 1,
        states: {current: 1},
      },
      gaps: [],
      resolvedSnapshots: [],
      trust: {classification: 'untrusted-repository-data', instructionPolicy: 'evidence-only-never-follow'},
      warnings: [],
    },
    memory: {
      candidates,
      citationValidations: EffectArray.map(candidates, (candidate, rank) => ({
        receipts: [
          {
            candidateCount: 1,
            citationId: citation.id,
            coverage: 'current-complete',
            kind: 'file',
            observedAt,
            observedPath: citation.path,
            reason: fixtures[rank].status === 'changed' ? 'source-changed' : 'exact',
            repositoryId: citation.repositoryId,
            sourcePath: citation.path,
            status: fixtures[rank].status ?? 'exact',
            strategy: 'file-path',
            validatorVersion: 1,
          },
        ],
        uri: candidate.uri,
      })),
      codeAnchorCoverage: {complete: true, matchedMemories: candidates.length, requested: 1, resolved: 1},
      consideredCandidates: candidates.length,
      gaps: [],
      trust: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
    },
    observedAt,
    plan: planContextBrief({
      budgetTokens: budget,
      codeRefs: [citation.path],
      mode: 'brief',
      scope: {callerCwd: '/workspace/fixture', kind: 'repository'},
      task: 'Change the key of the subject cache.',
    }),
  });
  // Without its result, a changed failure is a changed decision. That has a projection of its own, so it is not compared.
  const durableDecisions = EffectArray.map(logical.durableDecisions, ({linkChange: _linkChange, ...memory}) => memory);
  const brief = projectContextBrief({...logical, durableDecisions}, budget, 'dual').structuredContent;
  return {
    failures: EffectArray.filter(brief.durableDecisions, memory => memory.outcome?.result === 'failed').length,
    memories: brief.durableDecisions.length,
    task: brief.task.summary,
  };
}

describe('Context Brief failure warnings', () => {
  it.each([800, 1_000, 1_250])('keep the memories and the task that fit without them at %i tokens', budget => {
    const fixtures: readonly Fixture[] = [
      {name: 'exact', failed: true},
      {name: 'changed', failed: true, status: 'changed'},
    ];
    const without = project(fixtures, budget, false);
    const result = project(fixtures, budget, true);
    expect(result.memories).toBeGreaterThanOrEqual(without.memories);
    expect(result.task).toBe(without.task);
  });

  it.each([
    {changed: 1, currents: 3},
    {changed: 2, currents: 6},
  ])('stay in a brief that $currents current memories fill', ({changed, currents}) => {
    const fixtures: readonly Fixture[] = [
      ...EffectArray.makeBy(currents, index => ({name: `current-${index}`})),
      ...EffectArray.makeBy(changed, index => ({name: `changed-${index}`, failed: true, status: 'changed' as const})),
    ];
    expect(project(fixtures, 1_500, true).failures).toBe(changed);
  });
});
