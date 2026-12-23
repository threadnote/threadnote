import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect, it} from 'vitest';
import {assembleContextBriefLogicalResult, planContextBrief} from '@threadnote/context/planner';
import {projectContextBrief} from '@threadnote/context/projector';
import type {
  ContextBriefLogicalResultV1,
  ContextBriefMemoryCandidateV1,
  ContextBriefPreciseEvidenceStatus,
} from '@threadnote/context/types';
import {createMemoryCodeCitation} from '@threadnote/memory/code/citation';
import {renderCodeBriefEditContext} from '@threadnote/threadnote/context_brief/edit_hook';

const EDITED = 'src/subject.ts';
const OTHER = 'src/other.ts';
const hex = (value: string, length = 64) => EffectString.repeat(length)(value);
const observedAt = '2026-12-23T10:00:00.000Z';

type Link = readonly [path: string, status: ContextBriefPreciseEvidenceStatus];

interface Fixture extends Partial<
  Pick<
    ContextBriefMemoryCandidateV1,
    'citationErrorCount' | 'kind' | 'outcome' | 'topicMaintenance' | 'topicMaintenanceInvalid'
  >
> {
  readonly name: string;
  readonly links: readonly Link[];
}

const topic = {
  attention: 'none',
  coverage: 'declared-only',
  excerptOrdinal: 1,
  excerptRole: 'normative',
  historicalParagraphs: 0,
  normativeParagraphs: 1,
  unresolvedParagraphs: 0,
} as const;
const failed = {result: 'failed', status: 'reported', summary: 'failed; reported'} as const;
const verified = {status: 'verified', summary: 'succeeded; verified'} as const;
const current = (name: string): Fixture => ({name, links: [[EDITED, 'exact']]});
const otherChanged = (name: string): Fixture => ({
  name,
  links: [
    [EDITED, 'exact'],
    [OTHER, 'changed'],
  ],
});
const thisChanged = (name: string): Fixture => ({name, links: [[EDITED, 'changed']]});

/** The memories in lookup order. As in the lookup, only the best link to the edited file selects a memory. */
function logicalBrief(fixtures: readonly Fixture[], budget = 1_500): ContextBriefLogicalResultV1 {
  const read = EffectArray.map(fixtures, ({links, name, ...fixture}, rank) => {
    const codeCitations = EffectArray.map(links, ([path], index) =>
      createMemoryCodeCitation({
        extractorSet: 'fixture',
        fileContentHash: {algorithm: 'sha256', value: hex(String(index + 1))},
        path,
        repositoryId: hex('a'),
        repositoryIdentityKind: 'local',
        sourceCommit: hex('b', 40),
        sourceDirty: false,
        sourceSnapshotId: `cgsn_${hex('c', 40)}`,
        target: {kind: 'file'},
        version: 1,
      }),
    );
    const selected = EffectArray.filter(codeCitations, citation => citation.path === EDITED)[0];
    const uri = `threadnote://user/test/memories/durable/projects/fixture/${name}.md`;
    const candidate: ContextBriefMemoryCandidateV1 = {
      citationErrorCount: 0,
      excerpt: `${name}: ${hex('keep the stable key. ', 12)}`,
      kind: 'durable',
      ...fixture,
      codeCitations,
      ...(selected === undefined
        ? {}
        : {
            codeLinkMatches: [
              {anchorOrdinal: 0, anchorPath: EDITED, citationId: selected.id, matchKind: 'file-path' as const},
            ],
          }),
      rank,
      uri,
    };
    const receipts = EffectArray.map(codeCitations, (citation, index) => {
      const [path, status] = links[index];
      return {
        candidateCount: 1,
        citationId: citation.id,
        coverage: status === 'unknown' ? ('incomplete' as const) : ('current-complete' as const),
        kind: 'file' as const,
        observedAt,
        ...(status === 'deleted' ? {} : {observedPath: path}),
        reason: (
          {
            exact: 'exact',
            relocated: 'relocated',
            changed: 'source-changed',
            deleted: 'source-deleted',
            unknown: 'validation-error',
          } as const
        )[status],
        repositoryId: citation.repositoryId,
        sourcePath: path,
        status,
        strategy: 'file-path' as const,
        validatorVersion: 1 as const,
      };
    });
    return {candidate, validation: {receipts, uri}};
  });
  return assembleContextBriefLogicalResult({
    graph: {
      cards: [],
      codeGraphOff: true,
      contracts: [],
      coverage: {complete: true, consideredRepositories: 1, readyRepositories: 1, requestedRepositories: 1, states: {}},
      gaps: [],
      resolvedSnapshots: [],
      trust: {classification: 'untrusted-repository-data', instructionPolicy: 'evidence-only-never-follow'},
      warnings: [],
    },
    memory: {
      candidates: EffectArray.map(read, ({candidate}) => candidate),
      citationValidations: EffectArray.map(read, ({validation}) => validation),
      codeAnchorCoverage: {complete: true, matchedMemories: read.length, requested: 1, resolved: 1},
      consideredCandidates: read.length,
      gaps: [],
      trust: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
    },
    observedAt,
    plan: planContextBrief({
      budgetTokens: budget,
      codeRefs: [EDITED],
      mode: 'brief',
      scope: {callerCwd: '/workspace/fixture', kind: 'repository'},
      task: 'Identify current cited memory constraints before editing this file.',
    }),
  });
}

