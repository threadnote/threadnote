#!/usr/bin/env bun
/**
 * Validation study of the local decisions. Subcommands:
 *   recall --arm off|on --set development|holdout [--relevance-threshold T] [--relevance-thresholds A,B,...|grid]
 *     [--models-source DIR] [--output FILE] [--warmup-seconds N] [--call-timeout-seconds N]
 *     [--semantic-wait-seconds N] [--max-minutes N]
 *   compare --half development|test [--duplicate-threshold T] [--duplicate-thresholds A,B,...|grid]
 *     [--models-source DIR] [--output FILE] [--warmup-seconds N] [--call-timeout-seconds N]
 *   decide --doctor-summary TEXT [--runs-dir DIR] [--output-dir DIR]
 *   check-fixtures
 * Run files go to artifacts/local-decision-v1 (git-ignored); decide writes its results to the candidate folder.
 * Any other option fails.
 */
import * as os from 'node:os';
import * as BunRuntime from '@effect/platform-bun/BunRuntime';
import {Array as EffectArray, Effect, FileSystem, Layer, Option, Path} from 'effect';
import * as EffectString from 'effect/String';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {recallEmbeddingWakeLayer} from '@threadnote/threadnote/recall/embedding_worker_process';
import {
  checkStudyFixtures,
  collectStudyEnvironment,
  comparisonResultSummary,
  decideStudy,
  DUPLICATE_THRESHOLD_GRID,
  HOLDOUT_FIXTURE_PATH,
  PAIRS_FIXTURE_PATH,
  pairsFixtureHash,
  parseComparisonPairsFixture,
  recallFixtureHash,
  recallResultSummary,
  RELEVANCE_THRESHOLD_GRID,
  runComparisonHalf,
  runRecallArm,
  STUDY_OUTPUT_DIRECTORY,
  isComparisonHalfRunFile,
  isRecallArmRunFile,
} from '@threadnote/threadnote/evaluation/local-decision-study';
import {createRecallEvaluationFixtureV2} from '@threadnote/threadnote/evaluation/recall-fixture';
import {parseRecallEvaluationFixtureV2} from '@threadnote/threadnote/evaluation/recall';
import {provideScriptLayer, ScriptError} from './effect/errors.js';
import {atomicWrite, markFailure, printJson, readJsonFile, scriptArguments} from './effect/script.js';

// The study never starts a model download, and child workers inherit this.
process.env['THREADNOTE_MODEL_SETUP'] = 'off';

const RUNS_DIRECTORY = 'artifacts/local-decision-v1';

const MODEL_OPTIONS = ['models-source', 'output', 'warmup-seconds', 'call-timeout-seconds'] as const;
const ALLOWED_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  'check-fixtures': [],
  compare: ['half', 'duplicate-threshold', 'duplicate-thresholds', ...MODEL_OPTIONS],
  decide: ['runs-dir', 'output-dir', 'doctor-summary'],
  recall: [
    'arm',
    'set',
    'relevance-threshold',
    'relevance-thresholds',
    'semantic-wait-seconds',
    'max-minutes',
    ...MODEL_OPTIONS,
  ],
};

interface Options {
  readonly flags: ReadonlyMap<string, string>;
  readonly command: string;
}

function parseOptions(args: readonly string[]): Options {
  const [command = '', ...rest] = args;
  const flags = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 1) {
    const name = rest[index] ?? '';
    if (!EffectString.startsWith('--')(name)) throw ScriptError.make({message: `Unexpected argument: ${name}`});
    const value = rest[index + 1];
    if (value === undefined || EffectString.startsWith('--')(value))
      throw ScriptError.make({message: `${name} needs a value`});
    flags.set(EffectString.slice(2)(name), value);
    index += 1;
  }
  // An unknown command fails later with the list of commands.
  const allowed = ALLOWED_OPTIONS[command];
  for (const name of flags.keys())
    if (allowed !== undefined && !EffectArray.contains(allowed, name))
      throw ScriptError.make({message: `${command} does not use --${name}`});
  return {command, flags};
}

function choice<T extends string>(options: Options, name: string, values: readonly T[]): T {
  const value = options.flags.get(name);
  const found = EffectArray.findFirst(values, candidate => candidate === value);
  if (Option.isNone(found))
    throw ScriptError.make({message: `--${name} must be one of ${EffectArray.join(values, ', ')}`});
  return found.value;
}

function seconds(options: Options, name: string, fallback: number): number {
  const value = options.flags.get(name);
  if (value === undefined) return fallback * 1_000;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw ScriptError.make({message: `--${name} must be a number`});
  return parsed * 1_000;
}

