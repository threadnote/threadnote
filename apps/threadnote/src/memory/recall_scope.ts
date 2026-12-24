import {CallerReadCancellation} from '@threadnote/platform/read_deadline';
import {Array as EffectArray, Option as EffectOption} from 'effect';
import {Console, Effect, FileSystem, Path, Schema} from 'effect';
import {inferProjectFromManifest, readSeedManifest, requireManifestWorkset} from '@threadnote/workspace/manifest';
import type {ProjectManifest, SeedManifest} from '@threadnote/workspace/config';
import {resolveRepositoryCheckoutIdentity} from '@threadnote/graph/repository';
import {
  deriveRecallEligibilityPolicy,
  normalizeRecallProject,
  normalizeRecallProjectNames,
  type RecallEligibilityPolicy,
  type RecallScopeProvenance,
} from '@threadnote/recall/eligibility';
import {SystemInfo} from '@threadnote/platform/system';
import {findGit, gitMissingMessage, resolveWorkspaceRepoName} from '../utils.js';
import {expandPath} from '@threadnote/platform/paths';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

class RecallScopeError extends Schema.TaggedError<RecallScopeError, {readonly brand: unique symbol}>()(
  'RecallScopeError',
  {
    cause: Schema.optionalKey(Schema.Defect()),
    message: Schema.String,
  },
) {}

export interface RecallScopeInput {
  readonly callerCwd?: string;
  readonly inferScope?: boolean;
  readonly pinnedUri?: string;
  readonly project?: string;
  readonly query: string;
  readonly workset?: string;
}

/** Candidate boundaries are independent of the query and ranking preferences. */
export const resolveRecallScope = Effect.fn('memory.resolveRecallScope')(function* (
  config: {readonly manifestPath: string},
  input: RecallScopeInput,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const infer =
    input.inferScope !== false &&
    input.pinnedUri === undefined &&
    Effect2.pipe(input.query, EffectString.trim).length > 0;
  const explicitProject = normalizeRecallProject(input.project);
  const manifestExists =
    infer || input.workset !== undefined || explicitProject !== undefined
      ? yield* fs.exists(config.manifestPath)
      : false;
  const manifest =
    (infer || input.workset !== undefined) && manifestExists
      ? yield* readSeedManifest(config.manifestPath).pipe(
          Effect.mapError(cause =>
            RecallScopeError.make({
              cause,
              message: 'Configured recall manifest could not be read or parsed.',
            }),
          ),
        )
      : explicitProject !== undefined && manifestExists
        ? // Only to tell a graph scope from a memory project; an unreadable manifest keeps the explicit project.
          EffectOption.getOrUndefined(yield* readSeedManifest(config.manifestPath).pipe(Effect.option))
        : undefined;
  const selectedWorkset =
    input.workset === undefined
      ? undefined
      : yield* Effect.try({
          try: () => {
            if (manifest === undefined) throw new Error('Explicit workset requires a readable manifest.');
            return requireManifestWorkset(manifest, input.workset!, config.manifestPath);
          },
          catch: cause =>
            RecallScopeError.make({cause, message: cause instanceof Error ? cause.message : String(cause)}),
        });
  const workset = input.pinnedUri === undefined ? selectedWorkset : undefined;
  const callerCwd = input.callerCwd && path.isAbsolute(input.callerCwd) ? input.callerCwd : undefined;
  // A graph scope (a configured project with a graph block) selects code, not memories. As in the context brief,
  // its name recalls the repository's memories and the memories stored under the scope name.
  const graphScope =
    explicitProject === undefined || workset !== undefined || input.pinnedUri !== undefined
      ? undefined
      : EffectOption.getOrUndefined(
          EffectArray.findFirst(
            manifest?.projects ?? [],
            project => project.graph !== undefined && normalizeRecallProject(project.name) === explicitProject,
          ),
        );
  const graphScopeRepository =
    graphScope !== undefined && callerCwd !== undefined
      ? yield* resolveWorkspaceRepoName({cwd: callerCwd, includeProcessCwd: false}).pipe(
          Effect.option,
          Effect.map(EffectOption.getOrUndefined),
        )
      : undefined;
  const memoryProject = graphScopeRepository === undefined ? explicitProject : undefined;
  const repoName =
    infer && callerCwd ? yield* resolveWorkspaceRepoName({cwd: callerCwd, includeProcessCwd: false}) : undefined;
  const workspaceProjects =
    infer && callerCwd && explicitProject === undefined && workset === undefined
      ? yield* resolveCheckoutProjects(manifest, callerCwd, repoName)
      : undefined;
  const preferredManifestProject =
    input.pinnedUri !== undefined
      ? undefined
      : explicitProject !== undefined
        ? manifest == null
          ? undefined
          : EffectOption.getOrUndefined(
              EffectArray.findFirst(
                manifest.projects,
                project => normalizeRecallProject(project.name) === explicitProject,
              ),
            )
        : infer && manifest !== undefined
          ? inferProjectFromManifest(manifest, input.query)
          : undefined;
  // A graph scope ranks the repository's memories first: they are where its decisions are stored.
  const preferredProject =
    input.pinnedUri !== undefined
      ? undefined
      : (graphScopeRepository ?? explicitProject ?? preferredManifestProject?.name ?? repoName);
  // Feedback events keep the recorded case, so these names stay raw for ranking.
  const scopeProjects =
    graphScope !== undefined && graphScopeRepository !== undefined
      ? graphScopeRepository === graphScope.name
        ? [graphScopeRepository]
        : [graphScopeRepository, graphScope.name]
      : undefined;
  const eligibility = deriveRecallEligibilityPolicy({
    explicitProject: memoryProject,
    originalQuery: input.query,
    pinnedHardUri: input.pinnedUri !== undefined,
    workspaceProjects: scopeProjects ?? workspaceProjects,
    worksetProjectNames: Effect2.Option.getOrUndefined(
      Effect2.Option.map(Effect2.Option.fromNullishOr(workset?.projects), projects =>
        EffectArray.map(projects, project => project.name),
      ),
    ),
  });
  const reason =
    input.pinnedUri !== undefined
      ? 'pinned-uri'
      : workset !== undefined
        ? 'explicit-workset'
        : explicitProject !== undefined
          ? // A graph scope is still the caller's explicit choice; its boundary lists the repository project too.
            'explicit-project'
          : input.inferScope === false
            ? 'inference-disabled'
            : workspaceProjects !== undefined
              ? 'workspace-checkout'
              : 'no-workspace';
  return {
    eligibility,
    feedbackProjects: scopeProjects,
    preferredProject,
    preferredManifestProject,
    provenance: recallScopeProvenance(eligibility, reason),
    workset,
  };
});

