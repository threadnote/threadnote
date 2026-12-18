/**
 * Recognizes a known test-runner invocation in a shell command line and reduces it to the runner, repo-relative
 * targets and a whole-suite flag. The command line itself, environment assignments, wrappers, flags and flag values are
 * parsed and discarded; only the recognized shape leaves this module.
 *
 * Recognition fails closed:
 * - Segments may be joined only by `&&`, `;` or a newline. Exactly one segment may run a test runner and it must be the
 *   last one, so the shell exit status belongs to it. Earlier segments may only be `export NAME=VALUE`. Pipes,
 *   `||`, background jobs, subshells, command substitution, heredocs and unresolved variables yield no recognition.
 * - A directory change is refused, because the host reports the directory after a successful command but before a failed
 *   one. The exception is exactly `cd <literal absolute path> && <one runner call>`: `splitLeadingDirectory` returns
 *   that path, and the caller must use it instead of the reported directory.
 * - An unknown wrapper option yields no recognition, because it may change the directory (`env --chdir=/other`).
 * - A name or selection filter yields no recognition, because a record cannot say that only part of a target ran.
 * - Flags match by normalized name, so `--name=value`, kebab-case aliases and Go's `--name` and `-test.name` spellings
 *   are filters too. Outside Go, a single-dash group such as `-vk` is read letter by letter, getopt-style.
 * - An unknown flag or short letter yields no recognition, because it may be a filter.
 * - Every stored target must consist of conservative path, pattern, pytest node or Bazel label characters, or the run
 *   yields no recognition.
 * - A run is whole-suite only from the worktree root, without targets or scope-changing flags.
 * - `compound_command.ts` reads the commands that this grammar refuses. Such a run never has a known exit status.
 * - A run is `inexact` unless every word of the command is known to leave the executed tests and their result alone, so a
 *   new option, launcher or wrapper is inexact until a `neutral` list names it.
 */

import {Array as EffectArray, Option} from 'effect';
import * as EffectString from 'effect/String';

const TEST_RUNNERS = [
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
  return typeof value === 'string' && EffectArray.contains(TEST_RUNNERS, value);
}

export interface RecognizedTestRun {
  readonly runner: TestRunner;
  readonly targets: readonly string[];
  readonly wholeSuite: boolean;
  /**
   * The command has a part that the other fields do not show and that can change which tests run or whether they pass.
   * Two such commands with equal fields can be different, so an inexact run or command is never proof.
   */
  readonly inexact?: true;
}

export interface Word {
  readonly value: string;
  /** The word contains an unquoted or double-quoted parameter expansion and cannot be resolved statically. */
  readonly dynamic: boolean;
  /** The word has an unquoted character, such as a glob or a brace, that can be an error in zsh. */
  readonly expands: boolean;
  /** A quote or an escape comes before an unquoted `NAME=`, so the shell reads the word as a command or an argument. */
  readonly quoted: boolean;
}

export type Operator = ';' | '\n' | '&&' | '||' | '|';

type Piece =
  | {readonly kind: 'word'; readonly word: Word}
  | {readonly kind: 'separator'; readonly operator: Operator}
  /** The redirection without blanks, such as `2>&1` or `>file`, or `HEREDOC_TEXT`. */
  | {readonly kind: 'redirection'; readonly text: string};

export const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const MAXIMUM_COMMAND_LENGTH = 16_384;
/** Path and glob characters only: no `=`, `:`, `@`, whitespace, quotes, URL schemes or shell syntax. */
const PATH_TARGET = /^[A-Za-z0-9._\-+/*?[\]{},]+$/;
const PYTEST_NODE = /^(?:::[A-Za-z0-9_\-.[\]]+)+$/;
const BAZEL_LABEL = /^(?:\/\/)?[A-Za-z0-9._\-+/]*(?::[A-Za-z0-9._\-+/*]+)?$/;

/**
 * `cd`, one absolute path word and `&&`, matched as raw text because the tokenizer drops quoting, escapes and
 * redirections. The word is wholly unquoted without characters that any shell expands, single-quoted or double-quoted.
 */
const LEADING_DIRECTORY = /^[ \t]*cd[ \t]+(?:(\/[A-Za-z0-9._\-+/,@%:]*)|'(\/[^'\n]*)'|"(\/[^"$`\\!\n]*)")[ \t]*&&/;

/**
 * Split exactly `cd <literal absolute path> && <one segment>` into the directory and the remaining command. Any other
 * form returns `undefined`, and `recognizeTestRun` then refuses its `cd` segment. `..` is refused because the shell
 * resolves it before symbolic links.
 */
export function splitLeadingDirectory(
  command: string,
): {readonly directory: string; readonly command: string} | undefined {
  const match = LEADING_DIRECTORY.exec(command);
  if (match === null) return undefined;
  const directory = match[1] ?? match[2] ?? match[3];
  if (EffectArray.contains(EffectString.split('/')(directory), '..')) return undefined;
  const rest = sliceText(command, match[0].length);
  const pieces = tokenize(rest);
  if (pieces === undefined || EffectArray.some(pieces, piece => piece.kind === 'separator')) return undefined;
  return {directory, command: rest};
}

