/**
 * Disposable validation study for the two local decision uses: recall candidate selection and memory comparison.
 * It runs the product paths in process, with an isolated home, and writes reviewable run files. It is not product code.
 */
import * as os from 'node:os';
import {
  Array as EffectArray,
  Clock,
  DateTime,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Schema,
  Tracer,
} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {LocalDecisionRuntime, type LocalDecisionAnswers} from '@threadnote/inference/engine/decider';
import {LocalModelCatalog} from '@threadnote/inference/models/catalog';
import {buildCandidateReview, type CandidateComparison, type SessionCloseoutInput} from '@threadnote/memory/candidate';
import {
  CANDIDATE_COMPARISON_DUPLICATE_THRESHOLD,
  CandidateComparisonDecision,
  type CandidateComparisonAnswer,
} from '@threadnote/memory/comparison-decision';
import {formatMemoryDocument, type MemoryMetadata, type MemoryRecord} from '@threadnote/memory/document';
import {runCommandEffect} from '@threadnote/platform/command';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {SystemInfo} from '@threadnote/platform/system';
import {loadRecallIndex} from '@threadnote/recall/index';
import {loadMcpRecallSemanticScoresResult} from '@threadnote/recall/semantic_scores';
import {ResourceStore} from '@threadnote/store/resource-store';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {provideLocalComparisonDecision} from '../effect/ai/comparison_decision.js';
import {
  LOCAL_DECISIONS_ENVIRONMENT_VARIABLE,
  RECALL_DECISION_RELEVANCE_THRESHOLD,
  RecallDecisionCooldown,
} from '../effect/ai/local_decision.js';
import {EffectMcpServerRegistry} from '../effect/ai/mcp.js';
import {registerSearchTool} from '../mcp/server/recall.js';
import {recallEmbeddingWorkerPaths} from '../recall/embedding_worker_process.js';
import {
  evaluateRecallRunV2,
  parseRecallEvaluationFixtureV2,
  RECALL_EVALUATION_RUN_VERSION,
  validateRecallEvaluationFixtureV2,
  type RecallEvaluationFixtureV2,
  type RecallEvaluationMetricSetV1,
  type RecallEvaluationQueryRunV1,
  type RecallEvaluationResultV1,
  type RecallEvaluationRunV1,
} from './recall.js';
import {
  DEFAULT_RECALL_NON_INFERIORITY_POLICY,
  evaluateRecallNonInferiority,
  type RecallNonInferiorityGateV1,
} from './recall-gate.js';
import {createRecallEvaluationFixtureV2, serializeRecallEvaluationFixtureV2Identity} from './recall-fixture.js';

export type StudyArm = 'off' | 'on';
type RecallStudySet = 'development' | 'holdout';
type ComparisonHalf = 'development' | 'test';
type ModelRole = 'embedding' | 'generation';

export const HOLDOUT_FIXTURE_PATH = 'apps/threadnote/test/evaluation/fixtures/recall-decision-holdout-v1/fixture.json';
export const PAIRS_FIXTURE_PATH = 'apps/threadnote/test/evaluation/fixtures/memory-comparison-pairs-v1/fixture.json';
export const STUDY_OUTPUT_DIRECTORY = 'apps/threadnote/test/evaluation/candidates/local-decision-v1';
export const RELEVANCE_THRESHOLD_GRID = [0.3, 0.4, 0.5, 0.6, 0.7, 0.8] as const;
export const DUPLICATE_THRESHOLD_GRID = [0.5, 0.6, 0.7, 0.8, 0.85, 0.9, 0.95, 0.97, 0.99] as const;
/** The contract keeps this duplicate threshold when no grid value qualifies; it is not the product constant. */
const CONTRACT_DEFAULT_DUPLICATE_THRESHOLD = 0.9;
const STUDY_BOOTSTRAP = {interval: 0.95, resamples: 10_000, seed: 20_261_223} as const;
const RECALL_LIMIT = 10;
const STUDY_USER = 'local-decision-study';
const STUDY_PROJECT = 'study';
const DECISION_SPAN = 'RecallDecision.selectCandidates';
const COMPARISON_SPAN = 'ComparisonDecision.compare';
const SEMANTIC_SPAN = 'recall.servedSemanticResult';
const CAPTURED_SPANS = new Set([DECISION_SPAN, COMPARISON_SPAN, SEMANTIC_SPAN]);
/** Warm-up queries that are not in either recall fixture. */
const STUDY_WARMUP_QUERIES = [
  'Which notes describe the default settings for this project?',
  'What did the team decide about retries and backoff?',
  'Where is the guidance for the release checklist?',
  'How should logging be configured for local runs?',
  'What are the known risks in the current plan?',
] as const;

// ---------------------------------------------------------------------------------------------------------------
// Shared helpers

/**
 * A monotone map of a probability p to a value that is >= `product` exactly when p >= `threshold`.
 * The study uses it to try another threshold without a change to the product constant.
 */
function shiftedProbability(p: number, threshold: number, product: number): number {
  if (p >= threshold) {
    const above = threshold >= 1 ? 1 : product + (1 - product) * ((p - threshold) / (1 - threshold));
    return Math.min(1, Math.max(product, above));
  }
  const below = product * (p / threshold);
  return Math.max(0, below < product ? below : product - Number.EPSILON);
}

/** Seeded generator, so a bootstrap gives the same interval on each run. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d_2b_79_f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

interface BootstrapInterval {
  readonly count: number;
  readonly lower: number;
  readonly mean: number;
  readonly upper: number;
}

/** Paired percentile bootstrap of the mean of per-item differences. */
function pairedBootstrap(differences: readonly number[]): BootstrapInterval {
  if (differences.length === 0) return {count: 0, lower: 0, mean: 0, upper: 0};
  const random = seededRandom(STUDY_BOOTSTRAP.seed);
  const means: number[] = [];
  for (let sample = 0; sample < STUDY_BOOTSTRAP.resamples; sample += 1) {
    let total = 0;
    for (let index = 0; index < differences.length; index += 1) {
      total += differences[Math.floor(random() * differences.length)] ?? 0;
    }
    means.push(total / differences.length);
  }
  means.sort((left, right) => left - right);
  const tail = (1 - STUDY_BOOTSTRAP.interval) / 2;
  return {
    count: differences.length,
    lower: means[Math.floor(tail * (means.length - 1))] ?? 0,
    mean: mean(differences),
    upper: means[Math.ceil((1 - tail) * (means.length - 1))] ?? 0,
  };
}

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : EffectArray.reduce(values, 0, (total, value) => total + value) / values.length;
}

interface Distribution {
  readonly count: number;
  readonly max: number;
  readonly mean: number;
  readonly p50: number;
  readonly p95: number;
}

/** Nearest-rank percentiles. */
function distribution(values: readonly number[]): Distribution {
  const sorted = [...values].sort((left, right) => left - right);
  const rank = (fraction: number) => sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)] ?? 0;
  return {count: sorted.length, max: sorted.at(-1) ?? 0, mean: mean(sorted), p50: rank(0.5), p95: rank(0.95)};
}

function normalizedText(text: string): string {
  return EffectString.trim(EffectString.replace(/\s+/g, ' ')(EffectString.toLowerCase(text)));
}

function slug(uri: string): string {
  const value = EffectString.replace(
    /^-+|-+$/g,
    '',
  )(EffectString.replace(/[^a-z0-9]+/g, '-')(EffectString.toLowerCase(EffectString.replace('threadnote://', '')(uri))));
  return EffectString.slice(0, 120)(value) || 'document';
}

function studyConfig(home: string): RuntimeConfig {
  return {
    account: 'local',
    agentContextHome: home,
    agentId: 'local-decision-study',
    manifestPath: `${home}/manifest.yaml`,
    user: STUDY_USER,
  };
}

/** The recall arm comes from a flag; the environment must match it, so a run cannot measure the wrong arm. */
const checkArmEnvironment = Effect.fn('localDecisionStudy.checkArmEnvironment')(function* (arm: StudyArm) {
  const value = (yield* SystemInfo).environment()[LOCAL_DECISIONS_ENVIRONMENT_VARIABLE];
  if (arm === 'off' && value !== 'off')
    return yield* StudyError.make({message: `The off arm needs ${LOCAL_DECISIONS_ENVIRONMENT_VARIABLE}=off.`});
  if (arm === 'on' && value !== undefined)
    return yield* StudyError.make({message: `The on arm needs ${LOCAL_DECISIONS_ENVIRONMENT_VARIABLE} unset.`});
});

class StudyError extends Schema.TaggedError<StudyError, {readonly brand: unique symbol}>()('StudyError', {
  message: Schema.String,
}) {}

interface StudyModelReference {
  readonly id: string;
  readonly role: ModelRole;
  /** The catalog sha256, which is also the file name. The study does not hash the file again. */
  readonly sha256: string;
  readonly source: 'catalog-sha256-file-name';
}

const SelectionSchema = Schema.Struct({roles: Schema.Record(Schema.String, Schema.String)});

/**
 * Links the installed model files into the isolated home by reference. Only `selection.json` and each
 * `manifest.json` are copied; a model file is never copied.
 */
