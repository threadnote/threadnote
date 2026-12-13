import {describe, expect, it} from 'vitest';
import {codeGraphProjectScopeDisclosure} from '@threadnote/graph/query/scope';
import {contextBriefGraphWarningGaps} from '@threadnote/context/planner';

describe('context brief graph warning gaps', () => {
  it('ignores the scope disclosure of a project graph and keeps real query warnings', () => {
    expect(contextBriefGraphWarningGaps([codeGraphProjectScopeDisclosure('editor')])).toEqual([]);
    expect(
      contextBriefGraphWarningGaps([
        codeGraphProjectScopeDisclosure('editor'),
        'Graph traversal reached its elapsed-time budget; results are partial.',
      ]),
    ).toEqual(['graph-evidence-partial', 'graph-query-warning']);
  });
});
