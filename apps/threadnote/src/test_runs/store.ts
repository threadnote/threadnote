import {SecureRandom} from 'effect/crypto';
import {Hex} from 'effect/encoding';
import {Array as EffectArray, Clock, DateTime, Effect, FileSystem, Option, Order, Path, Schema} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {hmacSha256Hex} from '@threadnote/platform/hmac';
import {parseJsonConfigObject, type JsonObject} from '@threadnote/platform/json';
import {runtimeNativeDescriptorOperations} from '@threadnote/platform/system';
import {isTestRunner, type RecognizedTestRun, type TestRunner} from './recognizer.js';
import type {TestRunOutput} from './runner_summary.js';

/**
 * Local, disposable store of recognized test runs. Records live under `<home>/test-runs/<worktree>/<session>/`, where
 * both partition names are HMAC-SHA256 digests keyed by a random per-home salt, or the literal `unknown` session. A
 * record holds only the recognized fields; no command line, environment value or output is stored. Records, session
 * boundary markers, stop-check session files and leftover temporary files in partitions older than seven days are
 * pruned on every write and read of a run and at each session start; directories are removed only by a non-recursive
 * rmdir, which keeps any directory that is not empty. The store refuses a symbolic link at the root, the salt and each
 * partition directory, and reads a linked partition as empty.
 *
 * One more partition, with a fixed name instead of a worktree, holds what the edit hook showed: one folder for each
 * session, with one small file for each mark. A host can move a session to another worktree.
 */

/**
 * `0` is the only passing status; `nonzero` means the host signalled failure without an exit code, and `unknown` means
 * that the host status is not the status of the runner.
 */
export type TestRunExitStatus = number | 'nonzero' | 'unknown';