const linkStudyModels = Effect.fn('localDecisionStudy.linkModels')(function* (
  source: string,
  home: string,
  requiredRoles: readonly ModelRole[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const catalog = yield* LocalModelCatalog;
  const selectionFile = path.join(source, 'selection.json');
  if (!(yield* fs.exists(selectionFile)))
    return yield* StudyError.make({message: `No model selection at ${selectionFile}. Install the local models first.`});
  const selection = yield* Schema.decodeEffect(Schema.fromJsonString(SelectionSchema))(
    yield* fs.readFileString(selectionFile),
  ).pipe(Effect.mapError(() => StudyError.make({message: `The model selection at ${selectionFile} is not valid.`})));
  yield* fs.makeDirectory(path.join(home, 'models'), {recursive: true});
  yield* fs.copyFile(selectionFile, path.join(home, 'models', 'selection.json'));
  const references: StudyModelReference[] = [];
  for (const role of requiredRoles) {
    const id = selection.roles[role];
    if (id === undefined) return yield* StudyError.make({message: `No ${role} model is selected in ${selectionFile}.`});
    const manifest = yield* catalog.get(id);
    const directory = path.join(source, role, id);
    const file = path.join(directory, `${manifest.sha256}.gguf`);
    if (!(yield* fs.exists(file)))
      return yield* StudyError.make({message: `The ${role} model ${id} is absent: ${file} does not exist.`});
    const target = path.join(home, 'models', role, id);
    yield* fs.makeDirectory(target, {recursive: true});
    yield* fs.symlink(file, path.join(target, `${manifest.sha256}.gguf`));
    const manifestFile = path.join(directory, 'manifest.json');
    if (yield* fs.exists(manifestFile)) yield* fs.copyFile(manifestFile, path.join(target, 'manifest.json'));
    references.push({id, role, sha256: manifest.sha256, source: 'catalog-sha256-file-name'});
  }
  return references;
});

/** Captures the end attributes of the spans the study reads. No product hook is added. */
interface CapturedSpan {
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly name: string;
}

class CapturingSpan extends Tracer.NativeSpan {
  constructor(
    options: ConstructorParameters<typeof Tracer.NativeSpan>[0],
    private readonly sink: CapturedSpan[],
  ) {
    super(options);
  }

  override end(endTime: bigint, exit: Parameters<Tracer.NativeSpan['end']>[1]): void {
    if (this.status._tag !== 'Ended' && CAPTURED_SPANS.has(this.name)) {
      this.sink.push({attributes: EffectRecord.fromEntries([...this.attributes.entries()]), name: this.name});
    }
    super.end(endTime, exit);
  }
}

function makeCapturingTracer() {
  const spans: CapturedSpan[] = [];
  return {spans, tracer: Tracer.make({span: options => new CapturingSpan(options, spans)})};
}

interface StudyEnvironment {
  readonly commit: string | undefined;
  readonly dirty: boolean | undefined;
  readonly machine: {
    readonly arch: string;
    readonly cpuModel: string;
    readonly logicalCpus: number;
    readonly memoryBytes: number;
    readonly os: string;
  };
}

export const collectStudyEnvironment = Effect.fn('localDecisionStudy.environment')(function* (cwd: string) {
  const git = (args: readonly string[]) =>
    runCommandEffect('git', args, {cwd}).pipe(
      Effect.map(result => (result.exitCode === 0 ? EffectString.trim(result.stdout) : undefined)),
      Effect.orElseSucceed(() => undefined),
    );
  const commit = yield* git(['rev-parse', 'HEAD']);
  const status = yield* git(['status', '--porcelain']);
  return {
    commit,
    dirty: status === undefined ? undefined : status.length > 0,
    machine: {
      arch: os.arch(),
      cpuModel: os.cpus()[0]?.model ?? 'unknown',
      logicalCpus: os.cpus().length,
      memoryBytes: os.totalmem(),
      os: `${os.platform()} ${os.release()}`,
    },
  } satisfies StudyEnvironment;
});

const loadAverage = () => os.loadavg();

// ---------------------------------------------------------------------------------------------------------------
// Recall runner

const DECISION_OUTCOMES = ['answers', 'backstop', 'failed', 'invalid', 'loading', 'skipped', 'timeout'] as const;
type DecisionOutcome = (typeof DECISION_OUTCOMES)[number];

interface DecisionCallRecord {
  readonly elapsedMilliseconds: number;
  readonly offered: number;
  readonly outcome: DecisionOutcome;
  readonly selected: number;
}

interface RecallQueryRecord {
  readonly confidence: string | undefined;
  readonly contextCharacters: number;
  readonly decisionCalls: readonly DecisionCallRecord[];
  readonly elapsedMilliseconds: number;
  readonly error?: string;
  readonly expansions: number;
  readonly id: string;
  readonly omittedResults: number;
  readonly rankedUris: readonly string[];
  readonly semantic: 'available' | 'lexical-only';
  readonly status: 'deadline' | 'failed' | 'ok' | 'timeout';
  readonly unmappedUris: number;
  /** The recall reached the decision seam: at least one `RecallDecision.selectCandidates` span, in either arm. */
  readonly weak: boolean;
}

interface WeakRecallCompletion {
  readonly complete: number;
  readonly incomplete: number;
  readonly noDecisionCall: number;
  readonly rate: number;
  readonly weak: number;
}

interface RecallPassSummary {
  readonly completion: WeakRecallCompletion;
  readonly metrics: RecallEvaluationMetricSetV1;
  readonly outcomes: Readonly<Record<string, number>>;
  readonly run: RecallEvaluationRunV1;
  readonly threshold: number;
}

interface RecallArmRunFile {
  readonly arm: StudyArm;
  readonly costs: {readonly wallMilliseconds: number};
  readonly counts: {
    readonly failed: number;
    readonly firstCallTimeouts: number;
    readonly lexicalOnly: number;
    readonly loading: number;
    readonly outcomes: Readonly<Record<string, number>>;
    readonly timeout: number;
  };
  readonly createdAt: string;
  readonly environment: StudyEnvironment;
  readonly fixture: {
    readonly documents: number;
    readonly hash: string;
    readonly name: string;
    readonly queries: number;
  };
  readonly kind: 'recall-arm';
  readonly loadAverage: {readonly end: readonly number[]; readonly start: readonly number[]};
  readonly models: readonly StudyModelReference[];
  readonly productRelevanceThreshold: number;
  readonly queries: readonly RecallQueryRecord[];
  readonly relevanceThreshold: number;
  readonly result: RecallEvaluationResultV1;
  readonly run: RecallEvaluationRunV1;
  readonly semanticWait: {readonly ready: boolean; readonly waitedMilliseconds: number};
  readonly set: RecallStudySet;
  readonly sweep: readonly RecallPassSummary[];
  readonly timeOnLoadedModel: Distribution;
  readonly version: 1;
  readonly warmup: {
    readonly calls: number;
    readonly completed: boolean;
    readonly modelLoadMilliseconds: number | undefined;
  };
  readonly weakCompletion: WeakRecallCompletion;
}

interface RecallArmOptions {
  readonly arm: StudyArm;
  readonly callTimeoutMilliseconds: number;
  readonly environment: StudyEnvironment;
  readonly fixture: RecallEvaluationFixtureV2;
  readonly fixtureHash: string;
  readonly modelsSource: string;
  /** The relevance threshold of the timed pass; the product threshold when absent. */
  readonly relevanceThreshold?: number;
  readonly requiredRoles?: readonly ModelRole[];
  readonly runDeadlineMilliseconds: number;
  readonly semanticWaitMilliseconds: number;
  readonly set: RecallStudySet;
  readonly sweepThresholds?: readonly number[];
  readonly warmupMilliseconds: number;
}

/** Writes each fixture document as a durable memory and maps the memory URI back to the fixture URI. */
const writeRecallDocuments = Effect.fn('localDecisionStudy.writeRecallDocuments')(function* (
  home: string,
  fixture: RecallEvaluationFixtureV2,
) {
  const store = yield* ResourceStore;
  const byMemoryPath = new Map<string, string>();
  const mutations = EffectArray.map(fixture.documents, document => {
    const project = document.fields?.project;
    const topic = document.fields?.topic ?? slug(document.uri);
    const folder =
      project === undefined ? 'general' : `${document.status === 'active' ? 'projects' : 'archived'}/${project}`;
    const uri = `threadnote://user/${STUDY_USER}/memories/durable/${folder}/${slug(document.uri)}.md`;
    byMemoryPath.set(memoryPath(uri), document.uri);
    const metadata: MemoryMetadata = {
      ...(document.authority === undefined ? {} : {authority: document.authority}),
      kind: 'durable',
      ...(project === undefined ? {} : {project}),
      sourceAgentClient: 'local-decision-study',
      status: document.status ?? 'active',
      timestamp: document.timestamp ?? '2026-12-01T00:00:00.000Z',
      topic,
      ...(document.trust === undefined ? {} : {trust: document.trust}),
      ...(document.validFrom === undefined ? {} : {validFrom: document.validFrom}),
      ...(document.validTo === undefined ? {} : {validTo: document.validTo}),
    };
    const title = document.fields?.title;
    const identifiers = document.fields?.identifiers ?? [];
    const body = EffectArray.join(
      [
        ...(title === undefined ? [] : [`# ${title}`, '']),
        document.text,
        ...(identifiers.length === 0 ? [] : ['', `Identifiers: ${EffectArray.join(identifiers, ', ')}`]),
      ],
      '\n',
    );
    return {
      content: formatMemoryDocument('MEMORY', metadata, body),
      options: {mode: 'create' as const},
      type: 'write' as const,
      uri,
    };
  });
  yield* store.mutate({account: 'local', home, user: STUDY_USER}, mutations);
  return byMemoryPath;
});

/** Recall shows personal memory URIs in a compact form; both forms share the part from `memories/`. */
function memoryPath(uri: string): string {
  return Option.match(EffectString.indexOf('memories/')(uri), {
    onNone: () => uri,
    onSome: index => EffectString.slice(index)(uri),
  });
}

const RecallStructuredSchema = Schema.Struct({
  confidence: Schema.optionalKey(Schema.Struct({level: Schema.Literals(['high', 'medium', 'low', 'no_answer'])})),
  output: Schema.optionalKey(Schema.Struct({omittedResults: Schema.Finite})),
  queryExpansions: Schema.optionalKey(Schema.Array(Schema.String)),
  results: Schema.Array(Schema.Struct({uri: Schema.String})),
});

const ToolResultSchema = Schema.Struct({
  content: Schema.Array(Schema.Struct({text: Schema.optionalKey(Schema.String)})),
  isError: Schema.optionalKey(Schema.Boolean),
  structuredContent: Schema.optionalKey(Schema.Unknown),
});

function decisionCalls(spans: readonly CapturedSpan[]): DecisionCallRecord[] {
  return EffectArray.flatMap(spans, span => {
    if (span.name !== DECISION_SPAN) return [];
    const outcome = span.attributes['threadnote.decision.outcome'];
    const number = (key: string) => {
      const value = span.attributes[key];
      return typeof value === 'number' ? value : 0;
    };
    return [
      {
        elapsedMilliseconds: number('threadnote.decision.elapsed_ms'),
        offered: number('threadnote.decision.offered'),
        outcome: Option.getOrElse(
          EffectArray.findFirst(DECISION_OUTCOMES, known => known === outcome),
          (): DecisionOutcome => 'skipped',
        ),
        selected: number('threadnote.decision.selected'),
      },
    ];
  });
}

/** In the off arm the decision returns before a call, so a span without an outcome is not a call. */
function armDecisionCalls(arm: StudyArm, calls: readonly DecisionCallRecord[]): readonly DecisionCallRecord[] {
  return arm === 'off' ? EffectArray.filter(calls, call => call.outcome !== 'skipped') : calls;
}

interface SweepRuntime {
  /** Only sweep passes read the cache; the timed pass always asks the model. */
  sweeping: boolean;
  threshold: number | undefined;
}

/**
 * Wraps the product decision runtime. With a threshold it shifts each `relevant` probability. Each answer is cached by
 * item document; only a sweep pass reads the cache, so a timed pass always pays the model time.
 */
const makeSweepRuntime = Effect.fn('localDecisionStudy.makeSweepRuntime')(function* (state: SweepRuntime) {
  const base = yield* LocalDecisionRuntime;
  const cache = new Map<string, LocalDecisionAnswers>();
  const shifted = (answers: LocalDecisionAnswers): LocalDecisionAnswers => {
    const threshold = state.threshold;
    const relevant = answers['relevant'];
    if (threshold === undefined || relevant?.type !== 'noul') return answers;
    return {
      ...answers,
      relevant: {
        probability: shiftedProbability(relevant.probability, threshold, RECALL_DECISION_RELEVANCE_THRESHOLD),
        type: 'noul',
      },
    };
  };
  return LocalDecisionRuntime.of({
    decide: request =>
      Effect.gen(function* () {
        const cached = EffectArray.map(request.items, item => cache.get(item.document));
        if (state.sweeping && EffectArray.every(cached, answers => answers !== undefined)) {
          return {_tag: 'answers' as const, items: EffectArray.map(cached, answers => shifted(answers ?? {}))};
        }
        const result = yield* base.decide(request);
        if (result._tag !== 'answers' || result.items.length !== request.items.length) return result;
        for (const [index, item] of request.items.entries()) {
          const answers = result.items[index];
          if (answers !== undefined) cache.set(item.document, answers);
        }
        return {_tag: 'answers' as const, items: EffectArray.map(result.items, shifted)};
      }),
  });
});

/** Runs a recall arm over one fixture and returns the arm run file. */
export const runRecallArm = Effect.fn('localDecisionStudy.runRecallArm')(function* (options: RecallArmOptions) {
  yield* checkArmEnvironment(options.arm);
  const started = yield* Clock.currentTimeMillis;
  const loadStart = loadAverage();
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-local-decision-study-'});
  // Runs before the temporary home is removed: stop the detached embedding worker of this home.
  yield* Effect.addFinalizer(() => stopEmbeddingWorker(home));
  const config = studyConfig(home);
  const models = yield* linkStudyModels(
    options.modelsSource,
    home,
    options.requiredRoles ?? ['generation', 'embedding'],
  );
  const uriByMemoryPath = yield* writeRecallDocuments(home, options.fixture);
  yield* loadRecallIndex(config, {forceRefresh: true, includeInactive: false});
  const semanticWait = yield* waitForSemanticRetrieval(config, options.semanticWaitMilliseconds);
  const registry = new EffectMcpServerRegistry();
  registerSearchTool(registry, config, 'recall_context', 'Recall', {heartbeatMilliseconds: 10_000});
  const sweepState: SweepRuntime = {sweeping: false, threshold: options.relevanceThreshold};
  const runtime = yield* makeSweepRuntime(sweepState);
  const {spans, tracer} = makeCapturingTracer();
  const deadline = started + options.runDeadlineMilliseconds;
  const project = EffectArray.findFirst(options.fixture.queries, query => query.project !== undefined).pipe(
    Option.flatMap(query => Option.fromNullishOr(query.project)),
    Option.getOrUndefined,
  );

  const recall = (id: string, query: string, queryProject: string | undefined) =>
    Effect.gen(function* () {
      spans.length = 0;
      const callStarted = yield* Clock.currentTimeMillis;
      if (callStarted >= deadline) return emptyRecord(id, 'deadline', 0, 'The run deadline passed.');
      const invoked = yield* registry
        .invokeTool('recall_context', {
          budgetTokens: 1_500,
          callerCwd: home,
          inferScope: false,
          nodeLimit: RECALL_LIMIT,
          query,
          responseFormat: 'dual',
          ...(queryProject === undefined ? {} : {project: queryProject}),
        })
        .pipe(
          // A fresh cooldown for each query: one slow call must not turn off decisions for the rest of the study.
          Effect.provideService(RecallDecisionCooldown, {untilMillis: 0}),
          Effect.provideService(LocalDecisionRuntime, runtime),
          Effect.withTracer(tracer),
          Effect.timeoutOption(options.callTimeoutMilliseconds),
          Effect.result,
        );
      const elapsed = (yield* Clock.currentTimeMillis) - callStarted;
      const seamCalls = decisionCalls(spans);
      // Weak: the recall reached the product decision seam with candidates, in either arm.
      const weak = seamCalls.length > 0;
      const calls = armDecisionCalls(options.arm, seamCalls);
      const semantic: RecallQueryRecord['semantic'] = EffectArray.some(spans, span => span.name === SEMANTIC_SPAN)
        ? 'available'
        : 'lexical-only';
      if (invoked._tag === 'Failure') {
        return {...emptyRecord(id, 'failed', elapsed, String(invoked.failure)), decisionCalls: calls, semantic, weak};
      }
      if (Option.isNone(invoked.success))
        return {
          ...emptyRecord(id, 'timeout', elapsed, 'The call reached its bound.'),
          decisionCalls: calls,
          semantic,
          weak,
        };
      return {
        ...parseRecallResult(id, invoked.success.value, uriByMemoryPath, elapsed),
        decisionCalls: calls,
        semantic,
        weak,
      };
    });

  const warmup = yield* warmUpRecall(options, (query: string) => recall('warmup', query, project));
  const timed: RecallQueryRecord[] = [];
  for (const query of options.fixture.queries) timed.push(yield* recall(query.id, query.query, query.project));

  const sweep: RecallPassSummary[] = [];
  for (const threshold of options.sweepThresholds ?? []) {
    sweepState.sweeping = true;
    sweepState.threshold = threshold;
    const records: RecallQueryRecord[] = [];
    for (const query of options.fixture.queries) records.push(yield* recall(query.id, query.query, query.project));
    sweep.push(passSummary(options, records, threshold));
  }

  const summary = passSummary(options, timed, options.relevanceThreshold ?? RECALL_DECISION_RELEVANCE_THRESHOLD);
  const outcomeCalls = EffectArray.flatMap(timed, record => record.decisionCalls);
  return {
    arm: options.arm,
    costs: {wallMilliseconds: (yield* Clock.currentTimeMillis) - started},
    counts: {
      failed: EffectArray.filter(timed, record => record.status !== 'ok').length,
      firstCallTimeouts: EffectArray.filter(timed, record => record.decisionCalls[0]?.outcome === 'timeout').length,
      lexicalOnly: EffectArray.filter(timed, record => record.semantic === 'lexical-only').length,
      loading: EffectArray.filter(outcomeCalls, call => call.outcome === 'loading').length,
      outcomes: summary.outcomes,
      timeout: EffectArray.filter(outcomeCalls, call => call.outcome === 'timeout' || call.outcome === 'backstop')
        .length,
    },
    createdAt: DateTime.formatIso(yield* DateTime.now),
    environment: options.environment,
    fixture: {
      documents: options.fixture.documents.length,
      hash: options.fixtureHash,
      name: options.fixture.metadata.name,
      queries: options.fixture.queries.length,
    },
    kind: 'recall-arm',
    loadAverage: {end: loadAverage(), start: loadStart},
    models,
    productRelevanceThreshold: RECALL_DECISION_RELEVANCE_THRESHOLD,
    queries: timed,
    relevanceThreshold: summary.threshold,
    result: evaluateRecallRunV2(options.fixture, summary.run),
    run: summary.run,
    semanticWait,
    set: options.set,
    sweep,
    timeOnLoadedModel: distribution(
      EffectArray.map(
        EffectArray.filter(timed, record => record.status === 'ok'),
        record => record.elapsedMilliseconds,
      ),
    ),
    version: 1,
    warmup,
    weakCompletion: summary.completion,
  } satisfies RecallArmRunFile;
});

function emptyRecord(
  id: string,
  status: RecallQueryRecord['status'],
  elapsed: number,
  error: string,
): RecallQueryRecord {
  return {
    confidence: undefined,
    contextCharacters: 0,
    decisionCalls: [],
    elapsedMilliseconds: elapsed,
    error,
    expansions: 0,
    id,
    omittedResults: 0,
    rankedUris: [],
    semantic: 'lexical-only',
    status,
    unmappedUris: 0,
    weak: false,
  };
}

function parseRecallResult(
  id: string,
  value: unknown,
  uriByMemoryPath: ReadonlyMap<string, string>,
  elapsed: number,
): RecallQueryRecord {
  const tool = Schema.decodeUnknownOption(ToolResultSchema)(value);
  if (Option.isNone(tool)) return emptyRecord(id, 'failed', elapsed, 'The tool result has an unknown shape.');
  const text = EffectArray.join(
    EffectArray.map(tool.value.content, item => item.text ?? ''),
    '\n',
  );
  if (tool.value.isError === true) return emptyRecord(id, 'failed', elapsed, EffectString.slice(0, 500)(text));
  const structured = Schema.decodeUnknownOption(RecallStructuredSchema)(tool.value.structuredContent);
  if (Option.isNone(structured)) return emptyRecord(id, 'failed', elapsed, 'The structured result is absent.');
  const mapped = EffectArray.map(structured.value.results, result => uriByMemoryPath.get(memoryPath(result.uri)));
  const ranked = EffectArray.filter(mapped, (uri): uri is string => uri !== undefined).slice(0, RECALL_LIMIT);
  const confidence = structured.value.confidence?.level;
  return {
    confidence,
    contextCharacters: text.length,
    decisionCalls: [],
    elapsedMilliseconds: elapsed,
    expansions: structured.value.queryExpansions?.length ?? 0,
    id,
    omittedResults: structured.value.output?.omittedResults ?? 0,
    rankedUris: ranked,
    semantic: 'lexical-only',
    status: 'ok',
    unmappedUris: mapped.length - ranked.length,
    weak: false,
  };
}

function passSummary(
  options: Pick<RecallArmOptions, 'arm' | 'fixture' | 'fixtureHash'>,
  records: readonly RecallQueryRecord[],
  threshold: number,
): RecallPassSummary {
  const run = recallRun(options, records, threshold);
  return {
    completion: weakCompletion(records),
    metrics: evaluateRecallRunV2(options.fixture, run).metrics,
    outcomes: outcomeCounts(records),
    run,
    threshold,
  };
}

function recallRun(
  options: Pick<RecallArmOptions, 'arm' | 'fixtureHash'>,
  records: readonly RecallQueryRecord[],
  threshold: number,
): RecallEvaluationRunV1 {
  return {
    createdAt: new Date().toISOString(),
    fixtureHash: options.fixtureHash,
    pipeline: {name: `mcp-recall-context-local-decisions-${options.arm}`, revision: `relevance-${threshold}`},
    queries: EffectArray.map(records, (record): RecallEvaluationQueryRunV1 => ({
      contextCharacters: record.contextCharacters,
      contextTokens: Math.ceil(record.contextCharacters / 4),
      expansion: record.expansions > 0 ? 'succeeded' : 'not_invoked',
      id: record.id,
      latencyMilliseconds: record.elapsedMilliseconds,
      predictedAnswerability: record.confidence === 'no_answer' || record.status !== 'ok' ? 'no_answer' : 'answerable',
      // The compact MCP result has no reason codes; both arms miss them alike.
      ranked: EffectArray.map(record.rankedUris, uri => ({reasonCodes: [], uri})),
      stages: [
        'lexical',
        ...(record.semantic === 'available' ? (['semantic'] as const) : []),
        ...(record.expansions > 0 ? (['expanded'] as const) : []),
      ],
    })),
    version: RECALL_EVALUATION_RUN_VERSION,
  };
}

/** A weak recall completes its decisions when each of its decision calls answered. */
function weakCompletion(records: readonly RecallQueryRecord[]): WeakRecallCompletion {
  const weak = EffectArray.filter(records, record => record.weak);
  const noDecisionCall = EffectArray.filter(weak, record => record.decisionCalls.length === 0).length;
  const complete = EffectArray.filter(
    weak,
    record =>
      record.decisionCalls.length > 0 && EffectArray.every(record.decisionCalls, call => call.outcome === 'answers'),
  ).length;
  return {
    complete,
    incomplete: weak.length - complete - noDecisionCall,
    noDecisionCall,
    rate: weak.length === 0 ? 1 : complete / weak.length,
    weak: weak.length,
  };
}

function outcomeCounts(records: readonly RecallQueryRecord[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const record of records)
    for (const call of record.decisionCalls) counts[call.outcome] = (counts[call.outcome] ?? 0) + 1;
  return counts;
}

/** Waits, with a bound, until the isolated home serves current semantic scores, so recall is not lexical-only. */
const waitForSemanticRetrieval = Effect.fn('localDecisionStudy.waitForSemanticRetrieval')(function* (
  config: RuntimeConfig,
  maximumMilliseconds: number,
) {
  const started = yield* Clock.currentTimeMillis;
  if (maximumMilliseconds <= 0) return {ready: false, waitedMilliseconds: 0};
  for (;;) {
    const read = yield* loadMcpRecallSemanticScoresResult(config, STUDY_WARMUP_QUERIES[0], RECALL_LIMIT).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    const waited = (yield* Clock.currentTimeMillis) - started;
    if (read?.status === 'available' && read.result.readState === 'current')
      return {ready: true, waitedMilliseconds: waited};
    if (waited >= maximumMilliseconds) return {ready: false, waitedMilliseconds: waited};
    yield* Effect.sleep(2_000);
  }
});

/**
 * Both arms run warm-up recalls that are not in the fixture. The on arm repeats them until a decision call answers,
 * and records the model load time from the first warm-up decision call to the first answer.
 */
const warmUpRecall = Effect.fn('localDecisionStudy.warmUpRecall')(function* <E, R>(
  options: Pick<RecallArmOptions, 'arm' | 'warmupMilliseconds'>,
  recall: (query: string) => Effect.Effect<RecallQueryRecord, E, R>,
) {
  const started = yield* Clock.currentTimeMillis;
  let calls = 0;
  let firstDecisionAt: number | undefined;
  for (;;) {
    const query = STUDY_WARMUP_QUERIES[calls % STUDY_WARMUP_QUERIES.length] ?? STUDY_WARMUP_QUERIES[0];
    const callStarted = yield* Clock.currentTimeMillis;
    const record = yield* recall(query);
    calls += 1;
    const now = yield* Clock.currentTimeMillis;
    if (options.arm === 'off') {
      if (calls >= STUDY_WARMUP_QUERIES.length) return {calls, completed: true, modelLoadMilliseconds: undefined};
      continue;
    }
    if (record.decisionCalls.length > 0) firstDecisionAt ??= callStarted;
    if (EffectArray.some(record.decisionCalls, call => call.outcome === 'answers'))
      return {calls, completed: true, modelLoadMilliseconds: now - (firstDecisionAt ?? callStarted)};
    if (now - started >= options.warmupMilliseconds) return {calls, completed: false, modelLoadMilliseconds: undefined};
    yield* Effect.sleep(1_000);
  }
});

const WorkerStateSchema = Schema.Struct({
  active: Schema.optionalKey(Schema.Struct({owner: Schema.Struct({processId: Schema.Finite})})),
});

/** Waits for the detached embedding worker of the home to end; ends it after a bound. */
const stopEmbeddingWorker = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const receipt = recallEmbeddingWorkerPaths(path, home).receiptPath;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (!(yield* fs.exists(receipt))) return;
      const state = Schema.decodeOption(Schema.fromJsonString(WorkerStateSchema))(yield* fs.readFileString(receipt));
      const processId = Option.getOrUndefined(state)?.active?.owner.processId;
      const system = yield* SystemInfo;
      if (processId === undefined || !system.isProcessRunning(processId)) return;
      if (attempt === 29) yield* Effect.sync(() => system.signalProcess(processId, 'SIGTERM'));
      else yield* Effect.sleep(1_000);
    }
  }).pipe(Effect.ignore);

