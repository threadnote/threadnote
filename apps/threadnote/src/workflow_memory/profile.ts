import {Array as EffectArray} from 'effect';
import {Effect, FileSystem, Path, Schema} from 'effect';
import {SystemInfo} from '@threadnote/platform/system';
import {sha256Hex} from '@threadnote/platform/digest';
import {workflowFamilyStem} from '@threadnote/workflow-automations/naming';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {codexCloudMemoryScope} from '../codex/cloud.js';
import {readCodexCloudProfile, sameCloudIdentity} from '../codex/profile.js';
import {readCursorCloudIdentityProfile, removedCursorCloudEnvironmentError} from '../cursor/profile.js';
import {assertCursorCloudMemoryTeamsReady, resolveCursorCloudMemoryScope} from '../cursor/cloud.js';
import {readTeamsFile, resolveTeam, shareTeamAccess} from '../share/core.js';
import {formatShellCommand, gitValue} from '../utils.js';
import {
  portableKey,
  requiredText,
  stableJson,
  workflowError,
  validateWorkflowInput,
  WorkflowMemoryError,
  type WorkflowProfile,
  type WorkflowBinding,
  type WorkflowRequest,
} from './protocol.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';
import {validateWorkflowGraphProject} from './graph_scope.js';

/** Resolve authority from configured profiles. A request cannot opt out of a cloud profile. */
const resolveConfiguredWorkflowProfile = Effect.fn('workflowMemory.resolveConfiguredProfile')(function* (
  config: RuntimeConfig,
  requested?: WorkflowProfile,
) {
  const system = yield* SystemInfo;
  const environment = system.environment();
  const mode = Effect2.pipe(environment.THREADNOTE_CURSOR_CLOUD_MODE, effectOptionalString =>
    effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
  );
  const toolset = Effect2.pipe(environment.THREADNOTE_MCP_TOOLSET, effectOptionalString =>
    effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
  );
  const removedMode = removedCursorCloudEnvironmentError(environment);
  if (removedMode) return yield* workflowError('unsupported-profile', removedMode);
  const codex = yield* readCodexCloudProfile(config.agentContextHome);
  const cursor = yield* readCursorCloudIdentityProfile(config.agentContextHome);
  if (EffectArray.some([codex, cursor], profile => Boolean(profile && !sameCloudIdentity(profile, config))))
    return yield* workflowError('identity-drift', 'The configured cloud identity differs from this runtime.');
  const detected =
    codex && cursor ? requested : codex ? 'codex-cloud-personal' : cursor ? 'cursor-cloud-personal' : 'desktop';
  if (!detected || (requested !== undefined && requested !== detected))
    return yield* workflowError(
      'profile-conflict',
      'Select the matching configured workflow profile; existing cloud profiles cannot be interpreted as desktop.',
    );
  if (
    detected === 'desktop' &&
    (codex ||
      cursor ||
      mode ||
      Effect2.pipe(toolset, effectOptionalString =>
        effectOptionalString == null
          ? undefined
          : Effect2.pipe(effectOptionalString, EffectString.startsWith('cursor-cloud')),
      ) ||
      Effect2.pipe(toolset, effectOptionalString =>
        effectOptionalString == null
          ? undefined
          : Effect2.pipe(effectOptionalString, EffectString.startsWith('codex-cloud')),
      ))
  )
    return yield* workflowError(
      'profile-missing',
      'Bootstrap and select the personal cloud profile before creating a workflow.',
    );
  if ((detected === 'codex-cloud-personal' && !codex) || (detected === 'cursor-cloud-personal' && !cursor))
    return yield* workflowError('profile-missing', 'The requested personal cloud profile is not configured.');
  return {profile: detected, environment};
});

/**
 * Keep a bound path that now resolves to the current home or checkout: that storage moved and left a link at the bound
 * path. A copy, another checkout or another home resolves elsewhere and binds its own path.
 */
const boundLocation = Effect.fn('workflowMemory.boundLocation')(function* (bound: string | undefined, current: string) {
  if (bound === undefined || bound === current) return current;
  const resolved = yield* (yield* FileSystem.FileSystem).realPath(bound).pipe(Effect.option);
  return Effect2.Option.contains(resolved, current) ? bound : current;
});

