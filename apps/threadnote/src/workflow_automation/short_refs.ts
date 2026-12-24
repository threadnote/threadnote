/**
 * Callers get a short handle for each workflow reference. A reference holds every hash that binds it to exact content,
 * so it is long, and an agent pays for it each time it reads or repeats it. The home keeps the complete reference under
 * the digest of its own bytes. The runtime expands a handle first and then checks the reference as before. A complete
 * reference is still accepted, so open runs and stored watch notices keep working.
 */
import {replaceFileWithReaders} from '@threadnote/platform/file/replace';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {WorkflowAutomationError, workflowAutomationErrorEnvelope} from '@threadnote/workflow-automations/contracts';
import {nativeNext, nativeWatchNext} from '@threadnote/workflow-automations/gates';
import {decodeNativeTaskActionRef} from '@threadnote/workflow-automations/task';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {Array as EffectArray, Effect, FileSystem, Path, Predicate} from 'effect';
import {SecureRandom} from 'effect/crypto';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {nativeWorkflowError} from './memory.js';

const completeRef =
  /^((?:taskref|authorref|authorjob|task)-v1\.|threadnote-standalone-(?:watch|event)-v1:)([A-Za-z0-9_-]+)$/u;
const refKinds: Readonly<Record<string, string>> = {
  'taskref-v1.': 'task',
  'authorref-v1.': 'document',
  'authorjob-v1.': 'job',
  'task-v1.': 'page',
  'threadnote-standalone-watch-v1:': 'watch',
  'threadnote-standalone-event-v1:': 'event',
};
const shortRef = /^[a-z][a-z-]{0,39}-ref-([a-f0-9]{24})$/u;

type RefHome = Pick<RuntimeConfig, 'agentContextHome'>;
const refDirectory = (config: RefHome) =>
  Effect.map(Path.Path, path => path.join(config.agentContextHome, 'workflow-automations', 'refs-v1'));
const refDigest = (ref: string) => EffectString.slice(0, 24)(sha256HexSync(ref));

/**
 * The start of a handle tells a reader which reference it stands for; the lookup uses only the digest. Text that only
 * looks like a reference, such as the path `task-v1.md`, holds no JSON object and has no kind.
 */
const refKind = (text: string): string | undefined => {
  const [, prefix = '', body = ''] = completeRef.exec(text) ?? [];
  const kind = refKinds[prefix];
  if (kind === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return Predicate.isObject(value) ? (decodeNativeTaskActionRef(text)?.kind ?? kind) : undefined;
  } catch {
    return undefined;
  }
};

const shortHandle = (text: string) => {
  const kind = refKind(text);
  return kind === undefined ? undefined : `${kind}-ref-${refDigest(text)}`;
};

const storeRef = Effect.fn('workflowAutomation.storeRef')(function* (config: RefHome, ref: string) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* refDirectory(config);
  const file = (yield* Path.Path).join(directory, refDigest(ref));
  if ((yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))) === ref) return;
  yield* fs.makeDirectory(directory, {recursive: true, mode: 0o700});
  const temporary = `${file}.${yield* (yield* SecureRandom.SecureRandom).uuidV4()}.tmp`;
  // Writers need no lock: the name is the digest of the bytes, so concurrent writers store the same file.
  yield* fs
    .writeFileString(temporary, ref, {mode: 0o600, flag: 'wx'})
    .pipe(
      Effect.andThen(replaceFileWithReaders(temporary, file)),
      Effect.ensuring(fs.remove(temporary, {force: true}).pipe(Effect.ignore)),
    );
});

/** Rewrite every string of a JSON value; other values stay as they are, so the value keeps its type. */
function mapStrings<A>(value: A, change: (text: string, key?: string) => string, key?: string): A;
function mapStrings(value: unknown, change: (text: string, key?: string) => string, key?: string): unknown {
  if (typeof value === 'string') return change(value, key);
  if (EffectArray.isArray(value)) return EffectArray.map(value, item => mapStrings(item, change));
  return Predicate.isObject(value) ? EffectRecord.map(value, (item, name) => mapStrings(item, change, name)) : value;
}

/**
 * Replace each string that is a complete reference, and the same reference in a `cli` line. Other text stays as it is,
 * also when it quotes a reference. A reference that cannot be stored stays complete.
 */
export const shortenRefs = Effect.fn('workflowAutomation.shortenRefs')(function* <A>(config: RefHome, value: A) {
  const handles = new Map<string, string>();
  mapStrings(value, text => {
    const handle = shortHandle(text);
    if (handle !== undefined) handles.set(text, handle);
    return text;
  });
  for (const ref of [...handles.keys()])
    if ((yield* Effect.result(storeRef(config, ref)))._tag === 'Failure') handles.delete(ref);
  return mapStrings(value, (text, key) =>
    key === 'cli'
      ? EffectArray.reduce([...handles], text, (line, [ref, handle]) => EffectString.replaceAll(ref, handle)(line))
      : (handles.get(text) ?? text),
  );
});

/** The call that reads the current references again: the task card, or the PR when a standalone watch has no run. */
const currentRefsNext = (input: unknown) => {
  if (!Predicate.isObject(input) || typeof input.callerCwd !== 'string') return undefined;
  const {callerCwd, prUrl, runId} = input;
  if (typeof runId === 'string') return nativeNext.view({runId, callerCwd});
  if (typeof prUrl === 'string' || input.watchRef !== undefined)
    return nativeWatchNext({callerCwd, prUrl: typeof prUrl === 'string' ? prUrl : '<prUrl>'}, 'inspect');
  return nativeNext.view({runId: '<runId>', callerCwd});
};

/**
 * Replace each handle in a request by its complete reference. The stored bytes must match the handle, so a handle never
 * gives another reference. A handle that this home does not hold, or whose stored copy changed, is refused.
 */
export const expandRefs = Effect.fn('workflowAutomation.expandRefs')(function* (config: RefHome, input: unknown) {
  const handles = new Map<string, string>();
  mapStrings(input, text => {
    const digest = shortRef.exec(text)?.[1];
    if (digest !== undefined) handles.set(text, digest);
    return text;
  });
  if (handles.size === 0) return input;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* refDirectory(config);
  const refs = new Map<string, string>();
  for (const [handle, digest] of handles) {
    const ref = yield* fs.readFileString(path.join(directory, digest)).pipe(Effect.orElseSucceed(() => ''));
    if (shortHandle(ref) !== handle) {
      const next = currentRefsNext(input);
      return yield* WorkflowAutomationError.make({
        code: 'unknown-ref',
        message: `This Threadnote home does not hold ${handle}, or its stored copy changed. Call next to read the current references.`,
        ...(next === undefined ? {} : {next}),
      });
    }
    refs.set(handle, ref);
  }
  return mapStrings(input, text => refs.get(text) ?? text);
});

/** Give the result, or the refusal, of a workflow action with short references. */
export const withShortRefs =
  (config: RefHome) =>
  <A extends object, E, R>(action: Effect.Effect<A, E, R>) =>
    action.pipe(
      Effect.flatMap(result => shortenRefs(config, result)),
      Effect.catch(cause => {
        const {status: _status, ...refusal} = workflowAutomationErrorEnvelope(nativeWorkflowError(cause));
        return shortenRefs(config, refusal).pipe(Effect.flatMap(short => WorkflowAutomationError.make(short)));
      }),
    );
