import {Array as EffectArray} from 'effect';
import {describe, expect, it} from 'vitest';
import {
  createMatchedEvaluationManifestV1,
  type MatchedEvaluationArm,
} from '@threadnote/threadnote/evaluation/matched-evaluation';
import type {
  MatchedEvaluationMetricsV1,
  MatchedEvaluationTokenAccountingV1,
} from '@threadnote/threadnote/evaluation/matched-evaluation-runner';
import {
  evaluateMatchedTokenEfficiencyV1,
  renderMatchedTokenEfficiencyArticleEvidenceV1,
  type MatchedTokenEfficiencyReportV1,
} from '@threadnote/threadnote/evaluation/matched-token-efficiency';
import {newestPriceTable} from '@threadnote/threadnote/evaluation/price-tables';
import {
  createManifest,
  createStudy,
  failedVerification,
  firstRunOrder,
  fixture,
  outcomesFor,
  required,
  valueInputs,
} from '../helpers/matched-token-efficiency-fixture.js';

describe('matched value report', () => {
  it('reports the completion interval, priced verified completions and standing cost per arm', async () => {
    const {corpus, manifest, study} = await setup();
    const failedTask = manifest.tasks[0].taskId;
    const outcomes = await outcomesFor(corpus, manifest, study, (arm, _runOrder, metrics) => {
      const attributed = withCalls(arm, metrics);
      const verification = required(metrics.verification);
      return arm === 'threadnote-compact' && verification.taskId === failedTask
        ? {...attributed, completion: {completed: false}, verification: failedVerification(verification)}
        : attributed;
    });
    const report = evaluateMatchedTokenEfficiencyV1({...valueInputs, corpus, manifest, outcomes, study});

    expect(report.priceTable).toEqual({
      cacheWriteLifetime: '30m',
      id: 'openai-standard',
      model: 'gpt-6.2-sol',
      provider: 'openai',
      rates: {
        cacheRead: 100_000,
        cacheWrite: 2_500_000,
        input: 2_000_000,
        maximumInputTokensPerCall: 272_000,
        output: 10_000_000,
      },
      retrievedOn: '2026-12-15',
      source: 'https://developers.openai.com/api/docs/pricing',
      version: 1,
    });

    // Each trial: 500 input, 600 cache read, 300 cache write and 100 output tokens.
    expect(armOf(report, 'files')).toMatchObject({
      standingCostPerTurn: {
        installed: {costMicros: 0, tokens: 0},
        observedFirstTurnCachedInput: {costMicros: 10, tokens: 100, trials: 30},
      },
      unpricedTrials: 0,
      verifiedCompletionRate: 1,
      verifiedCompletionRate95: {high: 1, low: 1},
      verifiedCompletionValue: {
        costMicros: {cacheRead: 60, cacheWrite: 750, input: 1_000, output: 1_000, total: 2_810},
        tokens: {cacheRead: 600, cacheWrite: 300, input: 500, output: 100},
      },
    });

    // Each trial: 300 input, 600 cache read, 300 cache write and 50 output tokens. One of six clusters fails, so
    // 30 trials pay for 25 completions, and a resample that draws that cluster k times completes 1 - k/6.
    const compact = armOf(report, 'threadnote-compact');
    expect(compact).toMatchObject({unpricedTrials: 0, verifiedCompletions: 25});
    expect(compact.verifiedCompletionRate).toBeCloseTo(0.8333, 4);
    expect(compact.verifiedCompletionRate95).toEqual({high: 1, low: 0.5});
    expect(compact.verifiedCompletionValue).toEqual({
      costMicros: {cacheRead: 72, cacheWrite: 900, input: 720, output: 600, total: 2_292},
      tokens: {cacheRead: 720, cacheWrite: 360, input: 360, output: 60},
    });
    // 12,001 installed bytes at three bytes per token round up to 4,001 tokens.
    expect(compact.standingCostPerTurn.installed?.tokens).toBe(4_001);
    expect(compact.standingCostPerTurn.installed?.costMicros).toBeCloseTo(400.1, 6);
    expect(compact.standingCostPerTurn.observedFirstTurnCachedInput).toEqual({
      costMicros: 20,
      tokens: 200,
      trials: 30,
    });
    expect(armOf(report, 'reference-scope').standingCostPerTurn.installed).toBeNull();

    const evidence = renderMatchedTokenEfficiencyArticleEvidenceV1(report);
    expect(evidence).toContain('openai-standard version 1 for gpt-6.2-sol');
    expect(evidence).toContain('83.33%; 95% interval: [50%, 100%]');
    expect(evidence).toContain('input 360, cache read 720, cache write 360, output 60');
    expect(evidence).toContain('$0.002292');
    expect(evidence).toContain('4001 tokens, $0.000400');
    expect(evidence).toContain('200 tokens, $0.000020 (30 trials)');
  });

  it('withholds cost for unknown cache writes and for calls above the priced prompt size', async () => {
    const {corpus, manifest, study} = await setup();
    const outcomes = await outcomesFor(corpus, manifest, study, (arm, runOrder, metrics) => {
      if (runOrder !== firstRunOrder(manifest, arm)) return withCalls(arm, metrics);
      if (arm === 'files') return withUsage(metrics, [tokens(272_001, 0, 0, 10)]);
      if (arm === 'threadnote-compact') return withUsage(metrics, [tokens(700, 200, null, 30)]);
      if (arm === 'threadnote-graph') return metrics;
      return withUsage(metrics, [tokens(272_000, 0, 0, 10)]);
    });
    const report = evaluateMatchedTokenEfficiencyV1({...valueInputs, corpus, manifest, outcomes, study});

    for (const arm of ['files', 'threadnote-graph', 'threadnote-compact'] as const) {
      expect(armOf(report, arm)).toMatchObject({unpricedTrials: 1, verifiedCompletionValue: null});
      expect(armOf(report, arm).onlineTokensPerVerifiedCompletion).not.toBeNull();
    }
    expect(armOf(report, 'threadnote-graph').standingCostPerTurn.observedFirstTurnCachedInput?.trials).toBe(29);
    expect(armOf(report, 'threadnote-source')).toMatchObject({unpricedTrials: 0});
    expect(armOf(report, 'threadnote-source').verifiedCompletionValue).not.toBeNull();
    const evidence = renderMatchedTokenEfficiencyArticleEvidenceV1(report);
    expect(evidence).toContain('Cost per verified completion: undefined');
    expect(evidence).toContain('Unpriced completed trials: 1');
  });

  it('reports no interval or cost before any trial', async () => {
    const {corpus, manifest, study} = await setup();
    const report = evaluateMatchedTokenEfficiencyV1({...valueInputs, corpus, manifest, outcomes: [], study});
    expect(armOf(report, 'files')).toMatchObject({
      standingCostPerTurn: {observedFirstTurnCachedInput: null},
      unpricedTrials: 0,
      verifiedCompletionRate95: null,
      verifiedCompletionValue: null,
    });
  });

  it('fails closed on an unpriced model, provider, table or standing-cost measurement', async () => {
    const {corpus, manifest, study} = await setup();
    const evaluate = (model: {readonly model?: string; readonly provider?: string}, overrides = {}) => {
      const {blindAssignment: _blind, manifestHash: _hash, ...rest} = manifest;
      const repriced = createMatchedEvaluationManifestV1({
        arms: rest.arms,
        corpus,
        model: {...manifest.model, ...model},
        repetitions: rest.repetitions,
        repository: rest.repository,
        scheduleSeed: rest.scheduleSeed,
      });
      return () =>
        evaluateMatchedTokenEfficiencyV1({
          ...valueInputs,
          corpus,
          manifest: repriced,
          outcomes: [],
          study,
          ...overrides,
        });
    };
    expect(evaluate({model: 'gpt-6.2'})).toThrow('has no price for model gpt-6.2');
    expect(evaluate({provider: 'anthropic'})).toThrow('lists openai models, not anthropic models');
    expect(evaluate({}, {priceTable: {id: 'openai-standard', version: 2}})).toThrow(
      'Unknown price table openai-standard version 2',
    );
    expect(evaluate({}, {standingCost: []})).toThrow('standing cost has no codex/toolset-schema measurement');
    expect(newestPriceTable('openai')).toMatchObject({id: 'openai-standard', version: 1});
    expect(() => newestPriceTable('unlisted')).toThrow('No price table exists for provider unlisted');
  });
});

