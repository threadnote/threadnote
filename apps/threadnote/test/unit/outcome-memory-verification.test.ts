import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Option, Path} from 'effect';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import {createMemoryCodeCitation, MEMORY_SCHEMA_VERSION} from '@threadnote/memory/code/citation';
import {formatMemoryDocument, parseMemoryDocument} from '@threadnote/memory/document';
import {memoryOutcomeStatus, type MemoryOutcome} from '@threadnote/memory/outcome';
import {runCommandEffect} from '@threadnote/platform/command';
import {isJsonObject} from '@threadnote/platform/json';
import {deriveRecallEligibilityPolicy} from '@threadnote/recall/eligibility';
import {loadRecallIndexData} from '@threadnote/recall/index';
import {ResourceStore} from '@threadnote/store/resource-store';
import {SystemInfo} from '@threadnote/platform/system';
import {EffectMcpServerRegistry} from '../../src/effect/ai/mcp.js';
import {ApplicationLayer} from '../../src/effect/runtime.js';
import {registerStoreTool} from '../../src/mcp/server/store.js';
import {readRecallCodeRefMemories} from '../../src/recall/code_refs.js';
import {stripPersonalProvenanceForSharedPublication} from '../../src/share/core.js';
import {recognizeTestRun, splitLeadingDirectory} from '../../src/test_runs/recognizer.js';
import {recordTestRun, writeTestRunSessionBoundary, type TestRunExitStatus} from '../../src/test_runs/store.js';
import type {TestRunOutput} from '../../src/test_runs/runner_summary.js';
import {resolveMemoryOutcome} from '../../src/test_runs/outcome_match.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const COMMAND = 'bunx vitest run src/session.test.ts';
const STORED_COMMAND = 'vitest src/session.test.ts';
/** An obviously fake value: no real key format. */
const FAKE = 'not-a-real-value';
const OUTCOME = {attempted: 'Retry', result: 'succeeded', verification: COMMAND};
/** Commands that hold `FAKE`, and what is stored; no text means that the command is not a recognized test run. */
const SECRET_COMMANDS: readonly (readonly [command: string, stored?: string])[] = [
  [`pytest --redis-url redis://:${FAKE}@localhost`],
  [`pytest --dburi=postgresql+psycopg2://u:${FAKE}@h/db tests/test_a.py`],
  [`bun test --pass ${FAKE} src/session.test.ts`],
  [`curl -u a:${FAKE} https://example.test && ${COMMAND}`],
  [`bun test --encryption-key=${FAKE}`],
  [`bun test --token ${FAKE} src/session.test.ts`],
  [`docker run -eKEY=${FAKE}== image`],
  [`curl -H Cookie:${FAKE} example.test`],
  [`cd "$(git rev-parse --show-toplevel)" && AUTH="Bearer ${FAKE}" ${COMMAND}`],
  [`bun test --token \\\n  ${FAKE}`],
  [`pytest https://user:${FAKE}@host/x`],
  [`bazel test @${FAKE}//x`],
  [`NPM_AUTH='${FAKE} with spaces' API_TOKEN=${FAKE} ${COMMAND}`, `${STORED_COMMAND} [arguments omitted]`],
  [`export NPM_AUTH=${FAKE}; ${COMMAND}`, `${STORED_COMMAND} [arguments omitted]`],
  [`bazel test --test_env=NPM_AUTH=${FAKE} //src:session`, 'bazel-test //src:session [arguments omitted]'],
  [`pytest -o addopts=${FAKE} tests/test_a.py`],
  [`bunx vitest run --config ${FAKE}`, 'vitest [arguments omitted]'],
  [`npm test -- ${FAKE}`, 'npm-test-script [arguments omitted]'],
  [`bunx vitest run ${FAKE}`, 'vitest [arguments omitted]'],
  [`bunx vitest run src/session.test.ts ${FAKE}`, `${STORED_COMMAND} [arguments omitted]`],
  [`bunx vitest run src/session.test.ts https://${FAKE}`, `${STORED_COMMAND} [arguments omitted]`],
  [`pytest tests/test_a.py::test_one[${FAKE}]`, 'pytest [arguments omitted]'],
  [`pytest ${FAKE}/../tests/test_a.py`, 'pytest tests/test_a.py [arguments omitted]'],
  [`pytest ${FAKE}::test_one`, 'pytest [arguments omitted]'],
  [`bazel test //${FAKE}/../src:session`, 'bazel-test [arguments omitted]'],
  [`bazel test //src:${FAKE}`, 'bazel-test [arguments omitted]'],
  [`bazel test //${FAKE}/...`, 'bazel-test [arguments omitted]'],
  [`go test ./${FAKE}`, 'go-test [arguments omitted]'],
];

