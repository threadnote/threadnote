#!/usr/bin/env bun
// Computes the metrics of protocol section 6 and the analysis of section 8 from the run and verify records.
import {existsSync, readdirSync, writeFileSync} from 'node:fs';
import {join, relative, resolve} from 'node:path';
import {
  cli,
  fail,
  isThreadnoteArm,
  loadPool,
  loadStudy,
  readJson,
  writeJson,
  type Arm,
  type Study,
} from './lib/common.ts';
import {evidenceCalls, firstReferenceTurn, totalTokens, type ToolUse, type Usage} from './lib/stream.ts';
import {
  armTotals,
  clusteredBootstrap,
  COMPARISONS,
  effects,
  perCompletion,
  quantile,
  type Comparison,
  type RunRow,
} from './lib/stats.ts';

const USAGE = `Usage: bun tools/report.ts [options]
  --runs DIR          Run records (default: runs/ in the study directory)
  --out DIR           Output directory (default: results/ in the study directory)
  --resamples N       Bootstrap resamples (default 10000)
  --seed TEXT         Bootstrap seed (default: the seed of tasks/selection.json)
  --selection FILE    Task selection (default: tasks/selection.json in the study directory)
  --allow-unverified  Count a run without verify.json as not verified (smoke tests only)`;

const {values, studyDir} = cli(
  {
    runs: {type: 'string'},
    out: {type: 'string'},
    resamples: {type: 'string', default: '10000'},
    seed: {type: 'string'},
    selection: {type: 'string'},
    'allow-unverified': {type: 'boolean'},
  },
  USAGE,
);
const study = loadStudy(studyDir);
const pool = loadPool(studyDir);
const runsDir = resolve(values.runs ?? join(studyDir, 'runs'));
const outDir = resolve(values.out ?? join(studyDir, 'results'));
const selectionPath = resolve(values.selection ?? join(studyDir, 'tasks', 'selection.json'));
const selection = existsSync(selectionPath) ? readJson<{seed: string; tasks: {taskId: string}[]}>(selectionPath) : null;
const seed = values.seed ?? selection?.seed ?? fail('no tasks/selection.json; pass --seed');
const resamples = Number(values.resamples);

interface RunRecord {
  taskId: string;
  repository: string;
  category: string;
  arm: Arm;
  repetition: number;
  attempt: number;
  wallMs: number;
  termination: string;
  infrastructureFailure: boolean;
  threadnoteConnected?: boolean;
  stream: {
    turns: number;
    toolCalls: number;
    toolCallsByName: Record<string, number>;
    usage: Usage;
    usageByModel: Record<string, Usage>;
    result: {totalCostUsd: number | null} | null;
  };
}

interface Row extends RunRow {
  readonly record: RunRecord;
  readonly path: string;
  readonly counted: boolean;
  readonly verifyReason: string;
  readonly firstReferenceTurn: number | null;
  readonly evidence: Evidence;
}

/** Use of the 6.0 evidence features in one run (protocol section 6.2). */
interface Evidence {
  readonly contract: number;
  readonly prefinish: number;
  /** Test runs that the hooks recorded, and whether the session marker shows that capture was active. */
  readonly capturedTestRuns: number;
  readonly captureActive: boolean;
}

function evidenceOf(dir: string, toolUses: readonly ToolUse[]): Evidence {
  const captures = join(dir, 'test-runs');
  const files = existsSync(captures) ? readdirSync(captures, {recursive: true}).map(String) : [];
  return {
    ...evidenceCalls(toolUses),
    capturedTestRuns: files.filter(f => f.endsWith('.run.json')).length,
    captureActive: files.some(f => f.endsWith('boundary.json')),
  };
}

function costOf(byModel: Record<string, Usage>, table: Study['pricingTable']): number | null {
  if (table === null) return null;
  let cost = 0;
  for (const [model, u] of Object.entries(byModel)) {
    const price = table.models[model];
    if (price === undefined) return null;
    cost +=
      (u.input * price.input +
        u.output * price.output +
        u.cacheRead * price.cacheRead +
        u.cacheWrite * price.cacheWrite) /
      1e6;
  }
  return cost;
}

const weights = study.tokenPriceWeights ?? {input: 1, cacheWrite: 1.25, cacheRead: 0.1, output: 5};

