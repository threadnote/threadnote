import {Array as EffectArray} from 'effect';
import {Effect, FileSystem, Option, Path, Predicate, Result, Schema} from 'effect';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {parseSeedManifest} from '@threadnote/workspace/manifest';
import type {ProjectManifest, RuntimeConfig} from '@threadnote/workspace/config';
import {USER_MANIFEST_NAME} from '@threadnote/workspace/constants';
import {isPackagedExampleManifest} from '@threadnote/workspace/installation';
import {expandPath} from '@threadnote/platform/paths';
import {formatShellCommand, runBinaryCommandEffect} from '@threadnote/platform/command';
import {resolveRepositoryIdentity} from '../repository.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

export const CODE_GRAPH_SCOPE_ROUTING_EXIT_CODE = 78;
export const CODE_GRAPH_ISOLATED_BUILDER_ENV = 'THREADNOTE_CODE_GRAPH_ISOLATED_BUILDER';
export const CODE_GRAPH_EXPECTED_SCOPE_ID_ENV = 'THREADNOTE_CODE_GRAPH_EXPECTED_SCOPE_ID';

export const CODE_GRAPH_REFRESH_SCOPE_ROUTE_ENV = 'THREADNOTE_CODE_GRAPH_REFRESH_SCOPE_ROUTE';
export const CODE_GRAPH_ABSENT_MANIFEST_REVISION = 'absent';

export const CODE_GRAPH_EXPECTED_MANIFEST_REVISION_ENV = 'THREADNOTE_CODE_GRAPH_EXPECTED_MANIFEST_REVISION';

const WORKTREE_LIST_OUTPUT_BYTES_MAXIMUM = 1_048_576;
const WORKTREE_LIST_TIMEOUT_MS = 10_000;
const WORKTREE_ROOT_OUTPUT_BYTES_MAXIMUM = 4_096;

export class CodeGraphScopeRoutingError extends Schema.TaggedError<
  CodeGraphScopeRoutingError,
  {readonly brand: unique symbol}
>()('CodeGraphScopeRoutingError', {
  message: Schema.String,
  reason: Schema.optionalKey(Schema.Literal('ambiguous')),
  projects: Schema.optionalKey(Schema.Array(Schema.Struct({name: Schema.String, roots: Schema.Array(Schema.String)}))),
  /** The projects that the request's own paths are in. Absent means that every project is a possible choice. */
  candidates: Schema.optionalKey(Schema.Array(Schema.String)),
}) {}

/** A route that needs a project choice and lists the projects to choose from. */
export const isAmbiguousCodeGraphScope = (error: unknown): error is CodeGraphScopeRoutingError =>
  Schema.is(CodeGraphScopeRoutingError)(error) && error.reason === 'ambiguous' && error.projects !== undefined;

export type CodeGraphScopeRoute =
  | {readonly project: Pick<ProjectManifest, 'graph' | 'name' | 'uri'>; readonly state: 'selected'}
  | {readonly state: 'full'};

/** The manifest to route with. The home locates the project list of a user who has only the packaged example. */
export type CodeGraphManifestSelection = string | Pick<RuntimeConfig, 'agentContextHome' | 'manifestPath'>;

/** The given manifest, or the default one of this home. */
export const codeGraphManifest = (agentContextHome: string, manifestPath?: string) =>
  Effect.map(Path.Path, path => ({
    agentContextHome,
    manifestPath: manifestPath ?? path.join(agentContextHome, USER_MANIFEST_NAME),
  }));

/**
 * The command that creates a project for the repository of `cwd`. It always names the manifest, because the caller's
 * manifest can come from a flag or from the environment of an MCP client, which the shell of the user does not have.
 * Reads no Git data, because a memory label pays for it too.
 */
const createProjectCommand = Effect.fn('codeGraph.createProjectCommand')(function* (
  cwd: string,
  name: string,
  manifestPath: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const caller = path.resolve(cwd);
  let root = caller;
  while (!(yield* fs.exists(path.join(root, '.git')).pipe(Effect.orElseSucceed(() => false)))) {
    const parent = path.dirname(root);
    if (parent === root) {
      root = caller;
      break;
    }
    root = parent;
  }
  const project = EffectString.trim(name);
  return formatShellCommand('threadnote', [
    'project',
    'create',
    '--path',
    root,
    ...(manifestPath === undefined ? [] : ['--manifest', manifestPath]),
    ...(EffectString.startsWith('-')(project) ? ['--'] : []),
    project,
  ]);
});