interface HostRequest {
  readonly clientName?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly transport?: 'http' | 'stdio';
}

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-outcome-'}));
  const home = path.join(base, 'home');
  const repo = path.join(base, 'repository');
  yield* fs.makeDirectory(path.join(repo, '.git'), {recursive: true});
  yield* fs.makeDirectory(home);
  for (const file of ['src/session.test.ts', 'src/other.test.ts', 'tests/test_a.py']) {
    yield* fs.makeDirectory(path.dirname(path.join(repo, file)), {recursive: true});
    yield* fs.writeFileString(path.join(repo, file), '');
  }
  const config = {
    account: 'local',
    agentContextHome: home,
    agentId: 'test',
    manifestPath: path.join(home, 'manifest.yaml'),
    user: 'tester',
  };
  yield* fs.writeFileString(config.manifestPath, 'version: 1\nprojects: []\n');
  yield* TestClock.setTime(Date.parse('2026-12-15T10:00:00.000Z'));
  const tick = TestClock.adjust('1 minute');
  const start = (session: string) => Effect.andThen(writeTestRunSessionBoundary(home, repo, session), tick);
  /** Capture a command as the hook does, with its leading `cd`. */
  const run = (
    session: string,
    exitStatus: TestRunExitStatus,
    command = COMMAND,
    compound?: {readonly inexact: true; readonly output?: TestRunOutput},
  ) => {
    const leading = splitLeadingDirectory(command);
    const recognized = recognizeTestRun(leading?.command ?? command, leading?.directory ?? repo, repo)!;
    return Effect.andThen(recordTestRun(home, repo, session, {...recognized, exitStatus, ...compound}), tick);
  };
  const resolve = (result: MemoryOutcome['result'], verification: string | undefined = COMMAND) =>
    resolveMemoryOutcome(home, {attempted: 'Retry the session lease', result, verification}, repo, 'session-a');
  const server = new EffectMcpServerRegistry();
  registerStoreTool(server, config, 'remember_context', 'Store memory.');
  const system = yield* SystemInfo;
  /** Call the tool as an MCP client; the default is Claude Code in session-a. */
  const remember = (input: Readonly<Record<string, unknown>>, host: HostRequest = {}) => {
    const {clientName, sessionId, transport} = {
      clientName: 'claude-code',
      sessionId: 'session-a',
      transport: 'stdio' as const,
      ...host,
    };
    return server
      .invokeTool(
        'remember_context',
        {
          callerCwd: repo,
          kind: 'durable',
          project: 'threadnote',
          text: 'The session lease retry needs a fence.',
          ...input,
        },
        {clientName, transport},
      )
      .pipe(
        Effect.provideService(SystemInfo, {
          ...system,
          environment: () => ({...system.environment(), CLAUDE_CODE_SESSION_ID: sessionId}),
        }),
      );
  };
  const stored = (structured: unknown) =>
    Effect.gen(function* () {
      const uri = isJsonObject(structured) ? structured.memoryUri : undefined;
      if (typeof uri !== 'string') return yield* Effect.die('missing memory URI');
      const content = yield* (yield* ResourceStore).read({home, account: 'local', user: 'tester'}, uri);
      return {content, outcome: parseMemoryDocument(uri, content)?.metadata.outcome, uri};
    });
  const statusAs = (host: HostRequest) =>
    Effect.map(
      Effect.flatMap(remember({outcome: OUTCOME}, host), result => stored(result.structuredContent)),
      statusOf,
    );
  return {config, fs, home, path, remember, repo, resolve, run, start, statusAs, stored};
});

