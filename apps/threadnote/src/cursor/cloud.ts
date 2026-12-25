import {Array as EffectArray, Option as EffectOption} from 'effect';
import {composeWorkflowSetup, maintainPersonalWorkflows} from '../setup/workflows.js';
import {Console, Effect, FileSystem, Path, Schema} from 'effect';
import {codeGraphEnabled, type RuntimeConfig} from '@threadnote/workspace/config';
import type {ShareTeamConfig, ShareTeamsFile} from '../types.js';
import {runShareInit, runShareSync} from '../share/index.js';
import {normalizeTeamName, readTeamsFile, shareTeamAccess} from '../share/index.js';
import {withSharedRepositoryLock} from '../effect/share/lock.js';
import {captureConsoleWithoutProgress} from '../effect/console.js';
import {SystemInfo} from '@threadnote/platform/system';
import {canonicalResourceUri, resourceIdIsWithin} from '@threadnote/store/resource-id';
import {uriSegment} from '../mcp/server/common.js';
import {installCursorCloudAgentIntegration} from '../agent_integration/index.js';
import {persistCursorCloudIdentityProfile, readCursorCloudIdentityProfile} from './profile.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

/** Legacy selector retained for Threadnote 4.2 Dashboard configurations. */
export const CURSOR_CLOUD_MCP_TOOLSET = 'cursor-cloud' as const;
export const CURSOR_CLOUD_GIT_BETA_MCP_TOOLSET = 'cursor-cloud-git-beta' as const;
export const CURSOR_CLOUD_PERSONAL_MCP_TOOLSET = 'cursor-cloud-personal' as const;
export const CURSOR_CLOUD_TEAM_ENV = 'THREADNOTE_CURSOR_CLOUD_TEAM';
export const CURSOR_CLOUD_TEAMS_ENV = 'THREADNOTE_CURSOR_CLOUD_TEAMS';
export const DEFAULT_CURSOR_CLOUD_IDENTITY = 'cursor-cloud';

export const MAX_CURSOR_CLOUD_TEAMS = 16;

export class CursorCloudOperationError extends Schema.TaggedError<
  CursorCloudOperationError,
  {readonly brand: unique symbol}
>()('CursorCloudOperationError', {
  cause: Schema.optionalKey(Schema.Defect()),
  message: Schema.String,
}) {}

interface CursorCloudProfileV1 {
  readonly account: string;
  readonly agentId: string;
  readonly graphMode: 'local-checkout';
  readonly homeDurability: 'ephemeral';
  readonly memoryRoot: string;
  readonly profile: 'shared-read-write';
  readonly provider: 'cursor-cloud';
  readonly team: string;
  readonly user: string;
  readonly version: 1;
}

export interface CursorCloudMcpConfig {
  readonly args: readonly ['-lc', 'exec "$HOME/.local/bin/threadnote-mcp-server"'];
  readonly command: '/bin/sh';
  readonly env: Readonly<{
    THREADNOTE_ACCOUNT: string;
    THREADNOTE_AGENT_ID: string;
    THREADNOTE_CURSOR_CLOUD_TEAM?: string;
    THREADNOTE_CURSOR_CLOUD_TEAMS?: string;
    THREADNOTE_MCP_TOOLSET: typeof CURSOR_CLOUD_PERSONAL_MCP_TOOLSET;
    THREADNOTE_USER: string;
  }>;
  readonly type: 'stdio';
}

export interface CursorCloudShareScope {
  readonly root: string;
  readonly team: string;
}

export interface CursorCloudMemoryScope {
  readonly mode: 'shared-read-write';
  readonly label?: string;
  readonly localReadRoots?: readonly string[];
  readonly shares: readonly CursorCloudShareScope[];
}

export interface CursorCloudBootstrapOptions {
  readonly devSkills?: boolean;
  readonly noDevSkills?: boolean;
  readonly dryRun?: boolean;
  readonly remote?: string;
  readonly sync?: boolean;
  readonly team?: string;
}