/** The refusal of a graph project name when no project list exists. The full graph is not what the name asked for. */
const projectWithoutManifest = Effect.fn('codeGraph.projectWithoutManifest')(function* (
  cwd: string,
  name: string,
  manifestPath: string | undefined,
) {
  return yield* CodeGraphScopeRoutingError.make({
    message:
      `Graph project "${name}" cannot be used: no project list exists${manifestPath === undefined ? '' : ` at ${manifestPath}`}. ` +
      `Run \`${yield* createProjectCommand(cwd, name, manifestPath)}\` to create the project, ` +
      'or omit project/--project to use the full-repository graph.',
  });
});

/** Whether a project list exists. The packaged example is not a project list of the user. */
export const codeGraphProjectListExists = Effect.fn('codeGraph.projectListExists')(function* (manifestPath: string) {
  const fs = yield* FileSystem.FileSystem;
  return (yield* fs.exists(manifestPath)) && !(yield* isPackagedExampleManifest(manifestPath));
});

/**
 * The graph project to read for a request whose one project name selects memories too. Without a project list the name
 * is only a memory label, so it names no graph project. With a list, routing accepts or refuses the name.
 */
export const graphProjectOfMemoryName = Effect.fn('codeGraph.graphProjectOfMemoryName')(function* (
  manifestPath: string,
  name: string | undefined,
) {
  return name !== undefined && (yield* codeGraphProjectListExists(manifestPath)) ? name : undefined;
});

/**
 * Route only a caller that lies in exactly one configured graph project. A
 * root-level caller of a multi-project repository therefore remains explicit
 * rather than silently selecting an arbitrary partial view.
 */
