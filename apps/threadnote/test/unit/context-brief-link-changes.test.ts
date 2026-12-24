import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect, it} from 'vitest';
import {assembleContextBriefLogicalResult, planContextBrief} from '@threadnote/context/planner';
import {projectContextBrief} from '@threadnote/context/projector';
import type {
  ContextBriefCitationValidationReasonV2,
  ContextBriefLogicalResultV1,
  ContextBriefMemoryCandidateV1,
  ContextBriefPreciseEvidenceStatus,
} from '@threadnote/context/types';
import {createMemoryCodeCitation} from '@threadnote/memory/code/citation';
import type {MemoryRecord} from '@threadnote/memory/document';
import {isCompleteEditLookup} from '@threadnote/threadnote/context_brief/edit_hook';
import {briefEditText} from '../helpers/edit-hook-text.js';

const EDITED = 'src/subject.ts';
const OTHER = 'src/other.ts';
const hex = (value: string, length = 64) => EffectString.repeat(length)(value);
const observedAt = '2026-12-23T10:00:00.000Z';
const record: MemoryRecord = {
  body: 'Rule.',
  content: '',
  headerTitle: 'MEMORY',
  metadata: {kind: 'durable', sourceAgentClient: 'test', status: 'active', timestamp: observedAt},
  uri: 'threadnote://note',
};

type Link = readonly [path: string, status: ContextBriefPreciseEvidenceStatus];

interface Fixture extends Partial<
  Pick<
    ContextBriefMemoryCandidateV1,
    | 'authority'
    | 'citationErrorCount'
    | 'continuationCard'
    | 'kind'
    | 'outcome'
    | 'topicMaintenance'
    | 'topicMaintenanceInvalid'
    | 'trust'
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
function logicalBrief(
  fixtures: readonly Fixture[],
  budget = 1_500,
  responseFormat: 'agent' | 'dual' = 'dual',
  unknownReason: ContextBriefCitationValidationReasonV2 = 'validation-error',
): ContextBriefLogicalResultV1 {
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
            unknown: unknownReason,
          } as const
        )[status],
        repositoryId: citation.repositoryId,
        sourcePath: path,
        status,
        strategy: 'file-path' as const,
        validatorVersion: 2 as const,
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
      responseFormat,
      scope: {callerCwd: '/workspace/fixture', kind: 'repository'},
      task: 'Identify current cited memory constraints before editing this file.',
    }),
  });
}

const brief = (logical: ContextBriefLogicalResultV1, budget = 1_500, format: 'agent' | 'dual' = 'dual') =>
  projectContextBrief(logical, budget, format).structuredContent;

/** The brief before this feature: the memories in lookup order, without the reason. */
function withoutLinkChanges(logical: ContextBriefLogicalResultV1, fixtures: readonly Fixture[]) {
  const names = EffectArray.map(fixtures, ({name}) => name);
  const place = (uri: string) => names.indexOf(/([\w-]+)\.md$/u.exec(uri)?.[1] ?? '');
  const restore = (memories: ContextBriefLogicalResultV1['durableDecisions']) =>
    EffectArray.map(
      [...memories].sort((left, right) => place(left.uri) - place(right.uri)),
      ({linkChange: _linkChange, ...memory}, rank) => ({...memory, rank}),
    );
  return {
    ...logical,
    activeHandoffs: restore(logical.activeHandoffs),
    durableDecisions: restore(logical.durableDecisions),
  };
}

describe('the end of the lookup for an edited file', () => {
  // The brief keeps no receipt of a check that failed for another file.
  const changed: readonly Link[] = otherChanged('').links;
  const edited: readonly Link[] = [[EDITED, 'unknown']];
  const other: readonly Link[] = [
    [EDITED, 'exact'],
    [OTHER, 'unknown'],
  ];
  it.each([
    {complete: true, links: changed, name: 'each check has a result', reason: 'validation-error'},
    {complete: false, links: edited, name: 'the check of the edited file failed', reason: 'validation-error'},
    {complete: false, links: other, name: 'the check of another file failed', reason: 'validation-error'},
    {complete: true, links: edited, name: 'the check stops at its limit', reason: 'citation-limit'},
  ] as const)('$name', ({complete, links, reason}) => {
    const logical = logicalBrief([{name: 'memory', links}], 1_500, 'dual', reason);
    expect(logical.durableDecisions).toHaveLength(1);
    expect(isCompleteEditLookup('delivered', logical, [{record}])).toBe(complete);
  });

  it('needs a current index and the stored text of each note', () => {
    const logical = logicalBrief([current('memory')]);
    const withGap = (gap: string) => ({...logical, coverage: {...logical.coverage, gaps: [gap]}});
    expect(isCompleteEditLookup('delivered', withGap('code-anchor-recall-truncated'), [{record}])).toBe(true);
    expect(isCompleteEditLookup('delivered', withGap('code-anchor-recall-unavailable'), [{record}])).toBe(false);
    expect(isCompleteEditLookup('delivered', logical, [{record}, {record: undefined}])).toBe(false);
    expect(isCompleteEditLookup('no-current-link', logicalBrief([]), [])).toBe(true);
    expect(isCompleteEditLookup('lookup-unavailable', logicalBrief([]), [])).toBe(false);
  });
});

