/**
 * Recognizes a known test-runner invocation in a shell command line and reduces it to the runner, repo-relative
 * targets and a whole-suite flag. The command line itself, environment assignments, wrappers and name filters are
 * parsed and discarded; only the recognized shape leaves this module.
 *
 * Compound commands are recognized conservatively: segments may be joined only by `&&`, `;` or a newline, exactly one
 * segment may invoke a runner and it must be the last one (so the shell exit status belongs to it), and the earlier
 * segments may change directory only through a literal `cd <path>`. Pipes, `||`, background jobs, subshells, command
 * substitution, heredocs and unquoted variable expansion yield no recognition.
 */

import {Array as EffectArray, Option} from 'effect';
import * as EffectString from 'effect/String';

export const TEST_RUNNERS = [
  'bazel-test',
  'bun-test',
  'bun-test-script',
  'cargo-test',
  'go-test',
  'jest',
  'npm-test-script',
  'pnpm-test-script',
  'pytest',
  'vitest',
  'yarn-test-script',
] as const;

export type TestRunner = (typeof TEST_RUNNERS)[number];

export function isTestRunner(value: unknown): value is TestRunner {
  return typeof value === 'string' && (TEST_RUNNERS as readonly string[]).includes(value);
}

export interface RecognizedTestRun {
  readonly runner: TestRunner;
  readonly targets: readonly string[];
  readonly wholeSuite: boolean;
}

interface Word {
  readonly value: string;
  /** The word contains an unquoted or double-quoted parameter expansion and cannot be resolved statically. */
  readonly dynamic: boolean;
}

type Piece = {readonly kind: 'word'; readonly word: Word} | {readonly kind: 'separator'};

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const MAXIMUM_COMMAND_LENGTH = 16_384;

/** Recognize a test run; `cwd` and `worktreeRoot` are absolute POSIX paths. */
export function recognizeTestRun(command: string, cwd: string, worktreeRoot: string): RecognizedTestRun | undefined {
  if (command.length > MAXIMUM_COMMAND_LENGTH) return undefined;
  const pieces = tokenize(command);
  if (pieces === undefined) return undefined;
  const segments: Word[][] = [[]];
  for (const piece of pieces) {
    if (piece.kind === 'separator') segments.push([]);
    else segments[segments.length - 1].push(piece.word);
  }
  const nonEmpty = EffectArray.filter(segments, segment => segment.length > 0);
  if (nonEmpty.length === 0) return undefined;
  const root = normalizeAbsolute(worktreeRoot);
  let directory = normalizeAbsolute(cwd);
  if (root === undefined || directory === undefined) return undefined;
  let recognized: RecognizedInvocation | undefined;
  for (const [index, segment] of nonEmpty.entries()) {
    const invocation = recognizeInvocation(stripPrefix(segment));
    const last = index === nonEmpty.length - 1;
    if (invocation !== undefined) {
      if (!last) return undefined;
      recognized = invocation;
      continue;
    }
    if (segment[0].value === 'cd') {
      const target = segment[1];
      if (segment.length !== 2 || target.dynamic || startsWith(target.value, '~') || target.value === '-') {
        return undefined;
      }
      directory = resolvePath(directory, target.value);
    }
  }
  if (recognized === undefined) return undefined;
  if (EffectArray.some(recognized.words, word => word.dynamic)) return undefined;
  return finish(recognized, directory, root);
}

interface RecognizedInvocation {
  readonly runner: TestRunner;
  /** Raw positional targets in command order. */
  readonly words: readonly Word[];
  /** A name filter, package scope or extra script argument narrowed the run without naming a path target. */
  readonly filtered: boolean;
  readonly targetKind: 'bazel-label' | 'go-package' | 'path';
}

