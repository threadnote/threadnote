import {describe, expect, it} from '@effect/vitest';
import {Array as EffectArray, Effect} from 'effect';
import * as EffectString from 'effect/String';
import {compileContextBriefWith} from '../../src/compiler.js';
import {projectContextBriefAgentView} from '../../src/projection_view.js';
import {parseContextBriefJsonText} from '../../src/projector.js';
import {outsideProjectGraphEvidence} from '../../src/graph/evidence.js';
import {contextBriefGraphWarningGaps} from '../../src/planner.js';
import {
  contextBriefLexicalAnchorPaths,
  contextBriefUseSiteRefs,
  fuseContextBriefLexicalGraphCards,
  withContextBriefInformativeOrder,
  withContextBriefUseSites,
  withContextBriefWeakMatch,
} from '../../src/lexical_fusion.js';
import type {
  ContextBriefGraphCardV1,
  ContextBriefGraphEvidenceV1,
  ContextBriefLexicalHitV1,
  ContextBriefPlanV1,
  ContextBriefSourceExcerptV1,
} from '../../src/types.js';

const card = (id: string, path: string, kind = 'method'): ContextBriefGraphCardV1 => ({
  id,
  rank: 0,
  ref: `cgs_${EffectString.padEnd(32, '0')(id)}`,
  repositoryKey: 'owner/repo',
  symbol: {kind, language: 'typescript', line: 1, name: id, path, qualifiedName: id},
});
const hit = (
  path: string,
  rank: number,
  terms: readonly string[] = ['editor.limit', 'EditorGroup'],
): ContextBriefLexicalHitV1 => ({
  id: `lexical:${path}:3`,
  line: 3,
  path,
  rank,
  terms,
});
const evidence = (cards: readonly ContextBriefGraphCardV1[]): ContextBriefGraphEvidenceV1 => ({
  cards: EffectArray.map(cards, (value, rank) => ({...value, rank})),
  citationValidationFence: {kind: 'repository', repositoryId: 'repository', snapshotId: 'snapshot'},
  contracts: [],
  coverage: {complete: true, consideredRepositories: 1, readyRepositories: 1, requestedRepositories: 1, states: {}},
  gaps: [],
  resolvedSnapshots: [],
  trust: {classification: 'untrusted-repository-data', instructionPolicy: 'evidence-only-never-follow'},
  warnings: [],
});
const paths = (graph: ContextBriefGraphEvidenceV1) => EffectArray.map(graph.cards, value => value.symbol.path);

