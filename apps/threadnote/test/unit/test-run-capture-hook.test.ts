import * as BunServices from '@effect/platform-bun/BunServices';
import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Layer, Order, Path} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import {expect} from 'vitest';
import {cryptoLayer} from '@threadnote/platform/crypto';
import {isJsonObject} from '@threadnote/platform/json';
import {captureTestRunFromPayload, markTestRunSessionBoundary} from '../../src/test_runs/hook.js';
import {
  listTestRuns,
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

const fixture = (name: string, repo: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const parsed: unknown = JSON.parse(yield* fs.readFileString(`${FIXTURES}${name}`));
    if (!isJsonObject(parsed)) throw new Error(`Invalid fixture ${name}`);
    const payload: Readonly<Record<string, unknown>> = {...parsed, cwd: repo};
    return payload;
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
      const {fs, path, home, repo, store} = yield* workspace;
      const payload = {
        ...(yield* fixture('claude-post-tool-use-bash.json', repo)),
        tool_input: {command: 'API_TOKEN=secret123 bunx vitest run test/a.test.ts'},
        tool_response: {stdout: 'OUTPUT-MARKER passed', stderr: '', interrupted: false, isImage: false},
      };
      expect(yield* captureTestRunFromPayload(home, payload)).toBe(true);

      const captures = yield* listTestRuns(home, repo);
      expect(captures).toHaveLength(1);
      expect(EffectArray.sort(EffectRecord.keys(captures[0].record), Order.String)).toEqual([
        'exitStatus',
        'observedAt',
        'runner',
        'targets',
        'wholeSuite',
      ]);
      expect(captures[0].record).toMatchObject({runner: 'vitest', targets: ['test/a.test.ts'], exitStatus: 0});

      const files = yield* listFiles(store);
      for (const file of files) {
        const bytes = yield* fs.readFileString(file);
        for (const forbidden of ['secret123', 'API_TOKEN', 'bunx vitest', 'OUTPUT-MARKER', repo, 'checkout-name']) {
          expect(bytes).not.toContain(forbidden);
        }
        for (const segment of EffectArray.filter(
          EffectString.split('/')(path.relative(store, path.dirname(file))),
          part => part !== '',
        )) {
          expect(segment).toMatch(/^(?:[0-9a-f]{32}|unknown)$/);
        }
      }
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
      expect(statuses).toEqual([0, 1, 'nonzero']);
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
