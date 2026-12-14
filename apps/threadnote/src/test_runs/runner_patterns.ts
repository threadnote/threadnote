import {Array as EffectArray, Effect, FileSystem, Option, Path, Predicate, Record as EffectRecord} from 'effect';
import * as EffectString from 'effect/String';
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
const JEST_TEST = /(?:\.(?:test|spec)\.[cm]?[jt]sx?|(?:^|\/)__tests__\/[^/]+\.[cm]?[jt]sx?)$/u;
const BUN_TEST = /[._](?:test|spec)\.[cm]?[jt]sx?$/u;
const DEFAULT_EXCLUDED = /(?:^|\/)(?:node_modules|\.git)\//u;
const PYTEST_MODULE = /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$/u;

/**
 * Where a runner's test-file patterns come from: a statically read worktree-root configuration, the runner defaults
 * when there is no configuration, or `isTestSourcePath` when the configuration cannot be read or the real command is
 * unknown. Only `config` and `default` patterns can show that a JavaScript runner collected a file.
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
const VITEST_DEFAULT_EXCLUDE = ['**/node_modules/**', '**/.git/**'];
const JEST_DEFAULT_EXCLUDE = ['**/node_modules/**'];

export const runnerPatterns = (scope: RunnerScope, runner: TestRunner): RunnerPatterns => scope[runner] ?? DEFAULT;

const characterAt = (text: string, index: number) => Option.getOrElse(EffectString.charAt(index)(text), () => '');

type GlobToken = 'any' | 'any-directories' | 'one' | 'segment' | {readonly literal: string};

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
    else tokens.push({literal: character});
  }
  let reach = EffectArray.makeBy(path.length + 1, index => index === 0);
  for (const token of tokens) {
    const next = EffectArray.makeBy(path.length + 1, () => false);
    let earlier = false;
    for (let index = 0; index <= path.length; index += 1) {
      const previous = characterAt(path, index - 1);
      if (token === 'any') next[index] = earlier || reach[index] === true;
      else if (token === 'any-directories')
        next[index] = reach[index] === true || (earlier && index > 0 && previous === '/');
      else if (token === 'segment')
        next[index] = reach[index] === true || (index > 0 && next[index - 1] === true && previous !== '/');
      else if (token === 'one') next[index] = index > 0 && reach[index - 1] === true && previous !== '/';
      else next[index] = index > 0 && reach[index - 1] === true && previous === token.literal;
      earlier = earlier || reach[index] === true;
    }
    reach = next;
  }
  return reach[path.length] === true;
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
      EffectArray.some(patterns.include, glob => globMatches(glob, file)) &&
      !EffectArray.some(patterns.exclude ?? [], glob => globMatches(glob, file))
    );
  switch (runner) {
    case 'vitest':
      return VITEST_TEST.test(file) && !DEFAULT_EXCLUDED.test(file);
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

interface ConfigKey {
  readonly name: string;
  /** The key of the enclosing object, or '' for an object without one. */
  readonly parent: string;
  /** Index of the first value token, or -1 for a shorthand property. */
  readonly value: number;
}

const OPEN_ARRAY = '\u0000[';
const OPEN_CALL = '\u0000(';
const CLOSING = new Map([
  ['}', undefined],
  [']', OPEN_ARRAY],
  [')', OPEN_CALL],
]);

/** Object keys with their enclosing object key, or undefined when brackets do not balance. */
function configKeys(tokens: readonly ConfigToken[]): readonly ConfigKey[] | undefined {
  const stack: string[] = [];
  const keys: ConfigKey[] = [];
  const otherAt = (index: number) => {
    const token = tokens[index];
    return token?.kind === 'other' ? token.value : undefined;
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined) break;
    if (token.kind === 'other') {
      if (token.value === '{') {
        const name = tokens[index - 2];
        stack.push(otherAt(index - 1) === ':' && name !== undefined && name.kind !== 'other' ? name.value : '');
      } else if (token.value === '[') stack.push(OPEN_ARRAY);
      else if (token.value === '(') stack.push(OPEN_CALL);
      else if (CLOSING.has(token.value)) {
        const open = stack.pop();
        const expected = CLOSING.get(token.value);
        if (
          open === undefined ||
          (expected === undefined ? open === OPEN_ARRAY || open === OPEN_CALL : open !== expected)
        )
          return undefined;
      }
      continue;
    }
    const parent = stack[stack.length - 1];
    if (parent === undefined || parent === OPEN_ARRAY || parent === OPEN_CALL) continue;
    const next = otherAt(index + 1);
    const previous = otherAt(index - 1);
    if (next === ':') keys.push({name: token.value, parent, value: index + 2});
    else if (token.kind === 'word' && (previous === '{' || previous === ',') && (next === ',' || next === '}'))
      keys.push({name: token.value, parent, value: -1});
  }
  return stack.length === 0 ? keys : undefined;
}