/** Tokens weighted by relative list price, in input-token units. Cache reads cost a fraction of fresh input. */
function priceWeighted(u: Usage): number {
  return (
    u.input * weights.input +
    u.cacheWrite * weights.cacheWrite +
    u.cacheRead * weights.cacheRead +
    u.output * weights.output
  );
}

/** Fixed prompt-token overhead per turn of a Threadnote arm: one measured task for each repository (medians). */
const fixedOverheadByRepository = new Map<string, number>();
const fixedCostDir = join(studyDir, 'results', 'fixed-cost');
for (const name of existsSync(fixedCostDir) ? readdirSync(fixedCostDir).sort() : []) {
  if (!name.endsWith('.json')) continue;
  const cost = readJson<{taskId?: string; arms?: Partial<Record<Arm, {medianPromptTokens: number}>>}>(
    join(fixedCostDir, name),
  );
  const repositoryId = pool.tasks.find(t => t.id === cost.taskId)?.repository;
  if (repositoryId === undefined || cost.arms?.bare === undefined) continue;
  for (const arm of study.arms.filter(isThreadnoteArm)) {
    const measured = cost.arms[arm];
    if (measured !== undefined)
      fixedOverheadByRepository.set(
        `${repositoryId}\n${arm}`,
        measured.medianPromptTokens - cost.arms.bare.medianPromptTokens,
      );
  }
}

/**
 * Estimated fixed overhead of one Threadnote run: the per-turn difference is sent on every turn. The first turn writes
 * it to the cache; later turns read it from the cache.
 */
function fixedOverhead(record: RunRecord): {tokens: number; priceWeighted: number} | null {
  if (record.arm === 'bare') return {tokens: 0, priceWeighted: 0};
  const perTurn = fixedOverheadByRepository.get(`${record.repository}\n${record.arm}`);
  if (perTurn === undefined) return null;
  const turns = record.stream.turns;
  return {
    tokens: perTurn * turns,
    priceWeighted: turns === 0 ? 0 : perTurn * (weights.cacheWrite + (turns - 1) * weights.cacheRead),
  };
}

function attemptDirectories(root: string): string[] {
  if (!existsSync(root)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(root, {withFileTypes: true, recursive: true})) {
    if (entry.isFile() && entry.name === 'run.json') found.push(entry.parentPath);
  }
  return found.sort();
}

const selected = selection === null ? null : new Set(selection.tasks.map(t => t.taskId));
const all: Row[] = [];
const latest = new Map<string, Row>();
for (const dir of attemptDirectories(runsDir)) {
  const record = readJson<RunRecord>(join(dir, 'run.json'));
  if (selected !== null && !selected.has(record.taskId)) fail(`${dir}: task ${record.taskId} is not selected`);
  const verifyPath = join(dir, 'verify.json');
  let verified = false;
  let verifyReason = 'not verified';
  if (existsSync(verifyPath)) {
    const v = readJson<{verified: boolean; reason: string}>(verifyPath);
    verified = v.verified;
    verifyReason = v.reason;
  } else if (!record.infrastructureFailure && !values['allow-unverified']) {
    fail(`${dir}: no verify.json; run verify first`);
  }
  const task = pool.tasks.find(t => t.id === record.taskId) ?? fail(`unknown task ${record.taskId}`);
  const toolUsesPath = join(dir, 'tool-uses.json');
  const toolUses = existsSync(toolUsesPath) ? readJson<ToolUse[]>(toolUsesPath) : [];
  const row: Row = {
    taskId: record.taskId,
    arm: record.arm,
    tokens: totalTokens(record.stream.usage),
    wallMs: record.wallMs,
    costUsd: costOf(record.stream.usageByModel, study.pricingTable),
    // Section 5: a run that reaches a budget or ends with an error is a failure, also when its diff is correct.
    verified: verified && record.termination === 'completed',
    record,
    path: relative(studyDir, dir),
    counted: false,
    verifyReason,
    firstReferenceTurn: firstReferenceTurn(toolUses, [...task.files.source, ...task.files.excluded]),
    evidence: evidenceOf(dir, toolUses),
  };
  all.push(row);
  const key = `${record.taskId}\n${record.arm}\n${record.repetition}`;
  const previous = latest.get(key);
  if (previous === undefined || previous.record.attempt < record.attempt) latest.set(key, row);
}
const counted = [...latest.values()].map(row => ({...row, counted: true}));
if (counted.length === 0) fail(`no run records under ${runsDir}`);
for (const row of all) if (counted.some(c => c.path === row.path)) Object.assign(row, {counted: true});

