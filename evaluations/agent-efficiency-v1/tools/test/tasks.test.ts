import {describe, expect, test} from 'bun:test';
import {ARMS, type RepositoryConfig} from '../lib/common.ts';
import {passToPassCandidates} from '../lib/workspace.ts';
import {
  categorize,
  classifyFile,
  issueLeaksPatch,
  quotas,
  runSchedule,
  sampledOrder,
  sanitizeIssueText,
  seedFromCommit,
} from '../lib/tasks.ts';

const vscodeRoots = ['src/vs/', 'extensions/'];

describe('category rule (protocol 4.3)', () => {
  test('three or more non-test files are cross-file', () => {
    const files = ['src/vs/editor/a.ts', 'src/vs/editor/b.ts', 'src/vs/editor/c.ts'];
    expect(categorize(vscodeRoots, files).category).toBe('cross-file');
  });

  test('two top-level source directories are cross-file', () => {
    const result = categorize(vscodeRoots, ['src/vs/editor/a.ts', 'src/vs/workbench/b.ts']);
    expect(result).toEqual({category: 'cross-file', topLevelDirectories: ['src/vs/editor', 'src/vs/workbench']});
  });

  test('one or two files in one top-level directory are local', () => {
    expect(categorize(vscodeRoots, ['src/vs/editor/a.ts', 'src/vs/editor/x/b.ts']).category).toBe('local');
    expect(categorize(vscodeRoots, ['extensions/git/src/a.ts']).topLevelDirectories).toEqual(['extensions/git']);
  });

  test('test files never count as source', () => {
    const repo = {testFiles: ['**/test/**', '**/*.test.ts'], excludedFiles: ['**/*.md', 'build/**']};
    expect(classifyFile(repo, 'src/vs/base/test/common/a.test.ts')).toBe('test');
    expect(classifyFile(repo, 'src/vs/base/test/common/fixtures/README.md')).toBe('test');
    expect(classifyFile(repo, 'build/lib/x.ts')).toBe('excluded');
    expect(classifyFile(repo, 'src/vs/base/common/a.ts')).toBe('source');
  });
});

describe('sampling (protocol 4.4 and 5)', () => {
  const ids = Array.from({length: 40}, (_, i) => `vscode#${1000 + i}`);
  const seed = seedFromCommit('0123456789abcdef0123456789abcdef01234567');

  test('the order depends only on the seed and the task IDs', () => {
    const order = sampledOrder(seed, ids);
    expect(sampledOrder(seed, [...ids].reverse())).toEqual(order);
    expect(sampledOrder(seed, ids.slice(0, 20))).toEqual(order.filter(id => ids.slice(0, 20).includes(id)));
    expect(sampledOrder(seedFromCommit('ffff'), ids)).not.toEqual(order);
    expect([...order].sort()).toEqual([...ids].sort());
  });

  test('the seed is SHA-256 of the commit ID', () => {
    expect(seedFromCommit('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  test('the repository quota keeps the ratio of the totals', () => {
    const totals = {crossFileTasks: 12, localTasks: 6};
    expect(quotas({...totals, tasksPerRepository: 18}, 'a')).toEqual({'cross-file': 12, local: 6});
    expect(quotas({...totals, tasksPerRepository: 9}, 'a')).toEqual({'cross-file': 6, local: 3});
    expect(quotas({...totals, quotas: {a: {crossFile: 4, local: 2}}}, 'a')).toEqual({'cross-file': 4, local: 2});
  });

  test('the schedule keeps the arms of a block next to each other, in a varied order', () => {
    const schedule = runSchedule(seed, ids.slice(0, 18), 3, ARMS);
    expect(schedule).toHaveLength(18 * 3 * ARMS.length);
    expect(runSchedule(seed, ids.slice(0, 18), 3, [...ARMS].reverse())).toEqual(schedule);
    const firstArms = new Set<string>();
    for (let i = 0; i < schedule.length; i += ARMS.length) {
      const block = schedule.slice(i, i + ARMS.length);
      expect(new Set(block.map(e => `${e.taskId} ${e.repetition}`)).size).toBe(1);
      expect(block.map(e => e.arm).sort()).toEqual([...ARMS].sort());
      firstArms.add(block[0].arm);
    }
    expect(firstArms.size).toBe(ARMS.length);
  });
});

describe('pass-to-pass candidates (protocol 6.4)', () => {
  const repo = {runnableTests: ['**/*.spec.ts', '**/*.test.ts']} as unknown as RepositoryConfig;
  const tree = [
    'p/core/__tests__/a.spec.ts',
    'p/core/src/parts/b.test.ts',
    'p/core/src/parts/b.ts',
    'p/core/src/other/c.test.ts',
    'p/shared/__tests__/d.spec.ts',
    'p/core/src/parts/test/node/e.test.ts',
  ];

  test('finds tests beside the file and in test folders above it, nearest first', () => {
    expect(passToPassCandidates(repo, ['p/core/src/parts/b.ts'], tree, [])).toEqual([
      'p/core/src/parts/b.test.ts',
      'p/core/src/parts/test/node/e.test.ts',
      'p/core/__tests__/a.spec.ts',
    ]);
    expect(passToPassCandidates(repo, ['p/core/src/parts/b.ts'], tree, ['p/core/src/parts/b.test.ts'], 1)).toEqual([
      'p/core/src/parts/test/node/e.test.ts',
    ]);
  });
});

describe('issue text (protocol 4.2.6 and 4.5)', () => {
  test('removes links, images and comments', () => {
    const text =
      '<!-- template -->\nSee [the docs](https://x.test/a) and ![shot](https://x.test/i.png) at https://x.test/b';
    expect(sanitizeIssueText(text)).toBe('See the docs and  at');
  });

  test('leaves no comment or tag when removing one match forms another', () => {
    expect(sanitizeIssueText('<!<!-- x -->-- y --> a')).toBe('a');
    expect(sanitizeIssueText('<<b>b>a</b>')).toBe('a');
    expect(sanitizeIssueText('a < b and c > d')).toBe('a < b and c > d');
  });

  test('keeps code and tags that are the subject of the issue', () => {
    const code = '```vue\n<template>\n  <p>{{ a }}</p>\n</template>\n```';
    expect(sanitizeIssueText(`<details><summary>Code</summary>\n\n${code}\n</details>`)).toBe(`Code\n\n${code}`);
    for (const text of ['`Ref<string>` is lost', 'If a <b and c\nthen x => y fails', '<Transition> leaks', '`a[0](b)`'])
      expect(sanitizeIssueText(text)).toBe(text);
    expect(sanitizeIssueText("`fetch('https://x.test/pull/1')`")).toBe("`fetch('[URL]')`");
  });

  test('rejects an issue that contains a patch or names exact lines', () => {
    expect(issueLeaksPatch('diff --git a/x b/x\n', [])).not.toBeNull();
    expect(issueLeaksPatch('Look at src/vs/a.ts:42', ['src/vs/a.ts'])).not.toBeNull();
    expect(issueLeaksPatch('See src/vs/a.ts#L42', ['src/vs/a.ts'])).not.toBeNull();
    expect(issueLeaksPatch('The editor crashes in src/vs/a.ts', ['src/vs/a.ts'])).toBeNull();
  });
});
