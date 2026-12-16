import {fail, matchesAny, sha256Hex, type Arm, type Category, type RepositoryConfig, type Study} from './common.ts';

export type FileClass = 'test' | 'excluded' | 'source';

/** Test files win over exclusions, so a test fixture never counts as source. */
export function classifyFile(repo: Pick<RepositoryConfig, 'testFiles' | 'excludedFiles'>, path: string): FileClass {
  if (matchesAny(repo.testFiles, path)) return 'test';
  if (matchesAny(repo.excludedFiles, path)) return 'excluded';
  return 'source';
}

/**
 * The top-level source directory of a path: the longest matching source root followed by the next path segment
 * (`src/vs/` + `workbench`), or the first segment when no root matches.
 */
export function topLevelDirectory(sourceRoots: readonly string[], path: string): string {
  const root = [...sourceRoots].sort((a, b) => b.length - a.length).find(r => path.startsWith(r));
  const rest = root === undefined ? path : path.slice(root.length);
  const segment = rest.split('/')[0];
  // A file directly under a root (or at the repository root) is its own directory key.
  return `${root ?? ''}${rest.includes('/') ? segment : '.'}`;
}

/** Protocol section 4.3: cross-file when the source change touches 3+ files or 2+ top-level source directories. */
export function categorize(
  sourceRoots: readonly string[],
  sourceFiles: readonly string[],
): {category: Category; topLevelDirectories: string[]} {
  const directories = [...new Set(sourceFiles.map(f => topLevelDirectory(sourceRoots, f)))].sort();
  const category: Category = sourceFiles.length >= 3 || directories.length >= 2 ? 'cross-file' : 'local';
  return {category, topLevelDirectories: directories};
}

/** Removing one match can join the text around it into a new match, so repeat until nothing changes. */
function removeAll(text: string, pattern: RegExp): string {
  let current = text;
  let previous: string;
  do {
    previous = current;
    current = current.replace(pattern, '');
  } while (current !== previous);
  return current;
}

/** HTML that only formats an issue. Other tags can be the subject of the issue, such as `<template>`. */
const FORMATTING_TAG =
  /<\/?(?:a|b|br|details|em|h[1-6]|hr|i|img|kbd|p|picture|source|strong|sub|summary|sup|u|video)(?:\s+[\w:-]+(?:=(?:"[^"]*"|'[^']*'|[^\s"'<>]+))?)*\s*\/?>/gi;

/** Comments, fenced code and inline code, in the order in which they start. */
const COMMENT_OR_CODE = /(<!--[\s\S]*?-->|```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]+`)/g;

function sanitizeOnce(text: string): string {
  return text
    .split(COMMENT_OR_CODE)
    .map((part, index) => {
      if (index % 2 === 0) {
        const withoutLinks = part.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
        return removeAll(withoutLinks, FORMATTING_TAG).replace(/https?:\/\/\S+/g, '');
      }
      // Code stays as it is, except for its addresses.
      return part.startsWith('<!--') ? '' : part.replace(/https?:\/\/[^\s'"`)<>]+/g, '[URL]');
    })
    .join('');
}

/**
 * Protocol section 4.5: the issue text with links, images, HTML comments and formatting tags removed. Code keeps its
 * tags, generics and comparisons. Removing one match can form another, so this repeats until nothing changes.
 */
export function sanitizeIssueText(text: string): string {
  let current = text.replace(/\r\n/g, '\n');
  let previous: string;
  do {
    previous = current;
    current = sanitizeOnce(current);
  } while (current !== previous);
  return current
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Protocol rule 4.2.6: the issue must not carry a patch or name exact lines of the changed files. */
export function issueLeaksPatch(issueText: string, changedNonTestFiles: readonly string[]): string | null {
  if (/^diff --git /m.test(issueText) || /^@@ -\d+(,\d+)? \+\d+(,\d+)? @@/m.test(issueText))
    return 'issue contains a patch';
  if (/^(---|\+\+\+) [ab]\//m.test(issueText)) return 'issue contains a patch';
  for (const file of changedNonTestFiles) {
    const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`${escaped}(:\\d+|#L\\d+)`).test(issueText)) return `issue names lines of ${file}`;
  }
  return null;
}

/** The rank key of a task in the sampled order: SHA-256 of the seed and the task ID. */
export function rankKey(seed: string, taskId: string): string {
  return sha256Hex(`${seed}\n${taskId}`);
}

/** Protocol section 4.4: a deterministic order of tasks that depends only on the seed and the task IDs. */
export function sampledOrder(seed: string, taskIds: readonly string[]): string[] {
  return [...taskIds]
    .map(id => ({id, key: rankKey(seed, id)}))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.id < b.id ? -1 : 1))
    .map(entry => entry.id);
}

/** The quota of one repository (protocol section 4.4): its own entry, else an equal share split by the totals. */
export function quotas(sampling: Study['sampling'], repositoryId: string): Record<Category, number> {
  if (sampling.quotas !== undefined) {
    const own = sampling.quotas[repositoryId] ?? fail(`sampling.quotas has no entry for ${repositoryId}`);
    return {'cross-file': own.crossFile, local: own.local};
  }
  if (sampling.tasksPerRepository === undefined) fail('sampling needs quotas or tasksPerRepository');
  const total = sampling.crossFileTasks + sampling.localTasks;
  const cross = Math.round((sampling.tasksPerRepository * sampling.crossFileTasks) / total);
  return {'cross-file': cross, local: sampling.tasksPerRepository - cross};
}

export interface ScheduleEntry {
  readonly index: number;
  readonly taskId: string;
  readonly repetition: number;
  readonly arm: Arm;
}

/**
 * Protocol section 5: a random permutation of (task, repetition) blocks from the seed. The arms of a block run next to
 * each other, in an order that also comes from the seed.
 */
export function runSchedule(
  seed: string,
  taskIds: readonly string[],
  repetitions: number,
  arms: readonly Arm[],
): ScheduleEntry[] {
  const blocks = taskIds.flatMap(taskId => Array.from({length: repetitions}, (_, i) => ({taskId, repetition: i + 1})));
  const ordered = blocks
    .map(block => ({...block, key: sha256Hex(`${seed}\nblock\n${block.taskId}\n${block.repetition}`)}))
    .sort((a, b) => (a.key < b.key ? -1 : 1));
  const entries: ScheduleEntry[] = [];
  for (const block of ordered) {
    const key = (arm: Arm) => sha256Hex(`${seed}\narm\n${block.taskId}\n${block.repetition}\n${arm}`);
    for (const arm of [...arms].sort((a, b) => (key(a) < key(b) ? -1 : 1))) {
      entries.push({index: entries.length + 1, taskId: block.taskId, repetition: block.repetition, arm});
    }
  }
  return entries;
}

/** The seed of protocol section 4.4: SHA-256 of the frozen protocol commit ID. */
export function seedFromCommit(commitId: string): string {
  return sha256Hex(commitId.trim().toLowerCase());
}