export const resolveCodeGraphScopeRoute = Effect.fn('codeGraph.resolveScopeRoute')(function* (
  selected: CodeGraphManifestSelection,
  cwd: string,
  explicitProject?: string,
  expectedManifestRevision?: string,
  selection?: 'full',
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const manifestPath = Predicate.isString(selected) ? selected : selected.manifestPath;
  // A blank name is no name.
  const named = selection !== 'full' && explicitProject !== undefined && EffectString.trim(explicitProject) !== '';
  const present = yield* fs.exists(manifestPath);
  if (
    !present &&
    expectedManifestRevision !== undefined &&
    expectedManifestRevision !== CODE_GRAPH_ABSENT_MANIFEST_REVISION
  )
    return yield* manifestRevisionChanged();
  if (named && !(yield* codeGraphProjectListExists(manifestPath))) {
    // No command may write to the packaged example, also when that file is missing.
    const packaged = yield* isPackagedExampleManifest(manifestPath);
    const own = Predicate.isString(selected) ? undefined : path.join(selected.agentContextHome, USER_MANIFEST_NAME);
    return yield* projectWithoutManifest(cwd, explicitProject, packaged ? own : manifestPath);
  }
  if (!present) return {state: 'full'} as const satisfies CodeGraphScopeRoute;
  const raw = yield* fs
    .readFileString(manifestPath)
    .pipe(
      Effect.mapError(() => CodeGraphScopeRoutingError.make({message: 'Configured graph manifest could not be read.'})),
    );
  if (expectedManifestRevision !== undefined && sha256HexSync(raw) !== expectedManifestRevision) {
    return yield* manifestRevisionChanged();
  }
  const manifest = yield* Effect.try({
    try: () => parseSeedManifest(raw, manifestPath),
    catch: () => CodeGraphScopeRoutingError.make({message: 'Configured graph manifest could not be read.'}),
  });
  if (selection === 'full') return {state: 'full'} as const satisfies CodeGraphScopeRoute;
  const caller = path.resolve(cwd);
  if (explicitProject !== undefined) {
    const {exactProject, aliasProjects} = requestedProjects(manifest.projects, explicitProject);
    const localAliasProjects =
      aliasProjects.length === 0 ? [] : yield* projectsInCallerRepository(aliasProjects, caller);
    if (localAliasProjects.length > 1) {
      return yield* CodeGraphScopeRoutingError.make({
        message: `Graph root alias "${explicitProject}" belongs to multiple configured projects. Select one of: ${EffectArray.join(
          EffectArray.map(localAliasProjects, project => project.name).sort(),
          ', ',
        )}.`,
      });
    }
    const project = exactProject ?? localAliasProjects[0];
    if (project === undefined) {
      if (aliasProjects.length > 0) {
        return yield* CodeGraphScopeRoutingError.make({
          message: `Graph root alias "${explicitProject}" is outside this cwd. Choose a project in this repository.`,
        });
      }
      // Each command names the manifest. A blank name has no command to run, so it keeps the placeholders.
      const [list, create] = named
        ? [
            formatShellCommand('threadnote', ['project', 'list', '--manifest', manifestPath]),
            yield* createProjectCommand(cwd, explicitProject, manifestPath),
          ]
        : ['threadnote project list', 'threadnote project create <name> --path <repository>'];
      return yield* CodeGraphScopeRoutingError.make({
        message:
          `No configured graph project named "${explicitProject}" exists. ` +
          `Run \`${list}\` to see configured names, ` +
          `run \`${create}\` to add one, ` +
          'or omit project/--project to infer scope from callerCwd/--cwd. ' +
          'The selector also accepts an unambiguous configured graph root.',
      });
    }
    const root = yield* expandPath(project.path);
    // Share only identical path strings within this fresh decision. Normalizing
    // other spellings could change Git's interpretation of symlink/.. paths.
    const [callerIdentity, projectIdentity] = yield* root === caller
      ? resolveRepositoryIdentity(caller).pipe(Effect.map(identity => [identity, Option.some(identity)] as const))
      : Effect.all([resolveRepositoryIdentity(caller), resolveRepositoryIdentity(root).pipe(Effect.option)]);
    if (!sameCheckoutRepository(callerIdentity, projectIdentity)) {
      return yield* CodeGraphScopeRoutingError.make({
        message: `Configured project "${project.name}" is outside this cwd. Choose a project in this repository.`,
      });
    }
    return selectedRoute(project);
  }
  const configured = EffectArray.filter(manifest.projects, project => project.graph !== undefined);
  const expanded = yield* Effect.forEach(configured, project =>
    expandPath(project.path).pipe(Effect.map(root => ({project, root}))),
  );
  const localMatches = EffectArray.filter(
    expanded,
    (candidate, __effectArrayIndex2) => __effectArrayIndex2 in expanded && pathContains(path, candidate.root, caller),
  );
  const localGraphRootMatches = EffectArray.filter(localMatches, candidate => {
    const roots = candidate.project.graph?.roots;
    return (
      roots !== undefined &&
      EffectArray.some(roots, root => pathContains(path, path.resolve(candidate.root, root), caller))
    );
  });
  let matches = EffectArray.map(
    localGraphRootMatches.length > 0 ? localGraphRootMatches : localMatches,
    candidate => candidate.project,
  );
  if (matches.length === 0) {
    const canonicalCaller = yield* fs.realPath(caller).pipe(Effect.orElseSucceed(() => caller));
    const [worktreeRoots, callerWorktreeRoot] = yield* Effect.all([
      resolveCheckoutWorktreeRoots(caller).pipe(Effect.option),
      resolveGitWorktreeRoot(caller).pipe(Effect.option),
    ]);
    if (Option.isSome(worktreeRoots)) {
      const matchedRoots = new Set(
        EffectArray.map(
          EffectArray.filter(
            expanded,
            (candidate, __effectArrayIndex2) =>
              __effectArrayIndex2 in expanded &&
              EffectArray.some(worktreeRoots.value, root => pathContains(path, root, candidate.root)),
          ),
          candidate => candidate.root,
        ),
      );
      const unresolvedRoots = [
        ...new Set(
          EffectArray.filter(
            EffectArray.map(expanded, candidate => candidate.root),
            root => !matchedRoots.has(root),
          ),
        ),
      ];
      const resolvedRoots = yield* Effect.forEach(
        unresolvedRoots,
        root =>
          resolveGitWorktreeRoot(root).pipe(
            Effect.map(worktreeRoot => [root, worktreeRoot] as const),
            Effect.option,
          ),
        {concurrency: 4},
      );
      for (const resolved of resolvedRoots) {
        if (Option.isNone(resolved)) continue;
        const [root, worktreeRoot] = resolved.value;
        if (EffectArray.some(worktreeRoots.value, candidate => pathContains(path, candidate, worktreeRoot))) {
          matchedRoots.add(root);
        }
      }
      const localProjects = yield* rootedProjectsInCallerRepository(
        EffectArray.filter(
          expanded,
          (candidate, __effectArrayIndex) => __effectArrayIndex in expanded && matchedRoots.has(candidate.root),
        ),
        caller,
      );
      matches = preferCallerGraphRootMatches(path, localProjects, canonicalCaller, callerWorktreeRoot);
    } else {
      matches = preferCallerGraphRootMatches(
        path,
        yield* rootedProjectsInCallerRepository(expanded, caller),
        canonicalCaller,
        callerWorktreeRoot,
      );
    }
  }
  if (matches.length === 0) return {state: 'full'} as const satisfies CodeGraphScopeRoute;
  const [project] = matches;
  if (matches.length === 1 && project !== undefined) return selectedRoute(project);
  // A project without a graph block at this repository is the full-repository graph. Offer it next to the scopes.
  const unscoped = yield* Effect.forEach(
    EffectArray.filter(manifest.projects, project => project.graph === undefined),
    project => expandPath(project.path).pipe(Effect.map(root => ({project, root}))),
  );
  const unscopedAtCaller = EffectArray.filter(unscoped, candidate => pathContains(path, candidate.root, caller));
  const fullRepositoryProjects =
    unscopedAtCaller.length === 0 ? [] : yield* rootedProjectsInCallerRepository(unscopedAtCaller, caller);
  const byName = (left: ProjectManifest, right: ProjectManifest) =>
    Effect2.pipe(left.name, EffectString.localeCompare(right.name));
  const projects = [...[...matches].sort(byName), ...[...fullRepositoryProjects].sort(byName)];
  const scopeChoices = EffectArray.join(
    EffectArray.map(projects, project => {
      const roots =
        project.graph === undefined
          ? 'full repository'
          : project.graph.roots.length
            ? EffectArray.join(project.graph.roots, ', ')
            : '.';
      return `- ${project.name}: ${roots}`;
    }),
    '\n',
  );
  const fullRepositoryHint =
    fullRepositoryProjects.length > 0
      ? ''
      : '\nFor the full-repository graph, run `threadnote project create <name> --path <repository>` and select that project.';
  // A folder below the repository root that no scope root contains is outside every scope, not between two of them.
  const outsideScopes =
    localMatches.length > 0 &&
    localGraphRootMatches.length === 0 &&
    EffectArray.every(localMatches, candidate => path.resolve(candidate.root) !== caller);
  const relativeCaller = outsideScopes ? path.relative(path.resolve(localMatches[0].root), caller) : '';
  return yield* CodeGraphScopeRoutingError.make({
    reason: 'ambiguous',
    projects: EffectArray.map(projects, project => ({name: project.name, roots: project.graph?.roots ?? []})),
    message: outsideScopes
      ? `No configured graph scope covers ${relativeCaller}. Add one with \`threadnote graph scope set <name> --root ${relativeCaller}\`, or set project (or CLI --project) to one of:\n${scopeChoices}${fullRepositoryHint}`
      : `Graph scope is ambiguous for this cwd: ${matches.length} configured scopes match${
          fullRepositoryProjects.length === 0
            ? ''
            : `, and ${fullRepositoryProjects.length === 1 ? 'a full-repository project covers' : `${fullRepositoryProjects.length} full-repository projects cover`} it too`
        }. Set project (or CLI --project) to one of these ${projects.length}:\n${scopeChoices}${fullRepositoryHint}`,
  });
});

