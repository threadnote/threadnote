import * as BunServices from '@effect/platform-bun/BunServices';
import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Clock, Effect, FileSystem, Layer, Order, Path} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import {expect} from 'vitest';
import {cryptoLayer} from '@threadnote/platform/crypto';
import {isJsonObject} from '@threadnote/platform/json';
import {captureTestRunFromPayload, forgetShownNotes, markTestRunSessionBoundary} from '../../src/test_runs/hook.js';
import {
  listTestRuns,
  openShownNotes,
  openTestRunSessionFiles,
  TEST_RUN_RETENTION_MILLISECONDS,
  TEST_RUN_STORE_DIRECTORY,
  testRunCaptureVerifies,
} from '../../src/test_runs/store.js';

const layer = cryptoLayer.pipe(Layer.provideMerge(BunServices.layer));
const FIXTURES = new URL('../fixtures/test-run-hook/', import.meta.url).pathname;

const workspace = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = yield* fs.makeTempDirectoryScoped({prefix: 'test-run-capture-'});
  const home = path.join(base, 'home');
  const repo = path.join(base, 'checkout-name');
  yield* fs.makeDirectory(path.join(repo, '.git'), {recursive: true});
  // Captures key on the canonical worktree root.
  return {fs, path, home, repo: yield* fs.realPath(repo), store: path.join(home, TEST_RUN_STORE_DIRECTORY)};
});

type Payload = Readonly<Record<string, unknown>>;

const readFixture = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const parsed: unknown = JSON.parse(yield* fs.readFileString(`${FIXTURES}${name}`));
    if (!isJsonObject(parsed)) throw new Error(`Invalid fixture ${name}`);
    const payload: Payload = parsed;
    return payload;
  });

const fixture = (name: string, repo: string) =>
  Effect.map(readFixture(name), (payload): Payload => ({...payload, cwd: repo}));

/** Points a recorded Cursor payload's non-empty directories at the test worktree. */
const cursorFixture = (name: string, repo: string) =>
  Effect.map(readFixture(name), (payload): Payload => {
    const toolInput = isJsonObject(payload.tool_input) ? payload.tool_input : {};
    return {
      ...payload,
      ...(payload.cwd === undefined ? {} : {cwd: repo}),
      tool_input: {...toolInput, cwd: toolInput.cwd === '' ? '' : repo},
      workspace_roots: [repo],
    };
  });

const privateValues = (repo: string) => [
  'secret123',
  'API_TOKEN',
  'bunx vitest',
  'OUTPUT-MARKER',
  repo,
  'checkout-name',
];

const expectNoPrivateBytes = (store: string, forbidden: readonly string[]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    for (const file of yield* listFiles(store)) {
      const bytes = yield* fs.readFileString(file);
      for (const value of forbidden) expect(bytes).not.toContain(value);
      for (const segment of EffectArray.filter(
        EffectString.split('/')(path.relative(store, path.dirname(file))),
        part => part !== '',
      )) {
        expect(segment).toMatch(/^(?:[0-9a-f]{32}|unknown)$/);
      }
    }
  });

const listFiles = (directory: string): Effect.Effect<readonly string[], unknown, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const files: string[] = [];
    for (const entry of yield* fs.readDirectoryEntries(directory)) {
      const child = path.join(directory, entry.name);
      if (entry.type === 'Directory') files.push(...(yield* listFiles(child)));
      else files.push(child);
    }
    return files;
  });

