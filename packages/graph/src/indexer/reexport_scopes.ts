import {Array as EffectArray, Option} from 'effect';
import {namespaceMemberImport, parseImportBindingTarget} from '../extractor_syntax.js';
import type {CodeGraphWorkspace} from '../languages/types.js';
import {isRelativeSpecifier} from '../relative_modules.js';
import type {CodeGraphReusableReexport, CodeGraphReusableReexportSeed} from '../store.js';
import type {CodeGraphFileFacts, CodeGraphReference} from '../types.js';
import {createWorkspaceProjectLookup} from '../workspace.js';

/**
 * Gives a reexported declaration the lookup scope that the workspace attributor gives it in a full index: its owning
 * project when the importing project can access that project, or when every step to the file is relative. `undefined`
 * means that the stored reexports cannot tell a relative step from a bare one.
 */
export type ReexportTerminalScope = (input: {
  readonly file: CodeGraphFileFacts;
  readonly reference: CodeGraphReference;
  readonly target: CodeGraphReusableReexportSeed & {readonly lookupPrefix: string};
  readonly terminalPath: string;
}) => string | undefined;

export function createReexportTerminalScope(
  workspace: CodeGraphWorkspace,
  reexportsOf: (seed: CodeGraphReusableReexportSeed) => readonly CodeGraphReusableReexport[],
): ReexportTerminalScope {
  const lookup = createWorkspaceProjectLookup(workspace.projects);
  const owner = (path: string) => Option.getOrUndefined(lookup(path, 'typescript'));
  const crossesDeclaredDependency = (target: CodeGraphReusableReexportSeed) => {
    const pending = [target];
    const visited = new Set<string>();
    for (let seed = pending.pop(); seed !== undefined; seed = pending.pop()) {
      const key = `${seed.path}\0${seed.name}`;
      if (visited.has(key)) continue;
      visited.add(key);
      for (const {importedName, sourcePath, targetPath} of reexportsOf(seed)) {
        const targetOwner = owner(targetPath);
        if (targetOwner !== undefined && owner(sourcePath)?.dependencies.includes(targetOwner.id)) return true;
        pending.push({name: importedName, path: targetPath});
      }
    }
    return false;
  };
  return ({file, reference, target, terminalPath}) => {
    if (terminalPath === target.path) return target.lookupPrefix;
    const terminal = owner(terminalPath);
    const scope = terminal === undefined ? 'typescript:' : `typescript:${terminal.id}:`;
    if (scope === target.lookupPrefix) return scope;
    const importer = owner(reference.evidencePath);
    if (terminal?.id === importer?.id || (terminal !== undefined && importer?.dependencies.includes(terminal.id)))
      return scope;
    if (!importsRelatively(file, reference)) return target.lookupPrefix;
    return crossesDeclaredDependency(target) ? undefined : scope;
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