/** Recognize a test run; `cwd` and `worktreeRoot` are absolute, canonical POSIX paths. */
export function recognizeTestRun(command: string, cwd: string, worktreeRoot: string): RecognizedTestRun | undefined {
  const pieces = tokenize(command);
  if (pieces === undefined) return undefined;
  const segments: Word[][] = [[]];
  for (const piece of pieces) {
    if (piece.kind === 'word') segments[segments.length - 1].push(piece.word);
    else if (piece.kind === 'separator') {
      if (piece.operator === '|' || piece.operator === '||') return undefined;
      segments.push([]);
    } else if (piece.text === HEREDOC_TEXT) return undefined;
  }
  const nonEmpty = EffectArray.filter(segments, segment => segment.length > 0);
  if (nonEmpty.length === 0) return undefined;
  const root = normalizeAbsolute(worktreeRoot);
  const directory = normalizeAbsolute(cwd);
  if (root === undefined || directory === undefined) return undefined;
  for (const segment of nonEmpty.slice(0, -1)) {
    const exported = segment.slice(1);
    if (
      segment[0].value !== 'export' ||
      exported.length === 0 ||
      !EffectArray.every(exported, word => ASSIGNMENT.test(word.value))
    ) {
      return undefined;
    }
  }
  const segment = nonEmpty[nonEmpty.length - 1];
  const invocation = stripPrefix(segment);
  const recognized = recognizeLiteralInvocation(invocation);
  if (recognized === undefined) return undefined;
  // These runners read the configuration in their working directory, which the record does not keep.
  if (directory !== root && JAVASCRIPT_RUNNERS.has(recognized.runner)) return undefined;
  const run = finish(recognized, directory, root);
  if (run === undefined) return undefined;
  const exact =
    isPlainCommand(command) &&
    isNeutralLauncher(segment, invocation) &&
    isExactInvocation(recognized, run, directory, root);
  return exact ? run : {...run, inexact: true};
}

/** Whether the words of one pipeline stage are a test run that this module can name. */
export const isTestInvocation = (words: readonly Word[]): boolean =>
  recognizeLiteralInvocation(stripPrefix(words)) !== undefined;

/** The run of one stage of a compound command. Unlike `recognizeTestRun`, it accepts every directory of the worktree. */
export function recognizeCompoundRun(
  words: readonly Word[],
  cwd: string,
  worktreeRoot: string,
): RecognizedTestRun | undefined {
  const recognized = recognizeLiteralInvocation(stripPrefix(words));
  const run = recognized === undefined ? undefined : finish(recognized, cwd, worktreeRoot);
  return run === undefined ? undefined : {...run, inexact: true};
}

/** The invocation, unless the shell decides one of its targets. */
function recognizeLiteralInvocation(words: readonly Word[]): RecognizedInvocation | undefined {
  const recognized = recognizeInvocation(words);
  return recognized === undefined || EffectArray.some(recognized.words, word => word.dynamic) ? undefined : recognized;
}

/**
 * Whether the shell splits the command at blanks and changes nothing else: no quote, escape, expansion, pattern, comment,
 * second command or redirection. Output may go to `/dev/null` or to one stream, because that cannot fail.
 */
const isPlainCommand = (command: string) =>
  /^[A-Za-z0-9_\-./:,+= \t]*$/u.test(
    EffectString.replace(/[ \t](?:2>&1|[12]?>[ \t]?\/dev\/null)(?=[ \t]|$)/gu, '')(command),
  );

/**
 * Launchers that run the project's own binary and pass every later word to it. Any other prefix can change the package,
 * directory or environment, or read an option of the runner as its own.
 */
const NEUTRAL_LAUNCHERS = new Set(['', 'npx', 'bunx', 'bun x', 'npm exec --', 'pnpm exec']);

function isNeutralLauncher(segment: readonly Word[], invocation: readonly Word[]): boolean {
  const launcher = segment.slice(0, segment.length - invocation.length);
  return (
    // A binary named by its path is not the one that the runner name finds.
    segment[launcher.length] === invocation[0] &&
    NEUTRAL_LAUNCHERS.has(
      EffectArray.join(
        EffectArray.map(launcher, word => word.value),
        ' ',
      ),
    )
  );
}

/** Whether the recorded fields say everything that the options, targets and directory say. */
function isExactInvocation(
  invocation: RecognizedInvocation,
  run: RecognizedTestRun,
  cwd: string,
  root: string,
): boolean {
  if (!invocation.neutral || invocation.narrowed) return false;
  if (endsWith(invocation.runner, '-test-script')) return true;
  // A subdirectory can have its own configuration, module or workspace.
  if (cwd !== root) return false;
  return EffectArray.every(invocation.words, ({value}) => {
    // An option parser can read these words as the value of a switch or as standard input.
    if (/^(?:true|false|-)$/u.test(value)) return false;
    const target = normalizeTarget(invocation.targetKind, value, cwd, root);
    if (invocation.targetKind === 'go-package')
      return target === WHOLE_WORKTREE ? run.wholeSuite : target !== undefined;
    return target === value || (value === '//...' && run.wholeSuite);
  });
}

interface RecognizedInvocation {
  readonly runner: TestRunner;
  /** Raw positional target candidates in command order. */
  readonly words: readonly Word[];
  /**
   * An extra script argument or a flag that changed the root, configuration, project or package may have narrowed the
   * run, so no target-free run is the whole suite.
   */
  readonly narrowed: boolean;
  /** The runner reads every word as this module does, and every option is in the `neutral` list of its runner. */
  readonly neutral: boolean;
  readonly targetKind: 'bazel-label' | 'go-package' | 'path';
}