/** Bind only after configuration is validated; read-only status does not create a binding. */
export const resolveWorkflowBinding = Effect.fn('workflowMemory.resolveBinding')(function* (
  config: RuntimeConfig,
  request: WorkflowRequest,
  graphProject?: string,
  bound = false,
  location?: Pick<WorkflowBinding, 'home' | 'repo'>,
) {
  const fs = yield* FileSystem.FileSystem;
  const system = yield* SystemInfo;
  const {profile: detected, environment} = yield* resolveConfiguredWorkflowProfile(config, request.profile);
  const home = yield* boundLocation(location?.home, yield* fs.realPath(config.agentContextHome));
  const repoRoot = yield* gitValue(['rev-parse', '--show-toplevel'], system.currentDirectory());
  if (!repoRoot) return yield* workflowError('repository-missing', 'Run the workflow from its Git checkout.');
  const repo = yield* boundLocation(location?.repo, yield* fs.realPath(repoRoot));
  const selectedGraphProject =
    graphProject === undefined
      ? undefined
      : yield* validateWorkflowGraphProject(config, repo, graphProject).pipe(
          bound
            ? Effect.catch(() =>
                workflowError(
                  'graph-scope-unavailable',
                  'The bound graph project is unavailable in this checkout. Restore its original manifest entry and checkout.',
                ),
              )
            : effect => effect,
        );
  if (bound && graphProject !== undefined && selectedGraphProject !== graphProject)
    return yield* workflowError(
      'graph-scope-unavailable',
      'The bound graph project changed. Restore its original manifest spelling or start a fresh run.',
    );
  const scope =
    detected === 'codex-cloud-personal'
      ? yield* codexCloudMemoryScope(config)
      : detected === 'cursor-cloud-personal'
        ? yield* resolveCursorCloudMemoryScope(config, environment)
        : undefined;
  if (detected === 'cursor-cloud-personal')
    yield* assertCursorCloudMemoryTeamsReady(
      config,
      EffectArray.map(scope!.shares, share => share.team),
    );
  if (scope && scope.shares.length > 1 && !request.team)
    return yield* workflowError('team-required', 'Select one configured personal share for this workflow.');
  const team = scope ? (request.team ?? scope.shares[0]?.team) : undefined;
  if (scope && (!team || !EffectArray.some(scope.shares, share => share.team === team)))
    return yield* workflowError('team-out-of-scope', 'The selected share is outside the personal profile.');
  if (!scope && request.team)
    return yield* workflowError('team-out-of-scope', 'Desktop private workflow bindings do not select a cloud share.');
  const selected = team ? yield* resolveTeam(config, team) : undefined;
  const branch = selected ? yield* gitValue(['symbolic-ref', '--short', 'HEAD'], selected.config.worktree) : undefined;
  if (selected && !branch)
    return yield* workflowError('share-branch-missing', 'The selected share must have a branch checkout.');
  const identifiers = yield* validateWorkflowInput(() => ({
    workflowRunId: portableKey(request.workflowRunId, 'workflowRunId'),
    project: portableKey(request.project, 'project'),
    featureId: portableKey(request.featureId, 'featureId'),
    generation: requiredText(request.generation, 'generation'),
  }));
  const context = {
    ...identifiers,
    ...(selectedGraphProject === undefined ? {} : {graphProject: selectedGraphProject}),
    ...(request.naming
      ? {
          naming: yield* validateWorkflowInput(() => {
            workflowFamilyStem(request.naming!);
            return request.naming!;
          }),
        }
      : {}),
    profile: detected,
    home,
    repo,
    account: config.account,
    user: config.user,
    agentId: config.agentId,
    ...(selected ? {team, remote: selected.config.remote, branch} : {}),
    sharedRoots: Effect2.Option.getOrElse(
      Effect2.Option.map(Effect2.Option.fromNullishOr(scope?.shares), shares =>
        EffectArray.map(shares, share => share.root).sort(),
      ),
      () => [],
    ),
    artifactLifetime: detected === 'desktop' ? ('local-home' as const) : ('possibly-ephemeral-workspace' as const),
  };
  return {...context, bindingId: yield* sha256Hex(stableJson(context))} satisfies WorkflowBinding;
});

/** The way on for a run whose checkout was removed: its binding accepts a new worktree at the same path. */
export const recreateCheckout = (checkout: string) =>
  `run ${formatShellCommand('git', ['worktree', 'add', checkout])} <branch> in the repository, with the branch of the ` +
  `run or a commit that contains its work. If Git says that the path is already registered, first run ` +
  `${formatShellCommand('git', ['worktree', 'remove', checkout])}. Then call it from there.`;

/**
 * A run binds one checkout. When only the checkout differs, as in a linked worktree, name the bound checkout and the
 * parallel-phase route instead of the generic drift text. When the bound checkout was removed, name the way to get it back.
 */
export const checkoutDrift = Effect.fn('workflowMemory.checkoutDrift')(function* (
  current: WorkflowBinding,
  bound: WorkflowBinding,
) {
  const rest = (binding: WorkflowBinding) => stableJson({...binding, bindingId: '', repo: ''});
  if (current.repo === bound.repo || rest(current) !== rest(bound)) return undefined;
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(bound.repo).pipe(Effect.orElseSucceed(() => true))))
    return workflowError(
      'binding-drift',
      `This run is bound to the checkout ${bound.repo}, which does not exist. If it moved, put a link to it at that path. ` +
        `If it was removed, ${recreateCheckout(bound.repo)}`,
    );
  return workflowError(
    'binding-drift',
    `This run is bound to the checkout ${bound.repo}; call it from there. To work on one phase in parallel from ` +
      'this checkout, start that phase as its own task with workflow_task_compact_start and cite the approved plan phase.',
  );
});