function describe(rows: readonly Row[], arm: Arm) {
  const mine = rows.filter(r => r.arm === arm);
  const totals = armTotals(mine, arm);
  const reached = mine
    .map(r => r.firstReferenceTurn)
    .filter((t): t is number => t !== null)
    .sort((a, b) => a - b);
  const threadnoteCalls: Record<string, number> = {};
  for (const row of mine) {
    for (const [name, count] of Object.entries(row.record.stream.toolCallsByName)) {
      if (name.startsWith('mcp__threadnote__')) threadnoteCalls[name] = (threadnoteCalls[name] ?? 0) + count;
    }
  }
  const mean = (f: (r: Row) => number) => (mine.length === 0 ? null : mine.reduce((s, r) => s + f(r), 0) / mine.length);
  const overheads = mine.map(r => fixedOverhead(r.record));
  const known = overheads.every(o => o !== null);
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  return {
    runs: totals.runs,
    completions: totals.completions,
    completionRate: totals.runs === 0 ? null : totals.completions / totals.runs,
    tokens: totals.tokens,
    tokensPerCompletion: perCompletion(totals.tokens, totals.completions),
    wallMsPerCompletion: perCompletion(totals.wallMs, totals.completions),
    costUsdPerCompletion: totals.costUsd === null ? null : perCompletion(totals.costUsd, totals.completions),
    cliReportedCostUsd: mine.reduce((s, r) => s + (r.record.stream.result?.totalCostUsd ?? 0), 0),
    meanTurns: mean(r => r.record.stream.turns),
    meanTokens: mean(r => r.tokens),
    meanPriceWeightedTokens: mean(r => priceWeighted(r.record.stream.usage)),
    meanFixedOverheadTokens: known && mine.length > 0 ? sum(overheads.map(o => o!.tokens)) / mine.length : null,
    meanFixedOverheadPriceWeighted:
      known && mine.length > 0 ? sum(overheads.map(o => o!.priceWeighted)) / mine.length : null,
    meanToolCalls: mean(r => r.record.stream.toolCalls),
    medianFirstReferenceTurn: reached.length === 0 ? null : quantile(reached, 0.5),
    runsReachingReferenceFile: reached.length,
    threadnoteToolCalls: threadnoteCalls,
    runsWithContractEvidence: mine.filter(r => r.evidence.contract > 0).length,
    runsWithPrefinishCheck: mine.filter(r => r.evidence.prefinish > 0).length,
    runsWithCapturedTests: mine.filter(r => r.evidence.capturedTestRuns > 0).length,
    runsWithActiveCapture: mine.filter(r => r.evidence.captureActive).length,
    runsWithThreadnoteConnected: mine.filter(r => r.record.threadnoteConnected === true).length,
  };
}

const comparisons = COMPARISONS.filter(c => study.arms.includes(c.treatment) && study.arms.includes(c.control));
const primary = comparisons.find(c => c.id === 'threadnote-vs-bare') ?? fail('the study has no primary comparison');
const describeArms = (rows: readonly Row[]) =>
  Object.fromEntries(study.arms.map(arm => [arm, describe(rows, arm)])) as Partial<
    Record<Arm, ReturnType<typeof describe>>
  >;

function compare(name: string, rows: readonly Row[], comparison: Comparison) {
  const interval = (metric: string, f: (w?: ReadonlyMap<string, number>) => number) =>
    clusteredBootstrap(rows, f, {
      resamples,
      // The primary comparison keeps the seed text of the two-arm pilot reports.
      seed: comparison === primary ? `${seed}:${name}:${metric}` : `${seed}:${name}:${metric}:${comparison.id}`,
    });
  return {
    tokensPerCompletionRatio: interval('tokens', w => effects(rows, comparison, w).tokensRatio),
    wallTimePerCompletionRatio: interval('wall', w => effects(rows, comparison, w).wallRatio),
    costPerCompletionRatio:
      study.pricingTable === null ? null : interval('cost', w => effects(rows, comparison, w).costRatio ?? Number.NaN),
    completionRateDifference: interval('rate', w => effects(rows, comparison, w).rateDifference),
  };
}