// ---------------------------------------------------------------------------------------------------------------
// Comparison runner

const PairSchema = Schema.Struct({
  expected: Schema.Literals(['duplicate', 'replacement', 'contradiction', 'possible_duplicate', 'new']),
  group: Schema.String,
  half: Schema.Literals(['development', 'test']),
  id: Schema.String,
  proposedText: Schema.String,
  relation: Schema.Literals(['same_target', 'other_target']),
  storedText: Schema.String,
  traits: Schema.optionalKey(Schema.Array(Schema.String)),
});
const ComparisonPairsFixtureSchema = Schema.Struct({
  metadata: Schema.Struct({
    createdAt: Schema.String,
    description: Schema.String,
    labelPasses: Schema.optionalKey(Schema.Unknown),
    provenance: Schema.String,
  }),
  name: Schema.String,
  pairs: Schema.Array(PairSchema),
  version: Schema.Literal(1),
});
type ComparisonPair = typeof PairSchema.Type;
type ComparisonPairsFixture = typeof ComparisonPairsFixtureSchema.Type;

export function parseComparisonPairsFixture(value: unknown): ComparisonPairsFixture {
  return Schema.decodeUnknownSync(ComparisonPairsFixtureSchema)(value);
}

interface ComparisonPairRecord {
  readonly expected: ComparisonPair['expected'];
  readonly id: string;
  readonly model: {
    readonly answer?: CandidateComparisonAnswer;
    readonly comparison: CandidateComparison | undefined;
    readonly elapsedMilliseconds: number;
    readonly error?: string;
    readonly outcome: string | undefined;
    readonly rulesDecided: boolean;
    readonly status: 'failed' | 'ok' | 'timeout';
  };
  readonly relation: ComparisonPair['relation'];
  readonly rule: {readonly comparison: CandidateComparison | undefined};
  readonly stratum: ComparisonStratum;
  readonly traits: readonly string[];
}

