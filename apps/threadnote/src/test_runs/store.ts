import {SecureRandom} from 'effect/crypto';
import {Hex} from 'effect/encoding';
import {Array as EffectArray, Clock, DateTime, Effect, FileSystem, Option, Order, Path, Schema} from 'effect';
import * as EffectString from 'effect/String';
import {hmacSha256Hex} from '@threadnote/platform/hmac';
import {runtimeNativeDescriptorOperations} from '@threadnote/platform/system';
import {parseJsonConfigObject} from '../utils.js';
import {isTestRunner, type TestRunner} from './recognizer.js';

/**
 * Local, disposable store of recognized test runs. Records live under `<home>/test-runs/<worktree>/<session>/`, where
 * both partition names are HMAC-SHA256 digests keyed by a random per-home salt, or the literal `unknown` session. A
 * record holds exactly the five recognized fields; no command line, environment value or output is stored. Records,
 * session boundary markers and leftover temporary files in partitions older than seven days are pruned on every write
 * and read; directories are removed only by a non-recursive rmdir, which keeps any directory that is not empty. The
 * store refuses a symbolic link at the root, the salt and each partition directory, and reads a linked partition as
 * empty.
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
   * `matched`: stored in the requested session's partition, after that session's boundary marker. `unknown`: the host
   * gave no session id or no boundary marker existed; such a capture can never verify an outcome.
   */
  readonly session: 'matched' | 'unknown';
}

export const TEST_RUN_RETENTION_MILLISECONDS = 7 * 24 * 60 * 60 * 1_000;
export const TEST_RUN_STORE_DIRECTORY = 'test-runs';
const UNKNOWN_SESSION = 'unknown';
const SALT_FILE = 'salt';
const BOUNDARY_FILE = 'boundary.json';
const RECORD_SUFFIX = '.run.json';
const TEMPORARY_SUFFIX = '.tmp';
const PARTITION_NAME = /^[0-9a-f]{32}$/;
const SALT = /^[0-9a-f]{64}$/;
const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;

class TestRunStoreUnavailable extends Schema.TaggedError<TestRunStoreUnavailable, {readonly brand: unique symbol}>()(
  'TestRunStoreUnavailable',
  {message: Schema.String},
) {}

/**
 * Whether a capture proves a pass: it is session-matched and its exit status is the integer `0`. An outcome that claims
 * a failure is verified by a nonzero status instead; `outcome_match.ts` holds that rule.
 */
export function testRunCaptureVerifies(capture: TestRunCapture): boolean {
  return capture.session === 'matched' && capture.record.exitStatus === 0;
}

/**
 * Write or refresh the session boundary marker for a host session. `captureUnproven` is for a host that starts a
 * session but does not report every shell call: the marker separates the session from others, and only a capture makes
 * it active.
 */
export const writeTestRunSessionBoundary = Effect.fn('testRuns.writeSessionBoundary')(function* (
  home: string,
  worktreeRoot: string,
  hostSessionId: string,
  captureUnproven = false,
) {
  const now = yield* Clock.currentTimeMillis;
  const store = yield* openStore(home, 'create');
  yield* pruneStore(store.root, now);
  const directory = yield* ensurePartition(
    store.root,
    partitionName(store.salt, 'worktree', worktreeRoot),
    partitionName(store.salt, 'session', hostSessionId),
  );
  yield* writeBoundary(directory, now, captureUnproven);
});

/**
 * Store one recognized run in the session partition, or `unknown` when the session has no boundary marker. A capture
 * in a matched session refreshes that session's marker, so an active session does not expire.
 */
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
  const store = yield* openStore(home, 'create');
  yield* pruneStore(store.root, now);
  const worktree = partitionName(store.salt, 'worktree', worktreeRoot);
  const candidate = hostSessionId === undefined ? undefined : partitionName(store.salt, 'session', hostSessionId);
  const matched =
    candidate !== undefined && (yield* fs.exists(path.join(store.root, worktree, candidate, BOUNDARY_FILE)));
  const session = matched ? candidate : UNKNOWN_SESSION;
  const record: TestRunRecord = {
    runner: run.runner,
    targets: [...run.targets],
    wholeSuite: run.wholeSuite,
    exitStatus: run.exitStatus,
    observedAt: isoTime(now),
  };
  const name = `${EffectString.padStart(15, '0')(String(now))}-${Hex.encode(yield* crypto.randomBytes(8))}${RECORD_SUFFIX}`;
  const write = Effect.gen(function* () {
    const directory = yield* ensurePartition(store.root, worktree, session);
    yield* writeExclusive(path.join(directory, name), `${JSON.stringify(record)}\n`);
    return directory;
  });
  // A concurrent prune may remove the empty partition between creation and write; recreate it once.
  const directory = yield* write.pipe(
    Effect.catchTag('PlatformError', error => (error.reason._tag === 'NotFound' ? write : Effect.fail(error))),
  );
  if (matched) yield* writeBoundary(directory, now, false);
  return record;
});

