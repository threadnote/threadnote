import {Array as EffectArray, Context, Effect, Option, Record as EffectRecord, Schema} from 'effect';
import type {LocalModelManifest} from '../models/catalog.js';
import type {
  GenerationFailed,
  InferenceInterrupted,
  InsufficientMemory,
  ModelLoadFailed,
  ModelNotInstalled,
  NativeRuntimeError,
} from './errors.js';

const MAXIMUM_ITEMS = 24;
const MAXIMUM_QUESTIONS = 24;
const MAXIMUM_OPTIONS = 16;
// Far below the 120 s worker request deadline, so a decision deadline never becomes a transport timeout.
const MAXIMUM_TIMEOUT_MILLISECONDS = 30_000;

const name = Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/));
const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_096));
const probability = Schema.Finite.check(Schema.isBetween({minimum: 0, maximum: 1}));

const decisionQuestionSchema = Schema.Union([
  Schema.Struct({type: Schema.Literal('noul'), instruction: text}),
  Schema.Struct({
    type: Schema.Literal('choice'),
    instruction: text,
    options: Schema.Record(name, text).check(Schema.isMinProperties(2), Schema.isMaxProperties(MAXIMUM_OPTIONS)),
  }),
]);

const decisionItemSchema = Schema.Struct({
  document: Schema.String.check(Schema.isMaxLength(65_536)),
  questions: Schema.Record(name, decisionQuestionSchema).check(
    Schema.isMinProperties(1),
    Schema.isMaxProperties(MAXIMUM_QUESTIONS),
  ),
});

/** The model-independent part of a decide request, as it crosses the worker protocol. */
export const localDecisionInputSchema = Schema.Struct({
  items: Schema.Array(decisionItemSchema).check(Schema.isMinLength(1), Schema.isMaxLength(MAXIMUM_ITEMS)),
  mode: Schema.Literals(['no-wait', 'wait']),
  timeoutMilliseconds: Schema.Int.check(Schema.isBetween({minimum: 1, maximum: MAXIMUM_TIMEOUT_MILLISECONDS})),
});

export type LocalDecisionQuestion = typeof decisionQuestionSchema.Type;
export type LocalDecisionItem = typeof decisionItemSchema.Type;
export type LocalDecisionInput = typeof localDecisionInputSchema.Type;

export interface LocalDecisionRequest extends LocalDecisionInput {
  readonly manifest: LocalModelManifest;
  readonly modelPath: string;
}

const decisionAnswerSchema = Schema.Union([
  Schema.Struct({type: Schema.Literal('noul'), probability}),
  Schema.Struct({type: Schema.Literal('choice'), choice: name, probabilities: Schema.Record(name, probability)}),
]);

export type LocalDecisionAnswer = typeof decisionAnswerSchema.Type;
export type LocalDecisionAnswers = Readonly<Record<string, LocalDecisionAnswer>>;

const localDecisionResultSchema = Schema.Union([
  Schema.TaggedStruct('answers', {items: Schema.Array(Schema.Record(name, decisionAnswerSchema))}),
  Schema.TaggedStruct('loading', {}),
  Schema.TaggedStruct('timeout', {}),
]);

/**
 * `loading`: the model is not loaded yet; the load continues after the request.
 * `timeout`: the deadline passed on a loaded model; the model stays warm.
 */
export type LocalDecisionResult = typeof localDecisionResultSchema.Type;

export type LocalDecisionError =
  | GenerationFailed
  | InferenceInterrupted
  | InsufficientMemory
  | ModelLoadFailed
  | ModelNotInstalled
  | NativeRuntimeError;

export interface LocalDecisionRuntimeShape {
  readonly decide: (request: LocalDecisionRequest) => Effect.Effect<LocalDecisionResult, LocalDecisionError>;
}

/**
 * Typed decisions on the local generation model. `localModelRuntimeLayer` provides it beside
 * `LocalModelRuntime` over the same engine and inference semaphore.
 */
export class LocalDecisionRuntime extends Context.Service<LocalDecisionRuntime, LocalDecisionRuntimeShape>()(
  '@threadnote/inference/engine/decider/LocalDecisionRuntime',
) {}

/** Decode a result and check that each answer matches a question of the request. */
export function decodeLocalDecisionResult(
  value: unknown,
  request: {readonly items: readonly LocalDecisionItem[]},
): Option.Option<LocalDecisionResult> {
  const decoded = Schema.decodeUnknownOption(localDecisionResultSchema)(value);
  if (Option.isNone(decoded) || decoded.value._tag !== 'answers') return decoded;
  const answers = decoded.value.items;
  return answers.length === request.items.length &&
    EffectArray.every(request.items, (item, index) => answersMatch(item.questions, answers[index]))
    ? decoded
    : Option.none();
}

/** Decode the answers of one item and check that they match its questions. */
export function decodeLocalDecisionAnswers(
  value: unknown,
  item: LocalDecisionItem,
): Option.Option<LocalDecisionAnswers> {
  return Schema.decodeUnknownOption(Schema.Record(name, decisionAnswerSchema))(value).pipe(
    Option.filter(answers => answersMatch(item.questions, answers)),
  );
}

function answersMatch(questions: LocalDecisionItem['questions'], answers: LocalDecisionAnswers): boolean {
  const names = EffectRecord.keys(questions);
  return (
    EffectRecord.keys(answers).length === names.length &&
    EffectArray.every(names, questionName => {
      const question = questions[questionName];
      const answer = answers[questionName];
      if (answer === undefined || answer.type !== question.type) return false;
      if (question.type === 'noul' || answer.type === 'noul') return true;
      const options = EffectRecord.keys(question.options);
      return (
        EffectArray.contains(options, answer.choice) &&
        EffectRecord.keys(answer.probabilities).length === options.length &&
        EffectArray.every(options, option => answer.probabilities[option] !== undefined)
      );
    })
  );
}
