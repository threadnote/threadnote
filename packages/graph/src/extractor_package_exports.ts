import * as Effect from 'effect';
import {Array as EffectArray, Predicate, Record as EffectRecord} from 'effect';
import * as EffectString from 'effect/String';

interface PackageExportPattern {
  readonly keyPrefix: string;
  readonly keySuffix: string;
  readonly targetPrefix: string;
  readonly targetSuffix: string;
}

export interface PackageSubpathExports {
  readonly exact: ReadonlyMap<string, string>;
  readonly patterns: readonly PackageExportPattern[];
}

interface SubpathPackage {
  readonly hasExports: boolean;
  readonly root: string;
  readonly subpaths: PackageSubpathExports;
}

export function collectExportTargets(value: unknown): readonly string[] {
  if (typeof value === 'string') return [value];
  if (EffectArray.isArray(value)) return EffectArray.flatMap(value, collectExportTargets);
  if (!Predicate.isObject(value)) return [];
  return EffectArray.flatMap(EffectRecord.values(value), collectExportTargets);
}

export function normalizeContainedSegments(segments: readonly string[]): string | undefined {
  const output: string[] = [];
  for (const segment of EffectArray.flatMap(segments, value => Effect.pipe(value, EffectString.split('/')))) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (output.length === 0) return undefined;
      output.pop();
    } else output.push(segment);
  }
  return EffectArray.join(output, '/');
}

const starCount = (value: string) => Effect.pipe(value, EffectString.split('*')).length - 1;

/** Single-target `./` subpath exports and `*` patterns; ambiguous conditional targets are skipped. */
export function packageSubpaths(exportsValue: unknown): PackageSubpathExports {
  const exact = new Map<string, string>();
  const patterns: PackageExportPattern[] = [];
  if (
    Predicate.isObject(exportsValue) &&
    !EffectArray.isArray(exportsValue) &&
    EffectArray.some(EffectRecord.keys(exportsValue), key => Effect.pipe(key, EffectString.startsWith('.')))
  ) {
    for (const [key, value] of EffectRecord.toEntries(exportsValue)) {
      if (!Effect.pipe(key, EffectString.startsWith('./'))) continue;
      const targets = new Set(collectExportTargets(value));
      if (targets.size !== 1) continue;
      const rawTarget = [...targets][0];
      if (!Effect.pipe(rawTarget, EffectString.startsWith('./'))) continue;
      const keyPath = Effect.pipe(key, EffectString.slice(2));
      const target = Effect.pipe(rawTarget, EffectString.slice(2));
      const keyStars = starCount(keyPath);
      const targetStars = starCount(target);
      if (keyStars === 0 && targetStars === 0) exact.set(keyPath, target);
      else if (keyStars === 1 && targetStars === 1) {
        const [keyPrefix, keySuffix] = Effect.pipe(keyPath, EffectString.split('*'));
        const [targetPrefix, targetSuffix] = Effect.pipe(target, EffectString.split('*'));
        patterns.push({keyPrefix, keySuffix, targetPrefix, targetSuffix});
      }
    }
  }
  return {exact, patterns};
}

/**
 * Resolve `<pkg>/<subpath>` through the exports map: exact key, then the longest-prefix pattern.
 * Packages without `exports` fall back to the package directory layout.
 */
export function resolvePackageSubpath(
  specifier: string,
  packages: ReadonlyMap<string, SubpathPackage>,
): string | undefined {
  const segments = Effect.pipe(specifier, EffectString.split('/'));
  const nameLength = Effect.pipe(specifier, EffectString.startsWith('@')) ? 2 : 1;
  if (segments.length <= nameLength) return undefined;
  const info = packages.get(EffectArray.join(EffectArray.take(segments, nameLength), '/'));
  if (info === undefined) return undefined;
  const subpath = EffectArray.join(EffectArray.drop(segments, nameLength), '/');
  if (!info.hasExports) return normalizeContainedSegments([info.root, subpath]);
  const exact = info.subpaths.exact.get(subpath);
  if (exact !== undefined) return normalizeContainedSegments([info.root, exact]);
  let best: {readonly pattern: PackageExportPattern; readonly match: string} | undefined;
  for (const pattern of info.subpaths.patterns) {
    if (
      subpath.length <= pattern.keyPrefix.length + pattern.keySuffix.length ||
      !Effect.pipe(subpath, EffectString.startsWith(pattern.keyPrefix)) ||
      !Effect.pipe(subpath, EffectString.endsWith(pattern.keySuffix))
    )
      continue;
    if (best === undefined || pattern.keyPrefix.length > best.pattern.keyPrefix.length)
      best = {
        match: Effect.pipe(
          subpath,
          EffectString.slice(pattern.keyPrefix.length, subpath.length - pattern.keySuffix.length),
        ),
        pattern,
      };
  }
  if (best === undefined) return undefined;
  return normalizeContainedSegments([
    info.root,
    `${best.pattern.targetPrefix}${best.match}${best.pattern.targetSuffix}`,
  ]);
}
