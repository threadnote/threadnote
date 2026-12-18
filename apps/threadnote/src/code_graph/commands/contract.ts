import {Effect, FileSystem, Path} from 'effect';
import {Command} from 'effect/cli';
import * as EffectString from 'effect/String';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {codeGraphScopeAdmitsPath} from '@threadnote/graph/scope/applicability';
import {CodeGraphLanguagePackRegistry} from '@threadnote/graph/languages/registry';
import {codeGraphLayout} from '@threadnote/graph/layout';
import {
  readCodeGraphContractEvidence,
  renderCodeGraphContractEvidence,
  type CodeGraphContractEvidence,
  type CodeGraphContractRequest,
  type CodeGraphContractSelector,
} from '@threadnote/graph/query/contract_evidence';
import {codeGraphIndexCommand} from '@threadnote/graph/query/render';
import {selectCompatibleReadyCodeGraphSnapshot} from '@threadnote/graph/query/ready_snapshot';
import type {CodeGraphScopeRoute} from '@threadnote/graph/scope/routing';
import {observeCodeGraphQueryScope, type CodeGraphQueryScope} from '@threadnote/graph/query/scope';
import {codeGraphSnapshotRuntimeStaleReason} from '@threadnote/graph/query/snapshot_runtime';
import {parseCodeGraphEndpointSelector} from '@threadnote/graph/query/selector';
import {
  renderCodeGraphScopeSelection,
  resolveCodeGraphScopeRepository,
  selectCodeGraphScopeProject,
  type CodeGraphScopeRepository,
  type CodeGraphScopeSelection,
} from '@threadnote/graph/scope/selection';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import {CodeGraphStore, type CodeGraphStoreShape} from '@threadnote/graph/store';
import type {RepositoryIdentity} from '@threadnote/graph/types';
import {SystemInfo} from '@threadnote/platform/system';
import {writeFinalCliOutput} from '../../effect/cli/output.js';
import {boolean, optionalPath, optionalString} from '../../effect/cli/flags.js';
import type {CliRuntimeRunner} from '../../effect/cli_runtime_contract.js';
import {whenCodeGraphOn} from '../setting.js';
import {CodeGraphCommandError} from './error.js';

type CodeGraphContractRead =
  {readonly evidence: CodeGraphContractEvidence; readonly text: string} | CodeGraphContractUnavailable;

interface CodeGraphContractUnavailable {
  readonly unavailable: string;
  readonly indexCommand?: string;
  /** The selected graph project. `unavailable` names it and, for a project that the read chose itself, the reason. */
  readonly project?: string;
}

/** Returns a reason to refuse the read, for example a refresh that must finish first. */
export type CodeGraphReadyReadGuard = (
  identity: RepositoryIdentity,
  project: CodeGraphQueryScope['project'] | undefined,
) => Effect.Effect<string | undefined, unknown>;

const present = (value: string | undefined) => value !== undefined && EffectString.isNonEmpty(EffectString.trim(value));

type CodeGraphContractSnapshot =
  | {
      readonly identity: RepositoryIdentity;
      readonly layout: ReturnType<typeof codeGraphLayout>;
      readonly notes: readonly string[];
      /** The selected project graph; absent for a repository without a configured project. */
      readonly projectScope?: CodeGraphQueryScope;
      readonly snapshot: {readonly commit: string; readonly id: string};
      readonly store: CodeGraphStoreShape;
    }
  | CodeGraphContractUnavailable;

const contractSnapshot = (value: CodeGraphContractSnapshot) => value;

/**
 * Open the compatible ready graph snapshot of a checkout, in the configured project scope, with notes for a snapshot
 * that is not HEAD or is stale for this runtime. It never starts indexing. `indexCommand` names the CLI command that
 * builds a missing graph; each surface adds its own route to it.
 */