export type CursorCloudBootstrapPlan =
  | {readonly action: 'initialize'; readonly remote: string; readonly team: string}
  | {readonly action: 'reuse'; readonly remote: string; readonly team: string};

export interface CursorCloudVerifyCheck {
  readonly detail: string;
  readonly name: string;
  readonly status: 'fail' | 'ok' | 'warn';
}

export interface CursorCloudVerifyReceiptV2 {
  readonly checks: readonly CursorCloudVerifyCheck[];
  readonly memoryRoot: string;
  readonly memoryRoots: readonly string[];
  readonly profile: 'shared-read-write';
  readonly provider: 'cursor-cloud';
  readonly shares: readonly CursorCloudShareScope[];
  readonly status: 'fail' | 'ok';
  readonly team: string;
  readonly teams: readonly string[];
  readonly version: 2;
}

export function cursorCloudMemoryRoot(user: string, team: string): string {
  return canonicalResourceUri('user', [uriSegment(user), 'memories', 'shared', normalizeTeamName(team)]);
}

export function normalizeCursorCloudTeams(teams: string | readonly string[] | undefined): readonly string[] {
  const values = teams === undefined ? [] : typeof teams === 'string' ? [teams] : teams;
  const normalized = [...new Set(EffectArray.map(values, team => normalizeTeamName(team)))].sort();
  const selected = normalized.length === 0 ? [DEFAULT_CURSOR_CLOUD_IDENTITY] : normalized;
  if (selected.length > MAX_CURSOR_CLOUD_TEAMS) {
    throw CursorCloudOperationError.make({
      message: `Personal Cursor Cloud supports at most ${MAX_CURSOR_CLOUD_TEAMS} shares in one MCP server.`,
    });
  }
  return selected;
}

export function cursorCloudScopeRoots(scope: CursorCloudMemoryScope): readonly string[] {
  return [...EffectArray.map(scope.shares, share => share.root), ...(scope.localReadRoots ?? [])];
}

export function cursorCloudScopeTeams(scope: CursorCloudMemoryScope): readonly string[] {
  return EffectArray.map(scope.shares, share => share.team);
}

export function cursorCloudShareForTeam(
  scope: CursorCloudMemoryScope,
  team: string | undefined,
): CursorCloudShareScope | undefined {
  if (team === undefined) return scope.shares.length === 1 ? scope.shares[0] : undefined;
  const normalized = normalizeTeamName(team);
  return EffectOption.getOrUndefined(EffectArray.findFirst(scope.shares, share => share.team === normalized));
}

export function cursorCloudShareForUri(scope: CursorCloudMemoryScope, uri: string): CursorCloudShareScope | undefined {
  return EffectOption.getOrUndefined(
    EffectArray.findFirst(
      scope.shares,
      __effectArrayValue => !!(share => resourceIdIsWithin(uri, share.root))(__effectArrayValue),
    ),
  );
}

export function cursorCloudUriWithinScope(scope: CursorCloudMemoryScope, uri: string): boolean {
  return EffectArray.some(cursorCloudScopeRoots(scope), root => resourceIdIsWithin(uri, root));
}

export function cursorCloudMemoryScopeReceipt(scope: CursorCloudMemoryScope) {
  const shares = EffectArray.map(scope.shares, share => ({root: share.root, team: share.team}));
  return {
    memoryRoots: EffectArray.map(shares, share => share.root),
    mode: scope.mode,
    shares,
    teams: EffectArray.map(shares, share => share.team),
    type: 'threadnote-memory-scope',
    version: 2,
  } as const;
}

