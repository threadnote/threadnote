import {homedir} from 'node:os';
import {
  Array as EffectArray,
  Config,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Record as EffectRecord,
} from 'effect';
import * as EffectString from 'effect/String';
import {hasGlob} from '@threadnote/platform/glob';
import {isTestSourcePath} from '@threadnote/graph/test_source_path';
import type {TestRunner} from './recognizer.js';

/**
 * Test-file patterns of the JavaScript runners, read statically from the worktree root, and the fixed conventions of
 * the other runners. Configuration files are never run.
 */

const CONFIG_BYTES_LIMIT = 262_144;
/** Include and exclude globs of one configuration after brace expansion. */
const GLOB_LIMIT = 256;

const VITEST_TEST = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
/** The defaults that every jest version shares; later versions add `.mjs`, `.cjs`, `.mts` and `.cts`. */
const JEST_TEST = /(?:\.(?:test|spec)\.[jt]sx?|(?:^|\/)__tests__\/[^/]+\.[jt]sx?)$/u;
/** Jest crawls only `moduleFileExtensions`; these are in the default of every jest version. */
const JEST_EXTENSION = /\.[jt]sx?$/u;
const BUN_TEST = /[._](?:test|spec)\.[cm]?[jt]sx?$/u;
const DEFAULT_EXCLUDED = /(?:^|\/)(?:node_modules|\.git)\//u;
const PYTEST_MODULE = /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$/u;

/**
 * Where a runner's test-file patterns come from: a statically read worktree-root configuration, or the runner defaults
 * when there is no configuration. `inferred` means only that a vitest, jest or bun configuration exists but is
 * unreadable or refused; a run then matches files by `isTestSourcePath` and never proves a pass.
 */
export interface RunnerPatterns {
  readonly source: 'config' | 'default' | 'inferred';
  /** Expanded include and exclude globs of a read configuration. */
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
}

/** Patterns read for `vitest`, `jest` and `bun test`; a runner without an entry uses its default convention. */
export type RunnerScope = Partial<Readonly<Record<TestRunner, RunnerPatterns>>>;

const INFERRED: RunnerPatterns = {source: 'inferred'};
const DEFAULT: RunnerPatterns = {source: 'default'};
const JEST_DEFAULT_EXCLUDE = ['**/node_modules/**'];

export const runnerPatterns = (scope: RunnerScope, runner: TestRunner): RunnerPatterns => scope[runner] ?? DEFAULT;

const characterAt = (text: string, index: number) => Option.getOrElse(EffectString.charAt(index)(text), () => '');
const codeAt = (text: string, index: number) => Option.getOrElse(EffectString.charCodeAt(index)(text), () => -1);
const SLASH = 47;

type GlobToken = 'any' | 'any-directories' | 'one' | 'segment' | {readonly literal: number};

/**
 * Match a glob in linear time per token: `**` matches anything, `**\/` any leading directories, `*` within one path
 * segment and `?` one character other than `/`. A backtracking regular expression would let a stored target with many
 * wildcards block the process.
 */
export function globMatches(pattern: string, path: string): boolean {
  const tokens: GlobToken[] = [];
  for (let index = 0; index < pattern.length; index += 1) {
    const character = characterAt(pattern, index);
    if (character === '*' && characterAt(pattern, index + 1) === '*') {
      const directories = characterAt(pattern, index + 2) === '/';
      tokens.push(directories ? 'any-directories' : 'any');
      index += directories ? 2 : 1;
    } else if (character === '*') tokens.push('segment');
    else if (character === '?') tokens.push('one');
    else tokens.push({literal: codeAt(pattern, index)});
  }
  const codes = EffectArray.makeBy(path.length, index => codeAt(path, index));
  let reach = new Uint8Array(path.length + 1);
  let next = new Uint8Array(path.length + 1);
  reach[0] = 1;
  for (const token of tokens) {
    next.fill(0);
    let earlier = false;
    for (let index = 0; index <= path.length; index += 1) {
      const here = reach[index] === 1;
      const afterSlash = index > 0 && codes[index - 1] === SLASH;
      const matched =
        token === 'any'
          ? earlier || here
          : token === 'any-directories'
            ? here || (earlier && afterSlash)
            : token === 'segment'
              ? here || (index > 0 && next[index - 1] === 1 && !afterSlash)
              : token === 'one'
                ? index > 0 && reach[index - 1] === 1 && !afterSlash
                : index > 0 && reach[index - 1] === 1 && codes[index - 1] === token.literal;
      next[index] = matched ? 1 : 0;
      earlier = earlier || here;
    }
    [reach, next] = [next, reach];
  }
  return reach[path.length] === 1;
}