async function setup() {
  const corpus = await fixture();
  const manifest = createManifest(corpus);
  return {corpus, manifest, study: createStudy(corpus, manifest)};
}

function armOf(report: MatchedTokenEfficiencyReportV1, arm: MatchedEvaluationArm) {
  return required(EffectArray.filter(report.arms, entry => entry.arm === arm)[0]);
}

function withCalls(arm: MatchedEvaluationArm, metrics: MatchedEvaluationMetricsV1): MatchedEvaluationMetricsV1 {
  return withUsage(
    metrics,
    arm === 'files'
      ? [tokens(600, 100, 200, 40), tokens(800, 500, 100, 60)]
      : [tokens(700, 200, 300, 30), tokens(500, 400, 0, 20)],
  );
}

function withUsage(
  metrics: MatchedEvaluationMetricsV1,
  calls: readonly MatchedEvaluationTokenAccountingV1[],
): MatchedEvaluationMetricsV1 {
  const sum = (select: (call: MatchedEvaluationTokenAccountingV1) => number) =>
    EffectArray.reduce(calls, 0, (total, call) => total + select(call));
  const total = tokens(
    sum(call => call.rawInputTokens),
    sum(call => call.cachedInputTokens),
    EffectArray.some(calls, call => call.cacheWriteTokens === null) ? null : sum(call => call.cacheWriteTokens ?? 0),
    sum(call => call.outputTokens),
  );
  return {
    ...metrics,
    usage: {
      ...metrics.usage,
      attribution: {
        completedItemBytes: {
          agentMessage: 0,
          commandExecution: 0,
          fileChange: 0,
          mcpToolCall: 0,
          other: 0,
          reasoning: 0,
        },
        firstSufficientEvidenceMilliseconds: null,
        graphRequests: [],
        lastTwoModelCallTokens: total,
        modelCallCount: calls.length,
        modelCalls: calls,
        modelVisibleBytes: {
          completedItemBytes: 0,
          promptBytes: metrics.usage.modelVisibleBytes,
          totalBytes: metrics.usage.modelVisibleBytes,
        },
        repeatedToolCalls: {
          commandExecution: 0,
          contextBrief: 0,
          fileChange: 0,
          inspectCodeGraph: 0,
          readContext: 0,
          recallContext: 0,
        },
        tokens: total,
      },
      providerTokens: {
        cachedInputTokens: total.cachedInputTokens,
        inputTokens: total.rawInputTokens,
        outputTokens: total.outputTokens,
        reasoningOutputTokens: 0,
        totalTokens: total.totalTokens,
      },
    },
  };
}

function tokens(
  rawInputTokens: number,
  cachedInputTokens: number,
  cacheWriteTokens: number | null,
  outputTokens: number,
): MatchedEvaluationTokenAccountingV1 {
  const uncachedInputTokens = rawInputTokens - cachedInputTokens;
  const newTokens = cacheWriteTokens === null ? null : uncachedInputTokens + outputTokens;
  return {
    cacheWriteTokens,
    cachedInputTokens,
    newTokens,
    outputTokens,
    processedTokens: newTokens === null ? null : newTokens + cachedInputTokens,
    rawInputTokens,
    reasoningOutputTokens: 0,
    totalTokens: rawInputTokens + outputTokens,
    uncachedInputTokens,
  };
}