function finish(invocation: RecognizedInvocation, cwd: string, root: string): RecognizedTestRun | undefined {
  const targets: string[] = [];
  let dropped = false;
  for (const word of invocation.words) {
    const target = normalizeTarget(invocation.targetKind, word.value, cwd, root);
    if (target === undefined) {
      dropped = true;
      continue;
    }
    if (target === WHOLE_WORKTREE) continue;
    if (!targets.includes(target)) targets.push(target);
  }
  if (dropped && targets.length === 0) return undefined;
  return {
    runner: invocation.runner,
    targets,
    wholeSuite: targets.length === 0 && !invocation.filtered,
  };
}

const WHOLE_WORKTREE = '\u0000whole-worktree';

function normalizeTarget(
  kind: RecognizedInvocation['targetKind'],
  raw: string,
  cwd: string,
  root: string,
): string | undefined {
  if (raw === '' || startsWith(raw, '~')) return undefined;
  if (kind === 'bazel-label') return normalizeBazelLabel(raw, cwd, root);
  if (kind === 'go-package' && !startsWith(raw, '.') && !startsWith(raw, '/')) {
    // An import path or import-path pattern is not a filesystem path.
    return raw;
  }
  const recursive = kind === 'go-package' && (raw === '...' || endsWith(raw, '/...'));
  const pathPart = recursive ? sliceText(raw, 0, Math.max(0, raw.length - 4)) || '.' : raw;
  const nodeSeparator = kind === 'path' ? indexOfText(pathPart, '::') : -1;
  const filePart = nodeSeparator >= 0 ? sliceText(pathPart, 0, nodeSeparator) : pathPart;
  const node = nodeSeparator >= 0 ? sliceText(pathPart, nodeSeparator) : '';
  const relative = repoRelative(resolvePath(cwd, filePart), root);
  if (relative === undefined) return undefined;
  if (relative === '') {
    if (node !== '') return undefined;
    return recursive || filePart !== '' ? WHOLE_WORKTREE : undefined;
  }
  return `${relative}${recursive ? '/...' : ''}${node}`;
}

function normalizeBazelLabel(raw: string, cwd: string, root: string): string | undefined {
  if (startsWith(raw, '@')) return raw;
  if (startsWith(raw, '//')) return raw === '//...' ? WHOLE_WORKTREE : raw;
  const packageDirectory = repoRelative(cwd, root);
  if (packageDirectory === undefined) return undefined;
  const label = startsWith(raw, ':') ? `${packageDirectory}${raw}` : joinRelative(packageDirectory, raw);
  return label === '...' && packageDirectory === '' ? WHOLE_WORKTREE : `//${label}`;
}

function joinRelative(base: string, child: string): string {
  return base === '' ? child : `${base}/${child}`;
}

function repoRelative(absolute: string, root: string): string | undefined {
  if (absolute === root) return '';
  const prefix = root === '/' ? '/' : `${root}/`;
  return startsWith(absolute, prefix) ? sliceText(absolute, prefix.length) : undefined;
}

function resolvePath(base: string, target: string): string {
  return normalizeAbsolute(startsWith(target, '/') ? target : `${base}/${target}`) ?? base;
}

function normalizeAbsolute(path: string): string | undefined {
  if (!startsWith(path, '/')) return undefined;
  const parts: string[] = [];
  for (const part of EffectString.split('/')(path)) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return `/${EffectArray.join(parts, '/')}`;
}

/** Remove leading environment assignments and wrapper commands; never retained. */
function stripPrefix(segment: readonly Word[]): readonly Word[] {
  let words = segment;
  for (let guard = 0; guard < 16; guard += 1) {
    while (words.length > 0 && ASSIGNMENT.test(words[0].value)) words = words.slice(1);
    const next = stripWrapper(words);
    if (next === words) return words;
    words = next;
  }
  return words;
}

const RUNNER_BINARIES = new Set(['bazel', 'bazelisk', 'jest', 'py.test', 'pytest', 'vitest']);