export interface TestRunRecord {
  readonly runner: TestRunner;
  readonly targets: readonly string[];
  readonly wholeSuite: boolean;
  /** See `RecognizedTestRun`: the record does not show the whole command, so it is never proof. */
  readonly inexact: boolean;
  readonly exitStatus: TestRunExitStatus;
  /** What the runner's own summary says. It never verifies a run. */
  readonly output?: TestRunOutput;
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
/** Files of the pre-finish stop check in a session partition; see `context_check/session_baseline.ts`. */
const SESSION_FILES = {
  baseline: 'prefinish-baseline.json',
  checked: 'prefinish-checked.json',
  silent: 'prefinish-silent.json',
  slow: 'prefinish-slow.json',
} as const;
const SESSION_FILE_NAMES: ReadonlySet<string> = new Set(EffectRecord.values(SESSION_FILES));
const RECORD_SUFFIX = '.run.json';
const TEMPORARY_SUFFIX = '.tmp';
const SHOWN_SUFFIX = '.shown';
const PARTITION_NAME = /^[0-9a-f]{32}$/;
const SALT = /^[0-9a-f]{64}$/;
const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;

class TestRunStoreUnavailable extends Schema.TaggedError<TestRunStoreUnavailable, {readonly brand: unique symbol}>()(
  'TestRunStoreUnavailable',
  {message: Schema.String},
) {}

/** A capture may verify an outcome only when it is session-matched and its exit status is the integer `0`. */
export function testRunCaptureVerifies(capture: TestRunCapture): boolean {
  return capture.session === 'matched' && capture.record.exitStatus === 0;
}

/** Write or refresh the session boundary marker for a host session. */
export const writeTestRunSessionBoundary = Effect.fn('testRuns.writeSessionBoundary')(function* (
  home: string,
  worktreeRoot: string,
  hostSessionId: string,
) {
  const now = yield* Clock.currentTimeMillis;
  const store = yield* openStore(home, 'create');
  yield* pruneStore(store.root, now);
  const directory = yield* ensurePartition(
    store.root,
    partitionName(store.salt, 'worktree', worktreeRoot),
    partitionName(store.salt, 'session', hostSessionId),
  );
  yield* writeBoundary(directory, now);
});

/**
 * Store one recognized run in the session partition, or `unknown` when the session has no boundary marker. A capture
 * in a matched session refreshes that session's marker, so an active session does not expire.
 */
export const recordTestRun = Effect.fn('testRuns.record')(function* (
  home: string,
  worktreeRoot: string,
  hostSessionId: string | undefined,
  run: RecognizedTestRun & Pick<TestRunRecord, 'exitStatus' | 'output'>,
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
    inexact: run.inexact === true,
    exitStatus: run.exitStatus,
    ...(run.output === undefined ? {} : {output: run.output}),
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
  if (matched) yield* writeBoundary(directory, now);
  return record;
});

const writeBoundary = Effect.fn('testRuns.writeBoundary')(function* (directory: string, now: number) {
  const path = yield* Path.Path;
  yield* writeAtomically(path.join(directory, BOUNDARY_FILE), `${JSON.stringify({lastSeenAt: isoTime(now)})}\n`);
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
 * marker. Only then can a missing capture mean that a test did not run. Reads never create anything.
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
  const seen = yield* boundaryTime(marker);
  return seen !== undefined && seen >= now - TEST_RUN_RETENTION_MILLISECONDS;
});

/**
 * The unexpired runs of exactly this host session in a worktree, oldest first. `undefined` means that the session
 * cannot be trusted as the current one: it has no active marker, or another session was seen, or a run without a
 * session was stored, at or after its last activity. An MCP process can keep the id of a session that has ended.
 */
export const listCurrentSessionTestRuns = Effect.fn('testRuns.listCurrentSession')(function* (
  home: string,
  worktreeRoot: string,
  hostSessionId: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* testRunSessionActive(home, worktreeRoot, hostSessionId))) return undefined;
  const {root, salt} = yield* openStore(home, 'read');
  const worktree = path.join(root, partitionName(salt, 'worktree', worktreeRoot));
  const session = partitionName(salt, 'session', hostSessionId);
  const lastSeenAt = yield* boundaryTime(path.join(worktree, session, BOUNDARY_FILE));
  if (lastSeenAt === undefined) return undefined;
  for (const name of yield* fs.readDirectory(worktree)) {
    if (name === session || !PARTITION_NAME.test(name)) continue;
    const marker = path.join(worktree, name, BOUNDARY_FILE);
    // A link is never read, here and below, so what it stands for is unknown.
    if ((yield* isSymbolicLink(path.join(worktree, name))) || (yield* isSymbolicLink(marker))) return undefined;
    const otherSeenAt = yield* boundaryTime(marker);
    if (otherSeenAt !== undefined && otherSeenAt >= lastSeenAt) return undefined;
  }
  for (const partition of [path.join(worktree, session), path.join(worktree, UNKNOWN_SESSION)]) {
    if (yield* isSymbolicLink(partition)) return undefined;
    if (!(yield* fs.exists(partition))) continue;
    for (const entry of yield* fs.readDirectory(partition))
      if (EffectString.endsWith(RECORD_SUFFIX)(entry) && (yield* isSymbolicLink(path.join(partition, entry))))
        return undefined;
  }
  const captures = yield* listTestRuns(home, worktreeRoot, hostSessionId);
  const lastActivity = isoTime(lastSeenAt);
  if (EffectArray.some(captures, ({record, session}) => session === 'unknown' && record.observedAt >= lastActivity))
    return undefined;
  return EffectArray.map(
    EffectArray.filter(captures, capture => capture.session === 'matched'),
    capture => capture.record,
  );
});

type SessionFile = keyof typeof SESSION_FILES;

export type TestRunSessionFiles = Effect.Success<ReturnType<typeof openTestRunSessionFiles>>;

/**
 * The stop-check files of one session partition. `read` creates nothing, prunes nothing and fails without a partition: it
 * runs after each agent turn.
 */
export const openTestRunSessionFiles = Effect.fn('testRuns.openSessionFiles')(function* (
  home: string,
  worktreeRoot: string,
  hostSessionId: string,
  mode: 'create' | 'read',
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const {root, salt} = yield* openStore(home, mode);
  if (mode === 'create') yield* pruneStore(root, yield* Clock.currentTimeMillis);
  const worktree = partitionName(salt, 'worktree', worktreeRoot);
  const session = partitionName(salt, 'session', hostSessionId);
  const directory = path.join(root, worktree, session);
  if (mode === 'create') yield* ensurePartition(root, worktree, session);
  else {
    yield* refuseSymbolicLink(path.join(root, worktree));
    yield* refuseSymbolicLink(directory);
    if (!(yield* fs.exists(directory))) return yield* unavailable('missing session');
  }
  const fileOf = (file: SessionFile) => path.join(directory, SESSION_FILES[file]);
  const content = (value: JsonObject) => `${JSON.stringify(value)}\n`;
  return {
    /** A digest keyed by the store salt, so a file can name a path or a state without clear text. */
    digest: (kind: 'path' | 'state', value: string) => partitionName(salt, kind, value),
    has: (file: SessionFile) => fs.exists(fileOf(file)),
    /** The JSON object of the file; `undefined` when it is absent, a symbolic link or invalid. */
    read: (file: SessionFile) =>
      Effect.gen(function* () {
        if (!(yield* fs.exists(fileOf(file))) || (yield* isSymbolicLink(fileOf(file)))) return undefined;
        return parseJsonConfigObject(yield* fs.readFileString(fileOf(file)));
      }),
    /** Sets the time of the file to now, so that the files of the session expire later. */
    refresh: (file: SessionFile) =>
      Effect.flatMap(Clock.currentTimeMillis, now => fs.utimes(fileOf(file), now / 1_000, now / 1_000)),
    write: (file: SessionFile, value: JsonObject) => writeAtomically(fileOf(file), content(value)),
    /** Fails when the file exists, so only one of several concurrent writers succeeds. */
    writeOnce: (file: SessionFile, value: JsonObject) => writeExclusive(fileOf(file), content(value)),
  };
});