/**
 * The route that a directory gives without a project name, or the error when several projects are possible. Both are
 * absent for fewer than two configured graphs, which are never ambiguous, so most callers pay one manifest read here.
 * They are also absent for every other routing failure, which belongs to the read that follows.
 */
export const inferCodeGraphScopeRoute = Effect.fn('codeGraph.inferScopeRoute')(function* (
  manifestPath: string,
  cwd: string,
): Effect.fn.Return<
  {readonly route?: CodeGraphScopeRoute; readonly ambiguous?: CodeGraphScopeRoutingError},
  never,
  Effect.Services<ReturnType<typeof resolveCodeGraphScopeRoute>>
> {
  return yield* Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    if (!(yield* fs.exists(manifestPath))) return {};
    const raw = yield* fs.readFileString(manifestPath);
    const manifest = yield* Effect.try(() => parseSeedManifest(raw, manifestPath));
    if (EffectArray.filter(manifest.projects, project => project.graph !== undefined).length < 2) return {};
    return {route: yield* resolveCodeGraphScopeRoute(manifestPath, cwd)};
  }).pipe(Effect.catch(error => Effect.succeed(isAmbiguousCodeGraphScope(error) ? {ambiguous: error} : {})));
});

/**
 * The names of the configured projects of the repository whose worktree root is `worktreeRoot`. One Git call lists the
 * worktrees; each project then costs only file system reads, also for a project of another repository.
 */
export const callerRepositoryProjects = Effect.fn('codeGraph.callerRepositoryProjects')(function* (
  manifestPath: string,
  worktreeRoot: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs.readFileString(manifestPath);
  const manifest = yield* Effect.try(() => parseSeedManifest(raw, manifestPath));
  if (manifest.projects.length < 2) return [];
  return EffectArray.map(yield* projectsInRepository(manifest.projects, worktreeRoot), project => project.name);
});

