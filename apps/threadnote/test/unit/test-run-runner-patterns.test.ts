import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect, it} from 'vitest';
import {
  expandConfigGlob,
  parseJestConfigJson,
  parsePackageJsonJest,
  parseRunnerConfig,
  runnerCollects,
} from '../../src/test_runs/runner_patterns.js';

const INFERRED = {source: 'inferred'};
const vitest = (object: string) =>
  `import {defineConfig} from 'vitest/config';\nexport default defineConfig(${object});\n`;
const globList = (globs: readonly string[]) => JSON.stringify(globs);

describe('runner test-file patterns', () => {
  it('reads a vitest include and exclude literal in the exported test object', () => {
    const expected = {source: 'config', include: ['packages/*/test/**/*.test.ts'], exclude: ['**/slow/**']};
    const object =
      "{test: {include: ['packages/*/test/**/*.test.ts'], exclude: ['**/slow/**'], coverage: {include: ['src/**']}}}";
    expect(parseRunnerConfig('vitest', `// config\n${vitest(object)}`)).toEqual(expected);
    expect(parseRunnerConfig('vitest', `export default ${object};`)).toEqual(expected);
    expect(parseRunnerConfig('vitest', `module.exports = ${object}`)).toEqual(expected);
    expect(
      parseRunnerConfig(
        'vitest',
        vitest("{resolve: {alias: {'@': 'src'}}, test: {environment: 'node', include: ['**/*.test.ts'], retry: 2}}"),
      ),
    ).toMatchObject({source: 'config', include: ['**/*.test.ts']});
  });

  it('refuses any config shape other than imports and one exported object literal', () => {
    for (const text of [
      `${vitest("{test: {include: ['**/*.test.ts']}}")}export const other = 1;`,
      "export default Object.assign({test: {include: ['**/*.test.ts']}}, shared);",
      "const c = defineConfig({test: {include: ['**/*.test.ts']}});\nc.test.dir = 'web';\nexport default c;",
      "const include = ['a/**'];\nexport default {test: {include: ['**/*.test.ts']}};",
      "export default defineConfig({test: {include: ['**/*.test.ts']}});",
      "import {defineConfig} from './local';\nexport default defineConfig({test: {include: ['**/*.test.ts']}});",
      "import {mergeConfig as defineConfig} from 'vitest/config';\nexport default defineConfig({test: {include: ['a/**']}});",
      vitest("() => ({test: {include: ['**/*.test.ts']}})"),
      vitest("{test: {['ro' + 'ot']: 'web', include: ['**/*.test.ts']}}"),
      vitest("{['root']: 'web', test: {include: ['**/*.test.ts']}}"),
      vitest("{test: {include: ['a/**']}, test: {include: ['b/**']}}"),
      vitest("{other: {test: {include: ['**/*.test.ts']}}}"),
      vitest("{test: {other: {include: ['**/*.test.ts']}}}"),
      vitest("{test: shared, include: ['**/*.test.ts']}"),
      vitest("{test: {include: process.env.CI ? ['a/**'] : ['b/**']}}"),
      vitest("{test: {root: 'web', include: ['**/*.test.ts']}}"),
      vitest("{plugins: [shard()], test: {include: ['**/*.test.ts']}}"),
      vitest("{test: {...shared, include: ['**/*.test.ts']}}"),
      vitest("{test: {include: ['**/*.test.ts', '!**/slow/**']}}"),
      vitest("{test: {environment: 'node'}}"),
      vitest("{test: {testNamePattern: 'x', include: ['**/*.test.ts']}}"),
      vitest("{test: {typecheck: {enabled: true}, include: ['**/*.test.ts']}}"),
      vitest('{test: {include}}'),
      vitest("{test: {setup: () => 1, include: ['**/*.test.ts']}}"),
      vitest("{__proto__: {root: 'web'}, test: {include: ['**/*.test.ts']}}"),
      vitest("{test: {bail: 1, include: ['**/*.test.ts']}}"),
      vitest("{mode: 'ci', test: {include: ['**/*.test.ts']}}"),
      vitest("{test: {sequence: {shuffle: true}, include: ['**/*.test.ts']}}"),
      vitest("{test: {pool: './my-pool.ts', include: ['**/*.test.ts']}}"),
    ])
      expect(parseRunnerConfig('vitest', text)).toEqual(INFERRED);
  });

  it('expands braces iteratively, refuses other glob syntax and bounds the expansion', () => {
    expect(expandConfigGlob('./test/**/*.{test,spec}.{ts,tsx}')).toEqual([
      'test/**/*.test.ts',
      'test/**/*.test.tsx',
      'test/**/*.spec.ts',
      'test/**/*.spec.tsx',
    ]);
    for (const glob of ['test/**/*.{a,{b,c}}', 'test/[ab].ts', 'test/@(a).ts', 'test/a}.ts'])
      expect(expandConfigGlob(glob)).toBeUndefined();
    expect(expandConfigGlob(EffectString.repeat(8)('{a}'))).toEqual(['aaaaaaaa']);
    expect(expandConfigGlob(EffectString.repeat(9)('{a}'))).toBeUndefined();
    expect(expandConfigGlob(EffectString.repeat(5)('{a,b,c,d}'))).toBeUndefined();
  });

  it('refuses a pattern over the 256-character limit quickly, before it expands any group', () => {
    const started = performance.now();
    expect(expandConfigGlob(EffectString.repeat(32_000)('{a}'))).toBeUndefined();
    expect(
      expandConfigGlob(
        `{${EffectArray.join(
          EffectArray.makeBy(131_031, () => 'a'),
          ',',
        )}}`,
      ),
    ).toBeUndefined();
    expect(expandConfigGlob(EffectString.repeat(257)('a'))).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('refuses a config over the glob count or character limit', () => {
    const long = (count: number) =>
      Array.from({length: count}, (_, index) => `t${index}/${EffectString.repeat(240)('a')}/*.test.ts`);
    expect(parseRunnerConfig('vitest', vitest(`{test: {include: ${globList(long(60))}}}`))).toMatchObject({
      source: 'config',
    });
    expect(parseRunnerConfig('vitest', vitest(`{test: {include: ${globList(long(70))}}}`))).toEqual(INFERRED);
    const short = (count: number, stem: string) => Array.from({length: count}, (_, index) => `${stem}${index}/**`);
    expect(
      parseRunnerConfig(
        'vitest',
        vitest(`{test: {include: ${globList(short(200, 'a'))}, exclude: ${globList(short(100, 'b'))}}}`),
      ),
    ).toEqual(INFERRED);
    expect(parseRunnerConfig('vitest', vitest(`{test: {include: ${globList(short(300, 'a'))}}}`))).toEqual(INFERRED);
  });

  it('applies the union of the vitest default excludes', () => {
    expect(runnerCollects('vitest', 'src/a.test.ts')).toBe(true);
    for (const file of ['dist/a.test.ts', 'web/.cache/a.test.ts', 'cypress/a.test.ts', 'vite.config.test.ts'])
      expect(runnerCollects('vitest', file)).toBe(false);
  });

  it('collects with jest patterns only the extensions every jest version crawls', () => {
    const scope = {jest: parseJestConfigJson('{"testMatch": ["**/*.test.{ts,mts,cts,vue}"]}')};
    expect(runnerCollects('jest', 'src/a.test.ts', scope)).toBe(true);
    for (const file of ['src/a.test.mts', 'src/a.test.cts', 'src/a.test.vue'])
      expect(runnerCollects('jest', file, scope)).toBe(false);
  });

  it('reads jest testMatch from JavaScript and JSON only when it is root-independent', () => {
    expect(parsePackageJsonJest('{"name": "x", "jest": {"testMatch": ["**/unit/*.test.js"]}}')).toMatchObject({
      source: 'config',
      include: ['**/unit/*.test.js'],
    });
    expect(parsePackageJsonJest('{"name": "x"}')).toEqual({source: 'default'});
    expect(parsePackageJsonJest('{"jest": {"rootDir": "web", "testMatch": ["**/*.test.js"]}}')).toEqual(INFERRED);
    expect(parseJestConfigJson('{"testMatch": ["**/*.test.js"]}')).toMatchObject({source: 'config'});
    expect(parseJestConfigJson('{"modulePathIgnorePatterns": ["x"], "testMatch": ["**/*.test.js"]}')).toEqual(INFERRED);
    expect(parseJestConfigJson('{"testMatch": "**/*.test.js"}')).toEqual(INFERRED);
    expect(parseJestConfigJson('{')).toEqual(INFERRED);
    expect(
      parseRunnerConfig(
        'jest',
        "module.exports = {testEnvironment: 'node', clearMocks: true, testMatch: ['**/*.test.js']};",
      ),
    ).toMatchObject({source: 'config'});
    expect(parseJestConfigJson('{"testFailureExitCode": 0, "testMatch": ["**/*.test.js"]}')).toEqual(INFERRED);
    for (const text of [
      "module.exports = {testMatch: ['unit/*.test.js']};",
      "module.exports = {testNamePattern: 'x', testMatch: ['**/*.test.js']};",
      "module.exports = {modulePathIgnorePatterns: ['x'], testMatch: ['**/*.test.js']};",
      "module.exports = {moduleFileExtensions: ['mjs'], testMatch: ['**/*.test.js']};",
      "module.exports = {testRunner: 'jest-jasmine2', testMatch: ['**/*.test.js']};",
      "module.exports = {testFailureExitCode: 0, testMatch: ['**/*.test.js']};",
      "module.exports = {filter: './only-some.js', testMatch: ['**/*.test.js']};",
      "module.exports = {testMatch: ['**/*.test.js']};\nmodule.exports.roots = ['<rootDir>/web'];",
      "module.exports = {other: {testMatch: ['**/*.test.js']}};",
      "import {defineConfig} from 'vitest/config';\nexport default defineConfig({testMatch: ['**/*.test.js']});",
    ])
      expect(parseRunnerConfig('jest', text)).toEqual(INFERRED);
  });

  it('parses a deeply nested 128 KiB config in linear time', () => {
    const depth = 32_768;
    for (const text of [
      `export default ${EffectString.repeat(depth)('{a:')}1${EffectString.repeat(depth)('}')};`,
      `export default ${EffectString.repeat(depth * 2)('[')}${EffectString.repeat(depth * 2)(']')};`,
    ]) {
      expect(text.length).toBeGreaterThanOrEqual(128 * 1_024);
      const started = performance.now();
      expect(parseRunnerConfig('vitest', text)).toEqual(INFERRED);
      expect(performance.now() - started).toBeLessThan(1_000);
    }
  });
});