export function buildCursorCloudProfile(
  config: Pick<RuntimeConfig, 'account'>,
  options: {readonly agentId?: string; readonly team?: string; readonly user?: string} = {},
): CursorCloudProfileV1 {
  const team = normalizeTeamName(options.team ?? DEFAULT_CURSOR_CLOUD_IDENTITY);
  const user = requiredIdentity(options.user ?? DEFAULT_CURSOR_CLOUD_IDENTITY, 'user');
  const agentId = requiredIdentity(options.agentId ?? DEFAULT_CURSOR_CLOUD_IDENTITY, 'agent id');
  return {
    account: config.account,
    agentId,
    graphMode: 'local-checkout',
    homeDurability: 'ephemeral',
    memoryRoot: cursorCloudMemoryRoot(user, team),
    profile: 'shared-read-write',
    provider: 'cursor-cloud',
    team,
    user,
    version: 1,
  };
}

export function buildCursorCloudMcpConfig(
  profile: CursorCloudProfileV1,
  requestedTeams?: readonly string[],
): CursorCloudMcpConfig {
  const teams = requestedTeams?.length ? normalizeCursorCloudTeams(requestedTeams) : undefined;
  return {
    args: ['-lc', 'exec "$HOME/.local/bin/threadnote-mcp-server"'],
    command: '/bin/sh',
    env: {
      THREADNOTE_ACCOUNT: profile.account,
      THREADNOTE_AGENT_ID: profile.agentId,
      ...(teams ? {THREADNOTE_CURSOR_CLOUD_TEAM: teams[0]} : {}),
      ...(teams && teams.length > 1 ? {THREADNOTE_CURSOR_CLOUD_TEAMS: JSON.stringify(teams)} : {}),
      THREADNOTE_MCP_TOOLSET: CURSOR_CLOUD_PERSONAL_MCP_TOOLSET,
      THREADNOTE_USER: profile.user,
    },
    type: 'stdio',
  };
}

export function cursorCloudRuntimeConfig(
  config: RuntimeConfig,
  options: {readonly agentId?: string; readonly user?: string},
): RuntimeConfig {
  const profile = buildCursorCloudProfile(config, {
    agentId: options.agentId ?? cursorCloudDefaultIdentity(config.agentId, config.agentIdSource),
    user: options.user ?? cursorCloudDefaultIdentity(config.user, config.userSource),
  });
  return {
    ...config,
    agentId: profile.agentId,
    agentIdSource: options.agentId ? 'cursor-cloud-command' : config.agentIdSource,
    user: profile.user,
    userSource: options.user ? 'cursor-cloud-command' : config.userSource,
  };
}

export function credentialFreeGitRemote(remote: string, provider = 'Cursor Cloud'): string {
  const normalized = Effect2.pipe(remote, EffectString.trim);
  const hasForbiddenCharacter = EffectArray.some([...normalized], character => {
    const codePoint =
      Effect2.pipe(
        character,
        EffectString.codePointAt(0),
        Effect2.Option.getOrElse(() => undefined),
      ) ?? 0;
    return /\s/u.test(character) || codePoint <= 0x1f || codePoint === 0x7f;
  });
  if (!normalized || hasForbiddenCharacter) {
    throw CursorCloudOperationError.make({
      message: `The ${provider} memory remote must be a non-empty URL without whitespace.`,
    });
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(normalized)) {
    let parsed: URL;
    try {
      parsed = new URL(normalized);
    } catch {
      throw CursorCloudOperationError.make({message: `The ${provider} memory remote must be a valid Git URL.`});
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw CursorCloudOperationError.make({
        message: `The ${provider} memory remote must not contain embedded credentials, query parameters, or fragments; configure authentication in the environment or Git credential provider.`,
      });
    }
  }
  return normalized;
}

export function planCursorCloudBootstrap(
  teamsFile: ShareTeamsFile,
  requestedRemote: string,
  requestedTeam = DEFAULT_CURSOR_CLOUD_IDENTITY,
  provider = 'Cursor Cloud',
): CursorCloudBootstrapPlan {
  const team = normalizeTeamName(requestedTeam);
  const remote = credentialFreeGitRemote(requestedRemote, provider);
  const existing = teamsFile.teams[team];
  if (!existing) return {action: 'initialize', remote, team};
  assertEquivalentWritableTeam(existing, remote, team, provider);
  return {action: 'reuse', remote, team};
}