describe('Context Brief lexical fusion', () => {
  it('ranks a file both lanes find first, then interleaves the lanes with a text match of several terms first on a tie', () => {
    const graph = evidence([card('a1', 'a.ts'), card('a2', 'a.ts'), card('b', 'b.ts'), card('c', 'c.ts')]);
    const anchored = evidence([card('x', 'x.ts', 'module'), card('xm', 'x.ts')]);
    const fused = fuseContextBriefLexicalGraphCards(graph, anchored, [hit('x.ts', 0), hit('c.ts', 1)]);
    // c.ts is in both lanes; x.ts is the best text match; a.ts is the best graph match; each file once first.
    expect(paths(fused)).toEqual(['c.ts', 'x.ts', 'a.ts', 'b.ts', 'a.ts']);
    expect(EffectArray.map(fused.cards, value => value.rank)).toEqual([0, 1, 2, 3, 4]);
    // The added card is the file's module; it carries no templated reason.
    expect(fused.cards[1]?.id).toBe('x');
    expect(fused.cards[1]).not.toHaveProperty('reason');
    expect(fused.contracts).toBe(graph.contracts);
    expect(fused.citationValidationFence).toBe(graph.citationValidationFence);
  });

  it('lets the graph match keep a tie against a text match of one term', () => {
    const graph = evidence([card('a', 'a.ts'), card('b', 'b.ts')]);
    const anchored = evidence([card('x', 'x.xml', 'module'), card('y', 'y.ts', 'module')]);
    const hits = [hit('x.xml', 0, ['SdkChange']), hit('y.ts', 1, ['computeRepository'])];
    expect(paths(fuseContextBriefLexicalGraphCards(graph, anchored, hits))).toEqual(['a.ts', 'x.xml', 'b.ts', 'y.ts']);
  });

  it('keeps the task read when no text match resolves and asks only for unseen paths', () => {
    const graph = evidence([card('a', 'a.ts'), card('b', 'b.ts')]);
    const hits = [hit('b.ts', 0), hit('config.xml', 1), hit('d.ts', 2), hit('e.ts', 3)];
    expect(contextBriefLexicalAnchorPaths(graph, hits)).toEqual(['config.xml', 'd.ts']);
    expect(paths(fuseContextBriefLexicalGraphCards(graph, undefined, hits))).toEqual(['b.ts', 'a.ts']);
    expect(fuseContextBriefLexicalGraphCards(graph, undefined, [])).toBe(graph);
  });

  it('counts an example project less than product source, never less than a test or a document', () => {
    const graph = evidence([card('demo', 'playground/a.ts'), card('b', 'src/b.ts'), card('c', 'src/c.ts')]);
    const hits = [hit('playground/a.ts', 0), hit('src/c.ts', 1)];
    expect(paths(fuseContextBriefLexicalGraphCards(graph, undefined, hits, ['limit']))).toEqual([
      'src/c.ts',
      'playground/a.ts',
      'src/b.ts',
    ]);
    expect(paths(fuseContextBriefLexicalGraphCards(graph, undefined, hits, ['playground']))[0]).toBe('playground/a.ts');
    // An example never falls below a test or a document that the same lanes find later.
    const below = evidence([card('demo', 'playground/a.ts'), card('b', 'test/b.ts'), card('c', 'docs/c.md')]);
    const later = [hit('playground/a.ts', 0), hit('test/b.ts', 1), hit('docs/c.md', 2)];
    expect(paths(fuseContextBriefLexicalGraphCards(below, undefined, later, []))[0]).toBe('playground/a.ts');
  });

  it.effect('resolves the best text matches with one locate read on the same snapshot and shows more files', () =>
    Effect.gen(function* () {
      const plans: ContextBriefPlanV1['graph'][] = [];
      const result = yield* compileContextBriefWith(
        {
          graphEvidence: plan =>
            Effect.sync(() => {
              plans.push(plan);
              return plan.codeRefs.length === 0
                ? evidence([card('a', 'src/theme.ts'), card('b', 'src/tabs.ts')])
                : evidence([card('w', 'src/workbench.contribution.ts', 'module')]);
            }),
          lexicalEvidence: () =>
            Effect.succeed({gaps: [], hits: [hit('src/workbench.contribution.ts', 0), hit('src/tabs.ts', 1)]}),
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
          responseFormat: 'agent',
          scope: {callerCwd: '/workspace/repository', kind: 'repository'},
          task: 'Add a setting that limits the number of editor tabs per group',
        },
      );
      // The third read asks for the callers of the card that encloses a text match; it finds none.
      expect(plans).toHaveLength(3);
      expect(plans[1]).toMatchObject({codeRefs: ['src/workbench.contribution.ts'], mode: 'locate'});
      expect(plans[2]).toMatchObject({mode: 'impact'});
      expect(EffectArray.map(result.structuredContent.graph.cards, value => value.symbol.path)).toEqual([
        'src/tabs.ts',
        'src/workbench.contribution.ts',
        'src/theme.ts',
      ]);
    }),
  );

  const noMemory = () =>
    Effect.succeed({
      candidates: [],
      consideredCandidates: 0,
      gaps: [],
      trust: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
    } as const);
  const call = (id: string, source: ContextBriefGraphCardV1, target: ContextBriefGraphCardV1) => ({
    authority: 'authoritative' as const,
    evidence: {line: 9, path: source.symbol.path, repositoryKey: 'owner/repo'},
    id,
    provenance: 'resolved' as const,
    rank: 0,
    relation: 'calls' as const,
    sourceRef: source.ref,
    targetRef: target.ref,
  });
  const anchoredHit = (path: string, rank: number) => ({
    ...hit(path, rank, ['renderBuiltUrl']),
    anchored: true as const,
    useLines: [3],
  });

  it.effect('reads the callers of the literal owner when no use site resolves a called callable', () =>
    Effect.gen(function* () {
      const plans: ContextBriefPlanV1['graph'][] = [];
      const owner = card('owner', 'src/build.ts', 'type');
      const caller = card('caller', 'src/caller.ts');
      const result = yield* compileContextBriefWith(
        {
          graphEvidence: plan =>
            Effect.sync(() => {
              plans.push(plan);
              if (plan.mode !== 'impact') return evidence([owner, card('b', 'playground/config.ts')]);
              return plan.codeRefs[0] === owner.ref
                ? {...evidence([owner, caller]), contracts: [call('1', caller, owner)]}
                : evidence([card('user', 'src/build.ts')]);
            }),
          lexicalEvidence: () =>
            Effect.succeed({gaps: [], hits: [anchoredHit('src/build.ts', 0), anchoredHit('playground/config.ts', 1)]}),
          memoryEvidence: noMemory,
        },
        {
          budgetTokens: 1_250,
          mode: 'brief',
          responseFormat: 'agent',
          scope: {callerCwd: '/workspace/repository', kind: 'repository'},
          task: 'renderBuiltUrl filename should include queries',
        },
      );
      expect(EffectArray.filter(plans, plan => plan.mode === 'impact')).toMatchObject([
        {codeRefs: ['src/build.ts#L3']},
        {codeRefs: [owner.ref]},
      ]);
      expect(EffectArray.map(result.structuredContent.graph.cards, value => value.symbol.path)).toEqual([
        'src/build.ts',
        'src/caller.ts',
        'playground/config.ts',
      ]);
    }),
  );

  it.effect('follows a card that encloses a text match with its direct callers from one impact read', () =>
    Effect.gen(function* () {
      const plans: ContextBriefPlanV1['graph'][] = [];
      const owner = {
        ...card('owner', 'src/sandbox.ts', 'function'),
        symbol: {...card('owner', 'src/sandbox.ts', 'function').symbol, line: 2},
      };
      const contract = (id: string, source: string, relation: 'calls' | 'imports') => ({
        authority: 'authoritative' as const,
        evidence: {line: 9, path: 'src/launcher.ts', repositoryKey: 'owner/repo'},
        id,
        provenance: 'resolved' as const,
        rank: 0,
        relation,
        sourceRef: card(source, 'x').ref,
        targetRef: owner.ref,
      });
      const result = yield* compileContextBriefWith(
        {
          graphEvidence: plan =>
            Effect.sync(() => {
              plans.push(plan);
              return plan.mode === 'impact'
                ? {
                    ...evidence([card('importer', 'src/index.ts', 'module'), owner, card('caller', 'src/launcher.ts')]),
                    contracts: [contract('imports', 'importer', 'imports'), contract('calls', 'caller', 'calls')],
                  }
                : evidence([owner, card('other', 'src/other.ts'), card('caller', 'src/launcher.ts')]);
            }),
          lexicalEvidence: () => Effect.succeed({gaps: [], hits: [hit('src/sandbox.ts', 0, ['extension-data'])]}),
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
          responseFormat: 'agent',
          scope: {callerCwd: '/workspace/repository', kind: 'repository'},
          task: 'Allow writes under extension-data',
        },
      );
      expect(plans[1]).toMatchObject({codeRefs: [owner.ref], mode: 'impact'});
      const cards = result.structuredContent.graph.cards;
      // The caller moves up behind its callee; the import edge adds no card.
      expect(EffectArray.map(cards, value => value.symbol.path)).toEqual([
        'src/sandbox.ts',
        'src/launcher.ts',
        'src/other.ts',
      ]);
      expect(cards[1]).not.toHaveProperty('reason');
      expect(result.structuredContent.graph.contracts?.[0]).toMatchObject({relation: 'calls'});
    }),
  );

  it.effect('keeps the cards that the text scan moves before the card with a source excerpt', () =>
    Effect.gen(function* () {
      const demo = card('de', 'playground/config.ts');
      const result = yield* compileContextBriefWith(
        {
          graphEvidence: () =>
            Effect.succeed({
              ...evidence([demo, card('b', 'src/b.ts'), card('c', 'src/c.ts')]),
              sourceExcerpts: [
                {
                  content: 'export const demo = 1;',
                  coveredGraphRefs: [demo.ref],
                  endLine: 1,
                  evidenceKind: 'graph-snapshot' as const,
                  freshness: 'fresh' as const,
                  id: 'cbsx_demo',
                  path: demo.symbol.path,
                  repositoryKey: 'owner/repo',
                  snapshotIdentity: 'current-clean' as const,
                  startLine: 1,
                  truncated: false,
                },
              ],
            }),
          lexicalEvidence: () => Effect.succeed({gaps: [], hits: [hit('src/c.ts', 0), hit('src/b.ts', 1)]}),
          memoryEvidence: noMemory,
        },
        {
          budgetTokens: 1_250,
          mode: 'brief',
          responseFormat: 'agent',
          scope: {callerCwd: '/workspace/repository', kind: 'repository'},
          task: 'Limit the editor groups',
        },
      );
      expect(EffectArray.map(result.structuredContent.graph.cards, value => value.symbol.path)).toEqual([
        'src/c.ts',
        'src/b.ts',
        'playground/config.ts',
      ]);
    }),
  );

  const excerpt = (of: ContextBriefGraphCardV1, lines: number, truncated = false): ContextBriefSourceExcerptV1 => ({
    content: EffectArray.join(
      EffectArray.makeBy(lines, index => `  const value${index} = compute(input, ${index});`),
      '\n',
    ),
    coveredGraphRefs: [of.ref],
    endLine: lines,
    evidenceKind: 'graph-snapshot',
    freshness: 'fresh',
    id: `cbsx_${of.id}_${lines}`,
    path: of.symbol.path,
    repositoryKey: 'owner/repo',
    snapshotIdentity: 'current-clean',
    startLine: 1,
    truncated,
  });

  const demo = card('de', 'playground/config.ts');
  const owner = card('aa', 'src/build.ts', 'function');
  const caller = card('bb', 'src/caller.ts');
  const others = EffectArray.map(['c', 'd', 'e'], id => card(id, `src/${id}.ts`));
  const usePlaces = EffectArray.map(['src/caller.ts', 'src/a.ts', 'src/b.ts', 'src/c.ts'], (path, index) => ({
    line: index + 1,
    path,
    relation: 'calls' as const,
  }));
  /** The task read finds `own`; the read of the callers of `owner` finds `followUp`. */
  const briefWithSources = (
    own: readonly ContextBriefSourceExcerptV1[],
    followUp: readonly ContextBriefSourceExcerptV1[],
    budgetTokens = 1_250,
    responseFormat: 'agent' | 'dual' = 'agent',
    memories = 0,
    places = usePlaces,
  ) =>
    compileContextBriefWith(
      {
        graphEvidence: plan =>
          Effect.succeed(
            plan.mode === 'impact'
              ? {
                  ...evidence([owner, caller]),
                  contracts: [call('1', caller, owner)],
                  incomingUses: followUp.length === 0 ? [] : [{complete: true, places, ref: owner.ref}],
                  sourceExcerpts: followUp,
                }
              : {...evidence([demo, owner, ...others]), sourceExcerpts: own},
          ),
        lexicalEvidence: () => Effect.succeed({gaps: [], hits: [hit('src/build.ts', 0)]}),
        memoryEvidence: () =>
          noMemory().pipe(
            Effect.map(memory => ({
              ...memory,
              candidates: EffectArray.makeBy(memories, rank => ({
                authority: 'user_approved' as const,
                citationErrorCount: 0,
                codeCitations: [],
                excerpt: 'Decision about the editor group limit and how it is applied to all of the parts.',
                kind: 'durable' as const,
                rank,
                trust: 'approved' as const,
                uri: `threadnote://memories/durable/projects/threadnote/decision-${rank}.md`,
              })),
            })),
          ),
      },
      {
        budgetTokens,
        mode: 'brief',
        responseFormat,
        scope: {callerCwd: '/workspace/repository', kind: 'repository'},
        task: 'Limit the editor groups',
      },
    );
  const spans = (brief: {readonly graph: {readonly sources?: readonly ContextBriefSourceExcerptV1[]}}) =>
    EffectArray.map(
      brief.graph.sources ?? [],
      source => `${source.path}:${source.endLine}${source.truncated ? '+' : ''}`,
    );

  it.effect('shows the source that a follow-up read found, the complete excerpt of a card first', () =>
    Effect.gen(function* () {
      const result = yield* briefWithSources(
        [excerpt(demo, 1), excerpt(owner, 3, true)],
        [excerpt(caller, 2), excerpt(owner, 8)],
      );
      expect(spans(result.structuredContent)).toEqual(['playground/config.ts:1', 'src/build.ts:8', 'src/caller.ts:2']);
      expect(result.text).toContain('Source of each location is included in full.');
      expect(result.structuredContent.coverage.omissions.sourceExcerpts).toBeUndefined();
      // An unused excerpt of a follow-up read is not evidence that the brief lost.
      const unused = yield* briefWithSources([], [excerpt(owner, 8), excerpt(card('ff', 'src/unused.ts'), 4)]);
      expect(spans(unused.structuredContent)).toEqual(['src/build.ts:8']);
      expect(unused.structuredContent.coverage.omissions.sourceExcerpts).toBeUndefined();
    }),
  );

  it.effect('shows with a card where other files use its symbol, and counts the uses that it does not name', () =>
    Effect.gen(function* () {
      const result = yield* briefWithSources([], [excerpt(owner, 2)]);
      expect(result.text).toContain(
        'src/build.ts:1 — owner/repo\n   used in: src/caller.ts:1,9; src/a.ts:2; src/b.ts:3; +1 more\n',
      );
      // Only the symbol with a known use has the line, and both output formats accept it.
      expect(EffectArray.filter(result.structuredContent.graph.cards, value => value.uses !== undefined)).toHaveLength(
        1,
      );
      const view = projectContextBriefAgentView(result.structuredContent);
      expect(parseContextBriefJsonText(JSON.stringify(view)).graph?.cards).toEqual(view.graph?.cards);
    }),
  );

  it.effect('shows the uses that only the task read found, without a text match too, as a lower bound', () =>
    Effect.gen(function* () {
      const text = (mode: 'brief' | 'impact' | 'locate') =>
        compileContextBriefWith(
          {
            graphEvidence: () => Effect.succeed({...evidence([owner, caller]), contracts: [call('1', caller, owner)]}),
            lexicalEvidence: () => Effect.succeed({gaps: [], hits: []}),
            memoryEvidence: noMemory,
          },
          {
            budgetTokens: 1_250,
            mode,
            responseFormat: 'agent',
            scope: {callerCwd: '/workspace/repository', kind: 'repository'},
            task: 'Change the helper function',
          },
        ).pipe(Effect.map(result => result.text));
      expect(yield* text('brief')).toContain('\n   used in at least: src/caller.ts:9\n');
      expect(yield* text('locate')).toContain('\n   used in at least: src/caller.ts:9\n');
      expect(yield* text('impact')).not.toContain('used in');
    }),
  );

  it.effect('shows no uses for a workset, where a relationship can come from another repository', () =>
    Effect.gen(function* () {
      const foreign = call('1', caller, owner);
      const result = yield* compileContextBriefWith(
        {
          graphEvidence: () =>
            Effect.succeed({
              ...evidence([owner]),
              contracts: [{...foreign, evidence: {...foreign.evidence, repositoryKey: 'owner/other'}}],
            }),
          memoryEvidence: noMemory,
        },
        {
          budgetTokens: 1_250,
          mode: 'brief',
          responseFormat: 'agent',
          scope: {kind: 'workset', name: 'team'},
          task: 'Change the helper function',
        },
      );
      expect(result.structuredContent.graph.cards).toHaveLength(1);
      expect(result.text).not.toContain('used in');
    }),
  );

  it.effect('never drops other evidence for the uses and the source of a follow-up read', () =>
    Effect.gen(function* () {
      for (const budget of [800, 1_250])
        for (const format of ['agent', 'dual'] as const)
          for (const memories of [0, 3]) {
            const read = [excerpt(owner, 24), excerpt(caller, 24)];
            const without = yield* briefWithSources([excerpt(demo, 3)], [], budget, format, memories);
            const result = yield* briefWithSources([excerpt(demo, 3)], read, budget, format, memories);
            const kept = ({structuredContent: brief}: typeof result) => ({
              ...brief,
              coverage: {...brief.coverage, omissions: {...brief.coverage.omissions, sourceExcerpts: 0}},
              graph: {
                ...brief.graph,
                cards: EffectArray.map(brief.graph.cards, ({uses: _uses, ...value}) => value),
                sources: undefined,
              },
              output: undefined,
            });
            expect(kept(result)).toEqual(kept(without));
            expect(spans(result.structuredContent)).toEqual(expect.arrayContaining(spans(without.structuredContent)));
            expect(result.measurement.totalBytes).toBeLessThanOrEqual(result.maximumBytes);
          }
      // With room for a part of the uses only, the line names fewer files and counts the others.
      const long = EffectArray.map(usePlaces, place => ({
        ...place,
        path: `src/${EffectString.repeat(400)('x')}/${place.path}`,
      }));
      const small = yield* briefWithSources([], [excerpt(owner, 24)], 800, 'agent', 0, long);
      const uses = small.structuredContent.graph.cards[0]?.uses;
      expect([uses?.files.length, uses?.omitted]).toEqual([2, 3]);
      // With room for a part only, the excerpt is cut.
      expect(
        spans((yield* briefWithSources([], [excerpt(owner, 24), excerpt(caller, 24)], 900)).structuredContent),
      ).toEqual(['src/build.ts:24', expect.stringMatching(/^src\/caller\.ts:\d+\+$/u)]);
    }),
  );

  it('gives the shown places to evidence that says more, and drops none', () => {
    const module = card('mo', 'src/config.ts', 'module');
    const unseen = card('un', 'src/unseen.ts', 'module');
    const cards = [module, owner, unseen, caller, card('ex', 'playground/a.ts'), ...others];
    const order = (hits: readonly ContextBriefLexicalHitV1[], own = cards, terms: readonly string[] = []) => {
      const graph = {...evidence(own), lexicalHits: hits, sourceExcerpts: [excerpt(owner, 5)]};
      const {cards: ordered, lexicalHits = []} = withContextBriefInformativeOrder(graph, terms);
      expect(EffectArray.map(lexicalHits, value => value.rank)).toEqual([...lexicalHits.keys()]);
      expect(ordered).toHaveLength(own.length);
      return {
        cards: EffectArray.map(ordered, value => value.id),
        hits: EffectArray.map(lexicalHits, value => value.path),
      };
    };
    // The source of `owner` holds the line in src/build.ts, and nobody asked for the example project.
    const hits = [
      hit('playground/index.html', 0),
      hit('src/build.ts', 1),
      hit('src/legacy.ts', 2),
      hit('src/config.ts', 3),
    ];
    expect(order(hits)).toEqual({
      cards: ['aa', 'un', 'bb', 'c', 'mo', 'ex', 'd', 'e'],
      hits: ['src/legacy.ts', 'src/config.ts', 'src/build.ts', 'playground/index.html'],
    });
    // The task asks for the example; the only match stays; a module card keeps its place without a better card.
    expect(order(hits, cards, ['playground']).hits[0]).toBe('playground/index.html');
    expect(order([hit('playground/index.html', 0)]).hits).toEqual(['playground/index.html']);
    expect(order([hit('src/config.ts', 0)], [module, owner]).cards).toEqual(['mo', 'aa']);
  });

  it('takes use sites only from product source that holds a named identifier', () => {
    // The card shares the matched word `filename` with the file, but it is not the named symbol.
    const graph = evidence([card('filename', 'src/build.ts', 'type')]);
    const hits = [
      anchoredHit('docs/build.md', 0),
      anchoredHit('playground/config.ts', 1),
      {...hit('src/joined.ts', 2, ['filenameIncludeQuery']), anchored: true},
      {...anchoredHit('src/build.ts', 3), terms: ['filename', 'filenameInclude'], useLines: [1, 8]},
    ];
    expect(contextBriefUseSiteRefs(graph, hits, ['renderbuilturl'])).toEqual(['src/build.ts#L1,8']);
    // The file of the best card comes before an earlier match, so its callable is read first.
    expect(
      contextBriefUseSiteRefs(graph, [{...anchoredHit('src/a.ts', 0), useLines: [3]}, ...hits], ['renderbuilturl']),
    ).toEqual(['src/build.ts#L1,8', 'src/a.ts#L3']);
    // A file whose card is the named symbol itself already leads to it.
    expect(
      contextBriefUseSiteRefs(evidence([card('renderBuiltUrl', 'src/build.ts')]), hits, ['renderbuilturl']),
    ).toEqual([]);
  });

  it('lets the callable around a named use stand for its file, then adds product callers before examples and tests', () => {
    const user = card('user', 'src/build.ts', 'function');
    const graph = evidence([
      card('lead', 'src/lead.ts'),
      card('type', 'src/build.ts', 'type'),
      card('next', 'src/next.ts'),
      card('last', 'src/last.ts'),
    ]);
    const test = card('test', 'test/a.test.ts');
    const demo = card('demo', 'playground/a.ts');
    const other = card('other', 'src/next.ts');
    const asset = card('asset', 'src/asset.ts');
    const second = card('second', 'src/asset.ts');
    const css = card('css', 'src/css.ts');
    const sources = [test, demo, other, asset, second, css];
    const result = withContextBriefUseSites(graph, ['src/build.ts#L3'], {
      ...evidence([user, ...sources]),
      contracts: EffectArray.map(sources, (source, index) => call(`${index}`, source, user)),
    });
    expect(EffectArray.map(result.cards, value => [value.id, value.rank])).toEqual([
      ['lead', 0],
      ['user', 1],
      ['next', 2],
      ['asset', 3],
      ['css', 4],
      ['demo', 5],
      ['last', 6],
      ['type', 7],
    ]);
    // Each call contract starts at a card of the brief.
    expect(EffectArray.map(result.contracts, contract => contract.sourceRef)).toEqual([asset.ref, css.ref, demo.ref]);
    // Without a resolved caller the read adds nothing.
    expect(withContextBriefUseSites(graph, ['src/build.ts#L3'], evidence([user]))).toBe(graph);
  });

  it('keeps a weak search short only after a complete scan without a text match', () => {
    const weak = {
      ...evidence([card('a', 'a.ts'), card('b', 'b.ts'), card('c', 'c.ts')]),
      gaps: ['graph-weak-match'],
    };
    const short = withContextBriefWeakMatch(weak, {gaps: [], hits: []});
    expect(paths(short)).toEqual(['a.ts', 'b.ts']);
    expect(short.gaps).toEqual(['graph-weak-match']);
    // Two task words joined into one name can be chance, so such a hit is a lead but leaves the search weak.
    const chance = withContextBriefWeakMatch(weak, {gaps: [], hits: [hit('x.ts', 0, ['SandboxBlock'])]});
    expect(chance.gaps).toEqual(['graph-weak-match']);
    const led = withContextBriefWeakMatch(weak, {gaps: [], hits: [{...hit('x.ts', 0), anchored: true}]});
    expect(paths(led)).toEqual(['a.ts', 'b.ts', 'c.ts']);
    expect(led.gaps).toEqual([]);
    // A scan that ended early, or no scan at all, proves no absence of text matches.
    for (const lexical of [{gaps: ['lexical-scan-deadline'], hits: []}, undefined]) {
      const unknown = withContextBriefWeakMatch(weak, lexical);
      expect(paths(unknown)).toEqual(['a.ts', 'b.ts', 'c.ts']);
      expect(unknown.gaps).toEqual([]);
    }
  });

  it.effect('answers no strong match with weak path leads', () =>
    Effect.gen(function* () {
      const result = yield* compileContextBriefWith(
        {
          graphEvidence: () =>
            Effect.succeed({
              ...evidence([card('a', 'src/a.ts'), card('b', 'src/b.ts'), card('c', 'src/c.ts')]),
              contracts: [call('1', card('b', 'src/b.ts'), card('a', 'src/a.ts'))],
              gaps: ['graph-weak-match'],
            }),
          lexicalEvidence: () => Effect.succeed({gaps: [], hits: []}),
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
          responseFormat: 'agent',
          scope: {callerCwd: '/workspace/repository', kind: 'repository'},
          task: 'Sandbox blocks private state writes',
        },
      );
      expect(projectContextBriefAgentView(result.structuredContent, true).answer).toMatch(
        /^No strong match; weak path leads: src\/a\.ts:1; src\/b\.ts:1\./,
      );
      expect(result.structuredContent.graph.cards).toHaveLength(2);
      expect(result.text).toContain('\n   used in at least: src/b.ts:9\n');
      expect(result.structuredContent.graph.contracts).toEqual([]);
    }),
  );

  it.effect(
    'names the graph scope and how to widen it when a scoped graph has no strong match or misses a code ref',
    () =>
      Effect.gen(function* () {
        const projectCoverage = {
          completeness: 'complete',
          configuredRoots: ['packages/inference'],
          dependencyComponents: 0,
          kind: 'project',
          negativeProof: 'selected-graph-only',
          observedWorktreeCommit: '0123456789abcdef0123456789abcdef01234567',
          project: 'inference',
          reusedEquivalentSnapshot: false,
          rootComponents: 1,
        } as const;
        const answer = (graph: ReturnType<typeof evidence>, codeRefs: readonly string[] = []) =>
          compileContextBriefWith(
            {
              graphEvidence: () => Effect.succeed({...graph, projectCoverage}),
              lexicalEvidence: () => Effect.succeed({gaps: [], hits: []}),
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
              ...(codeRefs.length === 0 ? {} : {codeRefs}),
              mode: codeRefs.length === 0 ? 'brief' : 'locate',
              responseFormat: 'agent',
              scope: {callerCwd: '/workspace/repository', kind: 'repository'},
              task: 'How does setup build its plan',
            },
          ).pipe(Effect.map(result => projectContextBriefAgentView(result.structuredContent, true).answer));
        expect(
          yield* answer({...evidence([card('a', 'packages/inference/a.ts')]), gaps: ['graph-weak-match']}),
        ).toMatch(
          /^No strong match in graph scope inference; weak path leads: packages\/inference\/a\.ts:1\. Search the source for exact task terms; if the target is outside the scope, widen with `threadnote graph scope set inference --root packages\/inference --root <folder>`/,
        );
        const outside = outsideProjectGraphEvidence([{coverage: projectCoverage, path: 'apps/cli/main.ts'}]);
        expect(outside?.gaps).toEqual(['outside-project-graph']);
        // The widen hint is not a query problem, so it adds no graph-query-warning gap.
        expect(contextBriefGraphWarningGaps(outside?.warnings ?? [])).toEqual([]);
        expect(
          yield* answer({...evidence([]), gaps: outside?.gaps ?? [], warnings: outside?.warnings ?? []}, [
            'apps/cli/main.ts',
          ]),
        ).toMatch(
          /^The code ref is outside graph scope inference; widen with `threadnote graph scope set inference --root packages\/inference --root <folder>` and `threadnote graph index --project inference`/,
        );
      }),
  );
});