const projectsInRepository = Effect.fn('codeGraph.projectsInRepository')(function* (
  candidates: readonly ProjectManifest[],
  worktreeRoot: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const worktrees = yield* resolveCheckoutWorktreeRoots(worktreeRoot);
  const real = (folder: string) => fs.realPath(folder).pipe(Effect.option);
  const roots = new Set(EffectArray.getSomes(yield* Effect.forEach([worktreeRoot, ...worktrees], real)));
  return yield* Effect.filter(candidates, project =>
    Effect.gen(function* () {
      const start = yield* Effect.flatMap(expandPath(project.path), real);
      if (Option.isNone(start) || !EffectArray.some([...roots], root => pathContains(path, root, start.value)))
        return false;
      // The nearest folder with `.git` owns the project, so a repository inside this one does not count.
      let folder = start.value;
      while (!roots.has(folder)) {
        if (yield* fs.exists(path.join(folder, '.git'))) return false;
        folder = path.dirname(folder);
      }
      return true;
    }),
  );
});

/**
 * The graphs that a citation in the caller's repository can come from: each scope, then the full repository.
 * All full-repository projects share one graph, so only the first is a choice. Empty without a configured scope, because the full repository is then the only graph.
 */
export const callerRepositoryGraphs = Effect.fn('codeGraph.callerRepositoryGraphs')(function* (
  manifestPath: string,
  cwd: string,
) {
  return yield* Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (!(yield* fs.exists(manifestPath))) return [];
    const raw = yield* fs.readFileString(manifestPath);
    const manifest = yield* Effect.try(() => parseSeedManifest(raw, manifestPath));
    if (!EffectArray.some(manifest.projects, project => project.graph !== undefined)) return [];
    const local = yield* projectsInRepository(manifest.projects, yield* resolveGitWorktreeRoot(cwd));
    const scopes = EffectArray.filter(local, project => project.graph !== undefined);
    if (scopes.length === 0) return [];
    // A project in a folder of the repository has no scope either, but only a project at a root means the repository.
    const full = yield* Effect.filter(local, project =>
      project.graph === undefined
        ? expandPath(project.path).pipe(Effect.flatMap(root => fs.exists(path.join(root, '.git'))))
        : Effect.succeed(false),
    );
    return EffectArray.map([...scopes, ...full.slice(0, 1)], project => ({
      name: project.name,
      roots: project.graph?.roots ?? [],
    }));
  }).pipe(Effect.orElseSucceed(() => []));
});

/**
 * The graph project of a memory project name. A name that routes selects its project. Every other name is only a label
 * for memories, so the directory decides, as without a name. `choices` are the projects of the repository when the
 * directory selects none of them. General routing sends every folder to a single scope, but a full-repository project
 * beside that scope is a choice here: a file outside the scope is only in the full graph.
 */
export const resolveMemoryGraphProject = Effect.fn('codeGraph.resolveMemoryGraphProject')(function* (
  manifestPath: string,
  cwd: string,
  name?: string,
): Effect.fn.Return<
  {
    readonly project?: string;
    readonly choices?: readonly {readonly name: string; readonly roots: readonly string[]}[];
  },
  never,
  Effect.Services<ReturnType<typeof resolveCodeGraphScopeRoute>>
> {
  if (name !== undefined) {
    const route = yield* resolveCodeGraphScopeRoute(manifestPath, cwd, name).pipe(Effect.result);
    if (Result.isFailure(route)) {
      // Only a refused name can be a label. Another failure belongs to the read that follows with this name.
      if (!Schema.is(CodeGraphScopeRoutingError)(route.failure)) return {project: name};
    } else if (route.success.state === 'selected') return {project: route.success.project.name};
  }
  const graphs = yield* callerRepositoryGraphs(manifestPath, cwd);
  // Routing runs Git for each project of the manifest. With fewer than two graphs here, it is ambiguous only for a
  // folder that is below several projects by its path, as a repository inside another one.
  if (graphs.length < 2 && !(yield* folderIsBelowSeveralGraphs(manifestPath, cwd))) return {};
  const {ambiguous} = yield* inferCodeGraphScopeRoute(manifestPath, cwd);
  if (ambiguous !== undefined) return {choices: graphs.length > 1 ? graphs : (ambiguous.projects ?? [])};
  const scopes = EffectArray.filter(graphs, graph => graph.roots.length > 0);
  const [scope] = scopes;
  if (scope === undefined || scopes.length > 1 || graphs.length === 1) return {};
  return (yield* folderIsInRoots(cwd, scope.roots)) ? {} : {choices: graphs};
});