export const resolveCursorCloudMemoryScope = Effect.fn('cursorCloud.resolveMemoryScope')(function* (
  config: RuntimeConfig,
  environment: Readonly<Record<string, string | undefined>>,
  requestedTeams?: readonly string[],
) {
  const requested = yield* Effect.try({
    try: () =>
      requestedTeams?.length ? normalizeCursorCloudTeams(requestedTeams) : cursorCloudTeamsFromEnvironment(environment),
    catch: cause =>
      Schema.is(CursorCloudOperationError)(cause)
        ? cause
        : CursorCloudOperationError.make({message: cause instanceof Error ? cause.message : String(cause)}),
  });
  const teams = requested ?? registeredCursorCloudTeams(yield* readTeamsFile(config));
  if (teams.length > MAX_CURSOR_CLOUD_TEAMS) {
    return yield* CursorCloudOperationError.make({
      message: `Personal Cursor Cloud supports at most ${MAX_CURSOR_CLOUD_TEAMS} shares in one MCP server. Restrict the selected shares with ${CURSOR_CLOUD_TEAMS_ENV}.`,
    });
  }
  return {
    mode: 'shared-read-write',
    shares: EffectArray.map(teams, team => ({root: cursorCloudMemoryRoot(config.user, team), team})),
  } satisfies CursorCloudMemoryScope;
});

export function registeredCursorCloudTeams(teamsFile: ShareTeamsFile): readonly string[] {
  return [
    ...new Set(
      EffectArray.map(
        EffectArray.filter(
          EffectRecord.toEntries(teamsFile.teams),
          ([, team]) => shareTeamAccess(team) === 'read-write',
        ),
        ([name]) => normalizeTeamName(name),
      ),
    ),
  ].sort();
}

export const CURSOR_CLOUD_NO_SHARES_MESSAGE =
  'No writable Cursor Cloud memory shares are registered yet. Wait for the environment Build to finish, or run threadnote cloud cursor bootstrap --team <share> --remote <remote>.';

export const assertCursorCloudMemoryTeamsReady = Effect.fn('cursorCloud.assertMemoryTeamsReady')(function* (
  config: RuntimeConfig,
  teams: readonly string[],
) {
  if (teams.length === 0) return yield* CursorCloudOperationError.make({message: CURSOR_CLOUD_NO_SHARES_MESSAGE});
  const teamsFile = yield* readTeamsFile(config);
  for (const team of teams) {
    const configured = teamsFile.teams[team];
    if (!configured) {
      throw CursorCloudOperationError.make({
        message: `Cursor Cloud memory team "${team}" is not configured yet. MCP discovery remains available while bootstrap runs; wait for the environment Build to finish, then retry. If bootstrap is not running, run threadnote cloud cursor bootstrap --team ${team} first.`,
      });
    }
    if (shareTeamAccess(configured) !== 'read-write') {
      throw CursorCloudOperationError.make({
        message: `Cursor Cloud memory team "${team}" is not read-write yet. MCP discovery remains available while bootstrap runs; wait for the environment Build to finish, then retry.`,
      });
    }
  }
});

export const runCursorCloudConfig = Effect.fn('cursorCloud.config')(function* (
  config: RuntimeConfig,
  options: {
    readonly agentId?: string;
    readonly teams?: readonly string[];
    readonly user?: string;
  },
) {
  const teams = options.teams?.length ? normalizeCursorCloudTeams(options.teams) : undefined;
  const profile = buildCursorCloudProfile(config, {
    ...options,
    agentId: options.agentId ?? config.agentId,
    team: teams?.[0],
    user: options.user ?? config.user,
  });
  yield* Console.log(JSON.stringify(buildCursorCloudMcpConfig(profile, teams), undefined, 2));
});

