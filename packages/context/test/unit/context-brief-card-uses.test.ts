import {describe, expect, it} from '@effect/vitest';
import {Array as EffectArray} from 'effect';
import type {CodeGraphEdge, CodeGraphRelation} from '@threadnote/graph/types';
import {contextBriefCardUses, contextBriefIncomingUses} from '../../src/card_uses.js';
import type {ContextBriefGraphEvidenceV1} from '../../src/types.js';

const edge = (relation: CodeGraphRelation, path: string, line: number): CodeGraphEdge => ({
  confidence: 1,
  evidencePath: path,
  evidenceSpan: {column: 1, endColumn: 1, endLine: line, line},
  id: `${relation}:${path}:${line}`,
  provenance: 'resolved',
  relation,
  sourceId: `cgs_${path}`,
  sourceName: path,
  targetId: 'cgs_target',
  targetName: 'target',
});
const incoming = (edges: readonly CodeGraphEdge[], edgeLimit = 32, warnings: readonly string[] = []) =>
  contextBriefIncomingUses({edges, warnings}, edgeLimit);
const graph = (
  contracts: ContextBriefGraphEvidenceV1['contracts'] = [],
  kind = 'function',
): Pick<ContextBriefGraphEvidenceV1, 'cards' | 'contracts'> => ({
  cards: [
    {
      id: 'target',
      rank: 0,
      ref: 'cgs_target',
      repositoryKey: 'owner/repo',
      symbol: {kind, language: 'typescript', line: 1, name: 'target', path: 'src/target.ts', qualifiedName: 'target'},
    },
  ],
  contracts,
});

describe('Context Brief card uses', () => {
  it('lists real uses in other files, product files first, and an import only for a file without a use', () => {
    const uses = incoming([
      edge('imports', 'src/a.ts', 1),
      edge('imports', 'src/types.ts', 3),
      edge('calls', 'test/a.test.ts', 9),
      edge('calls', 'src/a.ts', 20),
      edge('constructs', 'src/a.ts', 12),
      edge('calls', 'src/target.ts', 40),
      edge('contains', 'src/b.ts', 1),
    ]);
    expect(contextBriefCardUses(graph(), uses, [])).toEqual([
      {
        complete: true,
        files: [
          {lines: [12, 20], path: 'src/a.ts'},
          {lines: [3], path: 'src/types.ts'},
          {lines: [9], path: 'test/a.test.ts'},
        ],
        ref: 'cgs_target',
      },
    ]);
  });

  it('gives a lower bound when the read hit a limit or only the task read knows a use', () => {
    const edges = [edge('calls', 'src/a.ts', 2)];
    const complete = (uses: ReturnType<typeof incoming>, of = graph()) =>
      EffectArray.map(contextBriefCardUses(of, uses, []), value => value.complete);
    expect(complete(incoming(edges))).toEqual([true]);
    expect(complete(incoming(edges, 1))).toEqual([false]);
    expect(complete(incoming(edges, 32, ['Graph traversal reached its elapsed-time budget.']))).toEqual([false]);
    const contract = {
      authority: 'authoritative' as const,
      evidence: {line: 2, path: 'src/a.ts', repositoryKey: 'owner/repo'},
      id: 'contract',
      provenance: 'resolved' as const,
      rank: 0,
      relation: 'calls' as const,
      sourceRef: 'cgs_a',
      targetRef: 'cgs_target',
    };
    expect(complete([], graph([contract]))).toEqual([false]);
  });

  it('gives no line without a use in another file, and none for a module', () => {
    expect(contextBriefCardUses(graph(), incoming([edge('calls', 'src/target.ts', 4)]), [])).toEqual([]);
    expect(contextBriefCardUses(graph([], 'module'), incoming([edge('imports', 'src/a.ts', 1)]), [])).toEqual([]);
  });
});
