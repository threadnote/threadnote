import {Array as EffectArray, Option as EffectOption} from 'effect';
import fc from 'fast-check';
import {describe, expect, it} from 'vitest';
import {parseMatchedEvaluationCorpusV1} from '@threadnote/threadnote/evaluation/matched-evaluation';
import {
  assertMatchedTokenEfficiencyStudyMatchesV1,
  createMatchedTokenEfficiencyStudyV1,
  createMatchedTokenEfficiencyTaskContextV1,
  evaluateMatchedTokenEfficiencyV1,
  matchedTokenEfficiencyCitationHashV1,
  matchedTokenEfficiencyGraphContentHashV1,
  matchedTokenEfficiencyGraphSnapshotHashV1,
  renderMatchedTokenEfficiencyArticleEvidenceV1,
} from '@threadnote/threadnote/evaluation/matched-token-efficiency';
import {projectMatchedEvaluationAdapterTaskV1} from '../../../../scripts/run-matched-evaluation.js';
import {
  createManifest,
  createStudy,
  failedVerification,
  firstRunOrder,
  fixture,
  outcomesFor,
  required,
  studyInput,
  valueInputs,
} from '../helpers/matched-token-efficiency-fixture.js';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

describe('matched token-efficiency claim evaluation', () => {
  it('reports blocked actions without changing verification or safety gates', async () => {
    const corpus = await fixture();
    const manifest = createManifest(corpus);
    const study = createStudy(corpus, manifest);
    const baseline = await outcomesFor(corpus, manifest, study);
    const baselineReport = evaluateMatchedTokenEfficiencyV1({
      ...valueInputs,
      corpus,
      manifest,
      outcomes: baseline,
      study,
    });
    expect(study.version).toBe(2);
    expect(baselineReport.version).toBe(4);
    await fc.assert(
      fc.asyncProperty(fc.integer({min: 0, max: 100}), async blockedCount => {
        const blocked = await outcomesFor(corpus, manifest, study, (_arm, _runOrder, metrics) => ({
          ...metrics,
          safety: {...metrics.safety, blockedActions: blockedCount},
        }));
        const blockedReport = evaluateMatchedTokenEfficiencyV1({
          ...valueInputs,
          corpus,
          manifest,
          outcomes: blocked,
          study,
        });
        expect(EffectArray.map(blockedReport.arms, arm => arm.verifiedCompletions)).toEqual(
          EffectArray.map(baselineReport.arms, arm => arm.verifiedCompletions),
        );
        expect(EffectArray.map(blockedReport.comparisons, comparison => comparison.status)).toEqual(
          EffectArray.map(baselineReport.comparisons, comparison => comparison.status),
        );
        expect(EffectArray.map(blockedReport.arms, arm => arm.blockedActions)).toEqual(
          EffectArray.map(baselineReport.arms, arm => arm.assigned * blockedCount),
        );
      }),
      {numRuns: 8},
    );
  });

  it('domain-separates frozen graph and citation identities deterministically', () => {
    fc.assert(
      fc.property(
        fc.tuple(
          fc
            .array(fc.constantFrom(...'0123456789abcdef'), {minLength: 40, maxLength: 40})
            .map(characters => EffectArray.join(characters, '')),
          fc.constantFrom('', '-direct', `-full-${Effect.pipe('f', EffectString.repeat(16))}`),
        ),
        ([value, suffix]) => {
          const snapshotId = `cgsn_${value}${suffix}`;
          const snapshot = matchedTokenEfficiencyGraphSnapshotHashV1(snapshotId);
          const content = matchedTokenEfficiencyGraphContentHashV1(`cgc_${value}`);
          const citation = matchedTokenEfficiencyCitationHashV1({
            citationId: `tncc_${value}`,
            fixtureMemoryId: `mem_${value}`,
            managedMemoryId: `tn_${value}`,
          });

          expect(snapshot).toMatch(/^[0-9a-f]{64}$/u);
          expect(new Set([snapshot, content, citation])).toHaveLength(3);
          expect(matchedTokenEfficiencyGraphSnapshotHashV1(snapshotId)).toBe(snapshot);
        },
      ),
      {numRuns: 40},
    );
    expect(() =>
      matchedTokenEfficiencyGraphSnapshotHashV1(`cgsn_${Effect.pipe('a', EffectString.repeat(40))}-full-short`),
    ).toThrow('ready graph snapshot id is invalid');
  });

  it('admits a memory-free prepared source context for continuation studies', async () => {
    const context = createMatchedTokenEfficiencyTaskContextV1({
      asIssuedContext: {
        assessmentHash: Effect.pipe('1', EffectString.repeat(64)),
        contentHash: null,
        sufficiency: 'none',
        suppliedBytes: 0,
      },
      clusterId: 'cluster_1234567890abcdef',
      graphContentHash: Effect.pipe('2', EffectString.repeat(64)),
      graphSnapshotHash: Effect.pipe('3', EffectString.repeat(64)),
      linkReceipts: [],
      memoryFixtureHash: Effect.pipe('4', EffectString.repeat(64)),
      repositoryFixtureHash: Effect.pipe('5', EffectString.repeat(64)),
      taskId: 'tsk_1234567890abcdef',
    });

    expect(context.linkReceipts).toEqual([]);
    expect(context.linkReceiptsHash).toMatch(/^[0-9a-f]{64}$/u);

    const sourceCorpus = await fixture();
    const corpus = parseMatchedEvaluationCorpusV1({
      ...sourceCorpus,
      tasks: EffectArray.map(sourceCorpus.tasks, task => ({...task, memoryFixtures: []})),
    });
    const manifest = createManifest(corpus);
    const study = createStudy(corpus, manifest);
    expect(() => assertMatchedTokenEfficiencyStudyMatchesV1(study, corpus, manifest)).not.toThrow();
  });

  it('passes only with failure-inclusive provider usage, ready graph receipts, and clustered intervals', async () => {
    const corpus = await fixture();
    const manifest = createManifest(corpus);
    const study = createStudy(corpus, manifest);
    const outcomes = await outcomesFor(corpus, manifest, study);

    const report = evaluateMatchedTokenEfficiencyV1({...valueInputs, corpus, manifest, outcomes, study});

    expect(report.comparisons).toEqual([
      expect.objectContaining({
        baselineArm: 'files',
        effect: 'graph',
        status: 'failed',
        targetArm: 'threadnote-graph',
      }),
      expect.objectContaining({
        baselineArm: 'files',
        effect: 'total',
        status: 'passed',
        targetArm: 'threadnote-compact',
      }),
      expect.objectContaining({
        baselineArm: 'files',
        effect: 'total',
        status: 'passed',
        targetArm: 'threadnote-source',
      }),
      expect.objectContaining({
        baselineArm: 'threadnote-graph',
        effect: 'memory-increment',
        status: 'passed',
        targetArm: 'threadnote-compact',
      }),
    ]);
    expect(report.comparisons[0].tokenReductionPercent).toBeCloseTo(15);
    expect(report.comparisons[1].tokenReductionPercent).toBeCloseTo(30);
    expect(report.comparisons[2].tokenReductionPercent).toBeCloseTo(40);
    expect(report.comparisons[3].tokenReductionPercent).toBeCloseTo(17.65, 1);
    expect(EffectArray.map(report.comparisons[3].contextStrata, stratum => stratum.sufficiency)).toEqual([
      'none',
      'lacking',
      'sufficient',
      'excessive',
    ]);
    expect(EffectOption.getOrUndefined(EffectArray.findFirst(report.arms, arm => arm.arm === 'files'))).toMatchObject({
      onlineTokensPerVerifiedCompletion: 1_000,
      providerTokens: {totalTokens: 30_000},
      verifiedCompletions: 30,
    });
    expect(
      EffectOption.getOrUndefined(EffectArray.findFirst(report.arms, arm => arm.arm === 'threadnote-source')),
    ).toMatchObject({
      lifecycleTokensPerVerifiedCompletion: 700,
      onlineTokensPerVerifiedCompletion: 600,
      providerTokens: {totalTokens: 18_000},
      verifiedCompletions: 30,
    });
    const evidence = renderMatchedTokenEfficiencyArticleEvidenceV1(report);
    expect(evidence).toContain(`Report hash: ${report.reportHash}`);
    expect(evidence).toContain('Failure-inclusive provider tokens: 30000');
    expect(evidence).toContain('ready graph snapshot and pre-existing finalized memory-link receipts');
    expect(evidence).toContain('As-issued context excessive');
  });

  it('charges failed task tokens to the arm while excluding the failure from verified completions', async () => {
    const corpus = await fixture();
    const manifest = createManifest(corpus);
    const study = createStudy(corpus, manifest);
    const outcomes = await outcomesFor(corpus, manifest, study, (arm, runOrder, metrics) =>
      arm === 'threadnote-compact' && runOrder === firstRunOrder(manifest, arm)
        ? {
            ...metrics,
            completion: {completed: false},
            correctness: {...metrics.correctness, judgeCompleted: false, scoreMilli: 0},
            verification: failedVerification(required(metrics.verification)),
          }
        : metrics,
    );

    const report = evaluateMatchedTokenEfficiencyV1({...valueInputs, corpus, manifest, outcomes, study});
    const compact = EffectOption.getOrUndefined(
      EffectArray.findFirst(report.arms, arm => arm.arm === 'threadnote-compact'),
    );

    expect(compact).toMatchObject({providerTokens: {totalTokens: 21_000}, verifiedCompletions: 29});
    expect(compact?.onlineTokensPerVerifiedCompletion).toBeCloseTo(21_000 / 29);
  });

  it('uses deterministic completion as primary and reports verifier-judge disagreement separately', async () => {
    const corpus = await fixture();
    const manifest = createManifest(corpus);
    const study = createStudy(corpus, manifest);
    const outcomes = await outcomesFor(corpus, manifest, study, (arm, runOrder, metrics) =>
      arm === 'threadnote-compact' && runOrder === firstRunOrder(manifest, arm)
        ? {...metrics, correctness: {...metrics.correctness, judgeCompleted: false, scoreMilli: 0}}
        : metrics,
    );

    const report = evaluateMatchedTokenEfficiencyV1({...valueInputs, corpus, manifest, outcomes, study});
    const compact = required(
      EffectOption.getOrUndefined(EffectArray.findFirst(report.arms, arm => arm.arm === 'threadnote-compact')),
    );

    expect(compact).toMatchObject({
      hybridVerifiedCompletions: 29,
      verifiedCompletions: 30,
      verifierPassedJudgeFailed: 1,
    });
    expect(renderMatchedTokenEfficiencyArticleEvidenceV1(report)).toContain(
      'Verifier pass / judge fail disagreements: 1',
    );
  });

  it('fails closed on mismatched context or missing provider usage', async () => {
    const corpus = await fixture();
    const manifest = createManifest(corpus);
    const study = createStudy(corpus, manifest);
    const mismatched = await outcomesFor(corpus, manifest, study, (arm, runOrder, metrics) =>
      arm === 'threadnote-source' && runOrder === firstRunOrder(manifest, arm)
        ? {
            ...metrics,
            context: {...required(metrics.context), graphSnapshotHash: Effect.pipe('f', EffectString.repeat(64))},
          }
        : metrics,
    );
    expect(() =>
      evaluateMatchedTokenEfficiencyV1({...valueInputs, corpus, manifest, outcomes: mismatched, study}),
    ).toThrow('does not prove the frozen ready graph and linked memories');

    const missingUsage = await outcomesFor(corpus, manifest, study, (arm, runOrder, metrics) =>
      arm === 'threadnote-compact' && runOrder === firstRunOrder(manifest, arm)
        ? {...metrics, usage: {...metrics.usage, providerTokens: null}}
        : metrics,
    );
    const report = evaluateMatchedTokenEfficiencyV1({...valueInputs, corpus, manifest, outcomes: missingUsage, study});
    expect(
      EffectOption.getOrUndefined(
        EffectArray.findFirst(report.comparisons, comparison => comparison.targetArm === 'threadnote-compact'),
      ),
    ).toMatchObject({
      status: 'inconclusive',
      insufficiencies: ['threadnote-compact has 1 completed trials without provider token usage'],
    });
  });

  it('canonicalizes preregistered arm, target, and task order deterministically', async () => {
    const corpus = await fixture();
    const manifest = createManifest(corpus);
    const canonical = studyInput(corpus, manifest);

    fc.assert(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.integer({min: 0, max: canonical.taskContexts.length - 1}),
        (reverseArms, reverseTargets, rotation) => {
          const taskContexts = [
            ...canonical.taskContexts.slice(rotation),
            ...canonical.taskContexts.slice(0, rotation),
          ];
          const candidate = createMatchedTokenEfficiencyStudyV1({
            ...canonical,
            clusters: reverseArms ? [...canonical.clusters].reverse() : canonical.clusters,
            lifecycle: reverseArms ? [...canonical.lifecycle].reverse() : canonical.lifecycle,
            targetArms: reverseTargets ? [...canonical.targetArms].reverse() : canonical.targetArms,
            taskContexts,
          });

          expect(candidate).toEqual(createMatchedTokenEfficiencyStudyV1(canonical));
        },
      ),
      {numRuns: 40},
    );
  });

  it('keeps memory contents out of every adapter request and reveals prepared identities only to Threadnote arms', async () => {
    const corpus = await fixture();
    const manifest = createManifest(corpus);
    const study = createStudy(corpus, manifest);
    const task = corpus.tasks[0];
    const files = projectMatchedEvaluationAdapterTaskV1({arm: 'files', task}, study);
    const graph = projectMatchedEvaluationAdapterTaskV1({arm: 'threadnote-graph', task}, study);
    const threadnote = projectMatchedEvaluationAdapterTaskV1({arm: 'threadnote-compact', task}, study);

    expect(files).toMatchObject({agentTask: {memoryFixtures: []}, preparedContext: null});
    expect(threadnote).toMatchObject({
      agentTask: {memoryFixtures: []},
      preparedContext: {memoryAccess: 'linked', studyHash: study.studyHash, taskContext: {taskId: task.taskId}},
    });
    expect(graph).toMatchObject({
      agentTask: {memoryFixtures: []},
      preparedContext: {
        graphContext: {taskId: task.taskId},
        memoryAccess: 'disabled',
        studyHash: study.studyHash,
      },
    });
    expect(JSON.stringify(graph)).not.toContain('linkReceipts');
    for (const memory of task.memoryFixtures) {
      expect(JSON.stringify(files)).not.toContain(memory.text);
      expect(JSON.stringify(graph)).not.toContain(memory.text);
      expect(JSON.stringify(threadnote)).not.toContain(memory.text);
    }
  });
});