export const openCodeGraphContractSnapshot = Effect.fn('codeGraph.contract.openSnapshot')(function* (
  config: RuntimeConfig,
  input: {
    readonly cwd: string;
    readonly project?: string;
    /** Set when the caller chose the project from request evidence; it replaces `project`. */
    readonly selection?: CodeGraphScopeSelection;
    /** The route of `cwd`, when the choice of the project already resolved it. */
    readonly route?: CodeGraphScopeRoute;
    readonly beforeRead?: CodeGraphReadyReadGuard;
  },
) {
  const {selection} = input;
  const requested = selection?.project ?? input.project;
  const because = (reason: string) =>
    selection === undefined ? reason : `${renderCodeGraphScopeSelection(selection)}\n${reason}`;
  const path = yield* Path.Path;
  const identity = yield* resolveRepositoryIdentity(input.cwd);
  const languagePacks = yield* CodeGraphLanguagePackRegistry;
  const projectScope = yield* observeCodeGraphQueryScope(config.agentContextHome, input.cwd, identity, languagePacks, {
    manifestPath: config.manifestPath,
    ...(requested === undefined ? {} : {project: requested}),
    route: input.route,
  });
  const refused = input.beforeRead === undefined ? undefined : yield* input.beforeRead(identity, projectScope?.project);
  const project = projectScope === undefined ? {} : {project: projectScope.project.name};
  const forProject = projectScope === undefined ? '' : ` for project "${projectScope.project.name}"`;
  if (refused !== undefined) return contractSnapshot({unavailable: because(refused), ...project});
  const layout = codeGraphLayout(
    path,
    config.agentContextHome,
    identity.checkoutId,
    identity.worktreeId,
    projectScope?.scope?.scopeKey,
  );
  const store = yield* CodeGraphStore;
  const {snapshot, incompatibleSnapshotObserved} = yield* selectCompatibleReadyCodeGraphSnapshot({
    databasePath: layout.databasePath,
    identity,
    projectScope,
    store,
  });
  const indexCommand = `${codeGraphIndexCommand(projectScope?.project.name)} --no-vectors`;
  if (snapshot === undefined)
    return contractSnapshot({
      unavailable: because(
        incompatibleSnapshotObserved
          ? `The ready graph${forProject} has a different project definition or dependency closure. Rebuild the selected project graph.`
          : `No ready code graph snapshot exists${forProject}.`,
      ),
      indexCommand,
      ...project,
    });
  const runtimeStaleReason = yield* codeGraphSnapshotRuntimeStaleReason(
    store,
    layout.databasePath,
    snapshot,
    languagePacks,
    projectScope === undefined ? {layout, identity} : undefined,
  );
  const notes = [
    ...(snapshot.commit === identity.headCommit
      ? []
      : [
          `Graph snapshot ${EffectString.slice(0, 12)(snapshot.commit)} is not HEAD ${EffectString.slice(0, 12)(identity.headCommit)}; sites in changed files are marked stale.${runtimeStaleReason === undefined ? ` If files of this graph changed, run \`${indexCommand}\`.` : ''}`,
        ]),
    ...(runtimeStaleReason === undefined
      ? []
      : [
          `Graph snapshot is stale for this runtime (${runtimeStaleReason}); run \`${indexCommand}\` for current evidence.`,
        ]),
  ];
  return contractSnapshot({
    identity,
    layout,
    notes,
    ...(projectScope === undefined ? {} : {projectScope}),
    snapshot,
    store,
  });
});

interface NamedPath {
  readonly path: string;
  readonly symbol?: string;
  /** A `query` without a folder can name a symbol; it is a path only when the checkout has that file. */
  readonly unproven?: true;
}

/** The path that a selector names. A bare symbol names none, so it never selects a project. */
function selectorPath({kind, value: raw}: CodeGraphContractSelector): NamedPath | undefined {
  const value = EffectString.trim(raw);
  if (kind === 'ids' || value === '') return undefined;
  if (kind === 'file') return {path: value};
  const {path, symbol} = parseCodeGraphEndpointSelector(value);
  // The parser removes `./`, which is relative to the caller here.
  if (path !== undefined) return {path: EffectString.slice(0, value.length - symbol.length - 1)(value), symbol};
  if (kind === 'symbol') return undefined;
  return /[/\\]/u.test(value) ? {path: value} : {path: value, unproven: true};
}

const selectorEvidence = Effect.fn('codeGraph.contract.selectorEvidence')(function* (
  repository: CodeGraphScopeRepository,
  named: NamedPath | undefined,
) {
  if (named === undefined) return {paths: []};
  const relative = repository.relative(named.path);
  if (relative === undefined) return {paths: [], unresolved: [named.path]};
  if (named.unproven !== true) return {paths: [relative]};
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isFile = yield* fs.stat(path.join(repository.root, relative)).pipe(
    Effect.map(info => info.type === 'File'),
    Effect.orElseSucceed(() => false),
  );
  return {paths: isFile ? [relative] : []};
});

/**
 * Read contract evidence from the ready graph of a checkout, in the configured project scope. It reads only a
 * compatible ready snapshot and current source files; it never starts indexing and never needs symbol vectors.
 */
