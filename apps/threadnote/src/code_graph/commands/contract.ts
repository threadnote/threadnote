import {Effect, Path} from 'effect';
import {Command} from 'effect/cli';
import * as EffectString from 'effect/String';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {codeGraphLayout} from '@threadnote/graph/layout';
import {
  readCodeGraphContractEvidence,
  renderCodeGraphContractEvidence,
  type CodeGraphContractEvidence,
} from '@threadnote/graph/query/contract_evidence';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import {CodeGraphStore} from '@threadnote/graph/store';
import {SystemInfo} from '@threadnote/platform/system';
import {writeFinalCliOutput} from '../../effect/cli/output.js';
import {boolean, optionalPath, optionalString} from '../../effect/cli/flags.js';
import type {CliRuntimeRunner} from '../../effect/cli_runtime_contract.js';

export interface CodeGraphContractInput {
  readonly cwd: string;
  readonly maximumTokens?: number;
  readonly path?: string;
  readonly symbol?: string;
}

export type CodeGraphContractRead =
  {readonly evidence: CodeGraphContractEvidence; readonly text: string} | {readonly unavailable: string};

const present = (value: string | undefined) => value !== undefined && EffectString.isNonEmpty(EffectString.trim(value));

/**
 * Read contract evidence from the ready graph of a checkout. It reads only the ready snapshot and current source
 * files; it never starts indexing and never needs symbol vectors.
 */
export const readCodeGraphContract = Effect.fn('codeGraph.contract.forCheckout')(function* (
  config: RuntimeConfig,
  input: CodeGraphContractInput,
) {
  if (present(input.symbol) === present(input.path))
    return {unavailable: 'Contract evidence needs exactly one of symbol or path.'} satisfies CodeGraphContractRead;
  const path = yield* Path.Path;
  const identity = yield* resolveRepositoryIdentity(input.cwd);
  const layout = codeGraphLayout(path, config.agentContextHome, identity.checkoutId, identity.worktreeId);
  const store = yield* CodeGraphStore;
  const snapshot = yield* store.readySnapshot(layout.databasePath, identity.worktreeId);
  if (snapshot === undefined)
    return {
      unavailable: 'No ready code graph snapshot exists. Run `threadnote graph index --no-vectors` first.',
    } satisfies CodeGraphContractRead;
  const evidence = yield* readCodeGraphContractEvidence({
    databasePath: layout.databasePath,
    identity,
    layout,
    snapshot,
    store,
    threadnoteHome: config.agentContextHome,
    ...(present(input.symbol) ? {symbol: input.symbol} : {path: input.path}),
    ...(input.maximumTokens === undefined ? {} : {maximumTokens: input.maximumTokens}),
  });
  const headNote =
    snapshot.commit === identity.headCommit
      ? ''
      : `\nGraph snapshot ${EffectString.slice(0, 12)(snapshot.commit)} is not HEAD ${EffectString.slice(0, 12)(identity.headCommit)}; sites in changed files are marked stale.`;
  return {evidence, text: `${renderCodeGraphContractEvidence(evidence)}${headNote}`} satisfies CodeGraphContractRead;
});

export const runCodeGraphContract = Effect.fn('codeGraph.command.contract')(function* (
  config: RuntimeConfig,
  options: {readonly cwd?: string; readonly json: boolean; readonly path?: string; readonly symbol?: string},
) {
  const system = yield* SystemInfo;
  const cwd = present(options.cwd) ? EffectString.trim(options.cwd ?? '') : system.currentDirectory();
  const read: CodeGraphContractRead = yield* readCodeGraphContract(config, {
    cwd,
    ...(options.symbol === undefined ? {} : {symbol: options.symbol}),
    ...(options.path === undefined ? {} : {path: options.path}),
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
      symbol: optionalString('symbol', 'Symbol or path#symbol whose call sites and covering tests to show'),
    },
    options => withRuntime(config => runCodeGraphContract(config, options)),
  ).pipe(
    Command.withDescription(
      'Show resolved call sites with exact call text, and structural covering tests, for a symbol or file',
    ),
  );
}