/**
 * Manifest projects whose root is the caller checkout. An empty result means the repository has no configured
 * Threadnote project; a derived repository name alone is not a configuration.
 */
export const resolveConfiguredCheckoutProjects = Effect.fn('memory.resolveConfiguredCheckoutProjects')(function* (
  manifestPath: string,
  callerCwd: string,
) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(manifestPath))) return [];
  const manifest = yield* readSeedManifest(manifestPath).pipe(
    Effect.mapError(cause =>
      RecallScopeError.make({cause, message: 'Configured recall manifest could not be read or parsed.'}),
    ),
  );
  return (yield* resolveCheckoutProjects(manifest, callerCwd, undefined)) ?? [];
});

const resolveCheckoutProjects = Effect.fn('memory.resolveCheckoutProjects')(function* (
  manifest: SeedManifest | undefined,
  callerCwd: string,
  repoName: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const caller = yield* resolveRepositoryCheckoutIdentity(callerCwd).pipe(
    // Without git, recall is the same as recall outside a repository.
    Effect.catchTag('CommandSpawnFailed', error =>
      Effect.gen(function* () {
        if ((yield* findGit()) !== undefined) return yield* error;
        yield* Console.warn(
          `WARN This recall does not use the project of your folder. ${gitMissingMessage((yield* SystemInfo).platform)}`,
        );
        return undefined;
      }),
    ),
  );
  if (caller === undefined) return undefined;
  const byRoot = new Map<string, ProjectManifest[]>();
  for (const project of manifest?.projects ?? []) {
    // Relative manifest roots belong to the caller checkout.
    const expanded = Effect2.pipe(project.path, EffectString.startsWith('~'))
      ? yield* expandPath(project.path)
      : project.path;
    const root = yield* fs.realPath(path.resolve(caller.repoRoot, expanded)).pipe(Effect.option);
    if (root._tag === 'None') continue;
    const projects = byRoot.get(root.value) ?? [];
    projects.push(project);
    byRoot.set(root.value, projects);
  }
  if (byRoot.size > 1_024)
    return yield* RecallScopeError.make({message: 'Recall manifest exceeds 1024 unique checkout roots.'});
  const projects = yield* Effect.forEach(
    [...byRoot],
    ([root, entries]) =>
      (root === caller.repoRoot ? Effect.succeed(caller) : resolveRepositoryCheckoutIdentity(root)).pipe(
        Effect.map(identity =>
          identity?.checkoutId === caller.checkoutId ? EffectArray.map(entries, project => project.name) : [],
        ),
      ),
    {concurrency: 4},
  ).pipe(work =>
    Effect.flatMap(CallerReadCancellation, caller => (caller ? work : work.pipe(Effect.timeout('10 seconds')))),
  );
  return normalizeRecallProjectNames([...projects.flat(), ...(repoName ? [repoName] : [])]);
});

function recallScopeProvenance(
  eligibility: RecallEligibilityPolicy,
  reason: RecallScopeProvenance['reason'],
): RecallScopeProvenance {
  if (eligibility.kind === 'pinned-hard-uri-bypass') return {mode: 'pinned-uri', reason};
  const projects = eligibility.projects.mode === 'allow-projects-and-projectless' ? eligibility.projects.projects : [];
  return {
    mode: eligibility.projects.mode,
    reason,
    ...(projects.length === 0
      ? {}
      : {
          projects: EffectArray.map(projects.slice(0, 4), boundedProjectName),
          ...(EffectArray.some(projects.slice(0, 4), project => new TextEncoder().encode(project).byteLength > 48)
            ? {truncatedProjectNames: true as const}
            : {}),
          omittedProjects: Math.max(0, projects.length - 4),
        }),
  };
}

function boundedProjectName(project: string): string {
  let value = '';
  for (const character of project) {
    if (new TextEncoder().encode(value + character).byteLength > 48) return `${value}…`;
    value += character;
  }
  return value;
}
