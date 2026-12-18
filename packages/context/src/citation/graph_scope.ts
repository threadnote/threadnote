import {Array as EffectArray, Effect, FileSystem, Option, Path} from 'effect';
import {codeGraphProjectScopeIdentity} from '@threadnote/graph/index_scope';
import {codeGraphLayout} from '@threadnote/graph/layout';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import {callerRepositoryGraphs, resolveMemoryGraphProject} from '@threadnote/graph/scope/routing';
import {codeGraphScopeProjectOfPath, type CodeGraphScopeProject} from '@threadnote/graph/scope/selection';
import {CodeGraphStore} from '@threadnote/graph/store';
import type {MemoryCodeCitationV1} from '@threadnote/memory/code/citation';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {readSeedManifest} from '@threadnote/workspace/manifest';
import type {ContextBriefCitationValidationFenceV2, ContextBriefScopeV1} from '../types.js';

/** The graph database of this checkout and the scope key of each project. Undefined when no graph exists. */
const readProjectGraphs = Effect.fn('memoryCodeCitation.readProjectGraphs')(function* (
  config: RuntimeConfig,
  cwd: string,
  projects: readonly CodeGraphScopeProject[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const {checkoutId, worktreeId} = yield* resolveRepositoryIdentity(cwd);
  const {databasePath} = codeGraphLayout(path, config.agentContextHome, checkoutId, worktreeId);
  if (!(yield* fs.exists(databasePath))) return undefined;
  const names = new Set(EffectArray.map(projects, project => project.name));
  const manifest = yield* readSeedManifest(config.manifestPath);
  return {
    databasePath,
    scopes: EffectArray.flatMap(manifest?.projects ?? [], project =>
      names.has(project.name)
        ? [
            {
              project: project.name,
              // A snapshot of the full repository has no scope id.
              scopeId: project.graph === undefined ? undefined : codeGraphProjectScopeIdentity(project).scopeKey,
            },
          ]
        : [],
    ),
    worktreeId,
  };
});

/** The path of each symbol in the active graphs of this worktree, with the projects whose graph has it. */
export const findCodeGraphSymbolPaths = Effect.fn('memoryCodeCitation.findSymbolPaths')(function* (
  config: RuntimeConfig,
  cwd: string,
  projects: readonly CodeGraphScopeProject[],
  symbolIds: readonly string[],
) {
  const found = new Map<string, {readonly path: string; readonly holders: string[]}>();
  if (symbolIds.length === 0) return found;
  const graphs = yield* readProjectGraphs(config, cwd, projects);
  if (graphs === undefined) return found;
  const store = yield* CodeGraphStore;
  for (const {project, scopeId} of graphs.scopes) {
    const active = yield* store.loadActiveViewFence(graphs.databasePath, graphs.worktreeId, scopeId);
    if (active === undefined) continue;
    const {symbolsByIds} = yield* store.effectiveSnapshotCitationEvidence(graphs.databasePath, active.snapshotId, {
      symbolIds,
    });
    for (const symbol of symbolsByIds) {
      const known = found.get(symbol.id);
      if (known === undefined) found.set(symbol.id, {holders: [project], path: symbol.path});
      else known.holders.push(project);
    }
  }
  return found;
});

/**
 * The scope that validates each citation. A project name that routes is an explicit scope and stays. A memory label
 * and no name are the same: the project of the snapshot that the citation records validates it, then the project
 * whose roots contain the path, then callerCwd. A fenced read already has one snapshot, so the project of that snapshot
 * validates all citations.
 */
export const citationGraphScopes = Effect.fn('contextHealth.citationGraphScopes')(function* (
  config: RuntimeConfig,
  scope: ContextBriefScopeV1,
  citations: readonly MemoryCodeCitationV1[],
  fence?: ContextBriefCitationValidationFenceV2,
) {
  const same = (value: ContextBriefScopeV1) => (_citation: MemoryCodeCitationV1) => value;
  if (scope.kind !== 'repository') return same(scope);
  // Without a manifest every name routes to the full repository graph.
  if (!(yield* (yield* FileSystem.FileSystem).exists(config.manifestPath))) return same(scope);
  const {project: label, ...unnamed} = scope;
  if (config.manifestSource === 'bundled-example') return same(unnamed);
  const named = yield* resolveMemoryGraphProject(config.manifestPath, scope.callerCwd, label);
  if (named.project !== undefined) return same(scope);
  // A folder of one project still reads citations of the others.
  const projects = named.choices ?? (yield* callerRepositoryGraphs(config.manifestPath, scope.callerCwd));
  if (projects.length < 2) return same(unnamed);
  const fenced = fence?.kind === 'repository' ? fence.snapshotId : undefined;
  const recorded = yield* projectsOfSnapshots(
    config,
    scope.callerCwd,
    projects,
    fenced === undefined ? EffectArray.map(citations, citation => citation.sourceSnapshotId) : [fenced],
  ).pipe(Effect.orElseSucceed(() => new Map<string, string>()));
  return (citation: MemoryCodeCitationV1): ContextBriefScopeV1 => {
    const project =
      fenced === undefined
        ? (recorded.get(citation.sourceSnapshotId) ?? codeGraphScopeProjectOfPath(projects, citation.path))
        : recorded.get(fenced);
    return project === undefined ? unnamed : {...unnamed, project};
  };
});

/** Give it to reads of the same citations, so that they route once. */
export type CitationGraphScopeOf = Effect.Success<ReturnType<typeof citationGraphScopes>>;

/** The configured project of each snapshot that this checkout still has. */
const projectsOfSnapshots = Effect.fn('contextHealth.projectsOfSnapshots')(function* (
  config: RuntimeConfig,
  cwd: string,
  projects: readonly CodeGraphScopeProject[],
  snapshotIds: readonly string[],
) {
  const recorded = new Map<string, string>();
  const graphs = yield* readProjectGraphs(config, cwd, projects);
  if (graphs === undefined) return recorded;
  const store = yield* CodeGraphStore;
  for (const snapshotId of new Set(snapshotIds)) {
    const snapshot = yield* store.readySnapshotById(graphs.databasePath, snapshotId);
    if (snapshot === undefined) continue;
    const match = EffectArray.findFirst(graphs.scopes, ({scopeId}) => scopeId === snapshot.scopeId);
    if (Option.isSome(match)) recorded.set(snapshotId, match.value.project);
  }
  return recorded;
});
