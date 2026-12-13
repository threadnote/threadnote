import {SecureRandom} from 'effect/crypto';
import {Array as EffectArray, Clock, DateTime, Effect, FileSystem, Option, Order, Path, Result} from 'effect';
import * as EffectString from 'effect/String';
import {sha256Hex} from '@threadnote/platform/digest';
import {isJsonObject} from '../utils.js';
import {isTestRunner, type TestRunner} from './recognizer.js';

/**
 * Local, disposable store of recognized test runs. Records live under
 * `<home>/test-runs/<worktree>/<session>/`, where both partition names are salted SHA-256 digests (the salt is a random
 * per-home secret) or the literal `unknown` session. A record holds exactly the five recognized fields; no command
 * line, environment value, output or path outside the record's repo-relative targets is stored. Records and session
 * boundary markers older than seven days are pruned on every write and read.
 */

/** `0` is the only passing status; `nonzero` means the host signalled failure without an exit code. */
export type TestRunExitStatus = number | 'nonzero';

export interface TestRunRecord {
  readonly runner: TestRunner;
  readonly targets: readonly string[];
  readonly wholeSuite: boolean;
  readonly exitStatus: TestRunExitStatus;
  readonly observedAt: string;
}

export interface TestRunCapture {
  readonly record: TestRunRecord;
  /**
   * `matched`: stored in the partition of the requested session, after that session's boundary marker. `unknown`: the
   * host gave no session id or no boundary marker existed; such a capture can never verify an outcome.
   */
  readonly session: 'matched' | 'unknown';
}

export const TEST_RUN_RETENTION_MILLISECONDS = 7 * 24 * 60 * 60 * 1_000;
export const TEST_RUN_STORE_DIRECTORY = 'test-runs';
export const UNKNOWN_SESSION_PARTITION = 'unknown';
const SALT_FILE = 'salt';
const BOUNDARY_FILE = 'boundary.json';
const RECORD_SUFFIX = '.run.json';
const PARTITION_NAME_LENGTH = 32;
const PARTITION_NAME = /^[0-9a-f]{32}$/;
const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;

/** Only an integer `0` counts as a passing run. */
export function testRunPassed(record: TestRunRecord): boolean {
  return record.exitStatus === 0;
}

/** A capture may verify an outcome only when it is session-matched and passed. */
export function testRunCaptureVerifies(capture: TestRunCapture): boolean {
  return capture.session === 'matched' && testRunPassed(capture.record);
}

/** Write the session boundary marker once; later calls for the same session leave it unchanged. */
export const writeTestRunSessionBoundary = Effect.fn('testRuns.writeSessionBoundary')(function* (
  home: string,
  worktreeRoot: string,
  hostSessionId: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const now = yield* Clock.currentTimeMillis;
  const store = yield* ensureStore(home);
  yield* pruneStore(store.root, now);
  const worktree = yield* partitionName(store.salt, 'worktree', worktreeRoot);
  const session = yield* partitionName(store.salt, 'session', hostSessionId);
  const directory = yield* ensurePartition(store.root, worktree, session);
  const marker = path.join(directory, BOUNDARY_FILE);
  if (yield* fs.exists(marker)) return;
  yield* writeExclusive(marker, `${JSON.stringify({startedAt: isoTime(now)})}\n`).pipe(
    Effect.catchTag('PlatformError', error =>
      error.reason._tag === 'AlreadyExists' ? Effect.void : Effect.fail(error),
    ),
  );
});

/** Store one recognized run in the session partition, or `unknown` when the session has no boundary marker. */
export const recordTestRun = Effect.fn('testRuns.record')(function* (
  home: string,
  worktreeRoot: string,
  hostSessionId: string | undefined,
  run: Omit<TestRunRecord, 'observedAt'>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* SecureRandom.SecureRandom;
  const now = yield* Clock.currentTimeMillis;
  const store = yield* ensureStore(home);
  yield* pruneStore(store.root, now);
  const worktree = yield* partitionName(store.salt, 'worktree', worktreeRoot);
  let session = UNKNOWN_SESSION_PARTITION;
  if (hostSessionId !== undefined) {
    const candidate = yield* partitionName(store.salt, 'session', hostSessionId);
    if (yield* fs.exists(path.join(store.root, worktree, candidate, BOUNDARY_FILE))) session = candidate;
  }
  const directory = yield* ensurePartition(store.root, worktree, session);
  const record: TestRunRecord = {
    runner: run.runner,
    targets: [...run.targets],
    wholeSuite: run.wholeSuite,
    exitStatus: run.exitStatus,
    observedAt: isoTime(now),
  };
  const nonce = hex(yield* crypto.randomBytes(8));
  yield* writeExclusive(
    path.join(directory, `${EffectString.padStart(15, '0')(String(now))}-${nonce}${RECORD_SUFFIX}`),
    `${JSON.stringify(record)}\n`,
  );
  return record;
});