/** A refresh keeps the first `startedAt`. A marker from an older version has none, and its start stays unknown. */
const writeBoundary = Effect.fn('testRuns.writeBoundary')(function* (
  directory: string,
  now: number,
  captureUnproven: boolean,
) {
  const path = yield* Path.Path;
  const file = path.join(directory, BOUNDARY_FILE);
  const existing = yield* readBoundary(file);
  const startedAt = existing === undefined ? now : existing.startedAt;
  const marker = {
    ...(startedAt === undefined ? {} : {startedAt: isoTime(startedAt)}),
    lastSeenAt: isoTime(now),
    ...(captureUnproven && existing?.captureUnproven !== false ? {captureUnproven: true} : {}),
  };
  yield* writeAtomically(file, `${JSON.stringify(marker)}\n`);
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
  const opened = yield* openStore(home, 'read').pipe(Effect.option);
  if (Option.isNone(opened)) return [] satisfies readonly TestRunCapture[];
  const store = opened.value;
  yield* pruneStore(store.root, now);
  const worktree = path.join(store.root, partitionName(store.salt, 'worktree', worktreeRoot));
  if (yield* isSymbolicLink(worktree)) return [] satisfies readonly TestRunCapture[];
  const captures: TestRunCapture[] = [];
  if (hostSessionId !== undefined) {
    const session = partitionName(store.salt, 'session', hostSessionId);
    for (const record of yield* readPartition(path.join(worktree, session))) {
      captures.push({record, session: 'matched'});
    }
  }
  for (const record of yield* readPartition(path.join(worktree, UNKNOWN_SESSION))) {
    captures.push({record, session: 'unknown'});
  }
  return EffectArray.sort(
    captures,
    Order.mapInput(Order.String, (capture: TestRunCapture) => capture.record.observedAt),
  );
});

/**
 * Whether capture is active for a host session in a worktree: the session partition holds an unexpired boundary
 * marker, and the host reports its shell calls. Only then can a missing capture mean that a test did not run. Reads never create anything.
 */
export const testRunSessionActive = Effect.fn('testRuns.sessionActive')(function* (
  home: string,
  worktreeRoot: string,
  hostSessionId: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const now = yield* Clock.currentTimeMillis;
  const opened = yield* openStore(home, 'read').pipe(Effect.option);
  if (Option.isNone(opened)) return false;
  const worktree = path.join(opened.value.root, partitionName(opened.value.salt, 'worktree', worktreeRoot));
  const session = path.join(worktree, partitionName(opened.value.salt, 'session', hostSessionId));
  if ((yield* isSymbolicLink(worktree)) || (yield* isSymbolicLink(session))) return false;
  const marker = path.join(session, BOUNDARY_FILE);
  if (!(yield* fs.exists(marker)) || (yield* isSymbolicLink(marker))) return false;
  const boundary = yield* readBoundary(marker);
  return (
    boundary !== undefined && !boundary.captureUnproven && boundary.lastSeenAt >= now - TEST_RUN_RETENTION_MILLISECONDS
  );
});

/**
 * The unexpired runs, oldest first, of the one session that can be storing a memory now: the session of the worktree
 * that was seen last, when no other session was seen since it started. `undefined` means not identified: no marker, a
 * tie, a second active session, or an unknown start next to another session. A run in the `unknown` partition since
 * that start belongs to a session without a marker, so it counts as a second session. The MCP server receives no host
 * session id, and partition names are digests, so the runs are returned instead of a session. Reads never create
 * anything.
 */