export const verifyWorkflowBinding = Effect.fn('workflowMemory.verifyBinding')(function* (
  config: RuntimeConfig,
  binding: WorkflowBinding,
) {
  const base = yield* resolveWorkflowBinding(
    config,
    {protocolVersion: 1, action: 'bind', ...binding},
    undefined,
    false,
    binding,
  );
  const {bindingId: _baseId, ...baseIdentity} = base;
  const identity =
    binding.graphProject === undefined ? baseIdentity : {...baseIdentity, graphProject: binding.graphProject};
  const current = {...identity, bindingId: yield* sha256Hex(stableJson(identity))};
  if (stableJson(current) !== stableJson(binding)) {
    const checkout = yield* checkoutDrift(current, binding);
    if (checkout) return yield* checkout;
    return yield* workflowError(
      'binding-drift',
      'Workflow identity, home, checkout, profile or share changed. Resume in the original context; a moved home or checkout resumes through a link left at its original path.',
    );
  }
});

export interface WorkflowOperationReadiness {
  readonly state: 'ready' | 'blocked' | 'unchecked';
  readonly reasons: readonly {readonly code: string; readonly message: string}[];
}

const blockedReadiness = (code: string, message: string): WorkflowOperationReadiness => ({
  state: 'blocked',
  reasons: [{code, message}],
});

/** Configuration-only projection: never bind a run, initialize a home, sync Git or probe credentials. */
export const readWorkflowReadiness = Effect.fn('workflowMemory.readReadiness')(function (
  config: RuntimeConfig,
  requested?: WorkflowProfile,
) {
  return Effect.gen(function* () {
    const {profile, environment} = yield* resolveConfiguredWorkflowProfile(config, requested);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const scope =
      profile === 'codex-cloud-personal'
        ? yield* codexCloudMemoryScope(config)
        : profile === 'cursor-cloud-personal'
          ? yield* resolveCursorCloudMemoryScope(config, environment)
          : undefined;
    if (scope && profile === 'cursor-cloud-personal')
      yield* assertCursorCloudMemoryTeamsReady(
        config,
        EffectArray.map(scope.shares, share => share.team),
      );
    const planning: WorkflowOperationReadiness = {
      state: 'unchecked',
      reasons: [
        {
          code: 'task-context-unchecked',
          message:
            'Profile configuration is available. Start a workflow in its Git checkout to verify task identity and storage.',
        },
      ],
    };
    const publication = yield* Effect.gen(function* () {
      const teams = yield* readTeamsFile(config);
      const selected = scope
        ? EffectArray.filter(
            EffectArray.map(scope.shares, share => teams.teams[share.team]),
            team => team !== undefined,
          )
        : EffectArray.filter(EffectRecord.values(teams.teams), team => shareTeamAccess(team) === 'read-write');
      if (selected.length === 0)
        return blockedReadiness(
          'share-missing',
          'Configure a writable personal Git share before publishing approved durable knowledge. Local installation does not require a share.',
        );
      for (const team of selected) {
        if (!(yield* fs.exists(team.worktree)) || !(yield* fs.exists(path.join(team.worktree, '.git'))))
          return blockedReadiness(
            'share-checkout-missing',
            'A configured share checkout is unavailable. Restore it with the existing share configuration before publication.',
          );
      }
      return {
        state: 'unchecked',
        reasons: [
          {
            code: 'publication-not-verified',
            message:
              'Share configuration is available. Git credentials, remote access and approval of exact content are verified during publication.',
          },
        ],
      } satisfies WorkflowOperationReadiness;
    }).pipe(
      Effect.catchCause(() =>
        Effect.succeed(
          blockedReadiness('share-unavailable', 'Share configuration could not be read. Repair it before publication.'),
        ),
      ),
    );
    return {profile, planning, publication};
  }).pipe(
    Effect.catchDefect(() =>
      Effect.fail(
        workflowError('profile-unavailable', 'Personal workflow profile or share configuration could not be read.'),
      ),
    ),
    Effect.catch(error => {
      const issue = Schema.is(WorkflowMemoryError)(error)
        ? blockedReadiness(error.code, error.message)
        : blockedReadiness(
            'profile-unavailable',
            'Personal workflow profile or share configuration could not be read.',
          );
      return Effect.succeed({profile: requested ?? 'desktop', planning: issue, publication: issue});
    }),
  );
});