/**
 * Whether the runner collects the file as a test when it runs a directory, a glob or the whole suite: by the read
 * configuration patterns, else the runner's default convention, else `isTestSourcePath`. Helpers and fixtures under a
 * test directory are not collected by a convention.
 */
export function runnerCollects(runner: TestRunner, file: string, scope: RunnerScope = {}): boolean {
  const patterns = runnerPatterns(scope, runner);
  if (patterns.source === 'inferred') return isTestSourcePath(file);
  if (patterns.include !== undefined)
    return (
      (runner !== 'jest' || JEST_EXTENSION.test(file)) &&
      EffectArray.some(patterns.include, glob => globMatches(glob, file)) &&
      !EffectArray.some(patterns.exclude ?? [], glob => globMatches(glob, file))
    );
  switch (runner) {
    case 'vitest':
      return VITEST_TEST.test(file) && !EffectArray.some(VITEST_DEFAULT_EXCLUDE, glob => globMatches(glob, file));
    case 'jest':
      return JEST_TEST.test(file) && !DEFAULT_EXCLUDED.test(file);
    case 'bun-test':
      return BUN_TEST.test(file) && !DEFAULT_EXCLUDED.test(file);
    case 'pytest':
      return PYTEST_MODULE.test(file);
    case 'go-test':
      return EffectString.endsWith('_test.go')(file);
    case 'cargo-test':
      return EffectString.endsWith('.rs')(file) && isTestSourcePath(file);
    default:
      return isTestSourcePath(file);
  }
}

const MAXIMUM_TARGET_LENGTH = 1_024;

export const directoryOf = (file: string) =>
  Option.match(EffectString.lastIndexOf('/')(file), {
    onNone: () => '.',
    onSome: index => EffectString.slice(0, index)(file),
  });

/**
 * Whether a recorded target runs the whole file. An exact path matches. A directory at a path-segment boundary and a
 * glob match only when `collects`, that is when the runner collects the file as a test. Go package targets match their
 * `_test.go` files. A pytest node id runs part of a file and a Bazel label names no file, so neither matches.
 */
export function targetIncludes(runner: TestRunner, target: string, file: string, collects: boolean): boolean {
  if (target.length === 0 || target.length > MAXIMUM_TARGET_LENGTH || runner === 'bazel-test') return false;
  if (EffectString.includes('::')(target)) return false;
  if (target === file) return true;
  if (!collects) return false;
  if (runner === 'go-test') {
    const directory = directoryOf(file);
    if (!EffectString.endsWith('/...')(target)) return directory === target;
    const root = EffectString.slice(0, -4)(target);
    return directory === root || EffectString.startsWith(`${root}/`)(directory);
  }
  if (hasGlob(target)) return globMatches(target, file);
  return EffectString.startsWith(`${target}/`)(file);
}

export const JEST_PATTERN_SYNTAX = /[[\]()+?*{}|^$\\]/u;

/** Whether the runner reads the target as a glob or a regular expression, so that it can select other files. */
const isPatternTarget = (runner: TestRunner, target: string) =>
  hasGlob(target) || (runner === 'jest' && JEST_PATTERN_SYNTAX.test(target));

/**
 * Why a run that matched the file does not prove that it ran it, or undefined when it does. Only a JavaScript runner
 * with read or default patterns that collect the file can prove it, and only for a path, a directory or the whole
 * suite (an undefined target): the runner filters even a named file through its patterns.
 */