function probability(options: Options, name: string): number | undefined {
  const value = options.flags.get(name);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1)
    throw ScriptError.make({message: `--${name} must be in (0, 1]`});
  return parsed;
}

function probabilities(options: Options, name: string, grid: readonly number[]): readonly number[] | undefined {
  const value = options.flags.get(name);
  if (value === undefined) return undefined;
  if (value === 'grid') return grid;
  return EffectArray.map(EffectString.split(',')(value), item => {
    const parsed = Number(item);
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1)
      throw ScriptError.make({message: `--${name} has an invalid value ${item}`});
    return parsed;
  });
}

const modelsSource = (options: Options) => options.flags.get('models-source') ?? `${os.homedir()}/.threadnote/models`;

const readHoldout = Effect.gen(function* () {
  return parseRecallEvaluationFixtureV2(yield* readJsonFile(HOLDOUT_FIXTURE_PATH));
});

const runRecall = Effect.fn('evaluateLocalDecisions.recall')(function* (options: Options) {
  const arm = choice(options, 'arm', ['off', 'on'] as const);
  const set = choice(options, 'set', ['development', 'holdout'] as const);
  const sweepThresholds = probabilities(options, 'relevance-thresholds', RELEVANCE_THRESHOLD_GRID);
  if (sweepThresholds !== undefined && (arm !== 'on' || set !== 'development'))
    return yield* ScriptError.make({message: '--relevance-thresholds is for the on arm of the development set only'});
  const relevanceThreshold = probability(options, 'relevance-threshold');
  if (relevanceThreshold !== undefined && arm !== 'on')
    return yield* ScriptError.make({message: '--relevance-threshold is for the on arm only'});
  const fixture = set === 'development' ? createRecallEvaluationFixtureV2() : yield* readHoldout;
  const result = yield* runRecallArm({
    arm,
    callTimeoutMilliseconds: seconds(options, 'call-timeout-seconds', 30),
    environment: yield* collectStudyEnvironment(process.cwd()),
    fixture,
    fixtureHash: recallFixtureHash(fixture),
    modelsSource: modelsSource(options),
    ...(relevanceThreshold === undefined ? {} : {relevanceThreshold}),
    runDeadlineMilliseconds: seconds(options, 'max-minutes', 240) * 60,
    semanticWaitMilliseconds: seconds(options, 'semantic-wait-seconds', 300),
    set,
    ...(sweepThresholds === undefined ? {} : {sweepThresholds}),
    warmupMilliseconds: seconds(options, 'warmup-seconds', 120),
  }).pipe(Effect.scoped);
  const output = options.flags.get('output') ?? `${RUNS_DIRECTORY}/recall-${arm}-${set}.json`;
  yield* atomicWrite(output, `${JSON.stringify(result, undefined, 2)}\n`);
  yield* printJson({
    arm,
    counts: result.counts,
    metrics: result.result.metrics,
    output,
    semanticWait: result.semanticWait,
    set,
    warmup: result.warmup,
    weakCompletion: result.weakCompletion,
  });
});

const runCompare = Effect.fn('evaluateLocalDecisions.compare')(function* (options: Options) {
  const half = choice(options, 'half', ['development', 'test'] as const);
  const sweepThresholds = probabilities(options, 'duplicate-thresholds', DUPLICATE_THRESHOLD_GRID);
  if (sweepThresholds !== undefined && half !== 'development')
    return yield* ScriptError.make({message: '--duplicate-thresholds is for the development half only'});
  const duplicateThreshold = probability(options, 'duplicate-threshold');
  const fixture = parseComparisonPairsFixture(yield* readJsonFile(PAIRS_FIXTURE_PATH));
  const result = yield* runComparisonHalf({
    callTimeoutMilliseconds: seconds(options, 'call-timeout-seconds', 30),
    ...(duplicateThreshold === undefined ? {} : {duplicateThreshold}),
    environment: yield* collectStudyEnvironment(process.cwd()),
    fixture,
    fixtureHash: pairsFixtureHash(fixture),
    half,
    modelsSource: modelsSource(options),
    ...(sweepThresholds === undefined ? {} : {sweepThresholds}),
    warmupMilliseconds: seconds(options, 'warmup-seconds', 120),
  }).pipe(Effect.scoped);
  const output = options.flags.get('output') ?? `${RUNS_DIRECTORY}/comparison-${half}.json`;
  yield* atomicWrite(output, `${JSON.stringify(result, undefined, 2)}\n`);
  yield* printJson({counts: result.counts, half, metrics: result.metrics, output, warmup: result.warmup});
});