/** The names and labels that the edit hook shows, through the real selection of the brief. */
function hook(fixtures: readonly Fixture[]) {
  const text = briefEditText(brief(logicalBrief(fixtures))) ?? '';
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

  it('keep a failed outcome when only one memory of the hook gets its place', () => {
    const third = 'src/third.ts';
    const long = (name: string, length: number) => EffectString.padEnd(length, '-long')(name);
    const attributed = {authority: 'agent_generated', trust: 'inferred'} as const;
    const shown = hook([
      {...attributed, name: long('rejected', 37), links: [[EDITED, 'changed']], outcome: failed},
      {...attributed, name: long('partly', 38), links: [exact, [OTHER, 'changed'], [third, 'exact']]},
      {...attributed, name: long('changed', 66), links: [exact, [OTHER, 'changed']]},
      {
        ...attributed,
        name: 'handoff-1',
        links: [
          [EDITED, 'changed'],
          [OTHER, 'deleted'],
        ],
        kind: 'handoff',
      },
    ]);
    expect(shown).toEqual([`${long('rejected', 37)}: this file`, `${long('partly', 38)}: other file`]);
  });

  it('leave a brief without them as it was, also with unproven links and changed handoffs', () => {
    const fixtures: readonly Fixture[] = [
      {name: 'unproven', links: [exact, unknownOther]},
      current('first'),
      {name: 'topical', links: [[OTHER, 'changed']]},
      {name: 'relocated', links: [[EDITED, 'relocated']]},
      {name: 'changed-handoff', links: [[EDITED, 'changed']], kind: 'handoff'},
      {...current('handoff'), kind: 'handoff'},
    ];
    const logical = logicalBrief(fixtures);
    expect(JSON.stringify(logical)).not.toContain('linkChange');
    for (const format of ['agent', 'dual'] as const) {
      expect(brief(logical, 1_500, format)).toEqual(brief(withoutLinkChanges(logical, fixtures), 1_500, format));
    }
  });

  it('leave a resume brief as it was, with its handoff and continuation card', () => {
    const continuationCard = {nextStep: 'Run the focused test.', task: 'Fence the subject retry.'};
    const fixtures: readonly Fixture[] = [
      current('first-decision-with-a-long-topic-name'),
      current('second-decision-with-a-long-topic-name'),
      thisChanged('changed-decision-with-a-long-topic-name'),
      {...current('handoff'), continuationCard, kind: 'handoff'},
    ];
    const logical = {...logicalBrief(fixtures), mode: 'resume' as const};
    const resumed = brief(logical);
    expect(resumed.activeHandoffs[0]?.continuationCard).toMatchObject(continuationCard);
    expect(resumed).toEqual(brief(withoutLinkChanges(logical, fixtures)));
  });

  it.each([800, 1_000, 1_250, 1_500])('cost the brief no memory at %i tokens', budget => {
    const some = (counts: readonly number[], make: (name: string) => Fixture, name: string) =>
      EffectArray.map(counts, count => EffectArray.makeBy(count, index => make(`${name}-${index}`)));
    const handoff = (name: string): Fixture => ({...current(name), kind: 'handoff'});
    const verifiedChanged = (name: string): Fixture => ({...thisChanged(name), outcome: verified});
    for (const changed of some([0, 1, 2], verifiedChanged, 'this')) {
      for (const others of some([0, 1, 3], otherChanged, 'other')) {
        for (const currents of some([0, 1, 2], current, 'current')) {
          for (const handoffs of some([0, 2], handoff, 'handoff')) {
            const fixtures = [...changed, ...others, ...currents, ...handoffs];
            for (const format of ['agent', 'dual'] as const) {
              const logical = logicalBrief(fixtures, budget, format);
              const aware = brief(logical, budget, format);
              const before = brief(withoutLinkChanges(logical, fixtures), budget, format);
              const shape = `${format} ${EffectArray.join(
                EffectArray.map(fixtures, ({name}) => name),
                ' ',
              )}`;
              expect(aware.durableDecisions.length + aware.activeHandoffs.length, shape).toBeGreaterThanOrEqual(
                before.durableDecisions.length + before.activeHandoffs.length,
              );
              expect(aware.task, shape).toEqual(before.task);
            }
          }
        }
      }
    }
  });
});