function stripWrapper(words: readonly Word[]): readonly Word[] {
  const head = words[0]?.value;
  if (head === undefined) return words;
  switch (head) {
    case 'env':
      return skipOptions(words.slice(1), ['-u', '--unset']);
    case 'time':
    case 'command':
    case 'nohup':
    case 'exec':
      return skipOptions(words.slice(1), []);
    case 'nice':
      return skipOptions(words.slice(1), ['-n', '--adjustment']);
    case 'timeout': {
      const rest = skipOptions(words.slice(1), ['-s', '--signal', '-k', '--kill-after']);
      return rest.slice(1);
    }
    case 'npx':
    case 'bunx':
    case 'pnpx':
      return skipOptions(words.slice(1), ['-p', '--package']);
    case 'uv':
    case 'poetry':
    case 'pipenv':
      return words[1]?.value === 'run' ? skipOptions(words.slice(2), []) : words;
    case 'python':
    case 'python3':
      return words[1]?.value === '-m' && words[2]?.value === 'pytest' ? words.slice(2) : words;
    case 'bun':
      return words[1]?.value === 'x' ? skipOptions(words.slice(2), ['-p', '--package']) : words;
    case 'npm':
      return words[1]?.value === 'exec' || words[1]?.value === 'x'
        ? skipOptions(words.slice(2), ['-p', '--package'])
        : words;
    case 'pnpm':
    case 'yarn':
      if (words[1]?.value === 'exec' || words[1]?.value === 'dlx') return skipOptions(words.slice(2), []);
      return words[1] !== undefined && RUNNER_BINARIES.has(words[1].value) ? words.slice(1) : words;
    default: {
      const slash = lastIndexOfText(head, '/');
      if (slash >= 0 && RUNNER_BINARIES.has(sliceText(head, slash + 1))) {
        return [{value: sliceText(head, slash + 1), dynamic: words[0].dynamic}, ...words.slice(1)];
      }
      return words;
    }
  }
}

function skipOptions(words: readonly Word[], valued: readonly string[]): readonly Word[] {
  let index = 0;
  while (index < words.length) {
    const value = words[index].value;
    if (value === '--') return words.slice(index + 1);
    if (ASSIGNMENT.test(value)) {
      index += 1;
      continue;
    }
    if (!startsWith(value, '-') || value === '-') break;
    index += valued.includes(value) ? 2 : 1;
  }
  return words.slice(index);
}

interface FlagGrammar {
  /** Flags whose value follows as a separate word. */
  readonly valued: readonly string[];
  /** Flags that narrow the run by name, project, package or shard. */
  readonly filters: readonly string[];
}