function finish(invocation: RecognizedInvocation, cwd: string, root: string): RecognizedTestRun | undefined {
  const shaped = shapeRun(invocation, cwd, root);
  if (shaped === undefined) return undefined;
  return EffectArray.every(shaped.targets, target => isStorableTarget(invocation.targetKind, target))
    ? shaped
    : undefined;
}

function isStorableTarget(kind: RecognizedInvocation['targetKind'], target: string): boolean {
  if (kind === 'bazel-label') return startsWith(target, '//') && BAZEL_LABEL.test(target);
  if (PATH_TARGET.test(target)) return true;
  if (kind !== 'path') return false;
  const nodeSeparator = indexOfText(target, '::');
  return (
    nodeSeparator > 0 &&
    PATH_TARGET.test(sliceText(target, 0, nodeSeparator)) &&
    PYTEST_NODE.test(sliceText(target, nodeSeparator))
  );
}

function shapeRun(invocation: RecognizedInvocation, cwd: string, root: string): RecognizedTestRun | undefined {
  const directory = repoRelative(cwd, root);
  if (directory === undefined) return undefined;
  const targets: string[] = [];
  let whole = false;
  for (const word of invocation.words) {
    const target = normalizeTarget(invocation.targetKind, word.value, cwd, root);
    if (target === WHOLE_WORKTREE) whole = true;
    else if (target !== undefined && !EffectArray.contains(targets, target)) targets.push(target);
  }
  if (invocation.words.length > 0) {
    // Every candidate was dropped: the run is about something this record cannot name.
    if (targets.length === 0 && !whole) return undefined;
    // A scope flag may change which files the targets collect, so a target cannot prove that a file ran.
    if (targets.length > 0 && invocation.narrowed) return undefined;
    return {runner: invocation.runner, targets, wholeSuite: targets.length === 0 && !invocation.narrowed};
  }
  if (invocation.targetKind === 'bazel-label') return undefined;
  if ((directory !== '' || invocation.targetKind === 'go-package') && invocation.narrowed) return undefined;
  if (invocation.targetKind === 'go-package') {
    // `go test` without packages tests only the package in the current directory.
    return {runner: invocation.runner, targets: [directory === '' ? '.' : directory], wholeSuite: false};
  }
  if (directory !== '') return {runner: invocation.runner, targets: [directory], wholeSuite: false};
  return {runner: invocation.runner, targets: [], wholeSuite: !invocation.narrowed};
}

const WHOLE_WORKTREE = '\u0000whole-worktree';
const JAVASCRIPT_RUNNERS: ReadonlySet<TestRunner> = new Set(['vitest', 'jest', 'bun-test']);

function normalizeTarget(
  kind: RecognizedInvocation['targetKind'],
  raw: string,
  cwd: string,
  root: string,
): string | undefined {
  if (kind === 'bazel-label') return normalizeBazelLabel(raw, cwd, root);
  if (kind === 'go-package') return normalizeGoPackage(raw, cwd, root);
  const nodeSeparator = indexOfText(raw, '::');
  const filePart = nodeSeparator >= 0 ? sliceText(raw, 0, nodeSeparator) : raw;
  const node = nodeSeparator >= 0 ? sliceText(raw, nodeSeparator) : '';
  if (!PATH_TARGET.test(filePart) || (node !== '' && !PYTEST_NODE.test(node))) return undefined;
  const relative = repoRelative(resolvePath(cwd, filePart), root);
  if (relative === undefined) return undefined;
  if (relative === '') return node === '' ? WHOLE_WORKTREE : undefined;
  return `${relative}${node}`;
}

/** Only directory-relative package patterns (`.`, `./x`, `../x`, optionally `/...`) are kept. */
function normalizeGoPackage(raw: string, cwd: string, root: string): string | undefined {
  if (!PATH_TARGET.test(raw)) return undefined;
  if (raw !== '.' && raw !== './...' && !startsWith(raw, './') && !startsWith(raw, '../')) return undefined;
  const recursive = raw === './...' || endsWith(raw, '/...');
  const pathPart = recursive ? sliceText(raw, 0, raw.length - 4) || '.' : raw;
  const relative = repoRelative(resolvePath(cwd, pathPart), root);
  if (relative === undefined) return undefined;
  if (relative === '') return recursive ? WHOLE_WORKTREE : '.';
  return recursive ? `${relative}/...` : relative;
}