/**
 * Read unexpired runs for a worktree, oldest first. With a session id, runs from that session's partition are
 * `matched`; runs from the `unknown` partition are always included and marked `unknown`. Runs from other sessions are
 * never returned.
 */
export const listTestRuns = Effect.fn('testRuns.list')(function* (
  home: string,
  worktreeRoot: string,
  hostSessionId?: string,
) {
  const path = yield* Path.Path;
  const now = yield* Clock.currentTimeMillis;
  const root = path.join(home, TEST_RUN_STORE_DIRECTORY);
  const salt = yield* readSalt(root);
  if (salt === undefined) return [] satisfies readonly TestRunCapture[];
  yield* pruneStore(root, now);
  const worktree = yield* partitionName(salt, 'worktree', worktreeRoot);
  const captures: TestRunCapture[] = [];
  if (hostSessionId !== undefined) {
    const session = yield* partitionName(salt, 'session', hostSessionId);
    for (const record of yield* readPartition(path.join(root, worktree, session))) {
      captures.push({record, session: 'matched'});
    }
  }
  for (const record of yield* readPartition(path.join(root, worktree, UNKNOWN_SESSION_PARTITION))) {
    captures.push({record, session: 'unknown'});
  }
  return EffectArray.sort(
    captures,
    Order.mapInput(Order.String, (capture: TestRunCapture) => capture.record.observedAt),
  );
});

const ensureStore = Effect.fn('testRuns.ensureStore')(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* SecureRandom.SecureRandom;
  const root = path.join(home, TEST_RUN_STORE_DIRECTORY);
  yield* makePrivateDirectory(root);
  const existing = yield* readSalt(root);
  if (existing !== undefined) return {root, salt: existing};
  const saltPath = path.join(root, SALT_FILE);
  const temporary = path.join(root, `.salt.${hex(yield* crypto.randomBytes(8))}.tmp`);
  yield* writeExclusive(temporary, hex(yield* crypto.randomBytes(32)));
  // A hard link publishes the complete salt atomically and fails if a concurrent writer already published one.
  yield* fs.link(temporary, saltPath).pipe(Effect.ignore, Effect.ensuring(fs.remove(temporary).pipe(Effect.ignore)));
  const salt = yield* readSalt(root);
  if (salt === undefined) return yield* Effect.die('test-run store salt could not be created');
  return {root, salt};
});

const readSalt = Effect.fn('testRuns.readSalt')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const saltPath = path.join(root, SALT_FILE);
  if (!(yield* fs.exists(saltPath))) return undefined;
  const salt = EffectString.trim(yield* fs.readFileString(saltPath));
  return /^[0-9a-f]{64}$/.test(salt) ? salt : undefined;
});

const partitionName = Effect.fn('testRuns.partitionName')(function* (
  salt: string,
  kind: 'session' | 'worktree',
  value: string,
) {
  const digest = yield* sha256Hex(`threadnote-test-runs\n${salt}\n${kind}\n${value}`);
  return EffectString.slice(0, PARTITION_NAME_LENGTH)(digest);
});

const ensurePartition = Effect.fn('testRuns.ensurePartition')(function* (
  root: string,
  worktree: string,
  session: string,
) {
  const path = yield* Path.Path;
  yield* makePrivateDirectory(path.join(root, worktree));
  const directory = path.join(root, worktree, session);
  yield* makePrivateDirectory(directory);
  return directory;
});

const makePrivateDirectory = Effect.fn('testRuns.makePrivateDirectory')(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(directory, {recursive: true, mode: DIRECTORY_MODE});
  yield* fs.chmod(directory, DIRECTORY_MODE);
});

