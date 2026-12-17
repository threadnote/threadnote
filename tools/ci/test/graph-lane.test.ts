import {Array as EffectArray} from 'effect';
import {describe, expect, it} from 'vitest';
import {isGraphTest, withoutGraphTargets} from '../graph-lane.mjs';

const target = (label: string, entries: readonly string[], kind = 'test') => ({entries, kind, label});

describe('graph lane', () => {
  it('names graph tests and keeps memory, recall and brief tests', () => {
    for (const path of [
      'packages/graph/test/unit/watcher.test.ts',
      'apps/threadnote/test/unit/code-graph.store.test.ts',
      'apps/threadnote/test/unit/mcp-code-graph-progress.test.ts',
      'apps/threadnote/test/unit/semantic-runtime.test.ts',
      'apps/threadnote/test/unit/context-prefinish.test.ts',
    ])
      expect(isGraphTest(path), path).toBe(true);
    for (const path of [
      'packages/context/test/unit/health-semantic.test.ts',
      'packages/recall/test/unit/vector-index.test.ts',
      'apps/threadnote/test/unit/recall-semantic-preflight.test.ts',
      'apps/threadnote/test/unit/context-brief-graph-evidence.test.ts',
      'apps/threadnote/test/unit/workflow-automation-graph.test.ts',
      'apps/threadnote/test/unit/manager-worksets.test.ts',
      'apps/threadnote/test/unit/manifest.worksets.test.ts',
      'apps/threadnote/test/integration/cli.prefinish-hook.test.ts',
    ])
      expect(isGraphTest(path), path).toBe(false);
  });

  it('drops only test targets whose test files are all graph tests', () => {
    const inventory = [
      target('//packages/graph:test', ['packages/graph/test/unit/watcher.test.ts']),
      target('//app:mixed', ['app/test/code-graph.a.test.ts', 'app/test/memory.test.ts']),
      target('//app:memory', ['app/test/memory.test.ts']),
      target('//packages/graph:build', ['packages/graph/test/unit/watcher.test.ts'], 'action'),
      target('//:typecheck', []),
    ];
    const selected = EffectArray.map(inventory, ({label}) => label);
    expect(withoutGraphTargets({inventory, selected})).toEqual([
      '//app:mixed',
      '//app:memory',
      '//packages/graph:build',
      '//:typecheck',
    ]);
  });
});
