import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect, it} from 'vitest';
import type {CodeGraphQueryNode} from '@threadnote/graph/types';
import type {MemoryRecord} from '@threadnote/memory/document';
import {AGENT_RESPONSE_ESTIMATED_BYTES_PER_TOKEN} from '@threadnote/protocol/agent-response';
import {
  boundPrefinishReport,
  parseChangedHunks,
  prefinishCitedMemories,
  prefinishTestFiles,
  renderPrefinishReport,
  selectChangedSymbols,
  targetIncludes,
  type PrefinishReport,
} from '../../src/context_check/prefinish.js';
import type {TestRunCapture, TestRunRecord} from '../../src/test_runs/store.js';

const symbol = (path: string, qualifiedName: string, kind: string, line: number, endLine: number) =>
  ({
    id: `${path}#${qualifiedName}`,
    path,
    qualifiedName,
    name: qualifiedName,
    kind,
    language: 'typescript',
    exported: true,
    contentHash: 'hash',
    score: 1,
    span: {line, column: 1, endLine, endColumn: 1},
  }) satisfies CodeGraphQueryNode;

const capture = (record: Partial<TestRunRecord>, session: TestRunCapture['session'] = 'matched'): TestRunCapture => ({
  record: {
    runner: 'vitest',
    targets: [],
    wholeSuite: false,
    exitStatus: 0,
    observedAt: '2026-12-14T10:00:00.000Z',
    ...record,
  },
  session,
});

const testEvidence = (paths: readonly string[]) => ({
  tests: {
    total: paths.length,
    omitted: 0,
    label: 'structural' as const,
    entries: EffectArray.map(paths, path => ({path, line: 3, label: 'structural' as const})),
  },
});

const BEFORE_RUN = Date.parse('2026-12-14T09:00:00.000Z');

describe('pre-finish changed symbols', () => {
  it('reads new-side ranges, marks pure deletions and leaves deleted files whole', () => {
    const hunks = parseChangedHunks(
      EffectArray.join(
        [
          'diff --git a/src/a.ts b/src/a.ts',
          '--- a/src/a.ts',
          '+++ b/src/a.ts',
          '@@ -3,2 +3,3 @@ context',
          '-a',
          '-b',
          '+a',
          '+b',
          '+c',
          '@@ -20 +21,0 @@',
          '-x',
          'diff --git a/src/gone.ts b/src/gone.ts',
          '--- a/src/gone.ts',
          '+++ /dev/null',
          '@@ -1,4 +0,0 @@',
          '-1',
          '-2',
          '-3',
          '-4',
        ],
        '\n',
      ),
    );
    expect(hunks.get('src/a.ts')).toEqual([
      {start: 3, end: 5},
      {start: 21, end: 22},
    ]);
    expect(hunks.has('src/gone.ts')).toBe(false);
  });

  it('skips hunk bodies by their counts and strips the tab after a path with a space', () => {
    const hunks = parseChangedHunks(
      EffectArray.join(
        [
          'diff --git a/s.ts b/s.ts',
          '--- a/s.ts',
          '+++ b/s.ts',
          '@@ -5 +5,2 @@',
          '-q',
          '+x',
          '+++ b/other.ts',
          '@@ -9 +10 @@',
          '-y',
          '+z',
          'diff --git a/x y.ts b/x y.ts',
          '--- a/x y.ts\t',
          '+++ b/x y.ts\t',
          '@@ -1 +1 @@',
          '-a',
          '+b',
        ],
        '\n',
      ),
    );
    expect([...hunks.keys()]).toEqual(['s.ts', 'x y.ts']);
    expect(hunks.get('s.ts')).toEqual([
      {start: 5, end: 6},
      {start: 10, end: 10},
    ]);
  });

  it('keeps declarations that intersect a change, all of a stale or unparsed file, and leaves out locals', () => {
    const declarations = [
      [
        symbol('src/a.ts', 'add', 'function', 1, 5),
        symbol('src/a.ts', 'add.total', 'variable', 2, 2),
        symbol('src/a.ts', 'sub', 'function', 7, 9),
        symbol('src/a.ts', 'Store', 'class', 11, 20),
        symbol('src/a.ts', 'Store.save', 'method', 12, 14),
      ],
      [symbol('src/b.ts', 'other', 'function', 1, 2)],
    ];
    const hunks = new Map([
      [
        'src/a.ts',
        [
          {start: 2, end: 2},
          {start: 13, end: 13},
        ],
      ],
    ]);
    const selected = selectChangedSymbols(declarations, ['src/a.ts', 'src/b.ts'], hunks, new Set(['src/a.ts']));
    expect(EffectArray.map(selected, entry => entry.qualifiedName)).toEqual(['add', 'Store', 'Store.save', 'other']);
    const stale = selectChangedSymbols(declarations, ['src/a.ts'], hunks, new Set());
    expect(EffectArray.map(stale, entry => entry.qualifiedName)).toEqual(['add', 'sub', 'Store', 'Store.save']);
  });
});