export function testRunProofGap(
  runner: TestRunner,
  matched: readonly (string | undefined)[],
  collects: boolean,
  scope: RunnerScope,
): 'collect' | 'config' | 'runner' | 'target' | undefined {
  if (runner !== 'vitest' && runner !== 'jest' && runner !== 'bun-test') return 'runner';
  if (runnerPatterns(scope, runner).source === 'inferred') return 'config';
  if (!collects) return 'collect';
  return EffectArray.some(matched, target => target === undefined || !isPatternTarget(runner, target))
    ? undefined
    : 'target';
}

/**
 * Whether a captured target may select a claimed target. It errs towards true: a pattern counts by the text
 * before its first special character, and a JavaScript runner matches a filter anywhere in the path.
 */
export function targetMayInclude(runner: TestRunner, captured: string, claimed: string): boolean {
  if (runner === 'bazel-test') {
    const scope = EffectString.replace(/(?:\/?\.\.\.|:(?:all|\*|all-targets))$/u, '')(bazelLabel(captured));
    return EffectString.startsWith(scope)(bazelLabel(claimed));
  }
  if (runner === 'go-test') {
    if (!EffectString.endsWith('/...')(captured)) return captured === claimed;
    return EffectString.startsWith(EffectString.slice(0, -3)(captured))(`${claimed}/`);
  }
  // A jest pattern without other syntax holds only `.`, so this expression cannot backtrack.
  if (runner === 'jest') return JEST_PATTERN_SYNTAX.test(captured) || new RegExp(captured, 'iu').test(claimed);
  const literal = EffectString.split(/[*?[{]/u)(captured)[0];
  const anywhere = runner === 'vitest' || runner === 'bun-test';
  return (anywhere ? EffectString.includes(literal) : EffectString.startsWith(literal))(claimed);
}

/** `//a/b` is short for `//a/b:b`. */
const bazelLabel = (label: string) =>
  EffectString.includes(':')(label) || EffectString.endsWith('...')(label)
    ? label
    : `${label}:${EffectArray.lastNonEmpty(EffectString.split('/')(label))}`;

type ConfigToken =
  | {readonly kind: 'string'; readonly value: string}
  | {readonly kind: 'word'; readonly value: string}
  | {readonly kind: 'other'; readonly value: string};

/** Every alternative is a bounded loop without nesting, so one pass over the text is linear. */
const CONFIG_TOKEN = /\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|"[^"\\\n]*"|'[^'\\\n]*'|`[^`\\$]*`|[\w$]+|\.\.\.|\S/uy;
/** A lone character that starts a regular expression, an escaped or unterminated string, or a template substitution. */
const REFUSED_CONFIG_CHARACTERS = new Set(['/', '"', "'", '`', '\\']);

/** Tokens of JavaScript configuration text without comments, or undefined for text this scanner refuses. */
function configTokens(text: string): readonly ConfigToken[] | undefined {
  const tokens: ConfigToken[] = [];
  CONFIG_TOKEN.lastIndex = 0;
  while (CONFIG_TOKEN.lastIndex < text.length) {
    const match = CONFIG_TOKEN.exec(text);
    if (match === null) return undefined;
    const value = match[0];
    const first = characterAt(value, 0);
    if (/\s/u.test(first) || EffectString.startsWith('//')(value) || EffectString.startsWith('/*')(value)) continue;
    if (value.length > 1 && (first === '"' || first === "'"))
      tokens.push({kind: 'string', value: EffectString.slice(1, -1)(value)});
    else if (/^[\w$]/u.test(value)) tokens.push({kind: 'word', value});
    else if (REFUSED_CONFIG_CHARACTERS.has(value)) return undefined;
    else tokens.push({kind: 'other', value});
  }
  return tokens;
}

/** The tokens of a property value, `start` inclusive and `end` exclusive; a shorthand property has no span. */
interface ValueSpan {
  readonly start: number;
  readonly end: number;
}

interface ObjectLiteral {
  readonly properties: ReadonlyMap<string, ValueSpan | undefined>;
  /** Index after the closing brace. */
  readonly end: number;
}

const OPENING = new Map([
  ['}', '{'],
  [']', '['],
  [')', '('],
]);

const isOther = (tokens: readonly ConfigToken[], index: number, value: string) => {
  const token = tokens[index];
  return token?.kind === 'other' && token.value === value;
};

const isWord = (tokens: readonly ConfigToken[], index: number, value: string) => {
  const token = tokens[index];
  return token?.kind === 'word' && token.value === value;
};

/** The index of the `,` or `}` that ends a non-empty property value, or undefined when brackets do not balance. */
function valueEnd(tokens: readonly ConfigToken[], start: number): number | undefined {
  const stack: string[] = [];
  for (let index = start; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token?.kind !== 'other') continue;
    const opening = OPENING.get(token.value);
    if (token.value === '{' || token.value === '[' || token.value === '(') stack.push(token.value);
    else if (opening !== undefined && stack.length > 0) {
      if (stack.pop() !== opening) return undefined;
    } else if ((token.value === '}' || token.value === ',') && stack.length === 0)
      return index > start ? index : undefined;
    else if (opening !== undefined) return undefined;
  }
  return undefined;
}

