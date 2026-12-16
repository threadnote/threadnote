import {Effect, Path} from 'effect';
import {Command} from 'effect/cli';
import * as EffectString from 'effect/String';
import type {RuntimeConfig} from '@threadnote/workspace/config';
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
import {observeCodeGraphQueryScope} from '@threadnote/graph/query/scope';
import {codeGraphSnapshotRuntimeStaleReason} from '@threadnote/graph/query/snapshot_runtime';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import {CodeGraphStore, type CodeGraphStoreShape} from '@threadnote/graph/store';
import type {RepositoryIdentity} from '@threadnote/graph/types';
import {SystemInfo} from '@threadnote/platform/system';
import {writeFinalCliOutput} from '../../effect/cli/output.js';
import {boolean, optionalPath, optionalString} from '../../effect/cli/flags.js';
import type {CliRuntimeRunner} from '../../effect/cli_runtime_contract.js';
import {CodeGraphCommandError} from './error.js';

type CodeGraphContractRead =
  | {readonly evidence: CodeGraphContractEvidence; readonly text: string}
  | {readonly unavailable: string; readonly indexCommand?: string};

const present = (value: string | undefined) => value !== undefined && EffectString.isNonEmpty(EffectString.trim(value));

type CodeGraphContractSnapshot =
  | {
      readonly identity: RepositoryIdentity;
      readonly layout: ReturnType<typeof codeGraphLayout>;
      readonly notes: readonly string[];
      readonly snapshot: {readonly commit: string; readonly id: string};
      readonly store: CodeGraphStoreShape;
    }
  | {readonly unavailable: string; readonly indexCommand?: string};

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
    /** Returns a reason to refuse the read, for example a refresh that must finish first. */
    readonly beforeRead?: (identity: RepositoryIdentity) => Effect.Effect<string | undefined, unknown>;
  },
) {
  const path = yield* Path.Path;
  const identity = yield* resolveRepositoryIdentity(input.cwd);
  const languagePacks = yield* CodeGraphLanguagePackRegistry;
  const projectScope = yield* observeCodeGraphQueryScope(config.agentContextHome, input.cwd, identity, languagePacks, {
    manifestPath: config.manifestPath,
    ...(input.project === undefined ? {} : {project: input.project}),
  });
  const refused = input.beforeRead === undefined ? undefined : yield* input.beforeRead(identity);
  if (refused !== undefined) return contractSnapshot({unavailable: refused});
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
  if (snapshot === undefined)
    return contractSnapshot({
      unavailable: incompatibleSnapshotObserved
        ? 'The ready graph has a different project definition or dependency closure. Rebuild the selected project graph.'
        : `No ready code graph snapshot exists${projectScope === undefined ? '' : ` for project "${projectScope.project.name}"`}.`,
      indexCommand: `${codeGraphIndexCommand(projectScope?.project.name)} --no-vectors`,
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
          `Graph snapshot ${EffectString.slice(0, 12)(snapshot.commit)} is not HEAD ${EffectString.slice(0, 12)(identity.headCommit)}; sites in changed files are marked stale.`,
        ]),
    ...(runtimeStaleReason === undefined
      ? []
      : [
          `Graph snapshot is stale for this runtime (${runtimeStaleReason}); run \`${codeGraphIndexCommand(projectScope?.project.name)} --no-vectors\` for current evidence.`,
        ]),
  ];
  return contractSnapshot({identity, layout, notes, snapshot, store});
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
    readonly beforeRead?: (identity: RepositoryIdentity) => Effect.Effect<string | undefined, unknown>;
  },
) {
  const opened = yield* openCodeGraphContractSnapshot(config, input);
  if ('unavailable' in opened) return opened satisfies CodeGraphContractRead;
  const evidence = yield* readCodeGraphContractEvidence({
    databasePath: opened.layout.databasePath,
    identity: opened.identity,
    layout: opened.layout,
    notes: opened.notes,
    selector: input.selector,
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
    options => withRuntime(config => runCodeGraphContract(config, options)),
  ).pipe(
    Command.withDescription(
      'Show resolved call sites with exact call text, and structural covering tests, for a symbol or file',
    ),
  );
}