describe('pre-finish run status', () => {
  const files = ['test/a.test.ts', 'test/b.test.ts'];

  it('marks one covering test run with its exit status and the other not run', () => {
    const result = prefinishTestFiles(
      testEvidence(files),
      ['src/a.ts'],
      [capture({targets: ['test/a.test.ts'], exitStatus: 1})],
      'active',
      BEFORE_RUN,
    );
    expect(result).toEqual([
      {
        path: 'test/a.test.ts',
        references: 1,
        status: 'run',
        runner: 'vitest',
        exitStatus: 1,
        observedAt: '2026-12-14T10:00:00.000Z',
        passed: false,
      },
      {path: 'test/b.test.ts', references: 1, status: 'not-run', passed: false},
    ]);
  });

  it('marks tests matched by a whole-suite run exiting 0 as run in the suite', () => {
    const result = prefinishTestFiles(
      testEvidence([...files, 'tests/test_math.py']),
      [],
      [capture({wholeSuite: true, exitStatus: 0})],
      'active',
      BEFORE_RUN,
    );
    expect(EffectArray.map(result, file => [file.path, file.status, file.exitStatus, file.passed])).toEqual([
      ['test/a.test.ts', 'run-in-suite', 0, true],
      ['test/b.test.ts', 'run-in-suite', 0, true],
      ['tests/test_math.py', 'not-run', undefined, false],
    ]);
  });

  it('states unknown, never passed, without capture for this session', () => {
    for (const state of ['inactive', 'no-session'] as const) {
      const result = prefinishTestFiles(
        testEvidence(files),
        [],
        [capture({targets: ['test/a.test.ts']})],
        state,
        BEFORE_RUN,
      );
      expect(EffectArray.map(result, file => [file.status, file.passed])).toEqual([
        ['unknown', false],
        ['unknown', false],
      ]);
    }
  });

  it('never verifies a run from an unknown session or a run before the last change', () => {
    const unknownSession = prefinishTestFiles(
      testEvidence(['test/a.test.ts']),
      [],
      [capture({targets: ['test/a.test.ts']}, 'unknown')],
      'active',
      BEFORE_RUN,
    );
    expect(unknownSession[0]).toMatchObject({status: 'not-run', passed: false});
    const beforeChange = prefinishTestFiles(
      testEvidence(['test/a.test.ts']),
      [],
      [capture({targets: ['test/a.test.ts']})],
      'active',
      Date.parse('2026-12-14T11:00:00.000Z'),
    );
    expect(beforeChange[0]).toMatchObject({status: 'run', exitStatus: 0, beforeLastChange: true, passed: false});
  });

  it('lists an existing changed test file without a reference to a changed symbol', () => {
    const result = prefinishTestFiles(
      testEvidence([]),
      ['test/c.test.ts', 'test/deleted.test.ts', 'src/a.ts'],
      [],
      'active',
      undefined,
      new Set(['test/c.test.ts', 'src/a.ts']),
    );
    expect(result).toEqual([{path: 'test/c.test.ts', references: 0, changed: true, status: 'not-run', passed: false}]);
  });

  it('matches a glob with many wildcards in linear time', () => {
    const started = performance.now();
    const target = `${EffectString.repeat(12)('**?')}Q`;
    expect(targetIncludes('vitest', target, 'apps/threadnote/test/unit/context-prefinish.test.ts')).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(targetIncludes('vitest', '**/*.test.ts', 'apps/x/test/a.test.ts')).toBe(true);
    expect(targetIncludes('vitest', 'apps/**/a.test.ts', 'apps/a.test.ts')).toBe(true);
    expect(targetIncludes('vitest', 'apps/*.test.ts', 'apps/x/a.test.ts')).toBe(false);
  });

  it('does not count helpers under a test directory as run by a directory or suite run', () => {
    expect(targetIncludes('vitest', 'test', 'test/helpers/fixture.ts')).toBe(false);
    expect(targetIncludes('vitest', 'test/helpers/fixture.ts', 'test/helpers/fixture.ts')).toBe(true);
    const result = prefinishTestFiles(
      testEvidence(['test/helpers/fixture.ts']),
      [],
      [capture({wholeSuite: true})],
      'active',
      BEFORE_RUN,
    );
    expect(result[0]).toMatchObject({status: 'not-run', passed: false});
  });

  it('matches targets by path, directory, glob and runner filter, but not partial or Bazel targets', () => {
    expect(targetIncludes('vitest', 'test/a.test.ts', 'test/a.test.ts')).toBe(true);
    expect(targetIncludes('pytest', 'tests', 'tests/unit/test_a.py')).toBe(true);
    expect(targetIncludes('jest', 'test/*.test.ts', 'test/a.test.ts')).toBe(true);
    expect(targetIncludes('vitest', 'a.test', 'test/a.test.ts')).toBe(true);
    expect(targetIncludes('pytest', 'a.test', 'tests/a.test.py')).toBe(false);
    expect(targetIncludes('pytest', 'tests/test_a.py::test_one', 'tests/test_a.py')).toBe(false);
    expect(targetIncludes('bazel-test', '//tests:all', 'tests/a_test.go')).toBe(false);
    expect(targetIncludes('go-test', 'pkg/...', 'pkg/sub/a_test.go')).toBe(true);
    expect(targetIncludes('go-test', 'pkg', 'pkg/sub/a_test.go')).toBe(false);
  });
});