function normalizeBazelLabel(raw: string, cwd: string, root: string): string | undefined {
  if (!BAZEL_LABEL.test(raw) || raw === '' || raw === '//') return undefined;
  if (startsWith(raw, '//')) return raw === '//...' ? WHOLE_WORKTREE : raw;
  const packageDirectory = repoRelative(cwd, root);
  if (packageDirectory === undefined) return undefined;
  const label = startsWith(raw, ':') ? `${packageDirectory}${raw}` : joinRelative(packageDirectory, raw);
  return label === '...' ? WHOLE_WORKTREE : `//${label}`;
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

export function normalizeAbsolute(path: string): string | undefined {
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
export function stripPrefix(segment: readonly Word[]): readonly Word[] {
  let words = segment;
  for (let guard = 0; guard < 16; guard += 1) {
    while (words.length > 0 && ASSIGNMENT.test(words[0].value)) words = words.slice(1);
    const next = stripWrapper(words);
    if (next === words) return words;
    words = next;
  }
  return words;
}

interface WrapperOptions {
  /** Options whose value follows as a separate word, attached to a single-letter option or after `=`. */
  readonly valued: readonly string[];
  /** Options known to take no separate value. */
  readonly booleans: readonly string[];
}

/** Only options that keep the working directory and still run the command once belong here. */
const ENV_OPTIONS: WrapperOptions = {valued: ['-u', '--unset'], booleans: ['-i', '--ignore-environment']};
const PLAIN_OPTIONS: WrapperOptions = {valued: [], booleans: ['-p']};
const NICE_OPTIONS: WrapperOptions = {valued: ['-n', '--adjustment'], booleans: []};
const TIMEOUT_OPTIONS: WrapperOptions = {
  valued: ['-s', '--signal', '-k', '--kill-after'],
  booleans: ['--foreground', '-v', '--verbose'],
};
const PACKAGE_OPTIONS: WrapperOptions = {
  valued: ['-p', '--package'],
  booleans: [
    '-y',
    '--yes',
    '--no',
    '--no-install',
    '--bun',
    '-q',
    '--quiet',
    '-s',
    '--silent',
    '--offline',
    '--prefer-offline',
  ],
};
const PROJECT_RUN_OPTIONS: WrapperOptions = {
  valued: ['--with', '--extra', '--group', '--package', '-p'],
  booleans: [
    '-m',
    '--module',
    '--frozen',
    '--locked',
    '--no-sync',
    '--offline',
    '--isolated',
    '--active',
    '--all-extras',
    '--all-groups',
    '--dev',
    '--no-dev',
    '-q',
    '--quiet',
    '-v',
    '--verbose',
  ],
};

const RUNNER_BINARIES = new Set(['bazel', 'bazelisk', 'jest', 'py.test', 'pytest', 'vitest']);

/** The one place that names the interpreter: check-self-contained.ts allows these labels only here. */
export function isPythonCommand(name: string): boolean {
  switch (name) {
    case 'python':
    case 'python3':
      return true;
    default:
      return false;
  }
}

function stripWrapper(words: readonly Word[]): readonly Word[] {
  const head = words[0]?.value;
  if (head === undefined) return words;
  switch (head) {
    case 'env':
      return skipOptions(words.slice(1), ENV_OPTIONS);
    case 'time':
    case 'command':
    case 'nohup':
    case 'exec':
      return skipOptions(words.slice(1), PLAIN_OPTIONS);
    case 'nice':
      return skipOptions(words.slice(1), NICE_OPTIONS);
    case 'timeout': {
      const rest = skipOptions(words.slice(1), TIMEOUT_OPTIONS);
      return rest.slice(1);
    }
    case 'npx':
    case 'bunx':
    case 'pnpx':
      return skipOptions(words.slice(1), PACKAGE_OPTIONS);
    case 'uv':
    case 'poetry':
    case 'pipenv':
      return words[1]?.value === 'run' ? skipOptions(words.slice(2), PROJECT_RUN_OPTIONS) : words;
    case 'bun':
      if (words[1]?.value === 'x') return skipOptions(words.slice(2), PACKAGE_OPTIONS);
      return words[1]?.value === '--bun' && words[2] !== undefined && RUNNER_BINARIES.has(words[2].value)
        ? words.slice(2)
        : words;
    case 'npm':
      return words[1]?.value === 'exec' || words[1]?.value === 'x'
        ? skipOptions(words.slice(2), PACKAGE_OPTIONS)
        : words;
    case 'pnpm':
    case 'yarn':
      if (words[1]?.value === 'exec' || words[1]?.value === 'dlx') return skipOptions(words.slice(2), PACKAGE_OPTIONS);
      return words[1] !== undefined && RUNNER_BINARIES.has(words[1].value) ? words.slice(1) : words;
    default: {
      if (isPythonCommand(head))
        return words[1]?.value === '-m' && words[2]?.value === 'pytest' ? words.slice(2) : words;
      const slash = lastIndexOfText(head, '/');
      if (slash >= 0 && RUNNER_BINARIES.has(sliceText(head, slash + 1))) {
        return [{...words[0], value: sliceText(head, slash + 1)}, ...words.slice(1)];
      }
      return words;
    }
  }
}

/** The words after the wrapper options, or no words when an option is unknown. */
function skipOptions(words: readonly Word[], options: WrapperOptions): readonly Word[] {
  let index = 0;
  while (index < words.length) {
    const value = words[index].value;
    if (value === '--') return words.slice(index + 1);
    if (ASSIGNMENT.test(value)) {
      index += 1;
      continue;
    }
    if (!startsWith(value, '-') || value === '-') break;
    const name = startsWith(value, '--') ? EffectString.split('=')(value)[0] : sliceText(value, 0, 2);
    if (EffectArray.contains(options.valued, name)) index += value === name ? 2 : 1;
    else if (EffectArray.contains(options.booleans, value)) index += 1;
    else return [];
  }
  return words.slice(index);
}

interface FlagGrammar extends WrapperOptions {
  /** Flags that narrow the run by name, tag, shard, change set or failure history; any value form refuses the run. */
  readonly filters: readonly string[];
  /** Flags that change the root, configuration, project or package. */
  readonly scopes: readonly string[];
  /**
   * Options that change neither which tests run nor whether they pass, in their exact spelling and, for a valued option,
   * as `--name=value` with each safe value. Leave an option out when in doubt.
   */
  readonly neutral: readonly string[];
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
    '--mode',
    '--maxWorkers',
    '--minWorkers',
    '--testTimeout',
    '--hookTimeout',
    '--bail',
    '--retry',
    '--sequence.seed',
    '--coverage.provider',
    '--coverage.reporter',
    '--coverage.include',
    '--coverage.exclude',
    '--coverage.reportsDirectory',
  ],
  booleans: [
    '--run',
    '--coverage',
    '--coverage.enabled',
    '--silent',
    '--passWithNoTests',
    '--no-file-parallelism',
    '--update',
    '-u',
    '--globals',
    '--allowOnly',
    '--no-color',
    '--hideSkippedTests',
    '--logHeapUsage',
    '--isolate',
    '--no-isolate',
  ],
  filters: ['-t', '--testNamePattern', '--shard', '--changed', '--related', '--exclude'],
  scopes: ['-c', '--config', '-r', '--root', '--dir', '--project', '--workspace', '--mode'],
  neutral: ['--run', '--no-color', '--reporter=default', '--reporter=verbose', '--reporter=dot', '--reporter=json'],
};
const JEST_FLAGS: FlagGrammar = {
  valued: [
    '-c',
    '--config',
    '--selectProjects',
    '--reporters',
    '-w',
    '--maxWorkers',
    '--rootDir',
    '--roots',
    '--testTimeout',
    '--coverageDirectory',
    '--coverageReporters',
    '--outputFile',
    '--env',
    '--seed',
  ],
  booleans: [
    '--bail',
    '-b',
    '--ci',
    '--coverage',
    '--collectCoverage',
    '-i',
    '--runInBand',
    '--silent',
    '--verbose',
    '--passWithNoTests',
    '--detectOpenHandles',
    '--forceExit',
    '--no-cache',
    '--json',
    '--no-watchman',
    '-u',
    '--updateSnapshot',
    '--colors',
    '--logHeapUsage',
  ],
  filters: [
    '-t',
    '--testNamePattern',
    '--shard',
    '--testPathPattern',
    '--testPathIgnorePatterns',
    '-o',
    '--onlyChanged',
    '--lastCommit',
    '--changedSince',
    '--findRelatedTests',
    '--onlyFailures',
    '-f',
  ],
  scopes: ['-c', '--config', '--selectProjects', '--rootDir', '--roots', '--projects'],
  neutral: ['--silent', '--verbose', '--colors'],
};
const BUN_TEST_FLAGS: FlagGrammar = {
  valued: [
    '--timeout',
    '--preload',
    '--reporter',
    '--reporter-outfile',
    '--rerun-each',
    '--coverage-reporter',
    '--coverage-dir',
    '--cwd',
    '--config',
    '-c',
  ],
  booleans: ['--coverage', '--bail', '--todo', '--update-snapshots', '-u', '--silent', '--concurrent'],
  filters: ['-t', '--test-name-pattern', '--only'],
  scopes: ['--cwd', '--config', '-c'],
  neutral: [],
};
const PYTEST_FLAGS: FlagGrammar = {
  valued: [
    '-c',
    '-p',
    '-o',
    '-n',
    '-W',
    '--override-ini',
    '--rootdir',
    '--maxfail',
    '--junitxml',
    '--confcutdir',
    '--basetemp',
    '--durations',
    '--tb',
    '--cov',
    '--cov-report',
    '--cov-config',
    '--log-level',
    '--import-mode',
    '--dist',
    '--timeout',
  ],
  booleans: [
    '-q',
    '-qq',
    '-v',
    '-vv',
    '-vvv',
    '-x',
    '-s',
    '-l',
    '-ra',
    '-rA',
    '--exitfirst',
    '--no-header',
    '--disable-warnings',
    '--strict-markers',
    '--showlocals',
  ],
  filters: [
    '-k',
    '-m',
    '--deselect',
    '--ignore',
    '--ignore-glob',
    '--lf',
    '--last-failed',
    '--sw',
    '--stepwise',
    '--sw-skip',
    '--stepwise-skip',
    '--co',
    '--collect-only',
  ],
  scopes: ['-c', '-o', '--override-ini', '--rootdir', '--confcutdir', '--pyargs'],
  neutral: [
    '-q',
    '-qq',
    '-v',
    '-vv',
    '-vvv',
    '-ra',
    '-rA',
    '--no-header',
    '--tb=auto',
    '--tb=long',
    '--tb=short',
    '--tb=line',
    '--tb=native',
    '--tb=no',
  ],
};
const GO_TEST_FLAGS: FlagGrammar = {
  valued: [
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
    '-ldflags',
    '-gcflags',
    '-mod',
  ],
  booleans: ['-v', '-race', '-cover', '-short', '-json', '-failfast', '-x', '-benchmem', '-trimpath'],
  filters: ['-run', '-skip', '-bench', '-list'],
  scopes: ['-C'],
  neutral: ['-v'],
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
    '--profile',
    '--target-dir',
    '--color',
    '--message-format',
    '-Z',
    '--config',
  ],
  booleans: [
    '--release',
    '--all-features',
    '--no-default-features',
    '--workspace',
    '--all',
    '--no-fail-fast',
    '-q',
    '--quiet',
    '-v',
    '--verbose',
    '--locked',
    '--frozen',
    '--offline',
  ],
  filters: ['--test', '--bin', '--example', '--bench', '--lib', '--doc', '--bins', '--tests', '--exclude'],
  scopes: ['-p', '--package', '--manifest-path'],
  neutral: [
    '--workspace',
    '--all',
    '-q',
    '--quiet',
    '-v',
    '--verbose',
    '--color=auto',
    '--color=always',
    '--color=never',
  ],
};
const BAZEL_TEST_FLAGS: FlagGrammar = {
  valued: [
    '--config',
    '--define',
    '--test_env',
    '--test_output',
    '--test_timeout',
    '--runs_per_test',
    '--remote_header',
    '--remote_cache',
    '--remote_executor',
    '--disk_cache',
    '--jobs',
    '-j',
    '--action_env',
    '--host_action_env',
    '--repo_env',
    '--copt',
    '--platforms',
    '--bazelrc',
  ],
  booleans: [
    '--keep_going',
    '-k',
    '--verbose_failures',
    '--nocache_test_results',
    '--build_tests_only',
    '--nobuild_tests_only',
    '--test_verbose_timeout_warnings',
  ],
  filters: ['--test_filter', '--test_tag_filters', '--test_size_filters', '--test_lang_filters', '--test_arg'],
  scopes: ['--config', '--define', '--platforms', '--bazelrc'],
  neutral: ['--verbose_failures', '--test_output=summary', '--test_output=errors', '--test_output=all'],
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
      const run = positional('vitest', rest, VITEST_FLAGS, 'path');
      // After an option, a plain first word can still be a subcommand such as `list`.
      return run !== undefined && /^[a-z]+$/u.test(run.words[0]?.value ?? '') ? {...run, neutral: false} : run;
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
      return bazelTest(words.slice(1));
    case 'bazelisk': {
      const run = bazelTest(words.slice(1));
      // Bazelisk can select another Bazel version.
      return run === undefined ? undefined : {...run, neutral: false};
    }
    case 'bun':
      if (second === 'test') return positional('bun-test', words.slice(2), BUN_TEST_FLAGS, 'path');
      if (second === 'run' && words[2]?.value === 'bazel') {
        const rest = words[3]?.value === '--' ? words.slice(4) : words.slice(3);
        const run = bazelTest(rest);
        // The package script can add options.
        return run === undefined ? undefined : {...run, neutral: false};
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
): RecognizedInvocation | undefined {
  const flags = flagSets(runner, grammar);
  const targets: Word[] = [];
  let narrowed = false;
  let neutral = true;
  let index = 0;
  let optionsEnded = false;
  let optionAfterTarget = false;
  while (index < words.length) {
    const word = words[index];
    const value = word.value;
    index += 1;
    if (!optionsEnded && value === '--') {
      optionsEnded = true;
      // Vitest ignores the files after it and runs the whole suite.
      neutral = false;
      continue;
    }
    if (runner === 'go-test' && value === '-args') return undefined;
    // A negative target pattern excludes part of the run.
    if (targetKind === 'bazel-label' && (startsWith(value, '-/') || startsWith(value, '-:'))) return undefined;
    if (optionsEnded || !startsWith(value, '-') || value === '-') {
      targets.push(word);
      // Go ends the package list at the first option after a package.
      if (runner === 'go-test' && optionAfterTarget) neutral = false;
      continue;
    }
    optionAfterTarget = targets.length > 0;
    const equals = indexOfText(value, '=');
    const name = flagKey(runner, equals >= 0 ? sliceText(value, 0, equals) : value);
    if (flags.filters.has(name)) return undefined;
    if (flags.scopes.has(name)) narrowed = true;
    const spelled = flags.valued.has(name) && equals < 0 ? `${value}=${words[index]?.value ?? ''}` : value;
    if (!EffectArray.contains(grammar.neutral, spelled)) neutral = false;
    if (flags.booleans.has(name)) continue;
    if (flags.valued.has(name)) {
      if (equals < 0) index += 1;
      continue;
    }
    // Go flags are single-dash words, so only other runners group single-letter flags.
    if (runner === 'go-test' || startsWith(value, '--')) return undefined;
    const group = shortGroup(value, flags);
    if (group === undefined) return undefined;
    if (group.scoped) narrowed = true;
    if (group.valueFollows) index += 1;
  }
  return {runner, words: targets, narrowed, neutral, targetKind};
}

/**
 * Read `-abc` getopt-style: boolean letters continue, a valued letter takes the rest of the group or the next word, and
 * a filter or unknown letter refuses the run.
 */
function shortGroup(
  group: string,
  flags: FlagSets,
): {readonly scoped: boolean; readonly valueFollows: boolean} | undefined {
  let scoped = false;
  for (let letter = 1; letter < group.length; letter += 1) {
    const flag = `-${group[letter]}`;
    if (flags.scopes.has(flag)) scoped = true;
    if (flags.valued.has(flag)) return {scoped, valueFollows: letter === group.length - 1};
    if (!flags.booleans.has(flag)) return undefined;
  }
  return {scoped, valueFollows: false};
}

interface FlagSets {
  readonly valued: ReadonlySet<string>;
  readonly booleans: ReadonlySet<string>;
  readonly filters: ReadonlySet<string>;
  readonly scopes: ReadonlySet<string>;
}

const FLAG_SETS = new Map<FlagGrammar, FlagSets>();

function flagSets(runner: TestRunner, grammar: FlagGrammar): FlagSets {
  const cached = FLAG_SETS.get(grammar);
  if (cached !== undefined) return cached;
  const normalize = (list: readonly string[]) => new Set(EffectArray.map(list, flag => flagKey(runner, flag)));
  const sets: FlagSets = {
    valued: normalize(grammar.valued),
    booleans: normalize(grammar.booleans),
    filters: normalize(grammar.filters),
    scopes: normalize(grammar.scopes),
  };
  FLAG_SETS.set(grammar, sets);
  return sets;
}

/** Go accepts `--name` and `-test.name`; long flags also match their kebab-case or differently cased aliases. */
function flagKey(runner: TestRunner, flag: string): string {
  let name = flag;
  if (runner === 'go-test') {
    if (startsWith(name, '--')) name = sliceText(name, 1);
    if (startsWith(name, '-test.')) name = `-${sliceText(name, 6)}`;
  }
  if (!startsWith(name, '--')) return name;
  return `--${EffectString.toLowerCase(EffectString.replaceAll('-', '')(sliceText(name, 2)))}`;
}

const CARGO_HARNESS_FILTERS = ['--skip', '--exact', '--ignored', '--list'];

function cargoTest(words: readonly Word[]): RecognizedInvocation | undefined {
  const separator = Option.getOrElse(
    EffectArray.findFirstIndex(words, word => word.value === '--'),
    () => -1,
  );
  const own = separator >= 0 ? words.slice(0, separator) : words;
  const harness = separator >= 0 ? words.slice(separator + 1) : [];
  const parsed = positional('cargo-test', own, CARGO_TEST_FLAGS, 'path');
  if (parsed === undefined) return undefined;
  // Without --workspace, a workspace root tests only its root package; positional arguments are name filters.
  const workspace = EffectArray.some(own, word => word.value === '--workspace' || word.value === '--all');
  const harnessFilter = EffectArray.some(
    harness,
    word =>
      !startsWith(word.value, '-') ||
      EffectArray.contains(CARGO_HARNESS_FILTERS, EffectString.split('=')(word.value)[0]),
  );
  if (parsed.words.length > 0 || harnessFilter) return undefined;
  return {...parsed, narrowed: parsed.narrowed || !workspace, neutral: parsed.neutral && separator < 0};
}

function bazelTest(words: readonly Word[]): RecognizedInvocation | undefined {
  let index = 0;
  // Startup options precede the command and always use the `--name=value` form.
  while (index < words.length && startsWith(words[index].value, '--')) index += 1;
  if (words[index]?.value !== 'test') return undefined;
  const startup = index > 0;
  const parsed = positional('bazel-test', words.slice(index + 1), BAZEL_TEST_FLAGS, 'bazel-label');
  return startup && parsed !== undefined ? {...parsed, narrowed: true} : parsed;
}

function packageScript(
  manager: 'bun' | 'npm' | 'pnpm' | 'yarn',
  words: readonly Word[],
): RecognizedInvocation | undefined {
  let index = 0;
  let scoped = false;
  while (index < words.length && startsWith(words[index].value, '-')) {
    scoped = true;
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
    narrowed: scoped || extra.length > 0,
    // Only npm and pnpm know `run-script`.
    neutral: command !== 'run-script' || manager === 'npm' || manager === 'pnpm',
    targetKind: 'path',
  };
}

/**
 * The character after `$` in a plain `$NAME`. Every other form, such as `$'...'`, `${...}` or `$[...]`, has its own
 * quoting rules, so a word or segment could end elsewhere.
 */
const PLAIN_PARAMETER = /^[A-Za-z0-9_]$/;
/** The complete word after `>&` or `<&`; any other word is a file name. */
const DUPLICATED_DESCRIPTOR = /^(?:\d+|-)(?=[ \t\n;&|]|$)/;

const HEREDOC_TEXT = '<<';
const HEREDOC = /^<<[ \t]*(?:([A-Za-z0-9_]+)|'([A-Za-z0-9_]+)'|"([A-Za-z0-9_]+)")(?=[ \t\n;&|<>]|$)/;

/** A minimal POSIX shell word splitter that refuses every construct it cannot resolve statically. */
export function tokenize(command: string): readonly Piece[] | undefined {
  if (command.length > MAXIMUM_COMMAND_LENGTH) return undefined;
  const pieces: Piece[] = [];
  let value = '';
  let dynamic = false;
  let expands = false;
  let quoted = false;
  let started = false;
  let index = 0;
  let heredoc: {readonly delimiter: string; readonly literal: boolean; readonly lineEnd: number} | undefined;
  const flush = () => {
    if (started) pieces.push({kind: 'word', word: {value, dynamic, expands, quoted}});
    value = '';
    dynamic = false;
    expands = false;
    quoted = false;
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
      pieces.push({kind: 'separator', operator: character});
      index += 1;
      if (character === '\n' && heredoc !== undefined) {
        // A quoted or escaped newline moves the start of the body.
        if (index !== heredoc.lineEnd + 1) return undefined;
        const end = skipHeredocBody(command, index, heredoc.delimiter, heredoc.literal);
        if (end === undefined) return undefined;
        index = end;
        heredoc = undefined;
      }
      continue;
    }
    if (character === '&') {
      if (next === '&') {
        flush();
        pieces.push({kind: 'separator', operator: '&&'});
        index += 2;
        continue;
      }
      if (next === '>') {
        flush();
        const begin = index + (command[index + 2] === '>' ? 3 : 2);
        const consumed = skipRedirectionTarget(command, begin);
        if (consumed === undefined) return undefined;
        pieces.push(redirection(command, index, consumed));
        index = consumed;
        continue;
      }
      // A background job's status is not the command's status.
      return undefined;
    }
    if (character === '|' && next !== '&') {
      flush();
      pieces.push({kind: 'separator', operator: next === '|' ? '||' : '|'});
      index += next === '|' ? 2 : 1;
      continue;
    }
    if (character === '|' || character === '(' || character === ')' || character === '`') return undefined;
    if (character === '>' || character === '<') {
      if (started && !/^\d+$/.test(value)) flush();
      const begin = index - value.length;
      value = '';
      dynamic = false;
      expands = false;
      quoted = false;
      started = false;
      if (character === '<' && next === '<') {
        const opening = heredoc === undefined ? HEREDOC.exec(sliceText(command, index)) : null;
        if (opening === null) return undefined;
        heredoc = {
          delimiter: opening[1] ?? opening[2] ?? opening[3],
          literal: opening[1] === undefined,
          lineEnd: indexOfFrom(command, '\n', index),
        };
        pieces.push({kind: 'redirection', text: HEREDOC_TEXT});
        index += opening[0].length;
        continue;
      }
      let cursor = index + 1;
      if (command[cursor] === '>' || command[cursor] === '|') cursor += 1;
      if (command[cursor] === '&') {
        const descriptor = DUPLICATED_DESCRIPTOR.exec(sliceText(command, cursor + 1));
        if (descriptor === null) return undefined;
        index = cursor + 1 + descriptor[0].length;
        pieces.push(redirection(command, begin, index));
        continue;
      }
      const consumed = skipRedirectionTarget(command, cursor);
      if (consumed === undefined) return undefined;
      pieces.push(redirection(command, begin, consumed));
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
      quoted ||= !ASSIGNMENT.test(value);
      value += next;
      started = true;
      index += 2;
      continue;
    }
    if (character === "'") {
      const end = indexOfFrom(command, "'", index + 1);
      if (end < 0) return undefined;
      quoted ||= !ASSIGNMENT.test(value);
      value += sliceText(command, index + 1, end);
      started = true;
      index = end + 1;
      continue;
    }
    if (character === '"') {
      quoted ||= !ASSIGNMENT.test(value);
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
          const literal = command[cursor + 1] === '"';
          if (!literal && !PLAIN_PARAMETER.test(command[cursor + 1] ?? '')) return undefined;
          dynamic ||= !literal;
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
      if (!PLAIN_PARAMETER.test(next ?? '')) return undefined;
      dynamic = true;
    }
    if ((character === '{' || character === '}') && !started && (next === undefined || next === ' ')) return undefined;
    if (character === '!' && !started && (next === undefined || next === ' ')) return undefined;
    if (includesText('*?[~^#{}', character) || (character === '=' && !started)) expands = true;
    value += character;
    started = true;
    index += 1;
  }
  if (heredoc !== undefined) return undefined;
  flush();
  return pieces;
}

