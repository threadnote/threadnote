import {Array as EffectArray, Option} from 'effect';
import {namespaceMemberImport, parseImportBindingTarget} from '../extractor_syntax.js';
import type {CodeGraphWorkspace} from '../languages/types.js';
import {isRelativeSpecifier} from '../relative_modules.js';
import type {CodeGraphReusableReexport, CodeGraphReusableReexportSeed} from '../store.js';
import type {CodeGraphFileFacts, CodeGraphReference} from '../types.js';
import {canAccess, createWorkspaceProjectLookup} from '../workspace.js';

/**
 * Gives a reexported declaration the lookup scope that the workspace attributor gives it in a full index: its owning
 * project when the importing project can access that project, or when the import is relative. A stored reexport between
 * two projects is one that its own project can use. One between a project and a file without a project can also be an
 * alias that gives no access, and the stored row does not say which: that gives `undefined`.
 */
export function createReexportTerminalScope(
  workspace: CodeGraphWorkspace,
  reexportsOf: (seed: CodeGraphReusableReexportSeed) => readonly CodeGraphReusableReexport[],
) {
  const lookup = createWorkspaceProjectLookup(workspace.projects);
  const owner = (path: string) => Option.getOrUndefined(lookup(path, 'typescript'));
  const crossesProjectEdge = (target: CodeGraphReusableReexportSeed) => {
    const pending = [target];
    const visited = new Set<string>();
    for (let seed = pending.pop(); seed !== undefined; seed = pending.pop()) {
      const key = `${seed.path}\0${seed.name}`;
      if (visited.has(key)) continue;
      visited.add(key);
      for (const {importedName, sourcePath, targetPath} of reexportsOf(seed)) {
        if ((owner(sourcePath) === undefined) !== (owner(targetPath) === undefined)) return true;
        pending.push({name: importedName, path: targetPath});
      }
    }
    return false;
  };
  return (
    file: CodeGraphFileFacts,
    reference: CodeGraphReference,
    target: CodeGraphReusableReexportSeed & {readonly lookupPrefix: string},
    terminalPath: string,
  ): string | undefined => {
    if (terminalPath === target.path) return target.lookupPrefix;
    const terminal = owner(terminalPath);
    const scope = terminal === undefined ? 'typescript:' : `typescript:${terminal.id}:`;
    if (scope === target.lookupPrefix || canAccess(owner(reference.evidencePath), terminal)) return scope;
    if (!importsRelatively(file, reference)) return target.lookupPrefix;
    return crossesProjectEdge(target) ? undefined : scope;
  };
}

function importsRelatively(file: CodeGraphFileFacts, reference: CodeGraphReference): boolean {
  const imports = new Map(
    EffectArray.flatMap(file.edges, edge => {
      const binding = edge.relation === 'imports' ? parseImportBindingTarget(edge.targetName) : undefined;
      return binding === undefined ? [] : [[binding.local, binding] as const];
    }),
  );
  const imported =
    imports.get(reference.targetName) ?? namespaceMemberImport(reference.relation, reference.targetName, imports);
  return imported !== undefined && isRelativeSpecifier(imported.specifier);
}