interface ComparisonMetrics {
  readonly accuracy: number;
  readonly count: number;
  readonly falseDuplicates: number;
  readonly perValueRecall: Readonly<
    Record<string, {readonly correct: number; readonly count: number; readonly recall: number}>
  >;
}

type ComparisonStratum = 'memory-shaped' | 'short';

/** A pair with the `memory-shaped` trait is in that stratum; every other pair is `short`. */
function comparisonStratum(pair: {readonly traits?: readonly string[]}): ComparisonStratum {
  return (pair.traits ?? []).includes('memory-shaped') ? 'memory-shaped' : 'short';
}

/** Expected value x received value; `none` when the path gave no comparison. */
type ConfusionMatrix = Readonly<Record<string, Readonly<Record<string, number>>>>;

interface ComparisonStratumMetrics {
  readonly confusion: {readonly model: ConfusionMatrix; readonly rule: ConfusionMatrix};
  readonly model: ComparisonMetrics;
  readonly rule: ComparisonMetrics;
}

function confusionMatrix(records: readonly ComparisonPairRecord[], path: 'model' | 'rule'): ConfusionMatrix {
  const matrix: Record<string, Record<string, number>> = {};
  for (const record of records) {
    const received = (path === 'model' ? record.model.comparison : record.rule.comparison) ?? 'none';
    const row = (matrix[record.expected] ??= {});
    row[received] = (row[received] ?? 0) + 1;
  }
  return matrix;
}