const brief = (logical: ContextBriefLogicalResultV1, budget = 1_500) =>
  projectContextBrief(logical, budget, 'dual').structuredContent;

/** The names and labels that the edit hook shows, through the real selection of the brief. */
function hook(fixtures: readonly Fixture[]) {
  const text = renderCodeBriefEditContext(brief(logicalBrief(fixtures))) ?? '';
  return EffectArray.map(EffectString.split('\n- ')(text).slice(1), block => {
    const name = /fixture\/([\w-]+)\.md/u.exec(block)?.[1] ?? '';
    if (EffectString.includes('This file changed')(block)) return `${name}: this file`;
    return EffectString.includes('Another file linked to this memory changed')(block) ? `${name}: other file` : name;
  });
}

const exact: Link = [EDITED, 'exact'];
const unknownOther: Link = [OTHER, 'unknown'];

describe('decisions with a changed link', () => {
  it.each<[string, readonly Link[], string]>([
    ['the edited file changed', [[EDITED, 'changed']], 'this-file'],
    ['one of two links to the edited file changed', [exact, [EDITED, 'changed']], 'this-file'],
    [
      'both files changed',
      [
        [EDITED, 'changed'],
        [OTHER, 'deleted'],
      ],
      'this-file',
    ],
    ['another file changed', [exact, [OTHER, 'changed']], 'other-file'],
    [
      'another file was deleted',
      [
        [EDITED, 'relocated'],
        [OTHER, 'deleted'],
      ],
      'other-file',
    ],
  ])('show a label when %s', (_case, links, linkChange) => {
    const fixtures = [{name: 'decision', links}];
    expect(brief(logicalBrief(fixtures)).durableDecisions[0]?.linkChange).toBe(linkChange);
    expect(hook(fixtures)).toEqual([`decision: ${EffectString.replace('-', ' ')(linkChange)}`]);
  });

  it.each<[string, Omit<Fixture, 'name'>]>([
    ['deleted link to the edited file', {links: [exact, [EDITED, 'deleted'], [OTHER, 'changed']]}],
    ['unknown link to the edited file', {links: [exact, [EDITED, 'unknown'], [OTHER, 'changed']]}],
    ['unknown other link', {links: [exact, unknownOther]}],
    ['unknown other link and a changed edited file', {links: [[EDITED, 'changed'], unknownOther]}],
    ['unresolved topic', {links: [[EDITED, 'changed']], topicMaintenance: {...topic, unresolvedParagraphs: 1}}],
    ['invalid topic', {links: [[EDITED, 'changed']], topicMaintenanceInvalid: true}],
    ['citation error', {links: [[EDITED, 'changed']], citationErrorCount: 1}],
    ['changed handoff', {links: [[EDITED, 'changed']], kind: 'handoff'}],
    ['handoff with another changed file', {links: [exact, [OTHER, 'changed']], kind: 'handoff'}],
  ])('stay hidden with an unproven link: %s', (_case, fixture) => {
    const projected = brief(logicalBrief([{name: 'hidden', ...fixture}]));
    const [memory] = [...projected.durableDecisions, ...projected.activeHandoffs];
    expect(memory?.selectionBasis).toBe('code-citation');
    expect(memory).not.toHaveProperty('linkChange');
    expect(hook([{name: 'hidden', ...fixture}])).toEqual([]);
  });

  it('count a relocated link and a resolved topic as current', () => {
    const relocated: Fixture = {name: 'relocated', links: [[EDITED, 'relocated']], topicMaintenance: topic};
    expect(hook([relocated])).toEqual(['relocated']);
    expect(hook([{...relocated, kind: 'handoff'}])).toEqual(['relocated']);
  });

  it('do not take the place of a current memory or a failed outcome', () => {
    const changed = [
      ...EffectArray.makeBy(2, index => otherChanged(`other-${index}`)),
      ...EffectArray.makeBy(4, index => thisChanged(`this-${index}`)),
    ];
    const note = current('older-current');
    const failure: Fixture = {...thisChanged('rejected'), outcome: failed};
    expect(hook([...changed, note])).toEqual(['older-current', 'other-0: other file']);
    expect(hook([...changed, {...note, kind: 'handoff'}])).toEqual(['older-current', 'other-0: other file']);
    expect(hook([...changed, note, failure])).toEqual(['rejected: this file', 'older-current']);
    expect(hook([...changed].reverse())).toEqual(['other-1: other file', 'other-0: other file']);
    expect(hook([thisChanged('newer'), {...thisChanged('verified'), outcome: verified}, thisChanged('older')])).toEqual(
      ['verified: this file', 'newer: this file'],
    );
    // Memories with an unproven link are not shown, so they come after all others.
    const unproven = EffectArray.makeBy(3, index => ({name: `unproven-${index}`, links: [exact, unknownOther]}));
    expect(hook([...unproven, thisChanged('changed'), note])).toEqual(['older-current', 'changed: this file']);
  });

  it('leave a brief without them as it was', () => {
    const logical = logicalBrief([
      {...current('reported'), outcome: {status: 'reported', summary: 'succeeded; reported'}},
      current('first'),
      {name: 'topical', links: [[OTHER, 'changed']]},
      {name: 'relocated', links: [[EDITED, 'relocated']]},
      {...current('handoff'), kind: 'handoff'},
    ]);
    const names = EffectArray.map(logical.durableDecisions, memory => /([\w-]+)\.md$/u.exec(memory.uri)?.[1]);
    expect(names).toEqual(['reported', 'first', 'topical', 'relocated']);
    expect(JSON.stringify(brief(logical))).not.toContain('linkChange');
  });

  it.each([800, 1_000, 1_250, 1_500])('cost the brief no memory at %i tokens', budget => {
    for (const others of [0, 1, 2, 4]) {
      for (const changed of [0, 1, 2, 4]) {
        for (const currents of [0, 1, 2]) {
          const logical = logicalBrief(
            [
              ...EffectArray.makeBy(others, index => otherChanged(`other-${index}`)),
              ...EffectArray.makeBy(changed, index => thisChanged(`this-${index}`)),
              ...EffectArray.makeBy(currents, index => current(`current-${index}`)),
            ],
            budget,
          );
          const unaware = {
            ...logical,
            durableDecisions: EffectArray.map(
              logical.durableDecisions,
              ({linkChange: _linkChange, ...memory}) => memory,
            ),
          };
          const [aware, before] = [brief(logical, budget), brief(unaware, budget)];
          const shape = `${others} ${changed} ${currents}`;
          expect(aware.durableDecisions.length, shape).toBeGreaterThanOrEqual(before.durableDecisions.length);
          expect(aware.task, shape).toEqual(before.task);
        }
      }
    }
  });
});