const statusOf = (resolved: {readonly outcome?: MemoryOutcome}) => memoryOutcomeStatus(resolved.outcome);

describe('outcome memory verification', () => {
  effectIt.effect('verifies a claim that the newest matching run of the storing session proves', () =>
    Effect.gen(function* () {
      const {resolve, run, start} = yield* fixture;
      yield* start('session-a');
      yield* run('session-a', 1);
      yield* run('session-a', 0);
      yield* run('session-a', 1, 'bunx vitest run src/other.test.ts');

      expect(yield* resolve('succeeded')).toEqual({
        outcome: {
          attempted: 'Retry the session lease',
          result: 'succeeded',
          verification: {
            command: STORED_COMMAND,
            status: 'verified',
            run: {runner: 'vitest', exitStatus: 0, observedAt: '2026-12-15T10:02:00.000Z'},
          },
        },
      });
      expect(statusOf(yield* resolve('partial'))).toBe('verified');
      expect(statusOf(yield* resolve('failed'))).toBe('reported');
      expect(statusOf(yield* resolve('failed', 'bunx vitest run src/other.test.ts'))).toBe('verified');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('keeps the observed exit status when the newest run contradicts the claim', () =>
    Effect.gen(function* () {
      const {resolve, run, start} = yield* fixture;
      yield* start('session-a');
      yield* run('session-a', 0);
      yield* run('session-a', 'nonzero');

      const resolved = yield* resolve('succeeded');
      expect(resolved.outcome.verification).toMatchObject({status: 'reported', run: {exitStatus: 'nonzero'}});
      expect(resolved.reason).toContain('nonzero');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('lets a run with an unknown exit status contradict a claim, but never prove one', () =>
    Effect.gen(function* () {
      const {resolve, run, start} = yield* fixture;
      yield* start('session-a');
      yield* run('session-a', 'unknown', COMMAND, {inexact: true, output: 'passed'});
      expect((yield* resolve('succeeded')).reason).toContain('no related test run');
      yield* run('session-a', 0);
      yield* run('session-a', 'unknown', COMMAND, {inexact: true, output: 'passed'});
      yield* run('session-a', 'unknown', COMMAND, {inexact: true});
      expect(statusOf(yield* resolve('succeeded'))).toBe('verified');

      yield* run('session-a', 'unknown', COMMAND, {inexact: true, output: 'failed'});
      const contradicted = yield* resolve('succeeded');
      expect(contradicted.outcome.verification).toMatchObject({status: 'reported', run: {exitStatus: 'nonzero'}});
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('reports an outcome without a matching run, a test command or a local checkout', () =>
    Effect.gen(function* () {
      const {home, repo, resolve, run, start} = yield* fixture;
      const input = {attempted: 'Retry', result: 'succeeded', verification: COMMAND} as const;
      expect(statusOf(yield* resolve('succeeded'))).toBe('reported');
      yield* start('session-a');
      yield* run('session-a', 0);

      const unrelated = yield* resolve('succeeded', 'bunx vitest run src/other.test.ts');
      expect(unrelated.outcome.verification).toEqual({command: 'vitest src/other.test.ts', status: 'reported'});
      expect(unrelated.reason).toContain('no related test run');
      const unrecognized = yield* resolve('succeeded', 'echo src/session.test.ts');
      expect(unrecognized.outcome).toEqual({attempted: 'Retry the session lease', result: 'succeeded'});
      expect(unrecognized.reason).toContain('not a recognized test run');
      expect((yield* resolve('succeeded', '')).outcome.verification).toBeUndefined();
      expect(statusOf(yield* resolve('succeeded', `cd ${repo} && ${COMMAND}`))).toBe('verified');
      expect(statusOf(yield* resolve('succeeded', `cd ${home} && ${COMMAND}`))).toBe('reported');
      expect(statusOf(yield* resolveMemoryOutcome(home, input, undefined, 'session-a'))).toBe('reported');
      expect(statusOf(yield* resolveMemoryOutcome(home, input, '/missing/checkout', 'session-a'))).toBe('reported');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('remember_context verifies only with a run of the session that Claude Code names', () =>
    Effect.gen(function* () {
      const {remember, run, start, statusAs} = yield* fixture;
      yield* start('session-a');
      yield* run('session-a', 0);
      yield* start('session-b');
      expect(yield* statusAs({sessionId: 'session-b'})).toBe('reported');
      yield* run('session-b', 0);
      expect(yield* statusAs({sessionId: ' session-b '})).toBe('verified');

      // The other hosts, with or without a variable inherited from a Claude Code shell.
      for (const host of [
        {sessionId: undefined},
        {sessionId: ' '},
        {sessionId: 'session-b', clientName: 'codex-mcp-client'},
        {sessionId: 'session-b', clientName: undefined},
        {sessionId: 'session-b', transport: 'http'},
      ] as const)
        expect(yield* statusAs(host), JSON.stringify(host)).toBe('reported');
      const result = yield* remember({outcome: OUTCOME}, {sessionId: undefined});
      expect(result.structuredContent).toMatchObject({
        outcome: {reason: expect.stringContaining('does not identify the agent session')},
      });
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('remember_context reports when the named session is not the last one seen in the worktree', () =>
    Effect.gen(function* () {
      const {fs, home, path, run, start, statusAs} = yield* fixture;
      yield* run('session-without-marker', 0);
      expect(yield* statusAs({sessionId: 'session-without-marker'})).toBe('reported');
      yield* start('session-a');
      yield* run('session-a', 0);
      expect(yield* statusAs({sessionId: 'session-a'})).toBe('verified');

      // After /clear the MCP process can keep the id of session-a while session-b runs.
      yield* start('session-b');
      expect(yield* statusAs({sessionId: 'session-a'})).toBe('reported');

      yield* run('session-a', 0);
      expect(yield* statusAs({sessionId: 'session-a'})).toBe('verified');
      yield* run('session-without-marker', 1);
      expect(yield* statusAs({sessionId: 'session-a'})).toBe('reported');

      // An equal time is ambiguous too.
      const store = path.join(home, 'test-runs');
      const worktree = path.join(store, yield* onlyPartition(store));
      yield* run('session-a', 0);
      expect(yield* statusAs({sessionId: 'session-a'})).toBe('verified');
      const sessions = EffectArray.filter(yield* fs.readDirectory(worktree), name => name !== 'unknown');
      for (const session of sessions)
        yield* fs.writeFileString(
          path.join(worktree, session, 'boundary.json'),
          JSON.stringify({lastSeenAt: '2026-12-15T11:00:00.000Z'}),
        );
      expect(sessions).toHaveLength(2);
      expect(yield* statusAs({sessionId: 'session-a'})).toBe('reported');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect(
    'remember_context verifies a claim only with a run of the same command',
    () =>
      Effect.gen(function* () {
        const {fs, path, remember, repo, run, start, stored} = yield* fixture;
        for (const file of ['integration/test_db.py', 'src/a/b/c.test.ts', 'test/e2e/BUILD.bazel', 'a/a_test.go']) {
          yield* fs.makeDirectory(path.dirname(path.join(repo, file)), {recursive: true});
          yield* fs.writeFileString(path.join(repo, file), '');
        }
        const other = 'bunx vitest run src/other.test.ts';
        const pair = `${COMMAND} src/other.test.ts`;
        const script = (directory: string) => `cd ${path.join(repo, directory)} && npm test`;
        /** Commands that can execute different tests: neither proves the other, whatever the claim is. */
        const different: readonly (readonly [string, string])[] = [
          ['npx jest --bail src/session.test.ts', 'npx jest'],
          ['bunx vitest run', 'bunx vitest run src/a/b/c.test.ts'],
          ['go test ./...', 'go test -tags integration ./...'],
          ['go test ./...', 'go test -short ./...'],
          ['go test ./...', 'go test -count=0 ./...'],
          ['go test ./...', 'go test -exec true ./...'],
          ['go test ./...', 'go test ./a'],
          ['go test ./a -v ./b', 'go test ./a ./b'],
          ['npx vitest run -- src/session.test.ts', 'npx vitest run src/session.test.ts'],
          ['cargo test --workspace', 'cargo test --workspace --all-features'],
          ['cargo test --workspace', 'cargo test'],
          ['bazel test --test_env=SUITE=smoke //a:t', 'bazel test //a:t'],
          ['bazel test //...', 'bazel test //test/e2e:manual'],
          ["PYTEST_ADDOPTS='-k one' pytest tests/test_a.py", 'pytest tests/test_a.py'],
          ['export PYTEST_ADDOPTS=--collect-only; pytest tests', 'pytest tests'],
          ['pytest', 'pytest integration/test_db.py'],
          ['pytest', 'pytest .'],
          ['pytest tests', 'uv run pytest tests'],
          ['npm test', 'RUN_E2E=1 npm test'],
          ['npm test', 'npm test -- --coverage'],
          ['npm test', script('test/e2e')],
          ["bunx vitest run 'src/**/*.test.ts'", 'bunx vitest run src/a/b/c.test.ts'],
          ['bunx vitest run src', COMMAND],
          [pair, COMMAND],
        ];
        type Runs = readonly (readonly [command: string, exitStatus: TestRunExitStatus])[];
        const cases: (readonly [
          captured: Runs,
          claimed: string,
          result: MemoryOutcome['result'],
          status: 'reported' | 'verified',
          exitStatus: TestRunExitStatus,
        ])[] = EffectArray.flatMap(different, ([left, right]) => [
          [[[left, 0]], right, 'succeeded', 'reported', 0],
          [[[right, 0]], left, 'succeeded', 'reported', 0],
          [[[left, 1]], right, 'failed', 'reported', 1],
        ]);
        cases.push(
          [[[COMMAND, 0]], COMMAND, 'succeeded', 'verified', 0],
          [[[COMMAND, 1]], COMMAND, 'failed', 'verified', 1],
          [[[COMMAND, 1]], COMMAND, 'partial', 'verified', 1],
          [[['bunx vitest run', 0]], COMMAND, 'partial', 'reported', 0],
          [[[pair, 0]], `${other} src/session.test.ts`, 'succeeded', 'verified', 0],
          [[[script('test/e2e'), 0]], script('test/e2e'), 'succeeded', 'verified', 0],
          // An option that only changes the output.
          [[[`${COMMAND} --reporter=verbose`, 0]], COMMAND, 'succeeded', 'verified', 0],
          [
            [['bazel test //test/e2e:manual', 0]],
            'bazel test --test_output=all //test/e2e:manual',
            'succeeded',
            'verified',
            0,
          ],
          // A later related run is passed over, unless it contradicts the claim.
          [
            [
              [COMMAND, 0],
              ['bunx vitest run', 0],
            ],
            COMMAND,
            'succeeded',
            'verified',
            0,
          ],
          [
            [
              [COMMAND, 0],
              ['bunx vitest run', 1],
            ],
            COMMAND,
            'succeeded',
            'reported',
            1,
          ],
          [
            [
              [COMMAND, 0],
              [other, 1],
            ],
            COMMAND,
            'succeeded',
            'verified',
            0,
          ],
          [
            [
              [COMMAND, 1],
              [other, 0],
            ],
            COMMAND,
            'failed',
            'verified',
            1,
          ],
          [
            [
              [COMMAND, 1],
              ['bunx vitest run', 0],
            ],
            COMMAND,
            'failed',
            'reported',
            0,
          ],
          [
            [
              [pair, 0],
              [COMMAND, 1],
            ],
            pair,
            'succeeded',
            'reported',
            1,
          ],
          [
            [
              ['bunx vitest run', 1],
              [COMMAND, 0],
            ],
            COMMAND,
            'succeeded',
            'verified',
            0,
          ],
          [
            [
              ['cargo test --workspace', 0],
              ['cargo test', 1],
            ],
            'cargo test --workspace',
            'succeeded',
            'reported',
            1,
          ],
          [
            [
              ['npm test', 0],
              ['npm test -- --coverage', 1],
            ],
            'npm test',
            'succeeded',
            'reported',
            1,
          ],
          [
            [
              ['pytest tests/test_a.py::test_one', 0],
              ['pytest tests', 1],
            ],
            'pytest tests/test_a.py::test_one',
            'succeeded',
            'reported',
            1,
          ],
          [
            [
              ['bazel test //test/e2e:manual', 0],
              ['bazel test //test/...', 1],
            ],
            'bazel test //test/e2e:manual',
            'succeeded',
            'reported',
            1,
          ],
        );
        for (const [index, [captured, verification, result, status, exitStatus]] of cases.entries()) {
          const sessionId = `session-${index}`;
          yield* start(sessionId);
          for (const [command, exit] of captured) yield* run(sessionId, exit, command);
          const saved = yield* remember({outcome: {attempted: 'Retry', result, verification}}, {sessionId});
          const label = `${JSON.stringify(captured)} -> ${result}: ${verification}`;
          expect(saved.structuredContent, label).toMatchObject({outcome: {status}});
          if (status === 'reported')
            expect(saved.structuredContent, label).toMatchObject({
              outcome: {
                reason: expect.stringMatching(
                  /does not prove exactly this command|run and claim the plain test command|ended with exit status/u,
                ),
              },
            });
          expect((yield* stored(saved.structuredContent)).outcome?.verification, label).toMatchObject({
            status,
            run: {exitStatus},
          });
        }
      }).pipe(provideTestLayer(ApplicationLayer)),
    60_000,
  );

  effectIt.effect('remember_context stores only the runner and existing targets of a command', () =>
    Effect.gen(function* () {
      const {remember, start, stored} = yield* fixture;
      yield* start('session-a');
      for (const [verification, text] of SECRET_COMMANDS) {
        const result = yield* remember({outcome: {...OUTCOME, verification}});
        expect(JSON.stringify(result), verification).not.toContain(FAKE);
        expect(result.structuredContent, verification).toMatchObject({
          outcome: {status: 'reported', reason: expect.any(String)},
        });
        const saved = yield* stored(result.structuredContent);
        expect(saved.content, verification).not.toContain(FAKE);
        expect(saved.outcome, verification).toEqual({
          attempted: 'Retry',
          result: 'succeeded',
          ...(text === undefined ? {} : {verification: {command: text, status: 'reported'}}),
        });
      }
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('stores target names that exist in the worktree and no link out of it', () =>
    Effect.gen(function* () {
      const {fs, home, path, repo, resolve} = yield* fixture;
      yield* fs.writeFileString(path.join(home, 'outside.test.ts'), '');
      yield* fs.symlink(home, path.join(repo, 'linked'));
      for (const [command, text] of [
        ['pytest tests/test_a.py::TestA::test_one', 'pytest tests/test_a.py::TestA::test_one'],
        ['pytest tests', 'pytest tests'],
        ['bazel test //src/...', 'bazel-test //src/...'],
        ['bazel test //:all', 'bazel-test //:all'],
        ['bazel test //src/session.test.ts:a', 'bazel-test [arguments omitted]'],
        ['bazel test //...', 'bazel-test'],
        ['go test ./src/... ./missing', 'go-test src/... [arguments omitted]'],
        ['go test', 'go-test .'],
        ["bunx vitest run 'src/**/*.test.ts'", 'vitest [arguments omitted]'],
        ['bunx vitest run linked/outside.test.ts', 'vitest [arguments omitted]'],
        ['pytest .', 'pytest [arguments omitted]'],
      ])
        expect((yield* resolve('succeeded', command)).outcome.verification?.command, command).toBe(text);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('remember_context stores a verified outcome and clears it with a replacement', () =>
    Effect.gen(function* () {
      const {remember, run, start, stored} = yield* fixture;
      yield* start('session-a');
      yield* run('session-a', 0);

      const result = yield* remember({
        topic: 'session-lease',
        outcome: {attempted: `Retry\nstatus: archived password=${FAKE}`, result: 'succeeded', verification: COMMAND},
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({outcome: {status: 'verified'}});
      const first = yield* stored(result.structuredContent);
      expect(first.content).not.toContain(FAKE);
      expect(first.outcome).toMatchObject({
        attempted: 'Retry status: archived password=[REDACTED]',
        verification: {
          command: STORED_COMMAND,
          status: 'verified',
          run: {runner: 'vitest', exitStatus: 0},
        },
      });

      const replaced = yield* remember({topic: 'session-lease', replaceUri: first.uri});
      expect(replaced.structuredContent).toMatchObject({clearedOutcome: true});
      expect((yield* stored(replaced.structuredContent)).outcome).toBeUndefined();
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('remember_context explains a command that can never be verified without its text', () =>
    Effect.gen(function* () {
      const {remember, run, start} = yield* fixture;
      const verification = `API_TOKEN=${FAKE} ${COMMAND}`;
      yield* start('session-a');
      yield* run('session-a', 0, verification);
      const result = yield* remember({outcome: {...OUTCOME, verification}});
      expect(result.structuredContent).toMatchObject({
        outcome: {status: 'reported', reason: expect.stringContaining('run and claim the plain test command')},
      });
      expect(JSON.stringify(result)).not.toContain('session.test.ts');
      expect(JSON.stringify(result)).not.toContain(FAKE);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('remember_context does not verify with a record that has no inexact field', () =>
    Effect.gen(function* () {
      const {fs, home, path, run, start, statusAs} = yield* fixture;
      yield* start('session-a');
      yield* run('session-a', 0);
      expect(yield* statusAs({})).toBe('verified');
      const store = path.join(home, 'test-runs');
      const worktree = path.join(store, yield* onlyPartition(store));
      const session = path.join(worktree, yield* onlyPartition(worktree));
      const record = Option.getOrThrow(
        EffectArray.findFirst(yield* fs.readDirectory(session), EffectString.endsWith('.run.json')),
      );
      const file = path.join(session, record);
      const content = yield* fs.readFileString(file);
      expect(content).toContain('"inexact":false,');
      yield* fs.writeFileString(file, EffectString.replace('"inexact":false,', '')(content));
      expect(yield* statusAs({})).toBe('reported');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('remember_context saves an unmatched outcome as reported and refuses it for other kinds', () =>
    Effect.gen(function* () {
      const {remember, start, stored} = yield* fixture;
      yield* start('session-a');
      const outcome = {attempted: 'Retry', result: 'succeeded', verification: COMMAND};

      const result = yield* remember({topic: 'session-lease', outcome});
      expect(result.structuredContent).toMatchObject({outcome: {status: 'reported', reason: expect.any(String)}});
      expect((yield* stored(result.structuredContent)).outcome?.verification?.status).toBe('reported');

      const handoff = yield* remember({kind: 'handoff', topic: 'session-lease', outcome});
      expect(handoff.isError).toBe(true);
      const oversized = yield* remember({
        outcome: {...outcome, verification: `${COMMAND} ${EffectString.repeat(1_000)('a')}`},
      });
      expect(oversized.isError).toBe(true);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('remember_context saves a reported outcome when the captured runs cannot be read', () =>
    Effect.gen(function* () {
      const {fs, home, path, remember, run, start, stored} = yield* fixture;
      yield* start('session-a');
      yield* run('session-a', 0);
      const store = path.join(home, 'test-runs');
      const worktree = path.join(store, yield* onlyPartition(store));
      yield* fs.writeFileString(path.join(worktree, 'unknown'), 'not a directory');

      const result = yield* remember({outcome: {attempted: 'Retry', result: 'succeeded', verification: COMMAND}});
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        outcome: {status: 'reported', reason: 'the captured test runs could not be read'},
      });
      expect((yield* stored(result.structuredContent)).outcome?.verification?.status).toBe('reported');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('remember_context verifies nothing when a part of the store that decides is a symbolic link', () =>
    Effect.gen(function* () {
      const {fs, home, path, run, start, statusAs} = yield* fixture;
      yield* start('session-a');
      yield* run('session-a', 0);
      const store = path.join(home, 'test-runs');
      const worktree = path.join(store, yield* onlyPartition(store));
      const session = path.join(worktree, yield* onlyPartition(worktree));
      const sibling = path.join(worktree, EffectString.repeat(32)('a'));
      const elsewhere = path.join(home, 'elsewhere');
      yield* fs.makeDirectory(elsewhere);
      yield* fs.writeFileString(
        path.join(elsewhere, 'boundary.json'),
        JSON.stringify({lastSeenAt: '2026-12-15T09:59:00.000Z'}),
      );
      for (const [target, link] of [
        [elsewhere, sibling],
        [elsewhere, path.join(worktree, 'unknown')],
        [path.join(elsewhere, 'missing'), path.join(session, '999999999999999-a.run.json')],
      ]) {
        expect(yield* statusAs({}), link).toBe('verified');
        yield* fs.symlink(target, link);
        expect(yield* statusAs({}), link).toBe('reported');
        yield* fs.remove(link);
      }
      yield* fs.makeDirectory(sibling);
      yield* fs.symlink(path.join(elsewhere, 'boundary.json'), path.join(sibling, 'boundary.json'));
      expect(yield* statusAs({})).toBe('reported');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('gives a new agent the verified outcome of an earlier session before a note on the same file', () =>
    Effect.gen(function* () {
      const {config, home, remember, repo, run, start, stored} = yield* fixture;
      yield* runCommandEffect('git', ['init', '-q', repo]);
      yield* start('session-a');
      yield* run('session-a', 0);
      const result = yield* remember({
        topic: 'z-session-lease',
        outcome: {attempted: 'Fence the retry', result: 'succeeded', verification: COMMAND},
      });
      const saved = yield* stored(result.structuredContent);
      const record = parseMemoryDocument(saved.uri, saved.content)!;
      const shared = stripPersonalProvenanceForSharedPublication(saved.content);
      expect(parseMemoryDocument(saved.uri, shared)?.metadata.outcome).toEqual(saved.outcome);

      const identity = yield* resolveRepositoryIdentity(repo);
      const citation = createMemoryCodeCitation({
        extractorSet: 'test',
        fileContentHash: {algorithm: 'sha256', value: EffectString.repeat(64)('a')},
        path: 'src/session.ts',
        repositoryId: identity.repositoryId,
        repositoryIdentityKind: 'local',
        sourceCommit: EffectString.repeat(40)('b'),
        sourceDirty: false,
        sourceSnapshotId: `cgsn_${EffectString.repeat(40)('c')}`,
        target: {kind: 'file'},
        version: 1,
      });
      const cited = {...record.metadata, codeCitations: [citation], schemaVersion: MEMORY_SCHEMA_VERSION};
      const noteUri = EffectString.replace('z-session-lease', 'a-note')(saved.uri);
      yield* (yield* ResourceStore).mutate({home, account: 'local', user: 'tester'}, [
        {
          type: 'write',
          uri: saved.uri,
          options: {mode: 'replace'},
          content: formatMemoryDocument('MEMORY', cited, record.body),
        },
        {
          type: 'write',
          uri: noteUri,
          options: {mode: 'create'},
          content: formatMemoryDocument(
            'MEMORY',
            {...cited, memoryId: undefined, outcome: undefined, topic: 'a-note'},
            'A note.',
          ),
        },
      ]);
      yield* loadRecallIndexData(config, {forceRefresh: true, includeInactive: false, query: 'session'});

      yield* start('session-b');
      const recalled = yield* readRecallCodeRefMemories(config, {
        callerCwd: repo,
        codeRefs: ['src/session.ts'],
        eligibility: deriveRecallEligibilityPolicy({explicitProject: 'threadnote', originalQuery: ''}),
        includeInactive: false,
      });
      expect(recalled).toEqual({uris: [saved.uri, noteUri], warnings: []});
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});

const onlyPartition = (directory: string) =>
  Effect.gen(function* () {
    const names = yield* (yield* FileSystem.FileSystem).readDirectory(directory);
    return Option.getOrThrow(EffectArray.findFirst(names, name => /^[0-9a-f]{32}$/u.test(name)));
  });