export const runCursorCloudBootstrap = Effect.fn('cursorCloud.bootstrap')(function* (
  config: RuntimeConfig,
  options: CursorCloudBootstrapOptions,
) {
  if (!options.remote) {
    throw CursorCloudOperationError.make({message: 'Personal Cursor Cloud bootstrap requires --remote.'});
  }
  const remote = options.remote;
  const core = Effect.gen(function* () {
    if (options.dryRun !== true) {
      yield* persistCursorCloudIdentityProfile(config);
    }
    const plan = planCursorCloudBootstrap(yield* readTeamsFile(config), remote, options.team);
    if (plan.action === 'initialize') {
      yield* runShareInit(config, plan.remote, {
        dryRun: options.dryRun,
        push: true,
        readOnly: false,
        setDefault: true,
        team: plan.team,
      });
    } else {
      yield* Console.log(`Cursor Cloud memory team "${plan.team}" is already configured read-write; reusing it.`);
    }
    if (options.dryRun === true) {
      yield* Console.log('Dry run complete; the memory share was not changed or synchronized.');
    } else if (options.sync !== false) {
      yield* runShareSync(config, {push: true, team: plan.team});
    }
    yield* Console.log(`Cursor Cloud memory root: ${cursorCloudMemoryRoot(config.user, plan.team)}/`);
    yield* installCursorCloudAgentIntegration(config, options.dryRun === true);
  });
  yield* composeWorkflowSetup(
    config,
    {agent: 'cursor-cloud-personal', profile: 'cursor-cloud-personal'},
    {
      apply: options.dryRun !== true,
      devSkills: options.devSkills,
      noDevSkills: options.noDevSkills,
      key: 'bootstrap:cursor-personal',
    },
    () => (options.dryRun ? core : withSharedRepositoryLock(config, core)),
  );
});

/** Personal task-start maintenance never creates enrollment or a missing identity profile. */
export const runCursorCloudStart = Effect.fn('cursorCloud.start')(function* (
  config: RuntimeConfig,
  options: {readonly cwd: string; readonly json?: boolean; readonly teams?: readonly string[]},
) {
  const profile = yield* readCursorCloudIdentityProfile(config.agentContextHome);
  if (
    !profile ||
    profile.account !== config.account ||
    profile.user !== config.user ||
    profile.agentId !== config.agentId
  )
    return yield* CursorCloudOperationError.make({
      message: 'Run personal Cursor bootstrap with this saved identity before start.',
    });
  const system = yield* SystemInfo;
  const teams = cursorCloudScopeTeams(
    yield* resolveCursorCloudMemoryScope(config, system.environment(), options.teams),
  );
  yield* assertCursorCloudMemoryTeamsReady(config, teams);
  const workflows = yield* maintainPersonalWorkflows(config, {
    agent: 'cursor-cloud-personal',
    profile: 'cursor-cloud-personal',
  });
  if (workflows.state === 'pending' || workflows.state === 'setup-needed')
    yield* Console.error(
      `Development workflows: ${workflows.state}. ${EffectArray.join(
        EffectArray.map(workflows.issues, issue => issue.message),
        ' ',
      )}`,
    );
  const restored = yield* captureConsoleWithoutProgress(installCursorCloudAgentIntegration(config, false));
  if (restored.output) yield* Console.error(restored.output);
  // Nobody can answer here, and this clone is a cache: it follows the remote.
  const refreshed = yield* captureConsoleWithoutProgress(
    withSharedRepositoryLock(
      config,
      Effect.forEach(teams, team => runShareSync(config, {acceptRewrite: true, push: false, autoCommit: false, team}), {
        discard: true,
      }),
    ),
  );
  if (refreshed.output) yield* Console.error(refreshed.output);
  yield* runCursorCloudVerify(config, {...options, teams});
});