export const listStoringSessionTestRuns = Effect.fn('testRuns.listStoringSession')(function* (
  home: string,
  worktreeRoot: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const now = yield* Clock.currentTimeMillis;
  const opened = yield* openStore(home, 'read').pipe(Effect.option);
  if (Option.isNone(opened)) return undefined;
  const store = opened.value;
  yield* pruneStore(store.root, now);
  const worktree = path.join(store.root, partitionName(store.salt, 'worktree', worktreeRoot));
  if ((yield* isSymbolicLink(worktree)) || !(yield* fs.exists(worktree))) return undefined;
  const sessions: {readonly boundary: SessionBoundary; readonly directory: string}[] = [];
  for (const name of yield* fs.readDirectory(worktree)) {
    const directory = path.join(worktree, name);
    const marker = path.join(directory, BOUNDARY_FILE);
    if (!PARTITION_NAME.test(name) || (yield* isSymbolicLink(directory)) || (yield* isSymbolicLink(marker))) continue;
    const boundary = yield* readBoundary(marker);
    if (boundary === undefined || boundary.lastSeenAt < now - TEST_RUN_RETENTION_MILLISECONDS) continue;
    sessions.push({boundary, directory});
  }
  const [latest, ...others] = EffectArray.sort(
    sessions,
    Order.mapInput(Order.flip(Order.Number), (session: (typeof sessions)[number]) => session.boundary.lastSeenAt),
  );
  if (latest === undefined) return undefined;
  const {startedAt} = latest.boundary;
  if (EffectArray.some(others, other => startedAt === undefined || other.boundary.lastSeenAt >= startedAt))
    return undefined;
  const unknown = yield* readPartition(path.join(worktree, UNKNOWN_SESSION));
  if (
    EffectArray.some(unknown, run => startedAt === undefined || (epochMilliseconds(run.observedAt) ?? now) >= startedAt)
  )
    return undefined;
  return EffectArray.sort(
    yield* readPartition(latest.directory),
    Order.mapInput(Order.String, (record: TestRunRecord) => record.observedAt),
  );
});

/**
 * The store root and its salt. The store refuses a symbolic-link root or salt. `read` never creates anything; `create`
 * creates the root and salt on first use and atomically replaces an invalid salt.
 */
const openStore = Effect.fn('testRuns.openStore')(function* (home: string, mode: 'create' | 'read') {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* SecureRandom.SecureRandom;
  const root = path.join(home, TEST_RUN_STORE_DIRECTORY);
  const saltPath = path.join(root, SALT_FILE);
  yield* refuseSymbolicLink(root);
  if (mode === 'read' && !(yield* fs.exists(root))) return yield* unavailable('missing store');
  if (mode === 'create') {
    yield* fs.makeDirectory(root, {recursive: true, mode: DIRECTORY_MODE});
    yield* fs.chmod(root, DIRECTORY_MODE);
  }
  if ((yield* fs.stat(root)).type !== 'Directory') return yield* unavailable('store is not a directory');
  yield* refuseSymbolicLink(saltPath);
  const existing = yield* readSalt(saltPath);
  if (existing !== undefined) return {root, salt: existing};
  if (mode === 'read') return yield* unavailable('missing salt');
  const temporary = path.join(root, `.salt.${Hex.encode(yield* crypto.randomBytes(8))}.tmp`);
  yield* writeExclusive(temporary, Hex.encode(yield* crypto.randomBytes(32)));
  const publish = (yield* fs.exists(saltPath))
    ? // An invalid salt is replaced atomically.
      fs.rename(temporary, saltPath)
    : // A hard link publishes the first salt atomically and fails if a concurrent writer already published one.
      fs.link(temporary, saltPath).pipe(
        Effect.catchIf(
          error => error.reason._tag === 'AlreadyExists',
          () => Effect.void,
        ),
      );
  yield* publish.pipe(Effect.ensuring(fs.remove(temporary, {force: true}).pipe(Effect.ignore)));
  yield* refuseSymbolicLink(saltPath);
  const salt = yield* readSalt(saltPath);
  return salt === undefined ? yield* unavailable('salt could not be created') : {root, salt};
});

const refuseSymbolicLink = Effect.fn('testRuns.refuseSymbolicLink')(function* (file: string) {
  if (yield* isSymbolicLink(file)) return yield* unavailable('symbolic link');
});

const isSymbolicLink = Effect.fn('testRuns.isSymbolicLink')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return Option.isSome(yield* fs.readLink(file).pipe(Effect.option));
});

function unavailable(message: string) {
  return TestRunStoreUnavailable.make({message});
}

const readSalt = Effect.fn('testRuns.readSalt')(function* (saltPath: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(saltPath))) return undefined;
  const salt = EffectString.trim(yield* fs.readFileString(saltPath));
  return SALT.test(salt) ? salt : undefined;
});

function partitionName(salt: string, kind: 'session' | 'worktree', value: string): string {
  return EffectString.slice(0, 32)(hmacSha256Hex(salt, `${kind}\n${value}`));
}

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
  yield* refuseSymbolicLink(directory);
  yield* fs.makeDirectory(directory, {recursive: true, mode: DIRECTORY_MODE});
  yield* fs.chmod(directory, DIRECTORY_MODE);
});

