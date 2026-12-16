import {Array as EffectArray, Effect, Option, Path} from 'effect';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import * as EffectString from 'effect/String';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import type {RepositoryIdentity} from '@threadnote/graph/types';
import {CODE_GRAPH_CONTRACT_MAXIMUM_TOKENS} from '@threadnote/graph/query/contract_evidence';
import {resolveCodeGraphScopeRoute} from '@threadnote/graph/scope/routing';
import {CodeGraphWatcher} from '@threadnote/graph/watcher';
import {readCodeGraphContract} from '../../../code_graph/commands/contract.js';
import {MCP_CODE_GRAPH_MINIMUM_ESTIMATED_TOKENS} from '../../code_graph_projection.js';
import {argumentError, mcpErrorResult} from '../common.js';
import {codeGraphRefreshNeedsReconnect} from './ready_read.js';

const trimmed = (value: string | undefined) => (value === undefined ? '' : EffectString.trim(value));

/**
 * inspect_code_graph operation=contract: `symbol` names a symbol or path#symbol; `query` names an indexed repository
 * file or a symbol. The read uses a compatible ready local graph in the project scope and never starts indexing.
 */
export function codeGraphContractMcpResult(
  config: RuntimeConfig,
  input: {
    readonly callerCwd: string;
    readonly budgetTokens?: number;
    readonly executionBudgetMilliseconds: number;
    readonly project?: string;
    readonly query?: string;
    readonly responseFormat?: 'agent' | 'dual' | 'text';
    readonly symbol?: string;
    /** Names of the given parameters that operation=contract does not use. */
    readonly unsupported: readonly string[];
  },
) {
  const checked = localReadArguments(
    'contract',
    'callerCwd, symbol or query, project, budgetTokens and responseFormat',
    input,
  );
  if ('error' in checked) return Effect.succeed(checked.error);
  const {output, project} = checked;
  const symbol = trimmed(input.symbol);
  const query = trimmed(input.query);
  if (symbol === '' && query === '')
    return Effect.succeed(
      argumentError('inspect_code_graph operation=contract requires symbol, or query with a repository file path.'),
    );
  if (symbol !== '' && query !== '')
    return Effect.succeed(argumentError('inspect_code_graph operation=contract uses symbol or query, not both.'));
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    if (!path.isAbsolute(input.callerCwd))
      return argumentError('inspect_code_graph callerCwd must be an absolute workspace path.');
    const read = yield* readCodeGraphContract(config, {
      cwd: input.callerCwd,
      output,
      selector: symbol === '' ? {kind: 'query', value: query} : {kind: 'symbol', value: symbol},
      ...(input.budgetTokens === undefined ? {} : {maximumTokens: input.budgetTokens}),
      ...(project === undefined ? {} : {project}),
      beforeRead: yield* readyReadGuard(config, input.callerCwd, project, 'contract evidence'),
    });
    if ('unavailable' in read) return unavailableResult(read, project);
    return evidenceResult(output, read.text, read.evidence);
  }).pipe(
    withRequestDeadline(
      input.executionBudgetMilliseconds,
      'Contract evidence did not finish within the request deadline. Retry, or name one symbol with path#symbol.',
    ),
  );
}

/**
 * Shared checks of a local ready-graph read operation: no unused parameter, a budget in range, the output
 * representations for `responseFormat`, and the trimmed project.
 */
export function localReadArguments(
  operation: string,
  uses: string,
  input: {
    readonly budgetTokens?: number;
    readonly project?: string;
    readonly responseFormat?: 'agent' | 'dual' | 'text';
    readonly unsupported: readonly string[];
  },
):
  | {readonly error: CallToolResult}
  | {readonly output: 'json' | 'text' | 'text-and-json'; readonly project: string | undefined} {
  if (input.unsupported.length > 0)
    return {
      error: argumentError(
        `inspect_code_graph operation=${operation} uses ${uses}; omit ${EffectArray.join(input.unsupported, ', ')}.`,
      ),
    };
  if (
    input.budgetTokens !== undefined &&
    (input.budgetTokens < MCP_CODE_GRAPH_MINIMUM_ESTIMATED_TOKENS ||
      input.budgetTokens > CODE_GRAPH_CONTRACT_MAXIMUM_TOKENS)
  )
    return {
      error: argumentError(
        `Local inspect_code_graph budgetTokens must be an integer from ${MCP_CODE_GRAPH_MINIMUM_ESTIMATED_TOKENS} to ${CODE_GRAPH_CONTRACT_MAXIMUM_TOKENS}.`,
      ),
    };
  const output = input.responseFormat === 'text' ? 'json' : input.responseFormat === 'dual' ? 'text-and-json' : 'text';
  return {output, project: trimmed(input.project) || undefined};
}

/** A refresh that must reconnect the runtime blocks every ready read, as it does for the other operations. */
export const readyReadGuard = Effect.fn('codeGraph.mcp.readyReadGuard')(function* (
  config: RuntimeConfig,
  callerCwd: string,
  project: string | undefined,
  evidence: string,
) {
  const route = yield* resolveCodeGraphScopeRoute(config.manifestPath, callerCwd, project);
  const watcher = yield* CodeGraphWatcher;
  return (identity: RepositoryIdentity) =>
    watcher
      .cachedStatus(identity.worktreeId, {
        cwd: identity.repoRoot,
        threadnoteHome: config.agentContextHome,
        ...(route.state === 'selected' ? {project: route.project} : {}),
      })
      .pipe(
        Effect.map(status =>
          codeGraphRefreshNeedsReconnect(Option.getOrUndefined(status))
            ? `The code graph refresh needs the Threadnote runtime to reconnect before ${evidence} can be read. Restart the MCP client, then retry.`
            : undefined,
        ),
      );
});

export function unavailableResult(
  read: {readonly unavailable: string; readonly indexCommand?: string},
  project?: string,
) {
  return {
    content: [
      {
        type: 'text' as const,
        text:
          read.indexCommand === undefined
            ? read.unavailable
            : `${read.unavailable} Run analyze_code_graph with operation "stats" and freshness "ready"${project === undefined ? '' : ` and project "${project}"`} to build the graph, then retry. CLI: \`${read.indexCommand}\`.`,
      },
    ],
    isError: true,
  };
}

/** The requested representations: text, JSON text, or text with structured content. */
export function evidenceResult(output: 'json' | 'text' | 'text-and-json', text: string, evidence: object) {
  if (output === 'json') return {content: [{type: 'text' as const, text: JSON.stringify(evidence)}]};
  if (output === 'text-and-json') return {content: [{type: 'text' as const, text}], structuredContent: {...evidence}};
  return {content: [{type: 'text' as const, text}]};
}

export function withRequestDeadline(milliseconds: number, message: string) {
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: milliseconds,
        orElse: () => Effect.succeed({content: [{type: 'text' as const, text: message}], isError: true}),
      }),
      Effect.catch(error => Effect.succeed(mcpErrorResult(error))),
    );
}