/** The project that general routing selects for a directory. Undefined for the full repository without a project. */
export const folderGraphProject = (manifestPath: string, cwd: string) =>
  resolveCodeGraphScopeRoute(manifestPath, cwd).pipe(
    Effect.map(route => (route.state === 'selected' ? route.project.name : undefined)),
  );

/**
 * Says that a memory project name selects no graph, so that a misspelled project is visible. Undefined for a graph
 * project of this repository, and when this repository has no configured project, because each name is then a label.
 */
export const memoryProjectLabelNote = Effect.fn('codeGraph.memoryProjectLabelNote')(function* (
  manifestPath: string,
  cwd: string,
  name: string,
) {
  return yield* Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    if (!(yield* fs.exists(manifestPath))) return undefined;
    const raw = yield* fs.readFileString(manifestPath);
    const {projects} = yield* Effect.try(() => parseSeedManifest(raw, manifestPath));
    const local = yield* projectsInRepository(projects, yield* resolveGitWorktreeRoot(cwd));
    if (local.length === 0 || requestedCodeGraphProjectName(local, name) !== undefined) return undefined;
    return requestedCodeGraphProjectName(projects, name) === undefined
      ? `${JSON.stringify(name)} is only a memory label`
      : `${JSON.stringify(name)} is a graph project of another repository`;
  }).pipe(Effect.orElseSucceed(() => undefined));
});

/** Whether two or more configured graphs have a project folder above this directory. Reads no Git data. */
const folderIsBelowSeveralGraphs = Effect.fn('codeGraph.folderIsBelowSeveralGraphs')(function* (
  manifestPath: string,
  cwd: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* Effect.gen(function* () {
    if (!(yield* fs.exists(manifestPath))) return false;
    const raw = yield* fs.readFileString(manifestPath);
    const {projects} = yield* Effect.try(() => parseSeedManifest(raw, manifestPath));
    const above = yield* Effect.filter(projects, project =>
      project.graph === undefined
        ? Effect.succeed(false)
        : expandPath(project.path).pipe(Effect.map(root => pathContains(path, root, path.resolve(cwd)))),
    );
    return above.length > 1;
  }).pipe(Effect.orElseSucceed(() => false));
});

/** Whether a directory is inside one of the repository-relative roots. */
const folderIsInRoots = Effect.fn('codeGraph.folderIsInRoots')(function* (cwd: string, roots: readonly string[]) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* Effect.gen(function* () {
    const folder = yield* fs.realPath(cwd);
    const worktree = yield* resolveGitWorktreeRoot(cwd);
    return EffectArray.some(roots, root => pathContains(path, path.resolve(worktree, root), folder));
  }).pipe(Effect.orElseSucceed(() => true));
});

export interface CodeGraphResolvedRefreshRoute {
  readonly manifestPath: string;
  readonly manifestRevision: string;
  readonly route: CodeGraphScopeRoute;
}

/** Bind one manifest observation before demand identity, local deduplication or child launch. */
export const resolveCodeGraphRefreshRoute = Effect.fn('codeGraph.resolveRefreshRoute')(function* (
  manifestPath: string,
  cwd: string,
  project?: Pick<ProjectManifest, 'graph' | 'uri'> & {readonly name?: string},
  expectedManifestRevision?: string,
  projectFreshness: 'verify' | 'resolve' = 'verify',
) {
  if (
    project !== undefined &&
    !Effect2.pipe(project.name, effectOptionalString =>
      effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
    )
  ) {
    return yield* CodeGraphScopeRoutingError.make({
      message: 'Graph refresh requires a configured project name. Select a project before refreshing.',
    });
  }
  const fs = yield* FileSystem.FileSystem;
  const manifestRevision = (yield* fs.exists(manifestPath))
    ? sha256HexSync(yield* fs.readFileString(manifestPath))
    : CODE_GRAPH_ABSENT_MANIFEST_REVISION;
  if (expectedManifestRevision !== undefined && expectedManifestRevision !== manifestRevision)
    return yield* manifestRevisionChanged();
  const route = yield* resolveCodeGraphScopeRoute(manifestPath, cwd, project?.name, manifestRevision);
  if (
    project !== undefined &&
    (route.state !== 'selected' ||
      route.project.uri !== project.uri ||
      (projectFreshness === 'verify' && graphDefinition(route.project.graph) !== graphDefinition(project.graph)))
  ) {
    return yield* CodeGraphScopeRoutingError.make({
      message: 'Configured graph refresh target changed. Resolve the project again before refreshing.',
    });
  }
  return {manifestPath, manifestRevision, route} satisfies CodeGraphResolvedRefreshRoute;
});