const writeExclusive = Effect.fn('testRuns.writeExclusive')(function* (file: string, content: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(file, content, {flag: 'wx', mode: FILE_MODE});
  yield* fs.chmod(file, FILE_MODE);
});

/** Remove expired records and boundary markers in every partition, then empty session and worktree directories. */
const pruneStore = Effect.fn('testRuns.prune')(function* (root: string, now: number) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cutoff = now - TEST_RUN_RETENTION_MILLISECONDS;
  for (const entry of yield* fs.readDirectoryEntries(root)) {
    if (entry.type !== 'Directory' || !PARTITION_NAME.test(entry.name)) continue;
    const worktreeDirectory = path.join(root, entry.name);
    const sessions = yield* fs.readDirectory(worktreeDirectory).pipe(Effect.orElseSucceed(() => []));
    let remainingSessions = sessions.length;
    for (const session of sessions) {
      const directory = path.join(worktreeDirectory, session);
      const files = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
      let remaining = files.length;
      for (const file of files) {
        const filePath = path.join(directory, file);
        const observed =
          file === BOUNDARY_FILE
            ? yield* boundaryTime(filePath)
            : EffectString.endsWith(RECORD_SUFFIX)(file)
              ? recordTime(file)
              : now;
        if (observed !== undefined && observed >= cutoff) continue;
        yield* fs.remove(filePath, {force: true}).pipe(Effect.ignore);
        remaining -= 1;
      }
      if (remaining > 0) continue;
      yield* fs.remove(directory, {recursive: true, force: true}).pipe(Effect.ignore);
      remainingSessions -= 1;
    }
    if (remainingSessions === 0)
      yield* fs.remove(worktreeDirectory, {recursive: true, force: true}).pipe(Effect.ignore);
  }
});

function recordTime(name: string): number | undefined {
  const match = /^(\d{15})-[0-9a-f]+\.run\.json$/.exec(name);
  return match === null ? undefined : Number(match[1]);
}

const boundaryTime = Effect.fn('testRuns.boundaryTime')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs.readFileString(file).pipe(Effect.option);
  if (Option.isNone(raw)) return undefined;
  const parsed = Result.try((): unknown => JSON.parse(raw.value));
  if (Result.isFailure(parsed) || !isJsonObject(parsed.success)) return undefined;
  const startedAt = parsed.success.startedAt;
  if (typeof startedAt !== 'string') return undefined;
  const time = DateTime.make(startedAt);
  return Option.isSome(time) ? DateTime.toEpochMillis(time.value) : undefined;
});

const readPartition = Effect.fn('testRuns.readPartition')(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(directory))) return [] satisfies readonly TestRunRecord[];
  const records: TestRunRecord[] = [];
  for (const entry of EffectArray.sort(yield* fs.readDirectory(directory), Order.String)) {
    if (!EffectString.endsWith(RECORD_SUFFIX)(entry)) continue;
    const raw = yield* fs.readFileString(path.join(directory, entry)).pipe(Effect.option);
    if (Option.isNone(raw)) continue;
    const record = parseRecord(raw.value);
    if (record !== undefined) records.push(record);
  }
  return records;
});

function parseRecord(raw: string): TestRunRecord | undefined {
  const parsed = Result.try((): unknown => JSON.parse(raw));
  if (Result.isFailure(parsed) || !isJsonObject(parsed.success)) return undefined;
  const value = parsed.success;
  const exitStatus = value.exitStatus;
  if (
    !isTestRunner(value.runner) ||
    !EffectArray.isArray(value.targets) ||
    !EffectArray.every(value.targets, target => typeof target === 'string') ||
    typeof value.wholeSuite !== 'boolean' ||
    !(exitStatus === 'nonzero' || (typeof exitStatus === 'number' && Number.isInteger(exitStatus))) ||
    typeof value.observedAt !== 'string'
  ) {
    return undefined;
  }
  return {
    runner: value.runner,
    targets: value.targets,
    wholeSuite: value.wholeSuite,
    exitStatus,
    observedAt: value.observedAt,
  };
}

function isoTime(milliseconds: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(milliseconds));
}

function hex(bytes: Uint8Array): string {
  return EffectArray.join(
    Array.from(bytes, byte => EffectString.padStart(2, '0')(byte.toString(16))),
    '',
  );
}