/**
 * An object literal of plain properties: a name or string key with `:` and a value, or a shorthand name. A computed
 * key, spread, method, accessor or repeated key makes it undefined.
 */
function objectLiteral(tokens: readonly ConfigToken[], start: number): ObjectLiteral | undefined {
  if (!isOther(tokens, start, '{')) return undefined;
  const properties = new Map<string, ValueSpan | undefined>();
  let index = start + 1;
  for (;;) {
    if (isOther(tokens, index, '}')) return {properties, end: index + 1};
    const key = tokens[index];
    if (key === undefined || key.kind === 'other' || properties.has(key.value)) return undefined;
    let next: number;
    if (isOther(tokens, index + 1, ':')) {
      const end = valueEnd(tokens, index + 2);
      if (end === undefined) return undefined;
      properties.set(key.value, {start: index + 2, end});
      next = end;
    } else if (key.kind === 'word' && (isOther(tokens, index + 1, ',') || isOther(tokens, index + 1, '}'))) {
      properties.set(key.value, undefined);
      next = index + 1;
    } else return undefined;
    index = isOther(tokens, next, ',') ? next + 1 : next;
  }
}

const DEFINE_CALLS = new Set(['defineConfig', 'defineProject']);
const DEFINE_SOURCES = new Set(['vitest/config', 'vite']);
const IMPORT_CLAUSE = new Set(['{', '}', ',', '*']);
/** An assignment, arrow function or call could compute or change a value, so none may appear in the exported object. */
const REFUSED_VALUE_TOKENS = new Set(['=', '(']);

/**
 * The exported object of a config that holds only `import` statements and then one export of an object literal:
 * `export default {…}`, `module.exports = {…}` or, for vitest, `export default defineConfig({…})` (also
 * `defineProject`) imported from `vitest/config` or `vite`. Any other statement or expression makes it undefined, and so
 * does `=`, `=>`, a call or a `__proto__` key anywhere in the object.
 */