const VITEST_FLAGS: FlagGrammar = {
  valued: [
    '-c',
    '--config',
    '-r',
    '--root',
    '--dir',
    '--reporter',
    '--outputFile',
    '--pool',
    '--environment',
    '--project',
    '--shard',
    '-t',
    '--testNamePattern',
    '--mode',
    '--maxWorkers',
    '--minWorkers',
    '--testTimeout',
    '--exclude',
  ],
  filters: ['-t', '--testNamePattern', '--project', '--shard', '--changed', '--related', '--exclude'],
};
const JEST_FLAGS: FlagGrammar = {
  valued: [
    '-c',
    '--config',
    '-t',
    '--testNamePattern',
    '--selectProjects',
    '--shard',
    '--testPathPattern',
    '--testPathIgnorePatterns',
    '--reporters',
    '-w',
    '--maxWorkers',
    '--rootDir',
    '--testTimeout',
  ],
  filters: [
    '-t',
    '--testNamePattern',
    '--selectProjects',
    '--shard',
    '--testPathPattern',
    '--testPathIgnorePatterns',
    '-o',
    '--onlyChanged',
    '--changedSince',
    '--findRelatedTests',
  ],
};
const BUN_TEST_FLAGS: FlagGrammar = {
  valued: ['-t', '--test-name-pattern', '--timeout', '--preload', '--reporter', '--reporter-outfile', '--rerun-each'],
  filters: ['-t', '--test-name-pattern', '--only'],
};
const PYTEST_FLAGS: FlagGrammar = {
  valued: [
    '-k',
    '-m',
    '-c',
    '-p',
    '-o',
    '-n',
    '--rootdir',
    '--maxfail',
    '--deselect',
    '--ignore',
    '--ignore-glob',
    '--junitxml',
    '--confcutdir',
    '--basetemp',
    '--durations',
    '--tb',
  ],
  filters: ['-k', '-m', '--deselect', '--ignore', '--ignore-glob', '--lf', '--last-failed', '--sw', '--stepwise'],
};
const GO_TEST_FLAGS: FlagGrammar = {
  valued: [
    '-run',
    '-skip',
    '-bench',
    '-benchtime',
    '-count',
    '-cpu',
    '-timeout',
    '-tags',
    '-p',
    '-parallel',
    '-coverprofile',
    '-covermode',
    '-coverpkg',
    '-o',
    '-exec',
    '-shuffle',
    '-vet',
    '-C',
  ],
  filters: ['-run', '-skip', '-bench'],
};
const CARGO_TEST_FLAGS: FlagGrammar = {
  valued: [
    '-p',
    '--package',
    '-F',
    '--features',
    '--target',
    '--manifest-path',
    '-j',
    '--jobs',
    '--test',
    '--bin',
    '--example',
    '--bench',
    '--profile',
    '--target-dir',
    '--color',
    '--message-format',
    '--exclude',
    '-Z',
    '--config',
  ],
  filters: ['-p', '--package', '--test', '--bin', '--example', '--bench', '--lib', '--doc', '--bins', '--tests'],
};
const BAZEL_TEST_FLAGS: FlagGrammar = {
  valued: ['--config', '--test_filter', '--test_output', '--jobs', '-j', '--test_tag_filters', '--remote_cache'],
  filters: ['--test_filter', '--test_tag_filters', '--test_lang_filters', '--test_size_filters'],
};

const VITEST_OTHER_COMMANDS = new Set(['bench', 'dev', 'init', 'list', 'related', 'typecheck', 'watch']);

function recognizeInvocation(words: readonly Word[]): RecognizedInvocation | undefined {
  const head = words[0]?.value;
  const second = words[1]?.value;
  switch (head) {
    case 'vitest': {
      const rest = words.slice(1);
      const subcommand = rest[0]?.value;
      if (subcommand === 'run') return positional('vitest', rest.slice(1), VITEST_FLAGS, 'path');
      // watch, dev, bench, list, related, typecheck and init are not one completed test run.
      if (subcommand !== undefined && VITEST_OTHER_COMMANDS.has(subcommand)) return undefined;
      return positional('vitest', rest, VITEST_FLAGS, 'path');
    }
    case 'jest':
      return positional('jest', words.slice(1), JEST_FLAGS, 'path');
    case 'pytest':
    case 'py.test':
      return positional('pytest', words.slice(1), PYTEST_FLAGS, 'path');
    case 'go':
      return second === 'test' ? positional('go-test', words.slice(2), GO_TEST_FLAGS, 'go-package') : undefined;
    case 'cargo':
      return second === 'test' ? cargoTest(words.slice(2)) : undefined;
    case 'bazel':
    case 'bazelisk':
      return bazelTest(words.slice(1));
    case 'bun':
      if (second === 'test') return positional('bun-test', words.slice(2), BUN_TEST_FLAGS, 'path');
      if (second === 'run' && words[2]?.value === 'bazel') {
        const rest = words[3]?.value === '--' ? words.slice(4) : words.slice(3);
        return bazelTest(rest);
      }
      return packageScript('bun', words.slice(1));
    case 'npm':
    case 'pnpm':
    case 'yarn':
      return packageScript(head, words.slice(1));
    default:
      return undefined;
  }
}

