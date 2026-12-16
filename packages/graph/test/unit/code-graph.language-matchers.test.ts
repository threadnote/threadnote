import {describe, expect, it} from '@effect/vitest';
import {Array as EffectArray, Option, pipe} from 'effect';
import * as EffectString from 'effect/String';
import {
  BUILTIN_LANGUAGE_PACK_REGISTRY,
  createCodeGraphLanguagePackRegistry,
} from '@threadnote/graph/languages/registry';
import type {CodeGraphFileMatcher, CodeGraphLanguagePack} from '@threadnote/graph/languages/types';

const kindsByPriority = ['path-suffix', 'basename', 'basename-pattern', 'extension'] as const;

/** The plain rule: the first declared matcher of the most specific kind that accepts the path. */
function expectedMatcher(packs: readonly CodeGraphLanguagePack[], path: string) {
  const normalized = pipe(
    path,
    EffectString.replace(/^\.\/+/u, ''),
    EffectString.replace(/\/+/gu, '/'),
    EffectString.toLowerCase,
  );
  const basename = pipe(normalized, EffectString.split('/')).at(-1)!;
  const accepts = (matcher: CodeGraphFileMatcher) => {
    const value = EffectString.toLowerCase(matcher.value);
    if (matcher.kind === 'path-suffix') return EffectString.endsWith(value)(normalized);
    if (matcher.kind === 'basename') return basename === value;
    if (matcher.kind === 'extension') return EffectString.endsWith(value)(basename);
    const [head, tail] = pipe(value, EffectString.split('*'));
    return (
      basename.length > head.length + tail.length &&
      EffectString.startsWith(head)(basename) &&
      EffectString.endsWith(tail)(basename)
    );
  };
  for (const kind of kindsByPriority)
    for (const pack of packs)
      for (const matcher of pack.files)
        if (matcher.kind === kind && accepts(matcher))
          return {language: matcher.language, pack: pack.id, role: matcher.role};
  return undefined;
}

function matched(registry: typeof BUILTIN_LANGUAGE_PACK_REGISTRY, path: string) {
  return Option.getOrUndefined(
    Option.map(registry.match(path), match => ({language: match.language, pack: match.pack.id, role: match.role})),
  );
}

describe('code graph file matchers', () => {
  it('selects the same matcher as the plain priority rule for every built-in matcher', () => {
    const {packs} = BUILTIN_LANGUAGE_PACK_REGISTRY;
    const values = EffectArray.flatMap(packs, pack =>
      EffectArray.map(pack.files, matcher => pipe(matcher.value, EffectString.replaceAll('*', 'lib'))),
    );
    const paths = EffectArray.flatMap(values, value => [
      value,
      `src/${value}`,
      `.//src//${EffectString.toUpperCase(value)}`,
      `src/name${value}`,
      `src/${value}.ts`,
      `src/${value}/plain`,
      `src/${pipe(value, EffectString.slice(1))}`,
    ]);
    for (const path of [...paths, '', '/', 'ts', 'src/', 'README', 'tsconfig..json'])
      expect(matched(BUILTIN_LANGUAGE_PACK_REGISTRY, path), path).toEqual(expectedMatcher(packs, path));
  });

  it('keeps the declaration order when several extensions accept one path', () => {
    const [pack] = BUILTIN_LANGUAGE_PACK_REGISTRY.packs;
    const extension = (value: string): CodeGraphFileMatcher => ({
      kind: 'extension',
      language: value,
      role: 'source',
      value,
    });
    for (const values of [
      ['.ts', '.D.ts'],
      ['.D.ts', '.ts'],
    ]) {
      const registry = createCodeGraphLanguagePackRegistry([{...pack, files: EffectArray.map(values, extension)}]);
      expect(matched(registry, 'src/types.d.ts')?.language).toBe(values[0]);
      expect(matched(registry, 'src/types.ts')?.language).toBe('.ts');
      expect(matched(registry, 's')).toBeUndefined();
    }
  });
});
