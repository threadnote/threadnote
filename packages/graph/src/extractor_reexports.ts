import {Array as EffectArray} from 'effect';
import {parseImportBindingTarget} from './extractor_syntax.js';
import {isRelativeSpecifier} from './relative_modules.js';
import type {CodeGraphFileFacts, CodeGraphRelativeTarget} from './types.js';

export interface TypeScriptReexportTarget extends CodeGraphRelativeTarget {
  readonly name: string;
}

type ResolveModule = (sourcePath: string, specifier: string) => string | undefined;

// A facts map is built once per resolution pass and not changed after, so its reexport closures can be reused.
const memo = new WeakMap<ReadonlyMap<string, CodeGraphFileFacts>, Map<string, readonly TypeScriptReexportTarget[]>>();

/** The declarations that an exported name of a module reexports, or the name itself when it is not a reexport. */
export function transitiveTypeScriptReexportTargets(
  path: string,
  name: string,
  factsByPath: ReadonlyMap<string, CodeGraphFileFacts>,
  resolveModule: ResolveModule,
): readonly TypeScriptReexportTarget[] {
  let byKey = memo.get(factsByPath);
  if (byKey === undefined) {
    byKey = new Map();
    memo.set(factsByPath, byKey);
  }
  const key = `${path}\0${name}`;
  const cached = byKey.get(key);
  if (cached !== undefined) return cached;
  const targets = collectReexportTargets(path, name, factsByPath, resolveModule, new Set());
  byKey.set(key, targets);
  return targets;
}

function collectReexportTargets(
  path: string,
  name: string,
  factsByPath: ReadonlyMap<string, CodeGraphFileFacts>,
  resolveModule: ResolveModule,
  visited: ReadonlySet<string>,
): readonly TypeScriptReexportTarget[] {
  const visitKey = `${path}\0${name}`;
  if (visited.has(visitKey)) return [];
  const nextVisited = new Set(visited);
  nextVisited.add(visitKey);
  const targets = EffectArray.flatMap(factsByPath.get(path)?.edges ?? [], edge => {
    if (edge.relation !== 'reexports') return [];
    const binding = parseImportBindingTarget(edge.targetName);
    if (!binding || binding.local !== name || binding.imported === '*' || binding.imported === 'default') return [];
    const targetPath = resolveModule(path, binding.specifier);
    if (targetPath === undefined) return [];
    const relative = isRelativeSpecifier(binding.specifier);
    return EffectArray.map(
      collectReexportTargets(targetPath, binding.imported, factsByPath, resolveModule, nextVisited),
      target => (relative ? target : {...target, bareHops: [{from: path, to: targetPath}, ...target.bareHops]}),
    );
  });
  if (targets.length === 0) return [{bareHops: [], name, path}];
  const byKey = new Map<string, TypeScriptReexportTarget>();
  for (const target of targets) {
    const key = `${target.path}\0${target.name}`;
    const known = byKey.get(key);
    if (known === undefined || target.bareHops.length < known.bareHops.length) byKey.set(key, target);
  }
  return [...byKey.values()];
}
