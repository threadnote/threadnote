import {Effect, Path} from 'effect';
import * as EffectString from 'effect/String';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {readCodeGraphContract} from '../../../code_graph/commands/contract.js';
import {argumentError, mcpErrorResult} from '../common.js';

const trimmed = (value: string | undefined) => (value === undefined ? '' : EffectString.trim(value));

/**
 * inspect_code_graph operation=contract: `symbol` names a symbol or path#symbol; `query` names a repository file, or a
 * symbol when it has no file extension. The read uses the ready local graph and never starts indexing.
 */
export function codeGraphContractMcpResult(
  config: RuntimeConfig,
  input: {
    readonly callerCwd: string;
    readonly budgetTokens?: number;
    readonly query?: string;
    readonly responseFormat?: 'agent' | 'dual' | 'text';
    readonly symbol?: string;
    readonly unsupported: boolean;
  },
) {
  if (input.unsupported)
    return Effect.succeed(
      argumentError(
        'inspect_code_graph operation=contract reads the local checkout: give callerCwd with symbol or query (a file path); omit workset, cursor, output and base.',
      ),
    );
  const symbol = trimmed(input.symbol);
  const query = trimmed(input.query);
  const fileQuery = query !== '' && !EffectString.includes('#')(query) && /\.[A-Za-z0-9]+$/u.test(query);
  if (symbol === '' && query === '')
    return Effect.succeed(
      argumentError('inspect_code_graph operation=contract requires symbol, or query with a repository file path.'),
    );
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    if (!path.isAbsolute(input.callerCwd))
      return argumentError('inspect_code_graph callerCwd must be an absolute workspace path.');
    return yield* readCodeGraphContract(config, {
      cwd: input.callerCwd,
      ...(input.budgetTokens === undefined ? {} : {maximumTokens: input.budgetTokens}),
      ...(symbol !== '' ? {symbol} : fileQuery ? {path: query} : {symbol: query}),
    }).pipe(
      Effect.map(read => {
        if ('unavailable' in read) return {content: [{type: 'text' as const, text: read.unavailable}]};
        if (input.responseFormat === 'text')
          return {content: [{type: 'text' as const, text: JSON.stringify(read.evidence)}]};
        if (input.responseFormat === 'dual')
          return {
            content: [{type: 'text' as const, text: read.text}],
            structuredContent: {...read.evidence},
          };
        return {content: [{type: 'text' as const, text: read.text}]};
      }),
    );
  }).pipe(Effect.catch(error => Effect.succeed(mcpErrorResult(error))));
}
