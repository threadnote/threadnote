import * as EffectString from 'effect/String';
import {describe, expect, it} from 'vitest';
import {
  expandConfigGlob,
  parseJestConfigJson,
  parsePackageJsonJest,
  parseRunnerConfig,
} from '../../src/test_runs/runner_patterns.js';

const INFERRED = {source: 'inferred'};

describe('runner test-file patterns', () => {
  it('reads a vitest include and exclude literal in the test object', () => {
    expect(
      parseRunnerConfig(
        'vitest',
        "import {defineConfig} from 'vitest/config';\n" +
          'export default defineConfig({test: {include: ["packages/*/test/**/*.test.ts"], ' +
          "exclude: ['**/slow/**'], coverage: {include: ['src/**']}}});\n",
      ),
    ).toEqual({source: 'config', include: ['packages/*/test/**/*.test.ts'], exclude: ['**/slow/**']});
  });

  it('refuses a config whose patterns it cannot read exactly', () => {
    for (const text of [
      "export default defineConfig({test: {include: process.env.CI ? ['a/**'] : ['b/**']}});",
      "export default defineConfig({test: {root: 'web', include: ['**/*.test.ts']}});",
      "export default defineConfig({test: {...shared, include: ['**/*.test.ts']}});",
      "export default defineConfig({test: {include: ['**/*.test.ts', '!**/slow/**']}});",
      "export default defineConfig({test: {environment: 'node'}});",
      "export default defineConfig({test: {testNamePattern: 'x', include: ['**/*.test.ts']}});",
      "export default defineConfig({test: {typecheck: {enabled: true}, include: ['**/*.test.ts']}});",
      "const include = ['a/**'];\nexport default defineConfig({test: {include: ['**/*.test.ts']}});",
      'export default defineConfig({test: {include}});',
    ])
      expect(parseRunnerConfig('vitest', text)).toEqual(INFERRED);
  });

  it('expands one level of braces, refuses other glob syntax and bounds the expansion', () => {
    expect(expandConfigGlob('./test/**/*.{test,spec}.{ts,tsx}')).toEqual([
      'test/**/*.test.ts',
      'test/**/*.test.tsx',
      'test/**/*.spec.ts',
      'test/**/*.spec.tsx',
    ]);
    for (const glob of ['test/**/*.{a,{b,c}}', 'test/[ab].ts', 'test/@(a).ts', 'test/a}.ts'])
      expect(expandConfigGlob(glob)).toBeUndefined();
    const group = '{a,b,c,d}';
    expect(expandConfigGlob(EffectString.repeat(5)(group))).toBeUndefined();
    const many = JSON.stringify(Array.from({length: 300}, (_, index) => `t${index}/*.test.ts`));
    expect(parseRunnerConfig('vitest', `export default {test: {include: ${many}}};`)).toEqual(INFERRED);
  });

  it('reads jest testMatch from JavaScript and JSON only when it is root-independent', () => {
    expect(parsePackageJsonJest('{"name": "x", "jest": {"testMatch": ["**/unit/*.test.js"]}}')).toMatchObject({
      source: 'config',
      include: ['**/unit/*.test.js'],
    });
    expect(parsePackageJsonJest('{"name": "x"}')).toEqual({source: 'default'});
    expect(parsePackageJsonJest('{"jest": {"rootDir": "web", "testMatch": ["**/*.test.js"]}}')).toEqual(INFERRED);
    expect(parseJestConfigJson('{"testMatch": ["**/*.test.js"]}')).toMatchObject({source: 'config'});
    expect(parseJestConfigJson('{"testMatch": "**/*.test.js"}')).toEqual(INFERRED);
    expect(parseJestConfigJson('{')).toEqual(INFERRED);
    expect(parseRunnerConfig('jest', "module.exports = {testMatch: ['**/*.test.js']};")).toMatchObject({
      source: 'config',
    });
    expect(parseRunnerConfig('jest', "module.exports = {testMatch: ['unit/*.test.js']};")).toEqual(INFERRED);
    expect(parseRunnerConfig('jest', "module.exports = {testNamePattern: 'x', testMatch: ['**/*.test.js']};")).toEqual(
      INFERRED,
    );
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