export const readCodeGraphContract = Effect.fn('codeGraph.contract.forCheckout')(function* (
  config: RuntimeConfig,
  input: {
    readonly cwd: string;
    readonly maximumTokens?: number;
    readonly output?: CodeGraphContractRequest['output'];
    readonly project?: string;
    readonly selector: CodeGraphContractSelector;
    readonly beforeRead?: CodeGraphReadyReadGuard;
  },
) {
  const path = yield* Path.Path;
  const named = selectorPath(input.selector);
  const {route, selection} = yield* selectCodeGraphScopeProject({
    manifestPath: config.manifestPath,
    cwd: input.cwd,
    project: input.project,
    tiers: [{selectedFrom: 'selector' as const, read: repository => selectorEvidence(repository, named)}],
  });
  // The graph stores repository-relative paths. Only a path in another form needs the repository root.
  const located =
    named === undefined || !(path.isAbsolute(named.path) || /^\.{1,2}[/\\]/u.test(named.path))
      ? undefined
      : (yield* resolveCodeGraphScopeRepository(input.cwd)).relative(named.path);
  const selector: CodeGraphContractSelector =
    named === undefined || located === undefined
      ? input.selector
      : {...input.selector, value: named.symbol === undefined ? located : `${located}#${named.symbol}`};
  const opened = yield* openCodeGraphContractSnapshot(config, {
    cwd: input.cwd,
    ...(input.project === undefined ? {} : {project: input.project}),
    ...(selection === undefined ? {} : {selection}),
    route,
    ...(input.beforeRead === undefined ? {} : {beforeRead: input.beforeRead}),
  });
  if ('unavailable' in opened) return opened satisfies CodeGraphContractRead;
  const {projectScope} = opened;
  const file = located ?? named?.path;
  const uncovered =
    projectScope !== undefined &&
    file !== undefined &&
    named?.unproven !== true &&
    !codeGraphScopeAdmitsPath(projectScope.scope, file);
  const evidence = yield* readCodeGraphContractEvidence({
    databasePath: opened.layout.databasePath,
    identity: opened.identity,
    layout: opened.layout,
    notes: uncovered
      ? [
          ...opened.notes,
          `Project "${projectScope.project.name}" does not cover ${file}; set project to one that does.`,
        ]
      : opened.notes,
    ...(selection !== undefined
      ? {projectSelection: selection}
      : projectScope === undefined
        ? {}
        : {project: projectScope.project.name}),
    selector,
    snapshot: opened.snapshot,
    store: opened.store,
    threadnoteHome: config.agentContextHome,
    ...(input.maximumTokens === undefined ? {} : {maximumTokens: input.maximumTokens}),
    ...(input.output === undefined ? {} : {output: input.output}),
  });
  return {evidence, text: renderCodeGraphContractEvidence(evidence)} satisfies CodeGraphContractRead;
});

const runCodeGraphContract = Effect.fn('codeGraph.command.contract')(function* (
  config: RuntimeConfig,
  options: {
    readonly cwd?: string;
    readonly json: boolean;
    readonly path?: string;
    readonly project?: string;
    readonly symbol?: string;
  },
) {
  if (present(options.symbol) === present(options.path))
    return yield* CodeGraphCommandError.make({message: 'Contract evidence needs exactly one of --symbol or --path.'});
  const system = yield* SystemInfo;
  const cwd = present(options.cwd) ? EffectString.trim(options.cwd ?? '') : system.currentDirectory();
  const read: CodeGraphContractRead = yield* readCodeGraphContract(config, {
    cwd,
    output: options.json ? 'json' : 'text',
    selector: present(options.path)
      ? {kind: 'file', value: options.path ?? ''}
      : {kind: 'symbol', value: options.symbol ?? ''},
    ...(present(options.project) ? {project: EffectString.trim(options.project ?? '')} : {}),
  });
  if ('unavailable' in read)
    return yield* CodeGraphCommandError.make({
      message:
        read.indexCommand === undefined ? read.unavailable : `${read.unavailable} Run \`${read.indexCommand}\` first.`,
    });
  yield* writeFinalCliOutput(options.json ? JSON.stringify(read.evidence) : read.text);
});

export function makeCodeGraphContractCommand(withRuntime: CliRuntimeRunner) {
  return Command.make(
    'contract',
    {
      cwd: optionalPath('cwd', 'Repository or worktree directory; defaults to the current directory'),
      json: boolean('json', 'Emit versioned machine-readable JSON'),
      path: optionalString('path', 'Repository file whose declarations to inspect, instead of --symbol'),
      project: optionalString('project', 'Configured project whose scoped graph to read'),
      symbol: optionalString('symbol', 'Symbol or path#symbol whose call sites and covering tests to show'),
    },
    options => withRuntime(whenCodeGraphOn(config => runCodeGraphContract(config, options))),
  ).pipe(
    Command.withDescription(
      'Show resolved call sites with exact call text, and structural covering tests, for a symbol or file',
    ),
  );
}