export const runCursorCloudVerify = Effect.fn('cursorCloud.verify')(function* (
  config: RuntimeConfig,
  options: {
    readonly cwd: string;
    readonly json?: boolean;
    readonly teams?: readonly string[];
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  const scope = yield* resolveCursorCloudMemoryScope(config, system.environment(), options.teams);
  const teams = cursorCloudScopeTeams(scope);
  const shares = scope.shares;
  const [firstShare] = shares;
  if (!firstShare) return yield* CursorCloudOperationError.make({message: CURSOR_CLOUD_NO_SHARES_MESSAGE});
  const teamsFile = yield* readTeamsFile(config);
  const checks: CursorCloudVerifyCheck[] = [
    {
      detail:
        system.platform === 'linux' ? 'Linux cloud runtime' : `${system.platform}; production Cursor Cloud uses Linux`,
      name: 'platform',
      status: system.platform === 'linux' ? 'ok' : 'warn',
    },
    {
      detail: (yield* fs.exists(config.agentContextHome)) ? 'initialized' : 'missing',
      name: 'Threadnote home',
      status: (yield* fs.exists(config.agentContextHome)) ? 'ok' : 'fail',
    },
  ];
  for (const team of teams) {
    const configured = teamsFile.teams[team];
    checks.push({
      detail: configured ? 'configured' : 'missing',
      name: `memory team ${team}`,
      status: configured ? 'ok' : 'fail',
    });
    if (configured) {
      checks.push(...(yield* configuredTeamChecks(fs, configured, team)));
    }
  }
  const cwdIsAbsolute = path.isAbsolute(options.cwd);
  const cwdExists = cwdIsAbsolute && (yield* fs.exists(options.cwd));
  checks.push({
    detail: cwdExists ? 'absolute checkout path exists' : 'expected an existing absolute checkout path',
    name: localCheckoutName(config),
    status: cwdExists ? 'ok' : 'fail',
  });
  for (const share of shares) checks.push({detail: share.root, name: `memory root ${share.team}`, status: 'ok'});
  const receipt: CursorCloudVerifyReceiptV2 = {
    checks,
    memoryRoot: firstShare.root,
    memoryRoots: EffectArray.map(shares, share => share.root),
    profile: 'shared-read-write',
    provider: 'cursor-cloud',
    shares,
    status: EffectArray.some(checks, check => check.status === 'fail') ? 'fail' : 'ok',
    team: firstShare.team,
    teams,
    version: 2,
  };
  yield* printCursorCloudVerifyReceipt(receipt, options.json);
  if (receipt.status === 'fail') {
    throw CursorCloudOperationError.make({
      message: 'Cursor Cloud verification failed; resolve the failed checks above.',
    });
  }
});

const localCheckoutName = (config: RuntimeConfig) =>
  codeGraphEnabled(config) ? 'local graph checkout' : 'local checkout';

const printCursorCloudVerifyReceipt = Effect.fn('cursorCloud.printVerifyReceipt')(function* (
  receipt: CursorCloudVerifyReceiptV2,
  json?: boolean,
) {
  if (json === true) {
    yield* Console.log(JSON.stringify(receipt));
    return;
  }
  yield* Console.log('Cursor Cloud verification');
  for (const check of receipt.checks) {
    yield* Console.log(`${Effect2.pipe(check.status, EffectString.toUpperCase)} ${check.name}: ${check.detail}`);
  }
  yield* Console.log(`Status: ${receipt.status}`);
});

function requiredIdentity(value: string, label: string): string {
  const normalized = uriSegment(Effect2.pipe(value, EffectString.trim));
  if (!Effect2.pipe(value, EffectString.trim) || normalized === 'unknown') {
    throw CursorCloudOperationError.make({message: `Cursor Cloud ${label} must contain a portable identifier.`});
  }
  return normalized;
}

function cursorCloudDefaultIdentity(
  configured: string,
  source: RuntimeConfig['userSource'] | RuntimeConfig['agentIdSource'],
): string {
  return source === 'cursor-cloud-profile' || source === 'environment' ? configured : DEFAULT_CURSOR_CLOUD_IDENTITY;
}

function assertEquivalentWritableTeam(existing: ShareTeamConfig, remote: string, team: string, provider: string): void {
  if (Effect2.pipe(existing.remote, EffectString.trim) !== remote) {
    throw CursorCloudOperationError.make({
      message: `${provider} memory team "${team}" already uses a different remote. Review it with threadnote share status before changing configuration.`,
    });
  }
  if (shareTeamAccess(existing) !== 'read-write') {
    throw CursorCloudOperationError.make({
      message: `${provider} memory team "${team}" is not read-write. Change it explicitly with threadnote share set-access before retrying.`,
    });
  }
}

export const configuredTeamChecks = Effect.fn('cursorCloud.configuredTeamChecks')(function* (
  fs: FileSystem.FileSystem,
  configured: ShareTeamConfig,
  team: string,
) {
  const remoteStatus = yield* Effect.try({
    try: () => credentialFreeGitRemote(configured.remote),
    catch: cause => CursorCloudOperationError.make({cause, message: 'Cursor Cloud Git remote validation failed.'}),
  }).pipe(
    Effect.as('ok' as const),
    Effect.orElseSucceed(() => 'fail' as const),
  );
  return [
    {
      detail: shareTeamAccess(configured),
      name: `share access ${team}`,
      status: shareTeamAccess(configured) === 'read-write' ? ('ok' as const) : ('fail' as const),
    },
    {
      detail: remoteStatus === 'ok' ? 'credential-free remote' : 'remote contains credentials or is invalid',
      name: `Git remote ${team}`,
      status: remoteStatus,
    },
    {
      detail: (yield* fs.exists(configured.worktree)) ? 'present' : 'missing',
      name: `share worktree ${team}`,
      status: (yield* fs.exists(configured.worktree)) ? ('ok' as const) : ('fail' as const),
    },
    {
      detail: (yield* fs.exists(configured.gitdir)) ? 'present' : 'missing',
      name: `share gitdir ${team}`,
      status: (yield* fs.exists(configured.gitdir)) ? ('ok' as const) : ('fail' as const),
    },
  ] satisfies readonly CursorCloudVerifyCheck[];
});

function isNonEmptyCursorCloudTeam(value: unknown): value is string {
  return typeof value === 'string' && Boolean(Effect2.pipe(value, EffectString.trim));
}

function cursorCloudTeamsFromEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): readonly string[] | undefined {
  const rawTeams = Effect2.pipe(environment[CURSOR_CLOUD_TEAMS_ENV], effectOptionalString =>
    effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
  );
  const rawTeam = Effect2.pipe(environment[CURSOR_CLOUD_TEAM_ENV], effectOptionalString =>
    effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
  );
  if (!rawTeams && !rawTeam) {
    return undefined;
  }
  let decoded: unknown;
  if (rawTeams) {
    try {
      decoded = JSON.parse(rawTeams);
    } catch {
      throw CursorCloudOperationError.make({message: `${CURSOR_CLOUD_TEAMS_ENV} must be a JSON array of share names.`});
    }
    if (
      !EffectArray.isArray(decoded) ||
      decoded.length === 0 ||
      !EffectArray.every(decoded, isNonEmptyCursorCloudTeam)
    ) {
      throw CursorCloudOperationError.make({
        message: `${CURSOR_CLOUD_TEAMS_ENV} must be a non-empty JSON array of share names.`,
      });
    }
  } else {
    return normalizeCursorCloudTeams(rawTeam);
  }
  const teams = normalizeCursorCloudTeams(decoded);
  if (rawTeam && !teams.includes(normalizeTeamName(rawTeam))) {
    throw CursorCloudOperationError.make({
      message: `${CURSOR_CLOUD_TEAM_ENV} must name one of the shares in ${CURSOR_CLOUD_TEAMS_ENV}.`,
    });
  }
  return teams;
}