/** One agent of a host session. The main agent has no id. */
export interface ShownNotesReader {
  readonly agentId?: string;
  readonly sessionId: string;
}

/** `read`: a call that only reads a file, or a shell command. `edit`: a call that changes a file. */
export type ShownTool = 'edit' | 'read';

/**
 * `edit` and `read`: a file is done for this kind of call. `lines`: the note lines of a file were shown; its content
 * tells which notes. `reverts`: the reverts of a file were shown. `full`: a note was shown with its whole rule, and its
 * content is the kind of call.
 */
export type ShownMark =
  | {readonly kind: ShownTool | 'lines' | 'reverts'; readonly path: string}
  | {readonly address: string; readonly kind: 'full'};

/** The marks that end a call for a file at once. After a read, an edit can still show reverts and new notes. */
const DONE_MARKS = {edit: ['edit'], read: ['read', 'edit']} as const;

/**
 * What the edit hook showed to one agent. A mark is a file whose name has only keyed digests, and it counts for seven
 * days. `read` creates nothing. Each operation fails when the store cannot be used, and the hook then keeps no record.
 */
export const openShownNotes = Effect.fn('testRuns.openShownNotes')(function* (
  home: string,
  reader: ShownNotesReader,
  mode: 'create' | 'read',
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const {root, salt} = yield* openStore(home, mode);
  const partition = partitionName(salt, 'shown', '');
  const session = partitionName(salt, 'session', reader.sessionId);
  const directory = path.join(root, partition, session);
  // The hook runs for each new file, and the cleanup reads all folders, so only the first mark of a session runs it.
  if (mode === 'create' && !(yield* fs.exists(directory))) yield* pruneStore(root, yield* Clock.currentTimeMillis);
  yield* refuseSymbolicLink(path.join(root, partition));
  yield* refuseSymbolicLink(directory);
  const agent = `${partitionName(salt, 'agent', reader.agentId ?? '')}-`;
  const fileOf = (mark: ShownMark) => {
    const digest =
      mark.kind === 'full' ? partitionName(salt, 'note', mark.address) : partitionName(salt, 'path', mark.path);
    return path.join(directory, `${agent}${digest}.${mark.kind}${SHOWN_SUFFIX}`);
  };
  /** An expired mark is removed, because its name must be free for a new one. */
  const has = Effect.fn('testRuns.hasShownMark')(function* (mark: ShownMark) {
    const file = fileOf(mark);
    yield* refuseSymbolicLink(file);
    const time = yield* modifiedTime(file);
    if (time === undefined) return false;
    if (time >= (yield* Clock.currentTimeMillis) - TEST_RUN_RETENTION_MILLISECONDS) return true;
    yield* fs.remove(file, {force: true});
    return false;
  });
  /** Whether this call made the mark. Of several parallel calls, only one does. */
  const claim = Effect.fn('testRuns.claimShownMark')(function* (mark: ShownMark, content = '') {
    if (yield* has(mark)) return false;
    const write = Effect.gen(function* () {
      yield* ensurePartition(root, partition, session);
      yield* writeExclusive(fileOf(mark), content);
      return true;
    });
    return yield* write.pipe(
      // A concurrent prune may remove the empty partition between creation and write; recreate it once. macOS then
      // reports a missing or an invalid path. A mark that the second try finds can be from the first one, so it fails.
      Effect.catchTag('PlatformError', error =>
        error.reason._tag === 'AlreadyExists' ? Effect.succeed(false) : write,
      ),
    );
  });
  return {
    claim,
    has,
    /** Whether nothing more can show for a file. */
    isDone: Effect.fn('testRuns.isShownFileDone')(function* (tool: ShownTool, file: string) {
      for (const kind of DONE_MARKS[tool]) if (yield* has({kind, path: file})) return true;
      return false;
    }),
    /** Marks these notes as the ones that a file showed. False when they already are. */
    claimLines: Effect.fn('testRuns.claimShownLines')(function* (file: string, addresses: readonly string[]) {
      const mark = {kind: 'lines', path: file} as const;
      const content = partitionName(salt, 'note', EffectArray.join(addresses, '\n'));
      if (yield* claim(mark, content)) return true;
      if ((yield* fs.readFileString(fileOf(mark))) === content) return false;
      yield* writeAtomically(fileOf(mark), content);
      return true;
    }),
    /** The number of notes that this kind of call showed with the whole rule. */
    countFull: Effect.fn('testRuns.countFullNotes')(function* (tool: ShownTool) {
      const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
      const contents = yield* Effect.forEach(
        EffectArray.filter(
          names,
          name => EffectString.startsWith(agent)(name) && EffectString.endsWith(`.full${SHOWN_SUFFIX}`)(name),
        ),
        name => fs.readFileString(path.join(directory, name)).pipe(Effect.orElseSucceed(() => '')),
      );
      return EffectArray.filter(contents, content => content === tool).length;
    }),
    /** Removes the marks of this agent. */
    clear: Effect.gen(function* () {
      if (!(yield* fs.exists(directory))) return;
      for (const name of yield* fs.readDirectory(directory))
        if (EffectString.startsWith(agent)(name)) yield* fs.remove(path.join(directory, name), {force: true});
    }),
  };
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
    ? // An invalid salt is replaced atomically. A concurrent writer may have published a valid one since the read above.
      readSalt(saltPath).pipe(
        Effect.flatMap(salt => (salt === undefined ? fs.rename(temporary, saltPath) : Effect.void)),
      )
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

function partitionName(
  salt: string,
  kind: 'agent' | 'note' | 'path' | 'session' | 'shown' | 'state' | 'worktree',
  value: string,
): string {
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
      const files = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
      const sessionFiles = EffectArray.filter(files, file => SESSION_FILE_NAMES.has(file));
      // The files of one session expire together, seven days after its last activity.
      const lastActivity =
        sessionFiles.length === 0
          ? undefined
          : Math.max(
              0,
              (yield* boundaryTime(path.join(directory, BOUNDARY_FILE))) ?? 0,
              ...(yield* Effect.forEach(sessionFiles, file =>
                Effect.map(modifiedTime(path.join(directory, file)), time => time ?? 0),
              )),
            );
      // Each new mark changes the time of its folder, so a fresh folder can have fresh marks, and an old one has none.
      const shownActive =
        EffectArray.some(files, EffectString.endsWith(SHOWN_SUFFIX)) &&
        ((yield* modifiedTime(directory)) ?? 0) >= cutoff;
      for (const file of files) {
        const filePath = path.join(directory, file);
        const observed =
          file === BOUNDARY_FILE
            ? yield* boundaryTime(filePath)
            : EffectString.endsWith(RECORD_SUFFIX)(file)
              ? recordTime(file)
              : SESSION_FILE_NAMES.has(file)
                ? lastActivity
                : EffectString.endsWith(TEMPORARY_SUFFIX)(file) ||
                    (EffectString.endsWith(SHOWN_SUFFIX)(file) && !shownActive)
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

const boundaryTime = Effect.fn('testRuns.boundaryTime')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs.readFileString(file).pipe(Effect.option);
  if (Option.isNone(raw)) return undefined;
  const lastSeenAt = parseJsonConfigObject(raw.value)?.lastSeenAt;
  if (typeof lastSeenAt !== 'string') return undefined;
  const time = DateTime.make(lastSeenAt);
  return Option.isSome(time) ? DateTime.toEpochMillis(time.value) : undefined;
});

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
    !(
      exitStatus === 'nonzero' ||
      exitStatus === 'unknown' ||
      (typeof exitStatus === 'number' && Number.isInteger(exitStatus))
    ) ||
    typeof value.observedAt !== 'string'
  ) {
    return undefined;
  }
  return {
    runner: value.runner,
    targets: value.targets,
    wholeSuite: value.wholeSuite,
    // A record of a version without the field shows less than it seems to.
    inexact: value.inexact !== false,
    exitStatus,
    ...(value.output === 'passed' || value.output === 'failed' ? {output: value.output} : {}),
    observedAt: value.observedAt,
  };
}

function isoTime(milliseconds: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(milliseconds));
}