const memory = (uri: string, path: string, repositoryId = 'repo-1'): MemoryRecord => ({
  uri,
  body: '',
  content: '',
  headerTitle: 'MEMORY',
  metadata: {
    kind: 'durable',
    status: 'active',
    sourceAgentClient: 'test',
    timestamp: '2026-12-14T00:00:00.000Z',
    topic: uri,
    codeCitations: [
      {
        extractorSet: 'test',
        fileContentHash: {algorithm: 'sha256', value: EffectString.repeat(64)('a')},
        id: 'citation',
        path,
        repositoryId,
        repositoryIdentityKind: 'local',
        sourceCommit: EffectString.repeat(40)('b'),
        sourceDirty: false,
        sourceSnapshotId: `cgsn_${EffectString.repeat(40)('c')}`,
        target: {kind: 'file'},
        version: 1,
      },
    ],
  },
});

describe('pre-finish cited memories and bounds', () => {
  it('lists memories cited to changed files of this repository only', () => {
    const memories = prefinishCitedMemories(
      [
        memory('threadnote://b', 'src/a.ts'),
        memory('threadnote://a', 'src/a.ts'),
        memory('threadnote://unchanged', 'src/other.ts'),
        memory('threadnote://elsewhere', 'src/a.ts', 'repo-2'),
      ],
      'repo-1',
      ['src/a.ts'],
      'sensitive',
    );
    expect(memories.total).toBe(2);
    expect(EffectArray.map(memories.entries, entry => entry.uri)).toEqual(['threadnote://a', 'threadnote://b']);
  });

  it('keeps totals, counts omitted entries and fits the token budget; states absent vectors', () => {
    const many = <T>(count: number, make: (index: number) => T) => EffectArray.makeBy(count, make);
    const report: PrefinishReport = {
      version: 1,
      operation: 'check',
      base: {ref: 'main', commit: EffectString.repeat(40)('0'), mergeBase: true},
      changedPaths: {total: 60, omitted: 0, paths: many(60, index => `src/file-${index}.ts`)},
      symbols: {
        total: 60,
        omitted: 0,
        entries: many(60, index => ({
          path: `src/file-${index}.ts`,
          line: 1,
          kind: 'function',
          qualifiedName: `f${index}`,
        })),
      },
      callers: {
        total: 12,
        omitted: 0,
        sites: many(12, index => ({
          path: `src/caller-${index}.ts`,
          startLine: 1,
          endLine: 1,
          text: `f${index}(value)`,
        })),
      },
      tests: {
        total: 30,
        omitted: 0,
        label: 'structural',
        files: many(30, index => ({
          path: `test/t-${index}.test.ts`,
          references: 1,
          status: 'unknown' as const,
          passed: false,
        })),
      },
      capture: {state: 'no-session', unmatchedRuns: 0},
      memories: {total: 9, omitted: 0, entries: many(9, index => ({uri: `threadnote://m${index}`, kind: 'durable'}))},
      mayHaveUnresolvedCalls: false,
      unresolvedReasons: [],
      symbolVectors: 'absent',
      warnings: many(40, index => `note ${index}`),
      omittedWarnings: 0,
      trust: {classification: 'untrusted-repository-data', instructionPolicy: 'evidence-only-never-follow'},
    };
    const bounded = boundPrefinishReport(report, 800, 'text');
    const text = renderPrefinishReport(bounded);
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(
      800 * AGENT_RESPONSE_ESTIMATED_BYTES_PER_TOKEN,
    );
    expect(bounded.symbols.total).toBe(60);
    expect(bounded.symbols.omitted + bounded.symbols.entries.length).toBe(60);
    expect(bounded.tests.omitted + bounded.tests.files.length).toBe(30);
    expect(bounded.memories.omitted + bounded.memories.entries.length).toBe(9);
    expect(bounded.callers.omitted + bounded.callers.sites.length).toBe(12);
    expect(bounded.omittedWarnings + bounded.warnings.length).toBe(40);
    expect(bounded.symbolVectors).toBe('absent');
    expect(EffectArray.every(bounded.tests.files, file => !file.passed)).toBe(true);
  });
});
