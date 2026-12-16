import {describe, expect, it} from '@effect/vitest';
import type {CodeGraphEdge, CodeGraphRelation} from '@threadnote/graph/types';
import {contextBriefCardUses, contextBriefIncomingUses} from '../../src/card_uses.js';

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
type Read = Parameters<typeof contextBriefIncomingUses>[0];
const incoming = (edges: readonly CodeGraphEdge[], read: Partial<Read> = {}) =>
  contextBriefIncomingUses({edges, freshness: 'current', warnings: [], ...read});
const uses = (incomingUses: ReturnType<typeof incoming>, kind = 'function') =>
  contextBriefCardUses(
    {
      id: 'target',
      rank: 0,
      ref: 'cgs_target',
      repositoryKey: 'owner/repo',
      symbol: {kind, language: 'typescript', line: 1, name: 'target', path: 'src/target.ts', qualifiedName: 'target'},
    },
    incomingUses,
    [],
  );

describe('Context Brief card uses', () => {
  it('lists real uses in other files, product files first, and an import only for a file without a use', () => {
    const read = incoming([
      edge('imports', 'src/a.ts', 1),
      edge('imports', 'src/types.ts', 3),
      edge('calls', 'test/a.test.ts', 9),
      edge('calls', 'src/a.ts', 20),
      edge('constructs', 'src/a.ts', 12),
      edge('calls', 'src/target.ts', 40),
      edge('contains', 'src/b.ts', 1),
    ]);
    expect(uses(read)).toEqual({
      complete: true,
      files: [
        {lines: [12, 20], path: 'src/a.ts'},
        {lines: [3], path: 'src/types.ts'},
        {lines: [9], path: 'test/a.test.ts'},
      ],
    });
  });

  it('is complete only for a current read of the whole repository without a warning', () => {
    const complete = (read: Partial<Read>) => uses(incoming([edge('calls', 'src/a.ts', 2)], read)).complete;
    const projectCoverage = {
      completeness: 'complete',
      configuredRoots: [],
      dependencyComponents: 0,
      kind: 'full-repository',
      negativeProof: 'selected-graph-only',
      observedWorktreeCommit: '0123456789abcdef0123456789abcdef01234567',
      project: 'repo',
      reusedEquivalentSnapshot: false,
      rootComponents: 1,
    } as const;
    expect(complete({projectCoverage})).toBe(true);
    expect(complete({projectCoverage: {...projectCoverage, kind: 'project'}})).toBe(false);
    expect(complete({projectCoverage: {...projectCoverage, completeness: 'partial'}})).toBe(false);
    expect(complete({freshness: 'stale'})).toBe(false);
    expect(complete({warnings: ['Graph traversal reached a configured result limit.']})).toBe(false);
  });

  it('has no file without a use in another file, and none for a module', () => {
    expect(uses(incoming([edge('calls', 'src/target.ts', 4)])).files).toEqual([]);
    expect(uses(incoming([edge('imports', 'src/a.ts', 1)]), 'module').files).toEqual([]);
  });
});