/** A literal array of string literals that ends its property, or undefined for any other value. */
function stringArray(tokens: readonly ConfigToken[], start: number): readonly string[] | undefined {
  const isOther = (index: number, value: string) => {
    const token = tokens[index];
    return token?.kind === 'other' && token.value === value;
  };
  if (!isOther(start, '[')) return undefined;
  const values: string[] = [];
  let index = start + 1;
  for (;;) {
    if (isOther(index, ']')) return isOther(index + 1, ',') || isOther(index + 1, '}') ? values : undefined;
    const token = tokens[index];
    if (token?.kind !== 'string') return undefined;
    values.push(token.value);
    if (isOther(index + 1, ',')) index += 2;
    else if (isOther(index + 1, ']')) index += 1;
    else return undefined;
  }
}

const UNSUPPORTED_GLOB = /[!()[\]+@<>\\]/u;

/**
 * The globs of a configuration pattern with a leading `./` removed and each `{a,b}` group expanded, or undefined for
 * syntax that the linear matcher does not support or for more than the glob limit.
 */
export function expandConfigGlob(pattern: string): readonly string[] | undefined {
  const relative = EffectString.startsWith('./')(pattern) ? EffectString.slice(2)(pattern) : pattern;
  if (relative === '' || EffectString.startsWith('/')(relative) || UNSUPPORTED_GLOB.test(relative)) return undefined;
  const indexOf = (text: string, search: string) => Option.getOrElse(EffectString.indexOf(search)(text), () => -1);
  const expand = (text: string): readonly string[] | undefined => {
    const open = indexOf(text, '{');
    const close = indexOf(text, '}');
    if (open < 0) return close < 0 ? [text] : undefined;
    if (close < open) return undefined;
    const group = EffectString.slice(open + 1, close)(text);
    if (EffectString.includes('{')(group)) return undefined;
    const rest = expand(EffectString.slice(close + 1)(text));
    if (rest === undefined) return undefined;
    const head = EffectString.slice(0, open)(text);
    const expanded = EffectArray.flatMap(EffectString.split(',')(group), alternative =>
      EffectArray.map(rest, tail => `${head}${alternative}${tail}`),
    );
    return expanded.length > GLOB_LIMIT ? undefined : expanded;
  };
  return expand(relative);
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

const withinGlobLimit = (patterns: RunnerPatterns): RunnerPatterns =>
  (patterns.include?.length ?? 0) + (patterns.exclude?.length ?? 0) > GLOB_LIMIT ? INFERRED : patterns;

const VITEST_UNREADABLE_KEYS = new Set([
  'projects',
  'workspace',
  'root',
  'dir',
  'extends',
  'testNamePattern',
  'typecheck',
]);
const JEST_UNREADABLE_KEYS = new Set([
  'testRegex',
  'roots',
  'rootDir',
  'projects',
  'testPathIgnorePatterns',
  'preset',
  'testNamePattern',
]);

/** Jest matches testMatch against absolute paths, so only a pattern that starts with `**\/` is root-independent. */
const jestPatterns = (testMatch: readonly string[]): RunnerPatterns => {
  const include = expandConfigGlobs(testMatch);
  return include !== undefined && EffectArray.every(include, glob => EffectString.startsWith('**/')(glob))
    ? withinGlobLimit({source: 'config', include, exclude: JEST_DEFAULT_EXCLUDE})
    : INFERRED;
};

/**
 * Read the test-file patterns of a JavaScript vitest or jest config without running it. The pattern key (`include` in
 * the vitest `test` object, top-level `testMatch` for jest) must appear exactly once, only as a key, with an array of
 * string literals; for vitest an `exclude` beside it must be absent or the same shape. A spread, `mergeConfig`, a key
 * that moves the root, adds projects or filters tests, or any other value shape makes the config inferred.
 */
export function parseRunnerConfig(runner: 'jest' | 'vitest', text: string): RunnerPatterns {
  const tokens = configTokens(text);
  const keys = tokens === undefined ? undefined : configKeys(tokens);
  if (tokens === undefined || keys === undefined) return INFERRED;
  if (
    EffectArray.some(tokens, token => token.value === '...' || (token.kind === 'word' && token.value === 'mergeConfig'))
  )
    return INFERRED;
  const unreadable = runner === 'vitest' ? VITEST_UNREADABLE_KEYS : JEST_UNREADABLE_KEYS;
  if (EffectArray.some(keys, key => unreadable.has(key.name))) return INFERRED;
  const parent = runner === 'vitest' ? 'test' : '';
  const literal = (name: string) => {
    // A word with the key's name elsewhere, such as a variable, could be the real value.
    const words = EffectArray.filter(tokens, token => token.kind === 'word' && token.value === name).length;
    const wordKeys = EffectArray.filter(
      keys,
      key => key.name === name && key.value >= 0 && tokens[key.value - 2]?.kind === 'word',
    ).length;
    const found = EffectArray.filter(keys, key => key.name === name && (key.parent === parent || key.value < 0));
    if (words !== wordKeys) return {present: true, values: undefined};
    if (found.length === 0) return {present: false, values: undefined};
    const [only] = found;
    return {
      present: true,
      values: found.length === 1 && only !== undefined && only.value >= 0 ? stringArray(tokens, only.value) : undefined,
    };
  };
  const include = literal(runner === 'vitest' ? 'include' : 'testMatch').values;
  if (include === undefined) return INFERRED;
  if (runner === 'jest') return jestPatterns(include);
  const includeGlobs = expandConfigGlobs(include);
  if (includeGlobs === undefined) return INFERRED;
  const exclude = literal('exclude');
  if (!exclude.present)
    return withinGlobLimit({source: 'config', include: includeGlobs, exclude: VITEST_DEFAULT_EXCLUDE});
  const excludeGlobs = exclude.values === undefined ? undefined : expandConfigGlobs(exclude.values);
  return excludeGlobs === undefined
    ? INFERRED
    : withinGlobLimit({source: 'config', include: includeGlobs, exclude: excludeGlobs});
}

const isStringArray = (value: unknown): value is readonly string[] =>
  EffectArray.isArray(value) && EffectArray.every(value, Predicate.isString);

const parseJson = Option.liftThrowable((text: string): unknown => JSON.parse(text));

/** The patterns of a jest config object from JSON: `testMatch` must be an array of strings. */
function jestObjectPatterns(value: unknown): RunnerPatterns {
  if (!Predicate.isObject(value) || EffectArray.some(EffectRecord.keys(value), key => JEST_UNREADABLE_KEYS.has(key)))
    return INFERRED;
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

/**
 * The runner patterns read from the configuration files at the worktree root, and the latest modification time of the
 * files read. A file is read only when it is a regular file within the size limit; anything else is unreadable.
 */
export const readRunnerPatterns = Effect.fn('testRuns.runnerPatterns')(function* (repoRoot: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let changedAt: number | undefined;
  const exists = (name: string) =>
    fs.lstat(path.join(repoRoot, name)).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  const firstExisting = (names: readonly string[]) => Effect.findFirst(names, name => exists(name));
  const read = Effect.fn('testRuns.readRunnerConfig')(function* (name: string) {
    const file = path.join(repoRoot, name);
    const link = yield* fs.lstat(file).pipe(Effect.option);
    if (Option.isNone(link) || link.value.type !== 'File') return Option.none<string>();
    const bytes = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fs.open(file);
        const info = yield* handle.stat;
        const size = Number(info.size);
        if (info.type !== 'File' || size > CONFIG_BYTES_LIMIT) return Option.none<Uint8Array>();
        if (size === 0) return Option.some(new Uint8Array());
        // A short read could end inside a value, so only a read of the whole file counts.
        const content = yield* handle.readAlloc(CONFIG_BYTES_LIMIT + 1);
        return Option.filter(content, read => read.length === size);
      }),
    ).pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()));
    if (Option.isSome(bytes))
      for (const time of Option.toArray(link.value.mtime))
        if (changedAt === undefined || time.getTime() > changedAt) changedAt = time.getTime();
    return Option.map(bytes, content => new TextDecoder().decode(content));
  });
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
      : Option.match(yield* read(vitestConfig.value), {
          onNone: () => INFERRED,
          onSome: text => parseRunnerConfig('vitest', text),
        });

  const jestConfig = yield* firstExisting(named(['jest.config'], [...CONFIG_EXTENSIONS, 'json']));
  const jestText = Option.isSome(jestConfig)
    ? yield* read(jestConfig.value)
    : (yield* exists('package.json'))
      ? yield* read('package.json')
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

  const bunfig = (yield* exists('bunfig.toml')) ? yield* read('bunfig.toml') : Option.some('');
  const bun: RunnerPatterns = Option.match(bunfig, {
    onNone: () => INFERRED,
    onSome: text => (/^[ \t]*\[test\]/mu.test(text) ? INFERRED : DEFAULT),
  });
  const patterns: RunnerScope = {vitest, jest, 'bun-test': bun};
  return {patterns, changedAt};
});
