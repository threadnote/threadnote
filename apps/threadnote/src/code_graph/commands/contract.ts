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
import {selectCompatibleReadyCodeGraphSnapshot} from '@threadnote/graph/query/ready_snapshot';
import {observeCodeGraphQueryScope} from '@threadnote/graph/query/scope';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import {CodeGraphStore} from '@threadnote/graph/store';
import type {RepositoryIdentity} from '@threadnote/graph/types';
import {SystemInfo} from '@threadnote/platform/system';
import {writeFinalCliOutput} from '../../effect/cli/output.js';
import {boolean, optionalPath, optionalString} from '../../effect/cli/flags.js';
import type {CliRuntimeRunner} from '../../effect/cli_runtime_contract.js';

export interface CodeGraphContractInput {
  readonly cwd: string;
  readonly maximumTokens?: number;
  readonly output?: CodeGraphContractRequest['output'];
  readonly project?: string;
  readonly selector: CodeGraphContractSelector;
  /** Returns a reason to refuse the read, for example a refresh that must finish first. */
  readonly beforeRead?: (identity: RepositoryIdentity) => Effect.Effect<string | undefined, unknown>;
}

export type CodeGraphContractRead =
  {readonly evidence: CodeGraphContractEvidence; readonly text: string} | {readonly unavailable: string};

const present = (value: string | undefined) => value !== undefined && EffectString.isNonEmpty(EffectString.trim(value));

/**
 * Read contract evidence from the ready graph of a checkout, in the configured project scope. It reads only a
 * compatible ready snapshot and current source files; it never starts indexing and never needs symbol vectors.
 */
export const readCodeGraphContract = Effect.fn('codeGraph.contract.forCheckout')(function* (
  config: RuntimeConfig,
  input: CodeGraphContractInput,
) {
  const path = yield* Path.Path;
  const identity = yield* resolveRepositoryIdentity(input.cwd);
  const projectScope = yield* observeCodeGraphQueryScope(
    config.agentContextHome,
    input.cwd,
    identity,
    yield* CodeGraphLanguagePackRegistry,
    {manifestPath: config.manifestPath, ...(input.project === undefined ? {} : {project: input.project})},
  );
  const refused = input.beforeRead === undefined ? undefined : yield* input.beforeRead(identity);
  if (refused !== undefined) return {unavailable: refused} satisfies CodeGraphContractRead;
  const layout = codeGraphLayout(
    path,
    config.agentContextHome,
    identity.checkoutId,
    identity.worktreeId,
    projectScope?.scope?.scopeKey,
  );
  const store = yield* CodeGraphStore;
  const {snapshot} = yield* selectCompatibleReadyCodeGraphSnapshot({
    databasePath: layout.databasePath,
    identity,
    projectScope,
    store,
  });
  if (snapshot === undefined)
    return {
      unavailable: `No ready code graph snapshot exists${projectScope === undefined ? '' : ` for project "${projectScope.project.name}"`}. Run \`threadnote graph index --no-vectors\` first.`,
    } satisfies CodeGraphContractRead;
  const notes =
    snapshot.commit === identity.headCommit
      ? []
      : [
          `Graph snapshot ${EffectString.slice(0, 12)(snapshot.commit)} is not HEAD ${EffectString.slice(0, 12)(identity.headCommit)}; sites in changed files are marked stale.`,
        ];
  const evidence = yield* readCodeGraphContractEvidence({
    databasePath: layout.databasePath,
    identity,
    layout,
    notes,
    selector: input.selector,
    snapshot,
    store,
    threadnoteHome: config.agentContextHome,
    ...(input.maximumTokens === undefined ? {} : {maximumTokens: input.maximumTokens}),
    ...(input.output === undefined ? {} : {output: input.output}),
  });
  return {evidence, text: renderCodeGraphContractEvidence(evidence)} satisfies CodeGraphContractRead;
});

export const runCodeGraphContract = Effect.fn('codeGraph.command.contract')(function* (
  config: RuntimeConfig,
  options: {
    readonly cwd?: string;
    readonly json: boolean;
    readonly path?: string;
    readonly project?: string;
    readonly symbol?: string;
  },
) {
  if (present(options.symbol) === present(options.path)) {
    const message = 'Contract evidence needs exactly one of --symbol or --path.';
    yield* writeFinalCliOutput(options.json ? JSON.stringify({unavailable: message}) : message);
    return;
  }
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
  if ('unavailable' in read) {
    yield* writeFinalCliOutput(options.json ? JSON.stringify({unavailable: read.unavailable}) : read.unavailable);
    return;
  }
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
