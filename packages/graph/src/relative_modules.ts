import {pipe} from 'effect';
import * as EffectString from 'effect/String';
import {normalizeContainedSegments} from './extractor_package_exports.js';

/** A relative specifier names a file, so it needs no declared dependency. */
export const isRelativeSpecifier = EffectString.startsWith('.');

/** The module path that a relative specifier names from a source file, before extensions are tried. */
export function relativeModuleBase(sourcePath: string, specifier: string): string | undefined {
  return normalizeContainedSegments([...EffectString.split('/')(sourcePath).slice(0, -1), specifier]);
}

/** The files that a module path without a package can name, in resolution order. */
export function moduleCandidates(base: string): readonly string[] {
  const withoutRuntimeExtension = pipe(base, EffectString.replace(/\.(?:mjs|cjs|js|jsx)$/i, ''));
  return [
    base,
    withoutRuntimeExtension,
    `${withoutRuntimeExtension}.ts`,
    `${withoutRuntimeExtension}.tsx`,
    `${withoutRuntimeExtension}.mts`,
    `${withoutRuntimeExtension}.cts`,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.jsx`,
    `${base}.mts`,
    `${base}.cts`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
    `${base}/index.js`,
  ];
}