function exportedObject(runner: 'jest' | 'vitest', tokens: readonly ConfigToken[]): ObjectLiteral | undefined {
  const defines = new Set<string>();
  let index = 0;
  while (isWord(tokens, index, 'import')) {
    if (tokens[index + 1]?.kind === 'string') index += 2;
    else {
      let from = index + 1;
      while (!(isWord(tokens, from, 'from') && tokens[from + 1]?.kind === 'string')) {
        const token = tokens[from];
        if (token === undefined || (token.kind !== 'word' && !IMPORT_CLAUSE.has(token.value))) return undefined;
        from += 1;
      }
      const source = tokens[from + 1]?.value ?? '';
      for (let name = index + 1; name < from; name += 1) {
        const token = tokens[name];
        if (
          token?.kind === 'word' &&
          DEFINE_CALLS.has(token.value) &&
          DEFINE_SOURCES.has(source) &&
          !isWord(tokens, name - 1, 'as') &&
          !isWord(tokens, name + 1, 'as')
        )
          defines.add(token.value);
      }
      index = from + 2;
    }
    if (isOther(tokens, index, ';')) index += 1;
  }
  let start: number;
  let call = false;
  if (isWord(tokens, index, 'export') && isWord(tokens, index + 1, 'default')) {
    const callee = tokens[index + 2];
    call =
      runner === 'vitest' && callee?.kind === 'word' && defines.has(callee.value) && isOther(tokens, index + 3, '(');
    start = index + (call ? 4 : 2);
  } else if (
    isWord(tokens, index, 'module') &&
    isOther(tokens, index + 1, '.') &&
    isWord(tokens, index + 2, 'exports') &&
    isOther(tokens, index + 3, '=')
  )
    start = index + 4;
  else return undefined;
  const object = objectLiteral(tokens, start);
  if (object === undefined || (call && !isOther(tokens, object.end, ')'))) return undefined;
  for (let inner = start; inner < object.end; inner += 1) {
    const token = tokens[inner];
    if (token !== undefined && (REFUSED_VALUE_TOKENS.has(token.value) || token.value === '__proto__')) return undefined;
  }
  const end = object.end + (call ? 1 : 0);
  return end + (isOther(tokens, end, ';') ? 1 : 0) === tokens.length ? object : undefined;
}

/** The strings of a value that is exactly a literal array of string literals, or undefined for any other value. */
function stringArray(tokens: readonly ConfigToken[], span: ValueSpan | undefined): readonly string[] | undefined {
  if (span === undefined || !isOther(tokens, span.start, '[') || !isOther(tokens, span.end - 1, ']')) return undefined;
  const values: string[] = [];
  for (let index = span.start + 1; index < span.end - 1; index += 2) {
    const token = tokens[index];
    if (token?.kind !== 'string') return undefined;
    values.push(token.value);
    if (index + 1 < span.end - 1 && !isOther(tokens, index + 1, ',')) return undefined;
  }
  return values;
}

const UNSUPPORTED_GLOB = /[!()[\]+@<>\\]/u;
const GLOB_LENGTH_LIMIT = 256;
const BRACE_GROUP_LIMIT = 8;
/** Characters of all include and exclude globs of one configuration after brace expansion. */
const GLOB_CHARACTERS_LIMIT = 16_384;

/**
 * The globs of a configuration pattern with a leading `./` removed and each `{a,b}` group expanded, or undefined for
 * syntax that the linear matcher does not support, a pattern over the length or brace-group limit, or an expansion over
 * the glob limit.
 */
export function expandConfigGlob(pattern: string): readonly string[] | undefined {
  if (pattern.length > GLOB_LENGTH_LIMIT) return undefined;
  const relative = EffectString.startsWith('./')(pattern) ? EffectString.slice(2)(pattern) : pattern;
  if (relative === '' || EffectString.startsWith('/')(relative) || UNSUPPORTED_GLOB.test(relative)) return undefined;
  const indexOf = (text: string, search: string) => Option.getOrElse(EffectString.indexOf(search)(text), () => -1);
  let globs: readonly string[] = [''];
  let rest = relative;
  for (let groups = 0; ; groups += 1) {
    const open = indexOf(rest, '{');
    const close = indexOf(rest, '}');
    if (open < 0) return close < 0 ? EffectArray.map(globs, glob => `${glob}${rest}`) : undefined;
    if (close < open || groups === BRACE_GROUP_LIMIT) return undefined;
    const group = EffectString.slice(open + 1, close)(rest);
    if (EffectString.includes('{')(group)) return undefined;
    const alternatives = EffectString.split(',')(group);
    if (alternatives.length * globs.length > GLOB_LIMIT) return undefined;
    const head = EffectString.slice(0, open)(rest);
    globs = EffectArray.flatMap(globs, glob =>
      EffectArray.map(alternatives, alternative => `${glob}${head}${alternative}`),
    );
    rest = EffectString.slice(close + 1)(rest);
  }
}