function positional(
  runner: TestRunner,
  words: readonly Word[],
  grammar: FlagGrammar,
  targetKind: RecognizedInvocation['targetKind'],
): RecognizedInvocation {
  const targets: Word[] = [];
  let filtered = false;
  let index = 0;
  let optionsEnded = false;
  while (index < words.length) {
    const word = words[index];
    const value = word.value;
    index += 1;
    if (!optionsEnded && value === '--') {
      optionsEnded = true;
      continue;
    }
    if (runner === 'go-test' && value === '-args') break;
    if (!optionsEnded && startsWith(value, '-') && value !== '-') {
      const equals = indexOfText(value, '=');
      const name = equals >= 0 ? sliceText(value, 0, equals) : value;
      if (grammar.filters.includes(name)) filtered = true;
      if (equals < 0 && grammar.valued.includes(name)) index += 1;
      continue;
    }
    targets.push(word);
  }
  return {runner, words: targets, filtered, targetKind};
}

function cargoTest(words: readonly Word[]): RecognizedInvocation {
  const separator = Option.getOrElse(
    EffectArray.findFirstIndex(words, word => word.value === '--'),
    () => -1,
  );
  const own = separator >= 0 ? words.slice(0, separator) : words;
  const parsed = positional('cargo-test', own, CARGO_TEST_FLAGS, 'path');
  // Cargo positional arguments are test-name filters, never paths.
  return {...parsed, words: [], filtered: parsed.filtered || parsed.words.length > 0};
}

function bazelTest(words: readonly Word[]): RecognizedInvocation | undefined {
  let index = 0;
  // Startup options precede the command and always use the `--name=value` form.
  while (index < words.length && startsWith(words[index].value, '--')) index += 1;
  if (words[index]?.value !== 'test') return undefined;
  const parsed = positional('bazel-test', words.slice(index + 1), BAZEL_TEST_FLAGS, 'bazel-label');
  const excluded = EffectArray.some(parsed.words, word => startsWith(word.value, '-'));
  return excluded
    ? {...parsed, words: EffectArray.filter(parsed.words, word => !startsWith(word.value, '-')), filtered: true}
    : parsed;
}

function packageScript(
  manager: 'bun' | 'npm' | 'pnpm' | 'yarn',
  words: readonly Word[],
): RecognizedInvocation | undefined {
  let index = 0;
  let filtered = false;
  while (index < words.length && startsWith(words[index].value, '-')) {
    filtered = true;
    index += 1;
  }
  const command = words[index]?.value;
  let scriptIndex: number;
  if (command === 'run' || command === 'run-script') scriptIndex = index + 1;
  else if (manager !== 'bun' && (command === 'test' || (manager !== 'yarn' && command === 't'))) scriptIndex = index;
  else return undefined;
  if (words[scriptIndex]?.value !== 'test') return undefined;
  const extra = words.slice(scriptIndex + 1);
  return {
    runner: `${manager}-test-script`,
    words: [],
    filtered: filtered || extra.length > 0,
    targetKind: 'path',
  };
}