const redirection = (command: string, start: number, end: number): Piece => ({
  kind: 'redirection',
  text: EffectString.replace(/[ \t]+/gu, '')(sliceText(command, start, end)),
});

/** The index after the line that closes a heredoc. The shell expands the body of a heredoc with a bare delimiter. */
function skipHeredocBody(command: string, start: number, delimiter: string, literal: boolean): number | undefined {
  let cursor = start;
  while (cursor < command.length) {
    const newline = indexOfFrom(command, '\n', cursor);
    const end = newline < 0 ? command.length : newline;
    const line = sliceText(command, cursor, end);
    if (line === delimiter) return newline < 0 ? end : end + 1;
    if (!literal && /[\\`]|\$[^A-Za-z0-9_ ]/u.test(line)) return undefined;
    cursor = end + 1;
  }
  return undefined;
}

/** Skip whitespace and one redirection target word; refuse a dynamic, quoted, escaped or missing target. */
function skipRedirectionTarget(command: string, start: number): number | undefined {
  let cursor = start;
  while (command[cursor] === ' ' || command[cursor] === '\t') cursor += 1;
  // zsh reads `>!` as an overwrite of the next word.
  if (command[cursor] === '!') return undefined;
  const begin = cursor;
  while (cursor < command.length && !includesText(' \t\n;&|<>()', command[cursor])) {
    if (includesText('$`"\'\\', command[cursor])) {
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