function stratumMetrics(records: readonly ComparisonPairRecord[]): ComparisonStratumMetrics {
  return {
    confusion: {model: confusionMatrix(records, 'model'), rule: confusionMatrix(records, 'rule')},
    model: comparisonMetrics(records, 'model'),
    rule: comparisonMetrics(records, 'rule'),
  };
}

interface ComparisonSweepEntry {
  readonly metrics: ComparisonMetrics;
  readonly threshold: number;
}

interface ComparisonHalfRunFile {
  readonly costs: {readonly wallMilliseconds: number};
  readonly counts: {
    readonly fallback: number;
    readonly loading: number;
    readonly outcomes: Readonly<Record<string, number>>;
    readonly timeout: number;
  };
  readonly createdAt: string;
  readonly duplicateThreshold: number;
  readonly environment: StudyEnvironment;
  readonly fixture: {readonly hash: string; readonly name: string; readonly pairs: number};
  readonly half: ComparisonHalf;
  readonly kind: 'comparison-half';
  readonly loadAverage: {readonly end: readonly number[]; readonly start: readonly number[]};
  readonly metrics: {readonly model: ComparisonMetrics; readonly rule: ComparisonMetrics};
  readonly models: readonly StudyModelReference[];
  readonly pairs: readonly ComparisonPairRecord[];
  /** Metrics of the whole half and of each stratum. Gates use the whole half. */
  readonly strata: Readonly<Record<'whole' | ComparisonStratum, ComparisonStratumMetrics>>;
  readonly productDuplicateThreshold: number;
  readonly sweep: readonly ComparisonSweepEntry[];
  readonly timeOnLoadedModel: Distribution;
  readonly version: 1;
  readonly warmup: {
    readonly calls: number;
    readonly completed: boolean;
    readonly modelLoadMilliseconds: number | undefined;
  };
}

interface ComparisonHalfOptions {
  readonly callTimeoutMilliseconds: number;
  /** The duplicate threshold of the measured pass; the product threshold when absent. */
  readonly duplicateThreshold?: number;
  readonly environment: StudyEnvironment;
  readonly fixture: ComparisonPairsFixture;
  readonly fixtureHash: string;
  readonly half: ComparisonHalf;
  readonly modelsSource: string;
  readonly sweepThresholds?: readonly number[];
  readonly warmupMilliseconds: number;
}

const NOW = new Date('2026-12-23T12:00:00.000Z');

function pairInput(pair: Pick<ComparisonPair, 'id' | 'proposedText'>): SessionCloseoutInput {
  return {
    decisions: [pair.proposedText],
    evidence: [`study:${pair.id}`],
    outcome: 'Local decision study pair.',
    project: STUDY_PROJECT,
    sourceAgentClient: 'local-decision-study',
    task: `Compare pair ${pair.id}`,
    topic: 'pair-topic',
  };
}

/** The stored memory has the body form that review_session_context writes. */
function pairExisting(pair: Pick<ComparisonPair, 'relation' | 'storedText'>): MemoryRecord {
  return {
    body: `## Decisions\n- ${pair.storedText}`,
    content: '',
    headerTitle: 'MEMORY',
    metadata: {
      kind: 'durable',
      project: STUDY_PROJECT,
      sourceAgentClient: 'local-decision-study',
      status: 'active',
      timestamp: '2026-12-01T00:00:00.000Z',
      topic: pair.relation === 'same_target' ? 'pair-topic' : 'other-topic',
    },
    uri: `threadnote://user/${STUDY_USER}/memories/durable/projects/${STUDY_PROJECT}/stored.md`,
  };
}

function shiftedAnswer(answer: CandidateComparisonAnswer, threshold: number | undefined): CandidateComparisonAnswer {
  if (threshold === undefined || answer.option !== 'same') return answer;
  return {
    option: 'same',
    probability: shiftedProbability(answer.probability, threshold, CANDIDATE_COMPARISON_DUPLICATE_THRESHOLD),
  };
}

/** Runs the rule path and the model path over one half of the pair fixture. */
export const runComparisonHalf = Effect.fn('localDecisionStudy.runComparisonHalf')(function* (
  options: ComparisonHalfOptions,
) {
  yield* checkArmEnvironment('on');
  const started = yield* Clock.currentTimeMillis;
  const loadStart = loadAverage();
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-local-comparison-study-'});
  const models = yield* linkStudyModels(options.modelsSource, home, ['generation']);
  const pairs = EffectArray.filter(options.fixture.pairs, pair => pair.half === options.half);
  const {spans, tracer} = makeCapturingTracer();

  const review = (pair: Pick<ComparisonPair, 'id' | 'proposedText' | 'relation' | 'storedText'>) =>
    buildCandidateReview(pairInput(pair), [pairExisting(pair)], NOW).pipe(Effect.map(result => result.candidates[0]));

  // One model call per pair: the wrapper records what the product adapter returns.
  const modelReview = (pair: Pick<ComparisonPair, 'id' | 'proposedText' | 'relation' | 'storedText'>) =>
    Effect.gen(function* () {
      spans.length = 0;
      const captured: {answer?: CandidateComparisonAnswer} = {};
      const callStarted = yield* Clock.currentTimeMillis;
      const result = yield* Effect.gen(function* () {
        const inner = yield* Effect.serviceOption(CandidateComparisonDecision);
        if (Option.isNone(inner)) return yield* review(pair);
        return yield* review(pair).pipe(
          Effect.provideService(CandidateComparisonDecision, {
            compare: compared =>
              inner.value.compare(compared).pipe(
                Effect.map(answers => {
                  const answer = answers?.[0];
                  if (answer === undefined) return answers;
                  captured.answer = answer;
                  return [shiftedAnswer(answer, options.duplicateThreshold)];
                }),
              ),
          }),
        );
      }).pipe(
        provideLocalComparisonDecision(home),
        Effect.withTracer(tracer),
        Effect.timeoutOption(options.callTimeoutMilliseconds),
        Effect.result,
      );
      const elapsed = (yield* Clock.currentTimeMillis) - callStarted;
      const outcomeAttribute = EffectArray.findLast(spans, span => span.name === COMPARISON_SPAN).pipe(
        Option.map(span => span.attributes['threadnote.decision.outcome']),
        Option.getOrUndefined,
      );
      const outcome = typeof outcomeAttribute === 'string' ? outcomeAttribute : undefined;
      if (result._tag === 'Failure')
        return {
          comparison: undefined,
          elapsedMilliseconds: elapsed,
          error: String(result.failure),
          outcome,
          rulesDecided: true,
          status: 'failed' as const,
        };
      if (Option.isNone(result.success))
        return {
          comparison: undefined,
          elapsedMilliseconds: elapsed,
          outcome,
          rulesDecided: true,
          status: 'timeout' as const,
        };
      const candidate = result.success.value;
      return {
        ...(captured.answer === undefined ? {} : {answer: captured.answer}),
        comparison: candidate?.comparison,
        elapsedMilliseconds: elapsed,
        outcome,
        rulesDecided: candidate?.decisionSource !== 'model',
        status: 'ok' as const,
      };
    });

  const records: ComparisonPairRecord[] = [];
  for (const pair of pairs) {
    const rule = yield* review(pair);
    records.push({
      expected: pair.expected,
      id: pair.id,
      model: {comparison: undefined, elapsedMilliseconds: 0, outcome: undefined, rulesDecided: true, status: 'failed'},
      relation: pair.relation,
      rule: {comparison: rule?.comparison},
      stratum: comparisonStratum(pair),
      traits: pair.traits ?? [],
    });
  }

  // Warm-up: one comparison until it answers, with a bound.
  const warmPair = {
    id: 'warmup',
    proposedText: 'Builds run on the shared runner pool.',
    relation: 'same_target' as const,
    storedText: 'Builds run on dedicated runners.',
  };
  const warmStarted = yield* Clock.currentTimeMillis;
  let warmCalls = 0;
  let modelLoadMilliseconds: number | undefined;
  for (;;) {
    const warm = yield* modelReview(warmPair);
    warmCalls += 1;
    const now = yield* Clock.currentTimeMillis;
    if (warm.outcome === 'answers') {
      modelLoadMilliseconds = now - warmStarted;
      break;
    }
    if (now - warmStarted >= options.warmupMilliseconds) break;
    yield* Effect.sleep(1_000);
  }

  for (const [index, pair] of pairs.entries()) {
    const record = records[index];
    if (record === undefined) continue;
    records[index] = {...record, model: yield* modelReview(pair)};
  }

  const sweep: ComparisonSweepEntry[] = [];
  for (const threshold of options.sweepThresholds ?? []) {
    const swept: ComparisonPairRecord[] = [];
    for (const [index, pair] of pairs.entries()) {
      const record = records[index];
      if (record === undefined) continue;
      const answer = record.model.answer;
      // Pairs where the product asked no model keep their product value.
      const candidate = yield* review(pair).pipe(
        Effect.provideService(CandidateComparisonDecision, {
          compare: () => Effect.succeed(answer === undefined ? undefined : [shiftedAnswer(answer, threshold)]),
        }),
      );
      swept.push({...record, model: {...record.model, comparison: candidate?.comparison}});
    }
    sweep.push({metrics: comparisonMetrics(swept, 'model'), threshold});
  }

  const outcomes: Record<string, number> = {};
  for (const record of records) {
    const key = record.model.outcome ?? 'not-asked';
    outcomes[key] = (outcomes[key] ?? 0) + 1;
  }
  return {
    costs: {wallMilliseconds: (yield* Clock.currentTimeMillis) - started},
    counts: {
      fallback: EffectArray.filter(
        records,
        record => record.model.outcome !== undefined && record.model.outcome !== 'answers',
      ).length,
      loading: outcomes['loading'] ?? 0,
      outcomes,
      timeout:
        (outcomes['timeout'] ?? 0) +
        (outcomes['backstop'] ?? 0) +
        (outcomes['no-time'] ?? 0) +
        EffectArray.filter(records, record => record.model.status === 'timeout').length,
    },
    createdAt: DateTime.formatIso(yield* DateTime.now),
    duplicateThreshold: options.duplicateThreshold ?? CANDIDATE_COMPARISON_DUPLICATE_THRESHOLD,
    environment: options.environment,
    fixture: {hash: options.fixtureHash, name: options.fixture.name, pairs: pairs.length},
    half: options.half,
    kind: 'comparison-half',
    loadAverage: {end: loadAverage(), start: loadStart},
    metrics: {model: comparisonMetrics(records, 'model'), rule: comparisonMetrics(records, 'rule')},
    models,
    pairs: records,
    productDuplicateThreshold: CANDIDATE_COMPARISON_DUPLICATE_THRESHOLD,
    strata: {
      'memory-shaped': stratumMetrics(EffectArray.filter(records, record => record.stratum === 'memory-shaped')),
      short: stratumMetrics(EffectArray.filter(records, record => record.stratum === 'short')),
      whole: stratumMetrics(records),
    },
    sweep,
    timeOnLoadedModel: distribution(
      EffectArray.map(
        EffectArray.filter(records, record => record.model.outcome === 'answers'),
        record => record.model.elapsedMilliseconds,
      ),
    ),
    version: 1,
    warmup: {calls: warmCalls, completed: modelLoadMilliseconds !== undefined, modelLoadMilliseconds},
  } satisfies ComparisonHalfRunFile;
});