const runDecide = Effect.fn('evaluateLocalDecisions.decide')(function* (options: Options) {
  const path = yield* Path.Path;
  const directory = options.flags.get('runs-dir') ?? RUNS_DIRECTORY;
  const doctor = options.flags.get('doctor-summary');
  if (doctor === undefined || EffectString.isEmpty(EffectString.trim(doctor)))
    return yield* ScriptError.make({message: 'decide needs --doctor-summary TEXT'});
  // Run files are written by this script; a light kind check guards against a wrong file.
  const recallRun = (name: string) =>
    readJsonFile(path.join(directory, name)).pipe(
      Effect.filterOrFail(isRecallArmRunFile, () =>
        ScriptError.make({message: `${name} is not a recall arm run file`}),
      ),
    );
  const comparisonRun = (name: string) =>
    readJsonFile(path.join(directory, name)).pipe(
      Effect.filterOrFail(isComparisonHalfRunFile, () =>
        ScriptError.make({message: `${name} is not a comparison half run file`}),
      ),
    );
  const holdoutFixture = yield* readHoldout;
  const runs = {
    comparisonDevelopment: yield* comparisonRun('comparison-development.json'),
    comparisonTest: yield* comparisonRun('comparison-test.json'),
    holdoutFixture,
    recallOffDevelopment: yield* recallRun('recall-off-development.json'),
    recallOffHoldout: yield* recallRun('recall-off-holdout.json'),
    recallOnDevelopment: yield* recallRun('recall-on-development.json'),
    recallOnHoldout: yield* recallRun('recall-on-holdout.json'),
  };
  const expectedHoldout = recallFixtureHash(holdoutFixture);
  for (const run of [runs.recallOffHoldout, runs.recallOnHoldout])
    if (run.fixture.hash !== expectedHoldout)
      return yield* ScriptError.make({
        message: `A holdout run has fixture hash ${run.fixture.hash}, not ${expectedHoldout}`,
      });
  const decision = {...decideStudy(runs), doctor};
  const output = options.flags.get('output-dir') ?? STUDY_OUTPUT_DIRECTORY;
  yield* atomicWrite(path.join(output, 'decision.json'), `${JSON.stringify(decision, undefined, 2)}\n`);
  yield* atomicWrite(
    path.join(output, 'recall-results.json'),
    `${JSON.stringify(
      {
        runs: EffectArray.map(
          [runs.recallOffDevelopment, runs.recallOnDevelopment, runs.recallOffHoldout, runs.recallOnHoldout],
          run => recallResultSummary(run, doctor),
        ),
        version: 1,
      },
      undefined,
      2,
    )}\n`,
  );
  yield* atomicWrite(
    path.join(output, 'memory-comparison-results.json'),
    `${JSON.stringify(
      {
        runs: EffectArray.map([runs.comparisonDevelopment, runs.comparisonTest], run =>
          comparisonResultSummary(run, doctor),
        ),
        version: 1,
      },
      undefined,
      2,
    )}\n`,
  );
  yield* printJson({
    comparison: decision.comparison.gate.passed,
    duplicateThreshold: decision.comparison.duplicateThreshold.selected,
    recall: decision.recall.gate.passed,
    relevanceThreshold: decision.recall.relevanceThreshold.selected,
  });
});

const runCheckFixtures = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const read = (file: string) => Effect.flatMap(fs.exists(file), exists => (exists ? readJsonFile(file) : Effect.void));
  const result = checkStudyFixtures(yield* read(HOLDOUT_FIXTURE_PATH), yield* read(PAIRS_FIXTURE_PATH));
  yield* printJson(result);
  if (result.failures.length > 0) yield* markFailure();
});

const program = Effect.gen(function* () {
  const options = parseOptions(yield* scriptArguments());
  switch (options.command) {
    case 'recall':
      return yield* runRecall(options);
    case 'compare':
      return yield* runCompare(options);
    case 'decide':
      return yield* runDecide(options);
    case 'check-fixtures':
      return yield* runCheckFixtures;
    default:
      return yield* ScriptError.make({message: 'Use one of: recall, compare, decide, check-fixtures.'});
  }
});

// The wake port lets a recall read start the embedding worker of the isolated home, as the MCP server does.
const StudyLayer = recallEmbeddingWakeLayer.pipe(Layer.provideMerge(ApplicationLayer));

if (import.meta.main) BunRuntime.runMain(provideScriptLayer(program, StudyLayer));
