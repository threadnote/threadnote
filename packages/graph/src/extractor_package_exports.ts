import * as Effect from 'effect';
import {Array as EffectArray, Predicate, Record as EffectRecord} from 'effect';
import * as EffectString from 'effect/String';

interface PackageExportPattern {
  readonly keyPrefix: string;
  readonly keySuffix: string;
  /** Null marks an excluded pattern. */
  readonly target: {readonly prefix: string; readonly suffix: string} | null;
}

export interface PackageSubpathExports {
  /** Null marks an excluded key. */
  readonly exact: ReadonlyMap<string, string | null>;
  readonly patterns: readonly PackageExportPattern[];
}

interface SubpathPackage {
  readonly root: string;
  readonly subpaths?: PackageSubpathExports;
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

function hasNullBranch(value: unknown): boolean {
  if (value === null) return true;
  if (EffectArray.isArray(value)) return EffectArray.some(value, hasNullBranch);
  return Predicate.isObject(value) && EffectArray.some(EffectRecord.values(value), hasNullBranch);
}

/**
 * `./` keys of an exports map with exactly one target; a null target or a conditional with a null branch maps to
 * null (excluded). Keys with several distinct targets are skipped.
 */
export function singleTargetSubpaths(exportsValue: unknown): ReadonlyMap<string, string | null> {
  const output = new Map<string, string | null>();
  if (
    !Predicate.isObject(exportsValue) ||
    !EffectArray.some(EffectRecord.keys(exportsValue), key => Effect.pipe(key, EffectString.startsWith('.')))
  )
    return output;
  for (const [key, value] of EffectRecord.toEntries(exportsValue)) {
    if (!Effect.pipe(key, EffectString.startsWith('./'))) continue;
    if (hasNullBranch(value)) {
      output.set(key, null);
      continue;
    }
    const targets = new Set(collectExportTargets(value));
    if (targets.size === 1) output.set(key, [...targets][0]);
  }
  return output;
}

/** Exact `./` keys and single-`*` patterns from an exports map. */
export function packageSubpaths(exportsValue: unknown): PackageSubpathExports {
  const exact = new Map<string, string | null>();
  const patterns: PackageExportPattern[] = [];
  for (const [key, rawTarget] of singleTargetSubpaths(exportsValue)) {
    const keyPath = Effect.pipe(key, EffectString.slice(2));
    const keyStars = starCount(keyPath);
    if (rawTarget === null) {
      if (keyStars === 0) exact.set(keyPath, null);
      else if (keyStars === 1) {
        const [keyPrefix, keySuffix] = Effect.pipe(keyPath, EffectString.split('*'));
        patterns.push({keyPrefix, keySuffix, target: null});
      }
      continue;
    }
    if (!Effect.pipe(rawTarget, EffectString.startsWith('./'))) continue;
    const target = Effect.pipe(rawTarget, EffectString.slice(2));
    const targetStars = starCount(target);
    if (keyStars === 0 && targetStars === 0) exact.set(keyPath, target);
    else if (keyStars === 1 && targetStars === 1) {
      const [keyPrefix, keySuffix] = Effect.pipe(keyPath, EffectString.split('*'));
      const [prefix, suffix] = Effect.pipe(target, EffectString.split('*'));
      patterns.push({keyPrefix, keySuffix, target: {prefix, suffix}});
    }
  }
  return {exact, patterns};
}

/** Join a package-relative path onto its root, refusing results that leave the package directory. */
function containedInPackage(root: string, relative: string): string | undefined {
  const inside = normalizeContainedSegments([relative]);
  return inside === undefined ? undefined : normalizeContainedSegments([root, inside]);
}

/**
 * Resolve `<pkg>/<subpath>` through the exports map: exact key, then the best pattern (longest prefix, then longest
 * key). A null target blocks the key. Packages without `exports` fall back to the package directory layout.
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
  if (info.subpaths === undefined) return containedInPackage(info.root, subpath);
  if (info.subpaths.exact.has(subpath)) {
    const exact = info.subpaths.exact.get(subpath);
    return exact === null || exact === undefined ? undefined : containedInPackage(info.root, exact);
  }
  let best: {readonly pattern: PackageExportPattern; readonly match: string} | undefined;
  for (const pattern of info.subpaths.patterns) {
    if (
      subpath.length <= pattern.keyPrefix.length + pattern.keySuffix.length ||
      !Effect.pipe(subpath, EffectString.startsWith(pattern.keyPrefix)) ||
      !Effect.pipe(subpath, EffectString.endsWith(pattern.keySuffix))
    )
      continue;
    const better =
      best === undefined ||
      pattern.keyPrefix.length > best.pattern.keyPrefix.length ||
      (pattern.keyPrefix.length === best.pattern.keyPrefix.length &&
        pattern.keySuffix.length > best.pattern.keySuffix.length);
    if (better)
      best = {
        match: Effect.pipe(
          subpath,
          EffectString.slice(pattern.keyPrefix.length, subpath.length - pattern.keySuffix.length),
        ),
        pattern,
      };
  }
  if (best === undefined || best.pattern.target === null) return undefined;
  return containedInPackage(info.root, `${best.pattern.target.prefix}${best.match}${best.pattern.target.suffix}`);
}
