import {Array as EffectArray} from 'effect';
import type {
  MatchedEvaluationAttributionV1,
  MatchedEvaluationProviderTokensV1,
  MatchedEvaluationTokenAccountingV1,
} from '@threadnote/threadnote/evaluation/matched-evaluation-runner';

export function tokenAccounting(input: {
  readonly cacheWriteTokens: number | null;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly rawInputTokens: number;
  readonly reasoningOutputTokens: number;
}): MatchedEvaluationTokenAccountingV1 {
  const uncachedInputTokens = input.rawInputTokens - input.cachedInputTokens;
  const newTokens = input.cacheWriteTokens === null ? null : uncachedInputTokens + input.outputTokens;
  return {
    cacheWriteTokens: input.cacheWriteTokens,
    cachedInputTokens: input.cachedInputTokens,
    newTokens,
    outputTokens: input.outputTokens,
    processedTokens: newTokens === null ? null : newTokens + input.cachedInputTokens,
    rawInputTokens: input.rawInputTokens,
    reasoningOutputTokens: input.reasoningOutputTokens,
    totalTokens: input.rawInputTokens + input.outputTokens,
    uncachedInputTokens,
  };
}

export function providerTokensFor(tokens: MatchedEvaluationTokenAccountingV1): MatchedEvaluationProviderTokensV1 {
  return {
    cachedInputTokens: tokens.cachedInputTokens,
    inputTokens: tokens.rawInputTokens,
    outputTokens: tokens.outputTokens,
    reasoningOutputTokens: tokens.reasoningOutputTokens,
    totalTokens: tokens.totalTokens,
  };
}

export function attributionFor(
  modelCalls: readonly MatchedEvaluationTokenAccountingV1[],
  promptBytes: number,
): MatchedEvaluationAttributionV1 {
  return {
    completedItemBytes: {agentMessage: 0, commandExecution: 0, fileChange: 0, mcpToolCall: 0, other: 0, reasoning: 0},
    firstSufficientEvidenceMilliseconds: null,
    graphRequests: [],
    lastTwoModelCallTokens: sumCalls(modelCalls.slice(-2)),
    modelCallCount: modelCalls.length,
    modelCalls,
    modelVisibleBytes: {completedItemBytes: 0, promptBytes, totalBytes: promptBytes},
    repeatedToolCalls: {
      commandExecution: 0,
      contextBrief: 0,
      fileChange: 0,
      inspectCodeGraph: 0,
      readContext: 0,
      recallContext: 0,
    },
    tokens: sumCalls(modelCalls),
  };
}

function sumCalls(calls: readonly MatchedEvaluationTokenAccountingV1[]): MatchedEvaluationTokenAccountingV1 {
  const sum = (select: (call: MatchedEvaluationTokenAccountingV1) => number) =>
    EffectArray.reduce(calls, 0, (total, call) => total + select(call));
  return tokenAccounting({
    cacheWriteTokens: EffectArray.some(calls, call => call.cacheWriteTokens === null)
      ? null
      : sum(call => call.cacheWriteTokens ?? 0),
    cachedInputTokens: sum(call => call.cachedInputTokens),
    outputTokens: sum(call => call.outputTokens),
    rawInputTokens: sum(call => call.rawInputTokens),
    reasoningOutputTokens: sum(call => call.reasoningOutputTokens),
  });
}