const expandConfigGlobs = (patterns: readonly string[]): readonly string[] | undefined => {
  const globs: string[] = [];
  for (const pattern of patterns) {
    const expanded = expandConfigGlob(pattern);
    if (expanded === undefined || globs.length + expanded.length > GLOB_LIMIT) return undefined;
    globs.push(...expanded);
  }
  return globs;
};

/** The read include and exclude globs together stay within the glob and character limits. */
const withinGlobLimits = (include: readonly string[], exclude: readonly string[]) =>
  include.length + exclude.length <= GLOB_LIMIT &&
  EffectArray.reduce([...include, ...exclude], 0, (total, glob) => total + glob.length) <= GLOB_CHARACTERS_LIMIT;

/** The union of the default excludes of vitest 3 and later, so that the defaults prove less, not more. */
const VITEST_DEFAULT_EXCLUDE = EffectArray.flatMap(
  [
    '**/node_modules/**',
    '**/dist/**',
    '**/cypress/**',
    '**/.{idea,git,cache,output,temp}/**',
    '**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build,eslint,prettier}.config.*',
  ],
  pattern => expandConfigGlob(pattern) ?? [],
);

/**
 * The only keys a readable config may hold: keys that change neither which test files run nor the exit code. Any other
 * key, including one added by a later runner version, makes the config inferred.
 */
const VITEST_TOP_LEVEL_KEYS = new Set([
  'test',
  'resolve',
  'define',
  'esbuild',
  'server',
  'css',
  'optimizeDeps',
  'ssr',
  'cacheDir',
  'envDir',
  'envPrefix',
  'json',
  'assetsInclude',
  'logLevel',
  'clearScreen',
]);
const VITEST_TEST_KEYS = new Set([
  'include',
  'exclude',
  'environment',
  'environmentOptions',
  'globals',
  'setupFiles',
  'testTimeout',
  'hookTimeout',
  'teardownTimeout',
  'coverage',
  'poolOptions',
  'alias',
  'deps',
  'server',
  'css',
  'clearMocks',
  'mockReset',
  'restoreMocks',
  'unstubEnvs',
  'unstubGlobals',
  'isolate',
  'fileParallelism',
  'maxWorkers',
  'minWorkers',
  'maxConcurrency',
  'retry',
  'silent',
  'logHeapUsage',
  'snapshotFormat',
  'snapshotSerializers',
  'env',
  'chaiConfig',
  'diff',
  'fakeTimers',
]);
const JEST_KEYS = new Set([
  'testMatch',
  'testEnvironment',
  'testEnvironmentOptions',
  'transform',
  'transformIgnorePatterns',
  'moduleNameMapper',
  'moduleDirectories',
  'modulePaths',
  'setupFiles',
  'setupFilesAfterEnv',
  'testTimeout',
  'globals',
  'clearMocks',
  'resetMocks',
  'restoreMocks',
  'resetModules',
  'injectGlobals',
  'fakeTimers',
  'verbose',
  'silent',
  'collectCoverage',
  'collectCoverageFrom',
  'coverageDirectory',
  'coveragePathIgnorePatterns',
  'coverageProvider',
  'coverageReporters',
  'coverageThreshold',
  'maxWorkers',
  'displayName',
  'cacheDirectory',
  'cache',
  'errorOnDeprecated',
  'snapshotSerializers',
  'snapshotFormat',
  'extensionsToTreatAsEsm',
  'slowTestThreshold',
]);

const onlyAllowedKeys = (keys: Iterable<string>, allowed: ReadonlySet<string>) =>
  EffectArray.every(EffectArray.fromIterable(keys), key => allowed.has(key));

/** Jest matches testMatch against absolute paths, so only a pattern that starts with `**\/` is root-independent. */
const jestPatterns = (testMatch: readonly string[]): RunnerPatterns => {
  const include = expandConfigGlobs(testMatch);
  return include !== undefined &&
    EffectArray.every(include, glob => EffectString.startsWith('**/')(glob)) &&
    withinGlobLimits(include, [])
    ? {source: 'config', include, exclude: JEST_DEFAULT_EXCLUDE}
    : INFERRED;
};