function manifestRevisionChanged(): CodeGraphScopeRoutingError {
  return CodeGraphScopeRoutingError.make({
    message: 'Configured graph manifest changed. Refresh Manager before indexing.',
  });
}

function projectsInCallerRepository(projects: readonly ProjectManifest[], caller: string) {
  return Effect.gen(function* () {
    const rooted = yield* Effect.forEach(
      projects,
      project => expandPath(project.path).pipe(Effect.map(root => ({project, root}))),
      {concurrency: 4},
    );
    return yield* rootedProjectsInCallerRepository(rooted, caller);
  });
}

function rootedProjectsInCallerRepository(
  candidates: readonly {readonly project: ProjectManifest; readonly root: string}[],
  caller: string,
) {
  return Effect.gen(function* () {
    const callerIdentity = yield* resolveRepositoryIdentity(caller);
    const roots = [...new Set(EffectArray.map(candidates, candidate => candidate.root))];
    const identities = yield* Effect.forEach(
      roots,
      root =>
        resolveRepositoryIdentity(root).pipe(
          Effect.option,
          Effect.map(identity => [root, identity] as const),
        ),
      {concurrency: 4},
    );
    const byRoot = new Map(identities);
    return EffectArray.map(
      EffectArray.filter(
        candidates,
        (candidate, __effectArrayIndex2) =>
          __effectArrayIndex2 in candidates &&
          sameCheckoutRepository(callerIdentity, byRoot.get(candidate.root) ?? Option.none()),
      ),
      candidate => candidate.project,
    );
  });
}

function sameCheckoutRepository(
  caller: {readonly checkoutId: string; readonly repositoryId: string},
  project: Option.Option<{readonly checkoutId: string; readonly repositoryId: string}>,
): boolean {
  return (
    Option.isSome(project) &&
    project.value.checkoutId === caller.checkoutId &&
    project.value.repositoryId === caller.repositoryId
  );
}

const resolveCheckoutWorktreeRoots = Effect.fn('codeGraph.resolveCheckoutWorktreeRoots')(function* (cwd: string) {
  const path = yield* Path.Path;
  const result = yield* runBinaryCommandEffect('git', ['-C', cwd, 'worktree', 'list', '--porcelain', '-z'], {
    maxOutputBytes: WORKTREE_LIST_OUTPUT_BYTES_MAXIMUM,
    timeoutMs: WORKTREE_LIST_TIMEOUT_MS,
  });
  const roots = parseCheckoutWorktreeRoots(result.stdout);
  if (roots === undefined || EffectArray.some(roots, root => !path.isAbsolute(root))) {
    return yield* CodeGraphScopeRoutingError.make({message: 'Git worktree registry could not be read.'});
  }
  return roots;
});

export const resolveGitWorktreeRoot = Effect.fn('codeGraph.resolveGitWorktreeRoot')(function* (cwd: string) {
  const path = yield* Path.Path;
  const result = yield* runBinaryCommandEffect(
    'git',
    ['-C', cwd, 'rev-parse', '--path-format=absolute', '--show-toplevel'],
    {
      maxOutputBytes: WORKTREE_ROOT_OUTPUT_BYTES_MAXIMUM,
      timeoutMs: WORKTREE_LIST_TIMEOUT_MS,
    },
  );
  const root = parseGitWorktreeRoot(result.stdout);
  if (root === undefined || !path.isAbsolute(root)) {
    return yield* CodeGraphScopeRoutingError.make({message: 'Git worktree root could not be read.'});
  }
  return root;
});

function parseCheckoutWorktreeRoots(output: Uint8Array): readonly string[] | undefined {
  if (output.byteLength === 0 || output.byteLength > WORKTREE_LIST_OUTPUT_BYTES_MAXIMUM) return undefined;
  try {
    const records = Effect2.pipe(
      new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(output),
      EffectString.split('\0'),
    );
    if (records.pop() !== '') return undefined;
    const roots: string[] = [];
    let expectsWorktree = true;
    for (const record of records) {
      if (record === '') {
        expectsWorktree = true;
      } else if (expectsWorktree) {
        if (!Effect2.pipe(record, EffectString.startsWith('worktree ')) || record.length === 'worktree '.length)
          return undefined;
        roots.push(Effect2.pipe(record, EffectString.slice('worktree '.length)));
        expectsWorktree = false;
      }
    }
    return roots.length > 0 ? [...new Set(roots)] : undefined;
  } catch {
    return undefined;
  }
}