function analyze(name: string, rows: readonly Row[]) {
  return {
    subset: name,
    tasks: new Set(rows.map(r => r.taskId)).size,
    arms: describeArms(rows),
    effects: compare(name, rows, primary),
    secondary: Object.fromEntries(comparisons.filter(c => c !== primary).map(c => [c.id, compare(name, rows, c)])),
  };
}

const subsets: [string, Row[]][] = [
  ['cross-file', counted.filter(r => r.record.category === 'cross-file')],
  ['local', counted.filter(r => r.record.category === 'local')],
  ['all', counted],
  ...study.repositories.map(
    repo => [`repository:${repo.id}`, counted.filter(r => r.record.repository === repo.id)] as [string, Row[]],
  ),
];
const analyses = subsets.filter(([, rows]) => rows.length > 0).map(([name, rows]) => analyze(name, rows));
const perTask = [...new Set(counted.map(r => r.taskId))].sort().map(taskId => {
  const rows = counted.filter(r => r.taskId === taskId);
  return {
    taskId,
    mergedAt: pool.tasks.find(t => t.id === taskId)?.pr.mergedAt ?? null,
    ...describeArms(rows),
    effects: effects(rows, primary),
    secondary: Object.fromEntries(comparisons.filter(c => c !== primary).map(c => [c.id, effects(rows, c)])),
  };
});
const cross = analyses.find(a => a.subset === 'cross-file');
const everything = analyses.find(a => a.subset === 'all')!;
// H1 to H4 are read one time, when every scheduled run is recorded.
const schedulePath = join(studyDir, 'tasks', 'schedule.json');
const scheduled = existsSync(schedulePath)
  ? readJson<{runs: {taskId: string; arm: Arm; repetition: number}[]}>(schedulePath).runs
  : null;
const missingRuns =
  scheduled === null ? null : scheduled.filter(r => !latest.has(`${r.taskId}\n${r.arm}\n${r.repetition}`)).length;
const complete = missingRuns === 0;
const hypotheses = {
  H1: complete && cross ? cross.effects.completionRateDifference.lower > 0 : null,
  H2: complete && cross ? cross.effects.tokensPerCompletionRatio.upper < 1 : null,
  H3: complete && cross ? cross.effects.wallTimePerCompletionRatio.upper < 1 : null,
  H4: complete ? everything.effects.completionRateDifference.lower > -0.1 : null,
};
const runs = all.map(r => ({
  path: r.path,
  taskId: r.taskId,
  arm: r.arm,
  repetition: r.record.repetition,
  attempt: r.record.attempt,
  counted: r.counted,
  termination: r.record.termination,
  infrastructureFailure: r.record.infrastructureFailure,
  verified: r.verified,
  verifyReason: r.verifyReason,
  tokens: r.tokens,
  priceWeightedTokens: Math.round(priceWeighted(r.record.stream.usage)),
  fixedOverheadTokens: fixedOverhead(r.record)?.tokens ?? null,
  fixedOverheadPriceWeighted: fixedOverhead(r.record)?.priceWeighted ?? null,
  wallMs: r.wallMs,
  costUsd: r.costUsd,
  turns: r.record.stream.turns,
  toolCalls: r.record.stream.toolCalls,
  firstReferenceTurn: r.firstReferenceTurn,
  evidence: r.evidence,
}));
writeJson(join(outDir, 'report.json'), {
  schema: 1,
  seed,
  resamples,
  missingRuns,
  modelTrainingCutoff: study.model.trainingCutoff ?? null,
  hypotheses,
  analyses,
  perTask,
  runs,
});

const fmt = (x: number | null | undefined, digits = 3) =>
  x === null || x === undefined ? 'n/a' : Number.isFinite(x) ? x.toFixed(digits) : String(x);
const ci = (i: {estimate: number; lower: number; upper: number} | null) =>
  i === null ? 'n/a' : `${fmt(i.estimate)} [${fmt(i.lower)}, ${fmt(i.upper)}]`;