/**
 * Read the test-file patterns of a JavaScript vitest or jest config without running it. The file must have the shape
 * of `exportedObject`. The pattern is read only at `test.include` and `test.exclude` for vitest and at the top-level
 * `testMatch` for jest, and must be a literal array of string literals. A key outside the allowlists makes the config
 * inferred, and so does any other value shape.
 */
export function parseRunnerConfig(runner: 'jest' | 'vitest', text: string): RunnerPatterns {
  const tokens = configTokens(text);
  const exported = tokens === undefined ? undefined : exportedObject(runner, tokens);
  if (tokens === undefined || exported === undefined) return INFERRED;
  if (runner === 'jest')
    return !onlyAllowedKeys(exported.properties.keys(), JEST_KEYS)
      ? INFERRED
      : Option.match(Option.fromUndefinedOr(stringArray(tokens, exported.properties.get('testMatch'))), {
          onNone: () => INFERRED,
          onSome: jestPatterns,
        });
  const testSpan = exported.properties.get('test');
  const test = testSpan === undefined ? undefined : objectLiteral(tokens, testSpan.start);
  if (
    testSpan === undefined ||
    test === undefined ||
    test.end !== testSpan.end ||
    !onlyAllowedKeys(exported.properties.keys(), VITEST_TOP_LEVEL_KEYS) ||
    !onlyAllowedKeys(test.properties.keys(), VITEST_TEST_KEYS)
  )
    return INFERRED;
  const includePatterns = stringArray(tokens, test.properties.get('include'));
  const include = includePatterns === undefined ? undefined : expandConfigGlobs(includePatterns);
  const excludePatterns = test.properties.has('exclude') ? stringArray(tokens, test.properties.get('exclude')) : [];
  const exclude = excludePatterns === undefined ? undefined : expandConfigGlobs(excludePatterns);
  if (include === undefined || exclude === undefined || !withinGlobLimits(include, exclude)) return INFERRED;
  return {
    source: 'config',
    include,
    exclude: test.properties.has('exclude') ? exclude : VITEST_DEFAULT_EXCLUDE,
  };
}

const isStringArray = (value: unknown): value is readonly string[] =>
  EffectArray.isArray(value) && EffectArray.every(value, Predicate.isString);

const parseJson = Option.liftThrowable((text: string): unknown => JSON.parse(text));

/** The patterns of a jest config object from JSON: `testMatch` must be an array of strings. */
function jestObjectPatterns(value: unknown): RunnerPatterns {
  if (!Predicate.isObject(value) || !onlyAllowedKeys(EffectRecord.keys(value), JEST_KEYS)) return INFERRED;
  return isStringArray(value.testMatch) ? jestPatterns(value.testMatch) : INFERRED;
}

/** The patterns of a `jest.config.json` file. */
export const parseJestConfigJson = (text: string): RunnerPatterns =>
  Option.match(parseJson(text), {onNone: () => INFERRED, onSome: jestObjectPatterns});

/** The patterns of the `jest` key of `package.json`, or the defaults without the key. */
export const parsePackageJsonJest = (text: string): RunnerPatterns =>
  Option.match(parseJson(text), {
    onNone: () => INFERRED,
    onSome: value =>
      !Predicate.isObject(value) ? INFERRED : value.jest === undefined ? DEFAULT : jestObjectPatterns(value.jest),
  });

const CONFIG_EXTENSIONS = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'];
const CONFIG_READ_TIMEOUT = '1 second';

const optionalSetting = (name: string) =>
  Config.option(Config.String(name)).pipe(Effect.orElseSucceed(() => Option.none<string>()));

/**
 * The runner patterns read from the configuration files at the worktree root, and the latest modification time of the
 * files read. A file is read only when `lstat` reports a regular file and it opens without following a symbolic link as
 * a regular file within the size limit and within the read timeout; anything else is unreadable. A project or global
 * bunfig that may set the test table also makes `bun test` unreadable.
 */