/** A minimal POSIX shell word splitter that refuses every construct it cannot resolve statically. */
function tokenize(command: string): readonly Piece[] | undefined {
  const pieces: Piece[] = [];
  let value = '';
  let dynamic = false;
  let started = false;
  let index = 0;
  const flush = () => {
    if (started) pieces.push({kind: 'word', word: {value, dynamic}});
    value = '';
    dynamic = false;
    started = false;
  };
  while (index < command.length) {
    const character = command[index];
    const next = command[index + 1];
    if (character === ' ' || character === '\t') {
      flush();
      index += 1;
      continue;
    }
    if (character === '\n' || character === ';') {
      if (character === ';' && next === ';') return undefined;
      flush();
      pieces.push({kind: 'separator'});
      index += 1;
      continue;
    }
    if (character === '&') {
      if (next === '&') {
        flush();
        pieces.push({kind: 'separator'});
        index += 2;
        continue;
      }
      if (next === '>') {
        flush();
        const consumed = skipRedirectionTarget(command, index + (command[index + 2] === '>' ? 3 : 2));
        if (consumed === undefined) return undefined;
        index = consumed;
        continue;
      }
      // A background job's status is not the command's status.
      return undefined;
    }
    if (character === '|' || character === '(' || character === ')' || character === '`') return undefined;
    if (character === '>' || character === '<') {
      if (character === '<' && next === '<') return undefined;
      if (started && !/^\d+$/.test(value)) flush();
      value = '';
      dynamic = false;
      started = false;
      let cursor = index + 1;
      if (command[cursor] === '>' || command[cursor] === '|') cursor += 1;
      if (command[cursor] === '&') {
        cursor += 1;
        while (cursor < command.length && /[\d-]/.test(command[cursor])) cursor += 1;
        index = cursor;
        continue;
      }
      const consumed = skipRedirectionTarget(command, cursor);
      if (consumed === undefined) return undefined;
      index = consumed;
      continue;
    }
    if (character === '#' && !started) {
      while (index < command.length && command[index] !== '\n') index += 1;
      continue;
    }
    if (character === '\\') {
      if (next === '\n') {
        index += 2;
        continue;
      }
      if (next === undefined) return undefined;
      value += next;
      started = true;
      index += 2;
      continue;
    }
    if (character === "'") {
      const end = indexOfFrom(command, "'", index + 1);
      if (end < 0) return undefined;
      value += sliceText(command, index + 1, end);
      started = true;
      index = end + 1;
      continue;
    }
    if (character === '"') {
      let cursor = index + 1;
      let closed = false;
      while (cursor < command.length) {
        const inner = command[cursor];
        if (inner === '"') {
          closed = true;
          break;
        }
        if (inner === '`') return undefined;
        if (inner === '$') {
          if (command[cursor + 1] === '(') return undefined;
          dynamic = true;
        }
        if (inner === '\\' && cursor + 1 < command.length && includesText('"\\$`\n', command[cursor + 1])) {
          if (command[cursor + 1] !== '\n') value += command[cursor + 1];
          cursor += 2;
          continue;
        }
        value += inner;
        cursor += 1;
      }
      if (!closed) return undefined;
      started = true;
      index = cursor + 1;
      continue;
    }
    if (character === '$') {
      if (next === '(') return undefined;
      dynamic = true;
    }
    if ((character === '{' || character === '}') && !started && (next === undefined || next === ' ')) return undefined;
    if (character === '!' && !started && (next === undefined || next === ' ')) return undefined;
    value += character;
    started = true;
    index += 1;
  }
  flush();
  return pieces;
}

/** Skip whitespace and one redirection target word; refuse a dynamic or missing target. */
function skipRedirectionTarget(command: string, start: number): number | undefined {
  let cursor = start;
  while (command[cursor] === ' ' || command[cursor] === '\t') cursor += 1;
  const begin = cursor;
  while (cursor < command.length && !includesText(' \t\n;&|<>()', command[cursor])) {
    if (command[cursor] === '$' || command[cursor] === '`' || command[cursor] === '"' || command[cursor] === "'") {
      return undefined;
    }
    cursor += 1;
  }
  return cursor > begin ? cursor : undefined;
}

const startsWith = (value: string, prefix: string): boolean => EffectString.startsWith(prefix)(value);
const endsWith = (value: string, suffix: string): boolean => EffectString.endsWith(suffix)(value);
const includesText = (value: string, search: string): boolean => EffectString.includes(search)(value);
const sliceText = (value: string, start: number, end?: number): string => EffectString.slice(start, end)(value);
const indexOfText = (value: string, search: string): number =>
  Option.getOrElse(EffectString.indexOf(search)(value), () => -1);
const lastIndexOfText = (value: string, search: string): number =>
  Option.getOrElse(EffectString.lastIndexOf(search)(value), () => -1);
const indexOfFrom = (value: string, search: string, from: number): number => {
  const index = indexOfText(sliceText(value, from), search);
  return index < 0 ? -1 : index + from;
};