const lines = [
  '# Agent Efficiency v1: report',
  '',
  `Seed \`${seed}\`, ${resamples} bootstrap resamples clustered by task. Ratios are treatment / control.`,
  '',
  `- H1 (cross-file completion rate difference, lower bound > 0): ${hypotheses.H1 ?? 'n/a'}`,
  `- H2 (cross-file tokens per completion, upper bound < 1): ${hypotheses.H2 ?? 'n/a'}`,
  `- H3 (cross-file wall time per completion, upper bound < 1): ${hypotheses.H3 ?? 'n/a'}`,
  `- H4 (completion rate difference, lower bound > -0.10): ${hypotheses.H4 ?? 'n/a'}`,
  '',
  ...(complete
    ? []
    : [`**Incomplete:** ${missingRuns ?? 'unknown'} scheduled runs are missing, so H1 to H4 have no result.`, '']),
  `Model training cutoff: ${study.model.trainingCutoff ?? 'not recorded'}. Merge dates of the tasks are in report.json.`,
  '',
  'H1 is the primary hypothesis. H2 to H4 are secondary.',
  'H1 to H4 use `threadnote-vs-bare`. The other comparisons are estimates with no pass rule.',
  '',
  '| Subset | Tasks | Comparison | Tokens ratio | Wall ratio | Cost ratio | Rate difference | Rate control | Rate treatment |',
  '| --- | ---: | --- | --- | --- | --- | --- | ---: | ---: |',
  ...analyses.flatMap(a =>
    comparisons.map(c => {
      const e = c === primary ? a.effects : a.secondary[c.id];
      return (
        `| ${a.subset} | ${a.tasks} | ${c.id} | ${ci(e.tokensPerCompletionRatio)} | ${ci(e.wallTimePerCompletionRatio)} | ` +
        `${ci(e.costPerCompletionRatio)} | ${ci(e.completionRateDifference)} | ` +
        `${fmt(a.arms[c.control]?.completionRate)} | ${fmt(a.arms[c.treatment]?.completionRate)} |`
      );
    }),
  ),
  '',
  '## Use of evidence features',
  '',
  'Counted runs of each Threadnote arm that used the feature at least once.',
  '',
  '| Arm | Runs | Contract evidence | Pre-finish check | Captured a test run | Capture active | Server connected at start |',
  '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
  ...study.arms.filter(isThreadnoteArm).map(arm => {
    const d = describe(counted, arm);
    return `| ${arm} | ${d.runs} | ${d.runsWithContractEvidence} | ${d.runsWithPrefinishCheck} | ${d.runsWithCapturedTests} | ${d.runsWithActiveCapture} | ${d.runsWithThreadnoteConnected} |`;
  }),
  '',
  '## Token breakdown',
  '',
  `Price-weighted tokens count each token at its relative list price, in input-token units (cache write ${weights.cacheWrite}, ` +
    `cache read ${weights.cacheRead}, output ${weights.output}). The fixed overhead is a Threadnote arm's extra prompt tokens ` +
    'per turn (results/fixed-cost, medians) times its turns: written to the cache once, then read on each later turn.',
  '',
  '| Subset | Arm | Mean tokens | Mean fixed overhead | Mean price-weighted | Mean price-weighted overhead |',
  '| --- | --- | ---: | ---: | ---: | ---: |',
  ...analyses.flatMap(a =>
    study.arms.map(arm => {
      const d = a.arms[arm]!;
      return (
        `| ${a.subset} | ${arm} | ${fmt(d.meanTokens, 0)} | ${fmt(d.meanFixedOverheadTokens, 0)} | ` +
        `${fmt(d.meanPriceWeightedTokens, 0)} | ${fmt(d.meanFixedOverheadPriceWeighted, 0)} |`
      );
    }),
  ),
  '',
  '## Runs',
  '',
  '| Run | Counted | Termination | Verified | Tokens | Price-weighted | Fixed overhead | Wall s | Turns | Tool calls |',
  '| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |',
  ...runs.map(
    r =>
      `| ${r.path} | ${r.counted} | ${r.termination} | ${r.verified} (${r.verifyReason}) | ${r.tokens} | ${r.priceWeightedTokens} | ` +
      `${r.fixedOverheadTokens ?? 'n/a'} | ${(r.wallMs / 1000).toFixed(1)} | ${r.turns} | ${r.toolCalls} |`,
  ),
  '',
];
writeFileSync(join(outDir, 'report.md'), lines.join('\n'));
console.log(`wrote ${join(outDir, 'report.json')} and report.md`);