function parseGitWorktreeRoot(output: Uint8Array): string | undefined {
  if (output.byteLength === 0 || output.byteLength > WORKTREE_ROOT_OUTPUT_BYTES_MAXIMUM) return undefined;
  try {
    const root = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(output);
    return Effect2.pipe(root, EffectString.endsWith('\n')) &&
      !Effect2.pipe(root, __effectPipeInput => {
        const __effectPipeStage0 = Effect2.pipe(__effectPipeInput, EffectString.slice(0, -1));
        const __effectPipeStage1 = Effect2.pipe(__effectPipeStage0, EffectString.includes('\n'));
        return __effectPipeStage1;
      })
      ? Effect2.pipe(root, EffectString.slice(0, -1))
      : undefined;
  } catch {
    return undefined;
  }
}

function pathContains(path: Path.Path, root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), target);
  return (
    relative === '' ||
    (relative !== '..' &&
      !Effect2.pipe(relative, EffectString.startsWith(`..${path.sep}`)) &&
      !path.isAbsolute(relative))
  );
}

function preferCallerGraphRootMatches(
  path: Path.Path,
  projects: readonly ProjectManifest[],
  caller: string,
  callerWorktreeRoot: Option.Option<string>,
): ProjectManifest[] {
  if (Option.isNone(callerWorktreeRoot)) return [...projects];
  const graphRootMatches = EffectArray.filter(
    projects,
    (project, __effectArrayIndex) =>
      __effectArrayIndex in projects &&
      Boolean(
        Option.getOrUndefined(
          Option.map(Option.fromNullishOr(project.graph?.roots), __effectArrayReceiver =>
            EffectArray.some(
              __effectArrayReceiver,
              __effectArrayValue =>
                !!(root => pathContains(path, path.resolve(callerWorktreeRoot.value, root), caller))(
                  __effectArrayValue,
                ),
            ),
          ),
        ),
      ),
  );
  return graphRootMatches.length > 0 ? graphRootMatches : [...projects];
}

/** The project with the requested name; without one, the projects that have a graph root of that name. */
function requestedProjects(projects: readonly ProjectManifest[], explicitProject: string) {
  const requested = Effect2.pipe(explicitProject, EffectString.trim, EffectString.toLowerCase);
  const exactProject = Option.getOrUndefined(
    EffectArray.findFirst(projects, candidate => Effect2.pipe(candidate.name, EffectString.toLowerCase) === requested),
  );
  return {exactProject, aliasProjects: exactProject === undefined ? graphRootAliasProjects(projects, requested) : []};
}

/**
 * The name of the one project that routing would consider for this request. It starts no Git process, so it does not
 * check that the project belongs to the repository of the caller.
 */
export function requestedCodeGraphProjectName(
  projects: readonly ProjectManifest[],
  explicitProject: string,
): string | undefined {
  const {exactProject, aliasProjects} = requestedProjects(projects, explicitProject);
  return (exactProject ?? (aliasProjects.length === 1 ? aliasProjects[0] : undefined))?.name;
}

function graphRootAliasProjects(projects: readonly ProjectManifest[], requested: string): readonly ProjectManifest[] {
  const normalizedRequested = normalizeGraphRootAlias(requested);
  return EffectArray.filter(
    projects,
    (project, __effectArrayIndex) =>
      __effectArrayIndex in projects &&
      Boolean(
        Option.getOrUndefined(
          Option.map(Option.fromNullishOr(project.graph?.roots), __effectArrayReceiver =>
            EffectArray.some(__effectArrayReceiver, root => {
              const normalizedRoot = normalizeGraphRootAlias(root);
              return (
                normalizedRoot === normalizedRequested ||
                Effect2.pipe(normalizedRoot, EffectString.split('/')).at(-1) === normalizedRequested
              );
            }),
          ),
        ),
      ),
  );
}

function normalizeGraphRootAlias(value: string): string {
  return Effect2.pipe(
    value,
    EffectString.trim,
    EffectString.replaceAll('\\', '/'),
    EffectString.replace(/^\.\//u, ''),
    EffectString.replace(/\/+$/u, ''),
    EffectString.toLowerCase,
  );
}

function selectedRoute(
  project: Pick<ProjectManifest, 'graph' | 'name' | 'uri'>,
): Extract<CodeGraphScopeRoute, {state: 'selected'}> {
  return {project, state: 'selected'};
}

function graphDefinition(graph: ProjectManifest['graph']): string {
  return JSON.stringify(
    graph === undefined
      ? null
      : {
          closure: graph.closure,
          include: [...new Set(graph.include ?? [])].sort(),
          roots: [...new Set(graph.roots)].sort(),
        },
  );
}