export const readRunnerPatterns = Effect.fn('testRuns.runnerPatterns')(function* (repoRoot: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let changedAt: number | undefined;
  const at = (name: string) => path.join(repoRoot, name);
  const exists = (file: string) =>
    fs.lstat(file).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  const firstExisting = (names: readonly string[]) => Effect.findFirst(names, name => exists(at(name)));
  const read = (file: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        // Opening a FIFO for reading blocks until a writer appears, so only a regular file is opened.
        const entry = yield* fs.lstat(file);
        if (entry.type !== 'File') return Option.none<string>();
        const handle = yield* fs.open(file, {noFollow: true});
        const info = yield* handle.stat;
        const size = Number(info.size);
        if (info.type !== 'File' || size > CONFIG_BYTES_LIMIT) return Option.none<string>();
        // A short read could end inside a value, so only a read of the whole file counts.
        const content = size === 0 ? Option.some(new Uint8Array()) : yield* handle.readAlloc(CONFIG_BYTES_LIMIT + 1);
        if (!Option.exists(content, bytes => bytes.length === size)) return Option.none<string>();
        for (const time of Option.toArray(info.mtime))
          if (changedAt === undefined || time.getTime() > changedAt) changedAt = time.getTime();
        return Option.map(content, bytes => new TextDecoder().decode(bytes));
      }),
    ).pipe(
      Effect.timeoutOption(CONFIG_READ_TIMEOUT),
      Effect.map(Option.flatten),
      Effect.orElseSucceed(() => Option.none<string>()),
    );
  const named = (stems: readonly string[], extensions: readonly string[]) =>
    EffectArray.flatMap(stems, stem => EffectArray.map(extensions, extension => `${stem}.${extension}`));

  const workspace = yield* firstExisting(
    named(['vitest.workspace', 'vitest.projects'], [...CONFIG_EXTENSIONS, 'json']),
  );
  const vitestConfig = yield* firstExisting(named(['vitest.config', 'vite.config'], CONFIG_EXTENSIONS));
  const vitest: RunnerPatterns = Option.isSome(workspace)
    ? INFERRED
    : Option.isNone(vitestConfig)
      ? DEFAULT
      : Option.match(yield* read(at(vitestConfig.value)), {
          onNone: () => INFERRED,
          onSome: text => parseRunnerConfig('vitest', text),
        });

  const jestConfig = yield* firstExisting(named(['jest.config'], [...CONFIG_EXTENSIONS, 'json']));
  const jestText = Option.isSome(jestConfig)
    ? yield* read(at(jestConfig.value))
    : (yield* exists(at('package.json')))
      ? yield* read(at('package.json'))
      : Option.some('{}');
  const jest = Option.match(jestText, {
    onNone: () => INFERRED,
    onSome: text =>
      Option.isNone(jestConfig)
        ? parsePackageJsonJest(text)
        : EffectString.endsWith('.json')(jestConfig.value)
          ? parseJestConfigJson(text)
          : parseRunnerConfig('jest', text),
  });

  const home = Option.getOrElse(yield* optionalSetting('HOME'), () => homedir());
  const configHome = yield* optionalSetting('XDG_CONFIG_HOME');
  const bunfigs = [
    at('bunfig.toml'),
    path.join(home, '.bunfig.toml'),
    ...Option.toArray(Option.map(configHome, directory => path.join(directory, '.bunfig.toml'))),
  ];
  let bun: RunnerPatterns = DEFAULT;
  for (const bunfig of bunfigs)
    if (bun === DEFAULT && (yield* exists(bunfig)))
      bun = Option.match(yield* read(bunfig), {
        onNone: () => INFERRED,
        // TOML sets the test table in many forms (`[test]`, `[ "test" ]`, `test.root = …`, `["te\u0073t"]`), so any
        // word `test` or any backslash counts.
        onSome: text => (/\btest\b|\\/u.test(text) ? INFERRED : DEFAULT),
      });
  const patterns: RunnerScope = {vitest, jest, 'bun-test': bun};
  return {patterns, changedAt};
});