effectIt.layer(layer)(it => {
  it.effect('stores exactly the recognized fields and none of the command, token, output or paths', () =>
    Effect.gen(function* () {
      const {home, repo, store} = yield* workspace;
      const payload = {
        ...(yield* fixture('claude-post-tool-use-bash.json', repo)),
        tool_input: {command: 'API_TOKEN=secret123 bunx vitest run test/a.test.ts'},
        tool_response: {stdout: 'OUTPUT-MARKER passed', stderr: '', interrupted: false, isImage: false},
      };
      expect(yield* captureTestRunFromPayload(home, payload)).toBe(true);

      const captures = yield* listTestRuns(home, repo);
      expect(captures).toHaveLength(1);
      expect(EffectArray.sort(EffectRecord.keys<string, unknown>({...captures[0].record}), Order.String)).toEqual([
        'exitStatus',
        'inexact',
        'observedAt',
        'runner',
        'targets',
        'wholeSuite',
      ]);
      expect(captures[0].record).toMatchObject({runner: 'vitest', targets: ['test/a.test.ts'], exitStatus: 0});
      yield* expectNoPrivateBytes(store, privateValues(repo));
    }),
  );

  it.effect('stores no command, output, path or conversation bytes from a Cursor payload', () =>
    Effect.gen(function* () {
      const {home, repo, store} = yield* workspace;
      const recorded = yield* cursorFixture('cursor-post-tool-use-shell.json', repo);
      const payload = {
        ...recorded,
        tool_input: {command: 'API_TOKEN=secret123 bunx vitest run test/a.test.ts', cwd: repo, timeout: 30000},
        tool_output: JSON.stringify({output: 'OUTPUT-MARKER passed', exitCode: 0}),
      };
      expect(yield* captureTestRunFromPayload(home, payload)).toBe(true);
      expect(yield* listTestRuns(home, repo)).toEqual([]);
      yield* expectNoPrivateBytes(store, [...privateValues(repo), String(recorded.conversation_id)]);
    }),
  );

  it.effect('maps each recorded host payload to its exit status and skips undetermined payloads', () =>
    Effect.gen(function* () {
      const {path, home, repo} = yield* workspace;
      const claudeSuccess = yield* fixture('claude-post-tool-use-bash.json', repo);
      const claudeFailure = yield* fixture('claude-post-tool-use-failure-bash.json', repo);
      const codex = yield* fixture('codex-post-tool-use-bash.json', repo);

      expect(yield* captureTestRunFromPayload(home, claudeSuccess)).toBe(true);
      yield* TestClock.adjust(1);
      expect(yield* captureTestRunFromPayload(home, claudeFailure)).toBe(true);
      yield* TestClock.adjust(1);
      expect(yield* captureTestRunFromPayload(home, {...claudeFailure, error: 'Command timed out'})).toBe(true);
      yield* TestClock.adjust(1);
      expect(yield* captureTestRunFromPayload(home, {...claudeFailure, error: 'Exit code 0'})).toBe(true);
      // Codex PostToolUse carries only the output string: no record.
      expect(yield* captureTestRunFromPayload(home, codex)).toBe(false);
      expect(yield* captureTestRunFromPayload(home, {...claudeFailure, is_interrupt: true})).toBe(false);
      const interrupted = {...claudeSuccess, tool_response: {stdout: '', stderr: '', interrupted: true}};
      expect(yield* captureTestRunFromPayload(home, interrupted)).toBe(false);
      expect(yield* captureTestRunFromPayload(home, {...claudeSuccess, tool_input: {command: 'ls'}})).toBe(false);
      const command = 'bunx vitest run test/a.test.ts';
      const background = {...claudeSuccess, tool_input: {command, run_in_background: true}};
      expect(yield* captureTestRunFromPayload(home, background)).toBe(false);
      const backgroundTask = {
        ...claudeSuccess,
        tool_response: {stdout: '', interrupted: false, backgroundTaskId: 'b1'},
      };
      expect(yield* captureTestRunFromPayload(home, backgroundTask)).toBe(false);
      expect(yield* captureTestRunFromPayload(home, {...claudeSuccess, cwd: path.dirname(repo)})).toBe(false);

      const statuses = EffectArray.map(yield* listTestRuns(home, repo), capture => capture.record.exitStatus);
      expect(statuses).toEqual([0, 1, 'nonzero', 'nonzero']);
    }),
  );

  it.effect('maps recorded Cursor payloads to their exit status and skips undetermined ones', () =>
    Effect.gen(function* () {
      const {home, repo} = yield* workspace;
      const success = yield* cursorFixture('cursor-post-tool-use-shell.json', repo);
      const failure = yield* cursorFixture('cursor-post-tool-use-failure-shell.json', repo);
      const exitThree = yield* cursorFixture('cursor-post-tool-use-failure-exit-3-shell.json', repo);
      const background = yield* cursorFixture('cursor-post-tool-use-shell-background.json', repo);
      const terminalUi = yield* fixture('grok-tui-post-tool-use-documented.json', repo);

      const failures = EffectArray.map(
        ['Shell crashed', 'Command failed with exit code 0', 'Shell reported exit code 0'],
        error_message => ({...failure, error_message}),
      );
      for (const payload of [success, failure, exitThree, ...failures]) {
        expect(yield* captureTestRunFromPayload(home, payload)).toBe(true);
        yield* TestClock.adjust(1);
      }
      expect(yield* captureTestRunFromPayload(home, background)).toBe(false);
      expect(yield* captureTestRunFromPayload(home, {...failure, is_interrupt: true})).toBe(false);
      expect(yield* captureTestRunFromPayload(home, {...failure, failure_type: 'timeout'})).toBe(false);
      expect(yield* captureTestRunFromPayload(home, {...success, tool_output: '{"output":"exitCode 0"}'})).toBe(false);
      expect(yield* captureTestRunFromPayload(home, terminalUi)).toBe(false);
      // Mixed shapes and other tools are never mapped.
      expect(yield* captureTestRunFromPayload(home, {...success, tool_name: 'Bash'})).toBe(false);
      expect(yield* captureTestRunFromPayload(home, {...success, hook_event_name: 'PostToolUse'})).toBe(false);
      expect(yield* captureTestRunFromPayload(home, {...success, tool_name: 'Read'})).toBe(false);

      const captures = yield* listTestRuns(home, repo, String(success.conversation_id));
      expect(EffectArray.map(captures, capture => capture.record.exitStatus)).toEqual([
        0,
        1,
        3,
        'nonzero',
        'nonzero',
        'nonzero',
      ]);
    }),
  );

  it.effect('stores nothing for an empty or missing cwd, even with one workspace root', () =>
    Effect.gen(function* () {
      const {home, repo} = yield* workspace;
      const noCwd = yield* cursorFixture('cursor-post-tool-use-shell-no-cwd.json', repo);
      expect(noCwd.workspace_roots).toEqual([repo]);
      expect(yield* captureTestRunFromPayload(home, noCwd)).toBe(false);
      const missing = {...noCwd, tool_input: {command: 'vitest run'}};
      expect(yield* captureTestRunFromPayload(home, missing)).toBe(false);
      const terminalUi = {
        ...(yield* fixture('grok-tui-post-tool-use-documented.json', repo)),
        workspaceRoot: repo,
        toolResponse: {exitCode: 0},
      };
      expect(yield* captureTestRunFromPayload(home, {...terminalUi, cwd: ''})).toBe(false);
      expect(yield* listTestRuns(home, repo, String(noCwd.conversation_id))).toEqual([]);
    }),
  );

  it.effect('credits a leading cd to the worktree that it names, not to the reported directory', () =>
    Effect.gen(function* () {
      const {fs, path, home, repo} = yield* workspace;
      const other = path.join(path.dirname(repo), 'other');
      yield* fs.makeDirectory(path.join(other, '.git'), {recursive: true});
      const link = path.join(path.dirname(repo), 'link');
      yield* fs.symlink(other, link);
      const command = `cd ${other} && bunx vitest run test/b.test.ts`;
      const claudeSuccess = yield* fixture('claude-post-tool-use-bash.json', repo);
      const claudeFailure = yield* fixture('claude-post-tool-use-failure-bash.json', repo);
      const cursor = yield* cursorFixture('cursor-post-tool-use-shell-no-cwd.json', repo);
      const terminalUi = yield* fixture('grok-tui-post-tool-use-documented.json', repo);
      const claudeSession = String(claudeSuccess.session_id);
      const cursorSession = String(cursor.conversation_id);
      const terminalUiSession = String(terminalUi.sessionId);
      // The Claude session started in the reported worktree, so it has no boundary in the other one.
      yield* markTestRunSessionBoundary(home, {cwd: repo, sessionId: claudeSession});
      const linked = `cd ${link} && bunx vitest run test/link.test.ts`;
      const cases = [
        [{...claudeSuccess, tool_input: {command}}, claudeSession, 'unknown', 0, 'test/b.test.ts'],
        [{...claudeFailure, tool_input: {command}}, claudeSession, 'unknown', 1, 'test/b.test.ts'],
        [{...claudeSuccess, tool_input: {command: linked}}, claudeSession, 'unknown', 0, 'test/link.test.ts'],
        [{...cursor, tool_input: {command, cwd: ''}}, cursorSession, 'matched', 0, 'test/b.test.ts'],
        [
          {...terminalUi, toolInput: {command}, toolResponse: {exitCode: 4}},
          terminalUiSession,
          'matched',
          4,
          'test/b.test.ts',
        ],
      ] as const;
      for (const [payload, sessionId, session, exitStatus, target] of cases) {
        expect(yield* captureTestRunFromPayload(home, payload)).toBe(true);
        const newest = (yield* listTestRuns(home, other, sessionId)).at(-1);
        expect(newest).toMatchObject({session, record: {exitStatus, targets: [target]}});
        expect(yield* listTestRuns(home, repo, sessionId)).toEqual([]);
        yield* TestClock.adjust(1);
      }
      expect(yield* listTestRuns(home, other)).toHaveLength(3);
    }),
  );

  it.effect('stores nothing when a leading cd names a missing path or a file', () =>
    Effect.gen(function* () {
      const {fs, path, home, repo} = yield* workspace;
      const file = path.join(repo, 'file');
      yield* fs.writeFileString(file, '');
      const failure = yield* fixture('claude-post-tool-use-failure-bash.json', repo);
      for (const directory of [path.join(repo, 'missing'), file]) {
        // A pytest record is possible from any directory, so only the directory check can refuse it.
        const payload = {...failure, tool_input: {command: `cd ${directory} && pytest`}};
        expect(yield* captureTestRunFromPayload(home, payload)).toBe(false);
      }
      expect(yield* listTestRuns(home, repo)).toEqual([]);
    }),
  );

  it.effect('stores a Cursor capture in its conversation session without a prior boundary', () =>
    Effect.gen(function* () {
      const {home, repo, store} = yield* workspace;
      const success = yield* cursorFixture('cursor-post-tool-use-shell.json', repo);
      const conversationId = String(success.conversation_id);
      expect(yield* captureTestRunFromPayload(home, success)).toBe(true);
      yield* TestClock.adjust(1);
      const {conversation_id: _conversation, session_id: _session, ...withoutSession} = success;
      expect(yield* captureTestRunFromPayload(home, withoutSession)).toBe(true);

      const captures = yield* listTestRuns(home, repo, conversationId);
      expect(EffectArray.map(captures, capture => capture.session)).toEqual(['matched', 'unknown']);
      expect(EffectArray.map(captures, capture => testRunCaptureVerifies(capture))).toEqual([true, false]);
      expect(yield* boundaryMarkers(store)).toHaveLength(1);
    }),
  );

  it.effect('reads explicit exit codes from camelCase Terminal UI payloads', () =>
    Effect.gen(function* () {
      const {home, repo} = yield* workspace;
      const documented = yield* fixture('grok-tui-post-tool-use-documented.json', repo);
      const sessionId = String(documented.sessionId);
      const success = {...documented, toolResponse: {exitCode: 0}};
      const failure = {
        ...documented,
        hookEventName: 'PostToolUseFailure',
        errorMessage: 'Command failed with exit code 2',
      };
      expect(yield* captureTestRunFromPayload(home, success)).toBe(true);
      yield* TestClock.adjust(1);
      expect(yield* captureTestRunFromPayload(home, failure)).toBe(true);
      yield* TestClock.adjust(1);
      const failureExitZero = {...failure, errorMessage: 'Command failed with exit code 0'};
      expect(yield* captureTestRunFromPayload(home, failureExitZero)).toBe(true);
      const {errorMessage, ...failureWithoutMessage} = failure;
      expect(yield* captureTestRunFromPayload(home, failureWithoutMessage)).toBe(false);
      expect(yield* captureTestRunFromPayload(home, {...failureWithoutMessage, error: errorMessage})).toBe(false);
      const stringOutput = {...documented, toolOutput: JSON.stringify({exitCode: 0})};
      expect(yield* captureTestRunFromPayload(home, stringOutput)).toBe(false);

      const captures = yield* listTestRuns(home, repo, sessionId);
      expect(EffectArray.map(captures, capture => [capture.session, capture.record.exitStatus])).toEqual([
        ['matched', 0],
        ['matched', 2],
        ['matched', 'nonzero'],
      ]);
    }),
  );

  it.effect('prunes records and orphaned temporary files older than seven days on read', () =>
    Effect.gen(function* () {
      const {fs, path, home, repo, store} = yield* workspace;
      yield* captureTestRunFromPayload(home, yield* fixture('claude-post-tool-use-bash.json', repo));
      const [record] = EffectArray.filter(yield* listFiles(store), file => EffectString.endsWith('.run.json')(file));
      const orphan = path.join(path.dirname(record), 'boundary.json.0123456789abcdef.tmp');
      yield* fs.writeFileString(orphan, '{}');
      yield* fs.utimes(orphan, 0, 0);
      expect(yield* listTestRuns(home, repo)).toHaveLength(1);
      expect(yield* fs.exists(orphan)).toBe(true);

      yield* TestClock.adjust(TEST_RUN_RETENTION_MILLISECONDS + 1);
      expect(yield* listTestRuns(home, repo)).toEqual([]);
      const remaining = yield* listFiles(store);
      expect(EffectArray.map(remaining, file => path.relative(store, file))).toEqual(['salt']);
    }),
  );

  it.effect('keeps the Stop-hook files of a session until seven days after its last activity', () =>
    Effect.gen(function* () {
      const {fs, home, repo, store} = yield* workspace;
      const open = openTestRunSessionFiles(home, repo, 'session-1', 'read');
      yield* markTestRunSessionBoundary(home, {cwd: repo, sessionId: 'session-1'});
      yield* (yield* open).write('baseline', {version: 1});
      yield* (yield* open).writeOnce('silent', {});
      expect(yield* (yield* open).writeOnce('silent', {}).pipe(Effect.isFailure)).toBe(true);

      // The tests of this layer share one clock.
      const tomorrow = (yield* Clock.currentTimeMillis) / 1_000 + 24 * 60 * 60;
      for (const file of yield* listFiles(store))
        if (EffectString.includes('/prefinish-')(file)) yield* fs.utimes(file, tomorrow, tomorrow);
      yield* TestClock.adjust(TEST_RUN_RETENTION_MILLISECONDS + 1);
      yield* listTestRuns(home, repo);
      expect(yield* (yield* open).read('baseline')).toEqual({version: 1});
      yield* TestClock.adjust('1 day');
      // Only a read of the runs, a write or a session start removes expired files.
      expect(yield* (yield* open).read('baseline')).toEqual({version: 1});
      yield* listTestRuns(home, repo);
      expect(yield* open.pipe(Effect.isFailure)).toBe(true);
    }),
  );

  it.effect('partitions by session boundary and marks unknown-session captures as unable to verify', () =>
    Effect.gen(function* () {
      const {home, repo, store} = yield* workspace;
      const success = yield* fixture('claude-post-tool-use-bash.json', repo);
      const sessionId = String(success.session_id);

      // Before any boundary marker, the capture lands in the unknown partition.
      yield* captureTestRunFromPayload(home, success);
      // Claude SessionStart writes the marker; a payload without a session id stays unknown.
      yield* markTestRunSessionBoundary(home, {cwd: repo, sessionId});
      yield* TestClock.adjust(1);
      yield* captureTestRunFromPayload(home, success);
      yield* TestClock.adjust(1);
      const {session_id: _omitted, ...withoutSession} = success;
      yield* captureTestRunFromPayload(home, withoutSession);

      const matched = yield* listTestRuns(home, repo, sessionId);
      expect(EffectArray.map(matched, capture => capture.session)).toEqual(['unknown', 'matched', 'unknown']);
      expect(EffectArray.map(matched, capture => testRunCaptureVerifies(capture))).toEqual([false, true, false]);
      expect(EffectArray.map(yield* listTestRuns(home, repo, 'another-session'), capture => capture.session)).toEqual([
        'unknown',
        'unknown',
      ]);

      // A capture in the matched session refreshes its marker, so an active session outlives the retention window.
      const sixDays = 6 * 24 * 60 * 60 * 1_000;
      yield* TestClock.adjust(sixDays);
      yield* captureTestRunFromPayload(home, success);
      yield* TestClock.adjust(sixDays);
      yield* captureTestRunFromPayload(home, success);
      const active = yield* listTestRuns(home, repo, sessionId);
      expect(EffectArray.map(active, capture => capture.session)).toEqual(['matched', 'matched']);
      expect(yield* boundaryMarkers(store)).toHaveLength(1);
    }),
  );

  const editMark = {kind: 'edit', path: '/work/checkout-name/src/subject.ts'} as const;
  const fullMark = {address: 'threadnote://user/me/memories/durable/projects/p/fence.md', kind: 'full'} as const;

  it.effect('records a shown note once for each agent and session, with digests only', () =>
    Effect.gen(function* () {
      const {fs, home, repo, store} = yield* workspace;
      const claim = (sessionId: string, agentId: string | undefined, mark: typeof editMark | typeof fullMark) =>
        openShownNotes(home, {sessionId, ...(agentId === undefined ? {} : {agentId})}, 'create').pipe(
          Effect.flatMap(shown => shown.claim(mark, 'edit')),
        );
      const parallel = yield* Effect.all(
        EffectArray.makeBy(6, () => claim('session-1', undefined, editMark)),
        {concurrency: 'unbounded'},
      );
      expect(EffectArray.filter(parallel, won => won)).toHaveLength(1);
      expect(yield* claim('session-1', undefined, fullMark)).toBe(true);
      expect(yield* claim('session-1', undefined, fullMark)).toBe(false);
      expect(yield* claim('session-1', 'agent-private', editMark)).toBe(true);
      expect(yield* claim('session-2', undefined, editMark)).toBe(true);

      const shown = yield* listFiles(store);
      yield* expectNoPrivateBytes(store, [...privateValues(repo), 'subject.ts', 'fence', 'session-1', 'agent-private']);
      for (const file of shown) {
        expect(file).not.toMatch(/subject|fence|session-1|agent-private/u);
        expect((yield* fs.stat(file)).mode & 0o777).toBe(0o600);
      }
      // The marks are not test runs of a worktree.
      expect(yield* listTestRuns(home, repo)).toEqual([]);

      // The main agent of one session can forget its record.
      const has = (sessionId: string, agentId?: string) =>
        openShownNotes(home, {sessionId, ...(agentId === undefined ? {} : {agentId})}, 'read').pipe(
          Effect.flatMap(notes => notes.has(editMark)),
        );
      expect(yield* has('session-1')).toBe(true);
      yield* forgetShownNotes(home, 'session-1');
      expect(yield* has('session-1')).toBe(false);
      expect(yield* claim('session-1', undefined, fullMark)).toBe(true);
      expect(yield* claim('session-1', undefined, editMark)).toBe(true);
      expect(yield* has('session-1', 'agent-private')).toBe(true);
      expect(yield* has('session-2')).toBe(true);
    }),
  );

  it.effect('removes shown notes at a session start, seven days after the last one of their session', () =>
    Effect.gen(function* () {
      const {fs, path, home, repo, store} = yield* workspace;
      // The clock starts at zero, and a file cannot be older than that.
      yield* TestClock.adjust(2 * TEST_RUN_RETENTION_MILLISECONDS);
      const open = openShownNotes(home, {sessionId: 'session-1'}, 'create');
      yield* (yield* open).claim(editMark);
      const [old] = EffectArray.filter(yield* listFiles(store), EffectString.endsWith('.shown'));
      const setAge = (file: string, milliseconds: number) =>
        Effect.gen(function* () {
          const seconds = ((yield* Clock.currentTimeMillis) - milliseconds) / 1_000;
          yield* fs.utimes(file, seconds, seconds);
        });
      // An old mark stays while its session is active, but it does not count, and it can be claimed again.
      yield* setAge(path.dirname(old), 0);
      yield* setAge(old, TEST_RUN_RETENTION_MILLISECONDS + 1_000);
      const start = markTestRunSessionBoundary(home, {cwd: repo, sessionId: 'session-2'});
      yield* start;
      expect(yield* fs.exists(old)).toBe(true);
      expect(yield* (yield* open).has(editMark)).toBe(false);
      yield* setAge(path.dirname(old), 0);
      expect(yield* (yield* open).claim(editMark)).toBe(true);

      yield* setAge(old, TEST_RUN_RETENTION_MILLISECONDS + 1_000);
      yield* setAge(path.dirname(old), TEST_RUN_RETENTION_MILLISECONDS + 1_000);
      // The edit hook waits for its record, so a new mark does not start the cleanup.
      yield* openShownNotes(home, {sessionId: 'session-3'}, 'create').pipe(
        Effect.flatMap(shown => shown.claim(editMark)),
      );
      expect(yield* fs.exists(old)).toBe(true);
      yield* start;
      expect(yield* fs.exists(path.dirname(old))).toBe(false);
      expect(EffectArray.filter(yield* listFiles(store), EffectString.endsWith('.shown'))).toHaveLength(1);
    }),
  );

  it.effect('does not lose a mark to its own failed first try', () =>
    Effect.gen(function* () {
      const {fs, home} = yield* workspace;
      let failed = false;
      // The first write creates the file and then fails, as on a full disk.
      const faulty: FileSystem.FileSystem = {
        ...fs,
        writeFileString: (file, content, options) => {
          if (failed || !EffectString.endsWith('.shown')(file)) return fs.writeFileString(file, content, options);
          failed = true;
          return fs
            .writeFileString(file, '', options)
            .pipe(Effect.andThen(fs.readFileString(`${file}/none`)), Effect.asVoid);
        },
      };
      const refused = yield* openShownNotes(home, {sessionId: 'session-1'}, 'create').pipe(
        Effect.flatMap(shown => shown.claim(editMark)),
        Effect.provideService(FileSystem.FileSystem, faulty),
        Effect.isFailure,
      );
      expect({failed, refused}).toEqual({failed: true, refused: true});
    }),
  );

  it.effect('refuses a symbolic link in place of the record of shown notes', () =>
    Effect.gen(function* () {
      const {fs, path, home, store} = yield* workspace;
      const open = openShownNotes(home, {sessionId: 'session-1'}, 'create');
      yield* (yield* open).claim(editMark);
      const [mark] = EffectArray.filter(yield* listFiles(store), EffectString.endsWith('.shown'));
      const elsewhere = path.join(path.dirname(home), 'elsewhere');
      yield* fs.makeDirectory(elsewhere);
      for (const link of [mark, path.dirname(mark), path.dirname(path.dirname(mark))]) {
        yield* fs.remove(link, {recursive: true});
        yield* fs.symlink(elsewhere, link);
        expect(
          yield* open.pipe(
            Effect.flatMap(shown => shown.claim(editMark)),
            Effect.isFailure,
          ),
        ).toBe(true);
        yield* forgetShownNotes(home, 'session-1');
      }
      expect(yield* fs.readDirectory(elsewhere)).toEqual([]);
    }),
  );

  it.effect('replaces an invalid salt and refuses a symbolic-link store', () =>
    Effect.gen(function* () {
      const {fs, path, home, repo, store} = yield* workspace;
      const success = yield* fixture('claude-post-tool-use-bash.json', repo);
      yield* fs.makeDirectory(store, {recursive: true});
      yield* fs.writeFileString(path.join(store, 'salt'), 'not-a-salt');
      expect(yield* captureTestRunFromPayload(home, success)).toBe(true);
      expect(yield* fs.readFileString(path.join(store, 'salt'))).toMatch(/^[0-9a-f]{64}$/);
      expect(yield* listTestRuns(home, repo)).toHaveLength(1);

      const linkedHome = path.join(path.dirname(home), 'linked-home');
      yield* fs.makeDirectory(linkedHome);
      yield* fs.symlink(store, path.join(linkedHome, TEST_RUN_STORE_DIRECTORY));
      const refused = yield* captureTestRunFromPayload(linkedHome, success).pipe(Effect.result);
      expect(refused._tag).toBe('Failure');
      expect(yield* listTestRuns(linkedHome, repo)).toEqual([]);
      expect(yield* listTestRuns(home, repo)).toHaveLength(1);

      const [record] = EffectArray.filter(yield* listFiles(store), file => EffectString.endsWith('.run.json')(file));
      const partition = path.dirname(record);
      const recordContent = yield* fs.readFileString(record);
      const elsewhere = path.join(path.dirname(home), 'elsewhere');
      yield* fs.makeDirectory(elsewhere);
      yield* fs.remove(partition, {recursive: true});
      yield* fs.symlink(elsewhere, partition);
      const refusedPartition = yield* captureTestRunFromPayload(home, success).pipe(Effect.result);
      expect(refusedPartition._tag).toBe('Failure');
      expect(yield* fs.readDirectory(elsewhere)).toEqual([]);
      yield* fs.writeFileString(path.join(elsewhere, path.basename(record)), recordContent);
      expect(yield* listTestRuns(home, repo)).toEqual([]);
    }),
  );

  it.effect('creates the store with private file and directory modes', () =>
    Effect.gen(function* () {
      const {fs, path, home, repo, store} = yield* workspace;
      const success = yield* fixture('claude-post-tool-use-bash.json', repo);
      yield* markTestRunSessionBoundary(home, {cwd: repo, sessionId: String(success.session_id)});
      yield* captureTestRunFromPayload(home, success);
      yield* captureTestRunFromPayload(home, {...success, session_id: undefined});

      const files = yield* listFiles(store);
      expect(files.length).toBeGreaterThanOrEqual(4);
      for (const file of files) {
        expect((yield* fs.stat(file)).mode & 0o777).toBe(0o600);
        let directory = path.dirname(file);
        while (directory.length >= store.length) {
          expect((yield* fs.stat(directory)).mode & 0o777).toBe(0o700);
          directory = path.dirname(directory);
        }
      }
    }),
  );
});

const boundaryMarkers = (store: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const markers: string[] = [];
    for (const file of yield* listFiles(store)) {
      if (EffectString.endsWith('/boundary.json')(file)) markers.push(`${file}\n${yield* fs.readFileString(file)}`);
    }
    return EffectArray.sort(markers, Order.String);
  });