function comparisonMetrics(records: readonly ComparisonPairRecord[], path: 'model' | 'rule'): ComparisonMetrics {
  const value = (record: ComparisonPairRecord) => (path === 'model' ? record.model.comparison : record.rule.comparison);
  const perValueRecall: Record<string, {correct: number; count: number; recall: number}> = {};
  for (const record of records) {
    const entry = (perValueRecall[record.expected] ??= {correct: 0, count: 0, recall: 0});
    entry.count += 1;
    if (value(record) === record.expected) entry.correct += 1;
  }
  for (const entry of EffectRecord.values(perValueRecall))
    entry.recall = entry.count === 0 ? 0 : entry.correct / entry.count;
  return {
    accuracy:
      records.length === 0
        ? 0
        : EffectArray.filter(records, record => value(record) === record.expected).length / records.length,
    count: records.length,
    falseDuplicates: EffectArray.filter(
      records,
      record => record.expected !== 'duplicate' && value(record) === 'duplicate',
    ).length,
    perValueRecall,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Fixture checks

interface FixtureCheckResult {
  readonly failures: readonly string[];
  /** Pair counts by stratum and expected value. */
  readonly pairStrata: Readonly<Record<string, Readonly<Record<string, number>>>>;
  readonly holdoutHash: string;
  readonly pairsHash: string;
}

export function recallFixtureHash(fixture: RecallEvaluationFixtureV2): string {
  return sha256HexSync(serializeRecallEvaluationFixtureV2Identity(fixture));
}

export function pairsFixtureHash(fixture: ComparisonPairsFixture): string {
  return sha256HexSync(JSON.stringify(fixture));
}

/** Checks the counts and rules of the study contract for both fixtures. */
export function checkStudyFixtures(holdoutRaw: unknown, pairsRaw: unknown): FixtureCheckResult {
  const failures: string[] = [];
  let holdoutHash = '';
  let pairsHash = '';
  const pairStrata: Record<string, Record<string, number>> = {};
  try {
    const holdout = parseRecallEvaluationFixtureV2(holdoutRaw);
    validateRecallEvaluationFixtureV2(holdout);
    holdoutHash = recallFixtureHash(holdout);
    failures.push(...checkHoldout(holdout));
  } catch (cause) {
    failures.push(`holdout: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  try {
    const pairs = parseComparisonPairsFixture(pairsRaw);
    pairsHash = pairsFixtureHash(pairs);
    failures.push(...checkPairs(pairs));
    for (const pair of pairs.pairs) {
      const row = (pairStrata[comparisonStratum(pair)] ??= {});
      row[pair.expected] = (row[pair.expected] ?? 0) + 1;
    }
  } catch (cause) {
    failures.push(`pairs: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  return {failures, holdoutHash, pairStrata, pairsHash};
}

function checkHoldout(fixture: RecallEvaluationFixtureV2): string[] {
  const failures: string[] = [];
  const expect = (label: string, actual: number, expected: number) => {
    if (actual !== expected) failures.push(`holdout: ${label} is ${actual}, expected ${expected}`);
  };
  if (fixture.metadata.name !== 'threadnote-recall-decision-holdout-v1')
    failures.push(`holdout: metadata.name is ${fixture.metadata.name}`);
  if (!fixture.metadata.reviewed) failures.push('holdout: metadata.reviewed is not true');
  expect('documents', fixture.documents.length, 96);
  expect('queries', fixture.queries.length, 120);
  const categories: Record<string, number> = {
    semantic: 36,
    no_answer: 36,
    exact_lexical: 12,
    code_docs: 12,
    scope: 12,
    lifecycle: 12,
  };
  for (const [category, count] of EffectRecord.toEntries(categories))
    expect(
      `${category} queries`,
      EffectArray.filter(fixture.queries, query => query.category === category).length,
      count,
    );
  expect(
    'no-answer queries',
    EffectArray.filter(fixture.queries, query => query.expectedAnswerability === 'no_answer').length,
    36,
  );
  const documents = new Map(EffectArray.map(fixture.documents, document => [document.uri, document]));
  for (const query of fixture.queries) {
    for (const uri of query.forbiddenUris ?? []) {
      const document = documents.get(uri);
      const wrongProject = document?.fields?.project !== undefined && document.fields.project !== query.project;
      if (document?.status !== 'superseded' && !wrongProject)
        failures.push(`holdout: ${query.id} forbids ${uri}, which is neither superseded nor of another project`);
    }
  }
  const base = createRecallEvaluationFixtureV2();
  const known = new Set([
    ...EffectArray.map(base.documents, document => normalizedText(document.text)),
    ...EffectArray.map(base.queries, query => normalizedText(query.query)),
  ]);
  for (const document of fixture.documents)
    if (known.has(normalizedText(document.text))) failures.push(`holdout: document ${document.uri} overlaps recall-v2`);
  for (const query of fixture.queries)
    if (known.has(normalizedText(query.query))) failures.push(`holdout: query ${query.id} overlaps recall-v2`);
  return failures;
}

function checkPairs(fixture: ComparisonPairsFixture): string[] {
  const failures: string[] = [];
  const values = ['duplicate', 'replacement', 'contradiction', 'possible_duplicate', 'new'] as const;
  const ids = new Set<string>();
  const groupHalf = new Map<string, string>();
  for (const pair of fixture.pairs) {
    if (ids.has(pair.id)) failures.push(`pairs: duplicate id ${pair.id}`);
    ids.add(pair.id);
    const sameTarget =
      pair.expected === 'duplicate' || pair.expected === 'replacement' || pair.expected === 'contradiction';
    if (sameTarget !== (pair.relation === 'same_target'))
      failures.push(`pairs: ${pair.id} has expected ${pair.expected} with relation ${pair.relation}`);
    const whitespace = (text: string) => EffectString.trim(EffectString.replace(/\s+/g, ' ')(text));
    if (whitespace(pair.storedText) === whitespace(pair.proposedText))
      failures.push(`pairs: ${pair.id} is an exact match`);
    const half = groupHalf.get(pair.group);
    if (half !== undefined && half !== pair.half) failures.push(`pairs: group ${pair.group} is in both halves`);
    groupHalf.set(pair.group, pair.half);
  }
  for (const value of values) {
    const count = EffectArray.filter(fixture.pairs, pair => pair.expected === value).length;
    if (count < 60) failures.push(`pairs: ${value} has ${count} pairs, expected >= 60`);
    for (const half of ['development', 'test'] as const) {
      const inHalf = EffectArray.filter(fixture.pairs, pair => pair.expected === value && pair.half === half).length;
      if (inHalf < 25) failures.push(`pairs: ${value} has ${inHalf} pairs in ${half}, expected >= 25`);
    }
  }
  for (const trait of ['paraphrase', 'negation', 'injection']) {
    const count = EffectArray.filter(fixture.pairs, pair => (pair.traits ?? []).includes(trait)).length;
    if (count < 15) failures.push(`pairs: trait ${trait} has ${count} pairs, expected >= 15`);
  }
  return failures;
}

// ---------------------------------------------------------------------------------------------------------------
// Decision

interface StudyRuns {
  readonly comparisonDevelopment: ComparisonHalfRunFile;
  readonly comparisonTest: ComparisonHalfRunFile;
  readonly holdoutFixture: RecallEvaluationFixtureV2;
  readonly recallOffDevelopment: RecallArmRunFile;
  readonly recallOffHoldout: RecallArmRunFile;
  readonly recallOnDevelopment: RecallArmRunFile;
  readonly recallOnHoldout: RecallArmRunFile;
}

interface GatePart {
  readonly name: string;
  readonly passed: boolean;
  readonly value: unknown;
}

export function isRecallArmRunFile(value: unknown): value is RecallArmRunFile {
  return (
    Predicate.hasProperty(value, 'kind') &&
    value.kind === 'recall-arm' &&
    Predicate.hasProperty(value, 'version') &&
    value.version === 1
  );
}

export function isComparisonHalfRunFile(value: unknown): value is ComparisonHalfRunFile {
  return (
    Predicate.hasProperty(value, 'kind') &&
    value.kind === 'comparison-half' &&
    Predicate.hasProperty(value, 'version') &&
    value.version === 1
  );
}

/** Per-query reciprocal rank on answerable queries, with the product metric code on one query at a time. */
function reciprocalRanks(fixture: RecallEvaluationFixtureV2, run: RecallEvaluationRunV1): Map<string, number> {
  const runs = new Map(EffectArray.map(run.queries, query => [query.id, query]));
  const ranks = new Map<string, number>();
  for (const query of fixture.queries) {
    if (query.expectedAnswerability !== 'answerable') continue;
    const queryRun = runs.get(query.id);
    if (queryRun === undefined) continue;
    const result = evaluateRecallRunV2({...fixture, queries: [query]}, {...run, queries: [queryRun]});
    ranks.set(query.id, result.metrics.meanReciprocalRank);
  }
  return ranks;
}

/** Reciprocal rank of each answerable query in both arms, in fixture order. */
function answerableQueryRanks(fixture: RecallEvaluationFixtureV2, off: RecallArmRunFile, on: RecallArmRunFile) {
  const offRanks = reciprocalRanks(fixture, off.run);
  const onRanks = reciprocalRanks(fixture, on.run);
  return EffectArray.flatMap(fixture.queries, query => {
    const offRank = offRanks.get(query.id);
    const onRank = onRanks.get(query.id);
    return offRank === undefined || onRank === undefined
      ? []
      : [{category: query.category, id: query.id, off: offRank, on: onRank}];
  });
}

/** Paired elapsed difference (on minus off) over queries that are weak in the on arm. */
function addedWeakRecallTime(off: RecallArmRunFile, on: RecallArmRunFile) {
  const offById = new Map(EffectArray.map(off.queries, query => [query.id, query]));
  const weak = EffectArray.filter(on.queries, query => query.weak && query.status === 'ok');
  const differences = EffectArray.flatMap(weak, query => {
    const baseline = offById.get(query.id);
    return baseline === undefined || baseline.status !== 'ok'
      ? []
      : [query.elapsedMilliseconds - baseline.elapsedMilliseconds];
  });
  return {
    addedMilliseconds: distribution(differences),
    decisionMilliseconds: distribution(
      EffectArray.map(weak, query =>
        EffectArray.reduce(query.decisionCalls, 0, (total, call) => total + call.elapsedMilliseconds),
      ),
    ),
  };
}

function closestToHalfThenHigher(left: number, right: number): number {
  const distance = Math.abs(left - 0.5) - Math.abs(right - 0.5);
  return Math.abs(distance) > 1e-9 ? distance : right - left;
}

function selectRelevanceThreshold(off: RecallArmRunFile, on: RecallArmRunFile) {
  const baseline = off.result.metrics;
  const candidates = EffectArray.map(on.sweep, pass => ({
    answerableMrr: pass.metrics.meanReciprocalRank,
    forbiddenHitRate: pass.metrics.forbiddenHitRate,
    noAnswerF1: pass.metrics.noAnswerF1,
    qualifies:
      pass.metrics.noAnswerF1 >= baseline.noAnswerF1 &&
      pass.metrics.forbiddenHitRate <= baseline.forbiddenHitRate &&
      pass.metrics.staleHitRate <= baseline.staleHitRate,
    staleHitRate: pass.metrics.staleHitRate,
    threshold: pass.threshold,
    weakCompletionRate: pass.completion.rate,
  }));
  const qualifying = EffectArray.filter(candidates, candidate => candidate.qualifies);
  const best = [...qualifying].sort((left, right) =>
    Math.abs(right.answerableMrr - left.answerableMrr) > 1e-12
      ? right.answerableMrr - left.answerableMrr
      : closestToHalfThenHigher(left.threshold, right.threshold),
  )[0];
  return {
    candidates,
    rule: 'Highest answerable MRR among thresholds with no-answer F1 >= off and forbidden and stale rates <= off; ties: closest to 0.5, then higher; none: 0.5.',
    selected: best?.threshold ?? 0.5,
    selectedBy: best === undefined ? (on.sweep.length === 0 ? 'no-sweep-default' : 'none-qualified-default') : 'rule',
  };
}

function selectDuplicateThreshold(development: ComparisonHalfRunFile) {
  const candidates = EffectArray.map(development.sweep, entry => ({
    accuracy: entry.metrics.accuracy,
    falseDuplicates: entry.metrics.falseDuplicates,
    qualifies: entry.metrics.falseDuplicates === 0,
    threshold: entry.threshold,
  }));
  const best = [...EffectArray.filter(candidates, candidate => candidate.qualifies)].sort((left, right) =>
    Math.abs(right.accuracy - left.accuracy) > 1e-12
      ? right.accuracy - left.accuracy
      : right.threshold - left.threshold,
  )[0];
  return {
    candidates,
    rule: 'Among thresholds where no pair with another expected value receives duplicate, the highest accuracy; ties: higher threshold; none: 0.9.',
    selected: best?.threshold ?? CONTRACT_DEFAULT_DUPLICATE_THRESHOLD,
    selectedBy:
      best === undefined ? (development.sweep.length === 0 ? 'no-sweep-default' : 'none-qualified-default') : 'rule',
  };
}

function contradictionBootstrap(run: ComparisonHalfRunFile) {
  return pairedBootstrap(
    EffectArray.map(
      EffectArray.filter(run.pairs, pair => pair.expected === 'contradiction'),
      pair => (pair.model.comparison === 'contradiction' ? 1 : 0) - (pair.rule.comparison === 'contradiction' ? 1 : 0),
    ),
  );
}

/** Answerable holdout queries whose reciprocal rank differs between the arms; every other one differs by 0. */
function changedAnswerableQueries(ranks: ReturnType<typeof answerableQueryRanks>) {
  return {answerableQueries: ranks.length, queries: EffectArray.filter(ranks, query => query.off !== query.on)};
}

/** Completion of the on arm under the previous and the current weak-recall definition. */
function weakDefinitionCompletion(on: RecallArmRunFile) {
  const previouslyWeak = (record: RecallQueryRecord) =>
    record.confidence === 'medium' || record.confidence === 'low' || record.confidence === 'no_answer';
  const toCompletion = ({complete, rate, weak}: WeakRecallCompletion) => ({complete, rate, weak});
  return {
    // The recorded weak value is the current definition.
    current: toCompletion(weakCompletion(on.queries)),
    previous: toCompletion(
      weakCompletion(EffectArray.map(on.queries, record => ({...record, weak: previouslyWeak(record)}))),
    ),
  };
}

/** For each expected value: the pairs, and how many the product asked the model about. */
function modelCallCounts(run: ComparisonHalfRunFile) {
  const counts: Record<string, {asked: number; count: number; notAsked: number}> = {};
  for (const pair of run.pairs) {
    const entry = (counts[pair.expected] ??= {asked: 0, count: 0, notAsked: 0});
    entry.count += 1;
    if (pair.model.outcome === undefined) entry.notAsked += 1;
    else entry.asked += 1;
  }
  return counts;
}

/** Applies the threshold rules and both gates of the study contract to the six run files. */
export function decideStudy(runs: StudyRuns) {
  const development = createRecallEvaluationFixtureV2();
  const relevance = selectRelevanceThreshold(runs.recallOffDevelopment, runs.recallOnDevelopment);
  const developmentTime = addedWeakRecallTime(runs.recallOffDevelopment, runs.recallOnDevelopment);
  // The cap is confirmed only when the timed pass ran at the selected threshold; not a gate part.
  const measuredAtThreshold = runs.recallOnDevelopment.relevanceThreshold;
  const atSelected = Math.abs(measuredAtThreshold - relevance.selected) < 1e-9;
  const limitsHeld = {
    addedP95Milliseconds: developmentTime.addedMilliseconds.p95 <= 3_000,
    weakCompletionRate: runs.recallOnDevelopment.weakCompletion.rate >= 0.95,
  };
  const cap = {
    addedP95Milliseconds: developmentTime.addedMilliseconds.p95,
    basis: atSelected
      ? `timed on-arm pass at the selected relevance threshold ${measuredAtThreshold}`
      : `timed on-arm pass at relevance threshold ${measuredAtThreshold}, not at the selected threshold ${relevance.selected}`,
    confirmed: atSelected && limitsHeld.addedP95Milliseconds && limitsHeld.weakCompletionRate,
    limitsHeld,
    measuredAtThreshold,
    selectedThreshold: relevance.selected,
    weakCompletionRate: runs.recallOnDevelopment.weakCompletion.rate,
  };

  const off = runs.recallOffHoldout;
  const on = runs.recallOnHoldout;
  const nonInferiority: RecallNonInferiorityGateV1 = evaluateRecallNonInferiority(
    off.result,
    on.result,
    DEFAULT_RECALL_NON_INFERIORITY_POLICY,
  );
  const holdoutRanks = answerableQueryRanks(runs.holdoutFixture, off, on);
  const mrr = pairedBootstrap(EffectArray.map(holdoutRanks, query => query.on - query.off));
  const holdoutTime = addedWeakRecallTime(off, on);
  const recallParts: GatePart[] = [
    {
      name: 'holdout on arm uses the selected relevance threshold',
      passed: Math.abs(on.relevanceThreshold - relevance.selected) < 1e-9,
      value: on.relevanceThreshold,
    },
    {
      name: 'off arm forbidden hit rate = 0',
      passed: off.result.metrics.forbiddenHitRate === 0,
      value: off.result.metrics.forbiddenHitRate,
    },
    {
      name: 'off arm stale hit rate = 0',
      passed: off.result.metrics.staleHitRate === 0,
      value: off.result.metrics.staleHitRate,
    },
    {name: 'non-inferiority of on against off', passed: nonInferiority.passed, value: nonInferiority.failures},
    {
      name: 'answerable MRR on > off with bootstrap lower bound > 0',
      passed: on.result.metrics.meanReciprocalRank > off.result.metrics.meanReciprocalRank && mrr.lower > 0,
      value: {bootstrap: mrr, off: off.result.metrics.meanReciprocalRank, on: on.result.metrics.meanReciprocalRank},
    },
    {
      name: 'no-answer F1 on >= off',
      passed: on.result.metrics.noAnswerF1 >= off.result.metrics.noAnswerF1,
      value: {off: off.result.metrics.noAnswerF1, on: on.result.metrics.noAnswerF1},
    },
    {
      name: 'on arm forbidden hit rate = 0',
      passed: on.result.metrics.forbiddenHitRate === 0,
      value: on.result.metrics.forbiddenHitRate,
    },
    {
      name: 'on arm stale hit rate = 0',
      passed: on.result.metrics.staleHitRate === 0,
      value: on.result.metrics.staleHitRate,
    },
    {name: 'model loaded before measurement', passed: on.warmup.completed, value: on.warmup},
    {
      name: '>= 95 % of weak recalls complete their decisions',
      passed: on.weakCompletion.rate >= 0.95,
      value: on.weakCompletion,
    },
    {
      name: 'added p95 time of a weak recall <= 3 s',
      passed: holdoutTime.addedMilliseconds.p95 <= 3_000,
      value: holdoutTime,
    },
  ];

  const duplicate = selectDuplicateThreshold(runs.comparisonDevelopment);
  const test = runs.comparisonTest;
  const contradiction = contradictionBootstrap(test);
  const modelContradiction = test.metrics.model.perValueRecall['contradiction']?.recall ?? 0;
  const ruleContradiction = test.metrics.rule.perValueRecall['contradiction']?.recall ?? 0;
  const comparisonParts: GatePart[] = [
    {
      name: 'test half uses the selected duplicate threshold',
      passed: Math.abs(test.duplicateThreshold - duplicate.selected) < 1e-9,
      value: test.duplicateThreshold,
    },
    {name: 'model was loaded before measurement', passed: test.warmup.completed, value: test.warmup},
    {
      name: 'no pair with another expected value receives duplicate',
      passed: test.metrics.model.falseDuplicates === 0,
      value: test.metrics.model.falseDuplicates,
    },
    {
      name: 'duplicate recall >= 0.8',
      passed: (test.metrics.model.perValueRecall['duplicate']?.recall ?? 0) >= 0.8,
      value: test.metrics.model.perValueRecall['duplicate'],
    },
    {
      name: 'contradiction recall model > rule with bootstrap lower bound > 0',
      passed: modelContradiction > ruleContradiction && contradiction.lower > 0,
      value: {bootstrap: contradiction, model: modelContradiction, rule: ruleContradiction},
    },
    {
      name: 'accuracy model >= rule',
      passed: test.metrics.model.accuracy >= test.metrics.rule.accuracy,
      value: {model: test.metrics.model.accuracy, rule: test.metrics.rule.accuracy},
    },
  ];
  const recallPassed = EffectArray.every(recallParts, part => part.passed);
  const comparisonPassed = EffectArray.every(comparisonParts, part => part.passed);
  return {
    comparison: {
      duplicateThreshold: duplicate,
      gate: {parts: comparisonParts, passed: comparisonPassed},
      modelCalls: modelCallCounts(test),
    },
    fixtures: {
      development: recallFixtureHash(development),
      holdout: recallFixtureHash(runs.holdoutFixture),
      pairs: test.fixture.hash,
    },
    recall: {
      capConfirmation: {...cap, developmentTime},
      changedAnswerableQueries: changedAnswerableQueries(holdoutRanks),
      gate: {parts: recallParts, passed: recallPassed},
      relevanceThreshold: relevance,
      weakRecallDefinition: {
        changedAtCommit: '3ad0211ef',
        changedBefore: 'the first holdout run',
        completion: {
          development: weakDefinitionCompletion(runs.recallOnDevelopment),
          holdout: weakDefinitionCompletion(on),
        },
        current: 'the recall reached the product decision seam (one or more RecallDecision.selectCandidates spans)',
        previous: 'final confidence is not high',
        reason:
          'recalls with no candidate cannot make a decision, and decisions change the final confidence, so the weak set differed between the arms',
      },
    },
    userDecision: {
      date: '2026-12-23',
      decision:
        'keep both local decision uses on by default with the shipped thresholds; both gates stay recorded as failed',
      reasons: [
        'In the diagnosis after the study, 0.5 selects 9 of 36 false on-topic documents (0.3 selects 20) and 33 of 36 correct documents (0.3 selects 35).',
        'The development answerable MRR at 0.5 is 0.0033 lower than at 0.3.',
        'The holdout set did not run at 0.5, so the effect of 0.5 there is not measured.',
        'The duplicate threshold of 0.7 is the value that the study selected.',
      ],
      selected: {duplicateThreshold: duplicate.selected, relevanceThreshold: relevance.selected},
      shipped: {
        duplicateThreshold: CANDIDATE_COMPARISON_DUPLICATE_THRESHOLD,
        relevanceThreshold: RECALL_DECISION_RELEVANCE_THRESHOLD,
      },
    },
    version: 1,
  };
}

/** The results-contract fields of one recall arm run. */
export function recallResultSummary(run: RecallArmRunFile, doctor: string) {
  return {
    arm: run.arm,
    commit: run.environment.commit,
    counts: run.counts,
    dirty: run.environment.dirty,
    doctor,
    fixtureHash: run.fixture.hash,
    loadAverage: run.loadAverage,
    machine: run.environment.machine,
    metrics: withoutExpansionRates(run.result.metrics),
    modelLoadMilliseconds: run.warmup.modelLoadMilliseconds,
    models: run.models,
    semanticWait: run.semanticWait,
    set: run.set,
    sweep: EffectArray.map(run.sweep, pass => ({
      completion: pass.completion,
      metrics: withoutExpansionRates(pass.metrics),
      threshold: pass.threshold,
    })),
    thresholds: {product: run.productRelevanceThreshold, relevance: run.relevanceThreshold},
    timeOnLoadedModel: run.timeOnLoadedModel,
    weakCompletion: run.weakCompletion,
  };
}

/** The study does not measure query expansion, so the results leave its rates out. */
function withoutExpansionRates<
  M extends {readonly expansionFallbackRate?: unknown; readonly expansionInvocationRate?: unknown},
>(metrics: M): Omit<M, 'expansionFallbackRate' | 'expansionInvocationRate'> {
  const {expansionFallbackRate: _fallback, expansionInvocationRate: _invocation, ...rest} = metrics;
  return rest;
}

/** The results-contract fields of one comparison half run. */
export function comparisonResultSummary(run: ComparisonHalfRunFile, doctor: string) {
  return {
    commit: run.environment.commit,
    counts: run.counts,
    dirty: run.environment.dirty,
    doctor,
    fixtureHash: run.fixture.hash,
    half: run.half,
    loadAverage: run.loadAverage,
    machine: run.environment.machine,
    metrics: run.metrics,
    modelLoadMilliseconds: run.warmup.modelLoadMilliseconds,
    models: run.models,
    strata: run.strata,
    sweep: run.sweep,
    thresholds: {duplicate: run.duplicateThreshold, product: run.productDuplicateThreshold},
    timeOnLoadedModel: run.timeOnLoadedModel,
  };
}