const writeExclusive = Effect.fn('testRuns.writeExclusive')(function* (file: string, content: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(file, content, {flag: 'wx', mode: FILE_MODE});
  yield* fs.chmod(file, FILE_MODE);
});

const writeAtomically = Effect.fn('testRuns.writeAtomically')(function* (file: string, content: string) {
  const fs = yield* FileSystem.FileSystem;
  const crypto = yield* SecureRandom.SecureRandom;
  const temporary = `${file}.${Hex.encode(yield* crypto.randomBytes(8))}.tmp`;
  yield* writeExclusive(temporary, content);
  yield* fs.rename(temporary, file).pipe(Effect.ensuring(fs.remove(temporary, {force: true}).pipe(Effect.ignore)));
});

/** Remove expired records, boundary markers and temporary files, then empty partitions with a non-recursive rmdir. */
const pruneStore = Effect.fn('testRuns.prune')(function* (root: string, now: number) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cutoff = now - TEST_RUN_RETENTION_MILLISECONDS;
  for (const worktree of yield* fs.readDirectoryEntries(root)) {
    if (worktree.type !== 'Directory' || !PARTITION_NAME.test(worktree.name)) continue;
    const worktreeDirectory = path.join(root, worktree.name);
    for (const session of yield* fs.readDirectoryEntries(worktreeDirectory).pipe(Effect.orElseSucceed(() => []))) {
      if (session.type !== 'Directory') continue;
      const directory = path.join(worktreeDirectory, session.name);
      for (const file of yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))) {
        const filePath = path.join(directory, file);
        const observed =
          file === BOUNDARY_FILE
            ? yield* boundaryTime(filePath)
            : EffectString.endsWith(RECORD_SUFFIX)(file)
              ? recordTime(file)
              : EffectString.endsWith(TEMPORARY_SUFFIX)(file)
                ? yield* modifiedTime(filePath)
                : now;
        if (observed === undefined || observed < cutoff) yield* fs.remove(filePath, {force: true}).pipe(Effect.ignore);
      }
      yield* removeEmptyDirectory(directory);
    }
    yield* removeEmptyDirectory(worktreeDirectory);
  }
});

/** rmdir fails and keeps the directory when it is not empty, for example after a concurrent write. */
function removeEmptyDirectory(directory: string) {
  return Effect.try({try: () => runtimeNativeDescriptorOperations().rmdirSync(directory), catch: () => undefined}).pipe(
    Effect.ignore,
  );
}

function recordTime(name: string): number | undefined {
  const match = /^(\d{15})-[0-9a-f]+\.run\.json$/.exec(name);
  return match === null ? undefined : Number(match[1]);
}

const modifiedTime = Effect.fn('testRuns.modifiedTime')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(file).pipe(Effect.option);
  if (Option.isNone(info) || Option.isNone(info.value.mtime)) return undefined;
  return info.value.mtime.value.getTime();
});

interface SessionBoundary {
  readonly captureUnproven: boolean;
  readonly lastSeenAt: number;
  readonly startedAt?: number;
}

const readBoundary = Effect.fn('testRuns.readBoundary')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs.readFileString(file).pipe(Effect.option);
  if (Option.isNone(raw)) return undefined;
  const marker = parseJsonConfigObject(raw.value);
  const lastSeenAt = epochMilliseconds(marker?.lastSeenAt);
  if (lastSeenAt === undefined) return undefined;
  const startedAt = epochMilliseconds(marker?.startedAt);
  return {
    captureUnproven: marker?.captureUnproven === true,
    lastSeenAt,
    ...(startedAt === undefined ? {} : {startedAt}),
  } satisfies SessionBoundary;
});

const boundaryTime = (file: string) => Effect.map(readBoundary(file), boundary => boundary?.lastSeenAt);

function epochMilliseconds(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  return Option.getOrUndefined(Option.map(DateTime.make(value), DateTime.toEpochMillis));
}

const readPartition = Effect.fn('testRuns.readPartition')(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(directory)) || (yield* isSymbolicLink(directory))) {
    return [] satisfies readonly TestRunRecord[];
  }
  const records: TestRunRecord[] = [];
  for (const entry of yield* fs.readDirectory(directory)) {
    if (!EffectString.endsWith(RECORD_SUFFIX)(entry)) continue;
    const raw = yield* fs.readFileString(path.join(directory, entry)).pipe(Effect.option);
    if (Option.isNone(raw)) continue;
    const record = parseRecord(raw.value);
    if (record !== undefined) records.push(record);
  }
  return records;
});

function parseRecord(raw: string): TestRunRecord | undefined {
  const value = parseJsonConfigObject(raw);
  if (value === undefined) return undefined;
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
