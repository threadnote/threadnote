import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Option, Path, Stdio, Stream} from 'effect';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import {createMemoryCodeCitation, MEMORY_SCHEMA_VERSION} from '@threadnote/memory/code/citation';
import {formatMemoryDocument, parseMemoryDocument} from '@threadnote/memory/document';
import type {MemoryOutcome} from '@threadnote/memory/outcome';
import {runCommandEffect} from '@threadnote/platform/command';
import {redactCommandText} from '@threadnote/platform/scrubber';
import {isJsonObject} from '@threadnote/platform/json';
import {deriveRecallEligibilityPolicy} from '@threadnote/recall/eligibility';
import {loadRecallIndexData} from '@threadnote/recall/index';
import {ResourceStore} from '@threadnote/store/resource-store';
import {SystemInfo} from '@threadnote/platform/system';
import {runCursorHook} from '../../src/cursor/hook_runner.js';
import {captureConsole} from '../../src/effect/console.js';
import {EffectMcpServerRegistry} from '../../src/effect/ai/mcp.js';
import {ApplicationLayer} from '../../src/effect/runtime.js';
import {registerStoreTool} from '../../src/mcp/server/store.js';
import {readRecallCodeRefMemories} from '../../src/recall/code_refs.js';
import {stripPersonalProvenanceForSharedPublication} from '../../src/share/core.js';
import {captureTestRunFromPayload, markTestRunSessionBoundary} from '../../src/test_runs/hook.js';
import {recognizeTestRun} from '../../src/test_runs/recognizer.js';
import {
  listStoringSessionTestRuns,
  recordTestRun,
  testRunSessionActive,
  writeTestRunSessionBoundary,
  type TestRunExitStatus,
} from '../../src/test_runs/store.js';
import {resolveMemoryOutcome, testRunCoversOutcome} from '../../src/test_runs/outcome_match.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const COMMAND = 'bunx vitest run src/session.test.ts';
/** An obviously fake value: no real key format. */
const FAKE = 'not-a-real-value';
const UNREADABLE_COMMANDS = [
  `cd "$(git rev-parse --show-toplevel)" && AUTH_HEADER="Bearer ${FAKE}" bunx vitest run a.test.ts`,
  `bun test --token \\\n  ${FAKE}`,
];

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-outcome-'}));
  const home = path.join(base, 'home');
  const repo = path.join(base, 'repository');
  yield* fs.makeDirectory(path.join(repo, '.git'), {recursive: true});
  yield* fs.makeDirectory(home);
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
  const run = (session: string, exitStatus: TestRunExitStatus, command = COMMAND) =>
    Effect.andThen(recordTestRun(home, repo, session, {...recognizeTestRun(command, repo, repo)!, exitStatus}), tick);
  const resolve = (result: MemoryOutcome['result'], verification: string | undefined = COMMAND) =>
    resolveMemoryOutcome(home, {attempted: 'Retry the session lease', result, verification}, repo);
  const server = new EffectMcpServerRegistry();
  registerStoreTool(server, config, 'remember_context', 'Store memory.');
  const remember = (input: Readonly<Record<string, unknown>>) =>
    server.invokeTool('remember_context', {
      callerCwd: repo,
      kind: 'durable',
      project: 'threadnote',
      text: 'The session lease retry needs a fence.',
      ...input,
    });
  const stored = (structured: unknown) =>
    Effect.gen(function* () {
      const uri = isJsonObject(structured) ? structured.memoryUri : undefined;
      if (typeof uri !== 'string') return yield* Effect.die('missing memory URI');
      const content = yield* (yield* ResourceStore).read({home, account: 'local', user: 'tester'}, uri);
      return {content, outcome: parseMemoryDocument(uri, content)?.metadata.outcome, uri};
    });
  return {config, fs, home, path, remember, repo, resolve, run, start, stored};
});

const statusOf = (resolved: {readonly outcome: MemoryOutcome}) => resolved.outcome.verification?.status;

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
            command: COMMAND,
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

  effectIt.effect('reports an outcome without a matching run, a test command or a local checkout', () =>
    Effect.gen(function* () {
      const {home, repo, resolve, run, start} = yield* fixture;
      const input = {attempted: 'Retry', result: 'succeeded', verification: COMMAND} as const;
      expect(statusOf(yield* resolve('succeeded'))).toBe('reported');
      yield* start('session-a');
      yield* run('session-a', 0);

      for (const command of ['bunx vitest run src/other.test.ts', 'bunx vitest run', 'echo src/session.test.ts']) {
        const resolved = yield* resolve('succeeded', command);
        expect(resolved.outcome.verification, command).toEqual({command, status: 'reported'});
        expect(resolved.reason, command).toBeDefined();
      }
      expect((yield* resolve('succeeded', '')).outcome.verification).toBeUndefined();
      expect(statusOf(yield* resolve('succeeded', `cd ${repo} && ${COMMAND}`))).toBe('verified');
      expect(statusOf(yield* resolve('succeeded', `cd ${home} && ${COMMAND}`))).toBe('reported');
      expect(statusOf(yield* resolveMemoryOutcome(home, input, undefined))).toBe('reported');
      expect(statusOf(yield* resolveMemoryOutcome(home, input, '/missing/checkout'))).toBe('reported');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('does not verify with a run of an earlier session in the same worktree', () =>
    Effect.gen(function* () {
      const {home, repo, resolve, run, start} = yield* fixture;
      yield* start('session-a');
      yield* run('session-a', 0);
      expect(statusOf(yield* resolve('succeeded'))).toBe('verified');

      yield* start('session-b');
      expect(yield* listStoringSessionTestRuns(home, repo)).toEqual([]);
      expect(statusOf(yield* resolve('succeeded'))).toBe('reported');
      yield* run('session-b', 0);
      expect(statusOf(yield* resolve('succeeded'))).toBe('verified');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('reports when a second session was seen since the latest session started', () =>
    Effect.gen(function* () {
      const {home, repo, resolve, run, start} = yield* fixture;
      yield* start('session-a');
      yield* start('session-b');
      yield* run('session-a', 0);
      yield* run('session-b', 0);

      expect(yield* listStoringSessionTestRuns(home, repo)).toBeUndefined();
      expect(statusOf(yield* resolve('succeeded'))).toBe('reported');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('does not identify a session by a marker without a start next to another session', () =>
    Effect.gen(function* () {
      const {fs, home, path, repo, run, start} = yield* fixture;
      yield* start('session-a');
      const worktree = path.join(home, 'test-runs', yield* onlyPartition(path.join(home, 'test-runs')));
      const marker = path.join(worktree, yield* onlyPartition(worktree), 'boundary.json');
      yield* fs.writeFileString(marker, `${JSON.stringify({lastSeenAt: '2026-12-15T10:00:30.000Z'})}\n`);
      yield* run('session-a', 0);
      expect(yield* listStoringSessionTestRuns(home, repo)).toHaveLength(1);

      yield* start('session-b');
      yield* run('session-a', 0);
      expect(yield* listStoringSessionTestRuns(home, repo)).toBeUndefined();
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('never verifies with a run of an unknown session', () =>
    Effect.gen(function* () {
      const {home, repo, resolve, run} = yield* fixture;
      yield* run('session-without-marker', 0);
      expect(yield* listStoringSessionTestRuns(home, repo)).toBeUndefined();
      expect(statusOf(yield* resolve('succeeded'))).toBe('reported');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('does not verify with the only marked session when another session captures without a marker', () =>
    Effect.gen(function* () {
      const {home, repo, resolve} = yield* fixture;
      const capture = (session_id: string, event: Readonly<Record<string, unknown>>) =>
        captureTestRunFromPayload(home, {
          session_id,
          cwd: repo,
          tool_name: 'Bash',
          tool_input: {command: `cd ${repo} && ${COMMAND}`},
          ...event,
        }).pipe(Effect.tap(() => TestClock.adjust('1 minute')));
      const failed = {hook_event_name: 'PostToolUseFailure', error: 'Exit code 1', is_interrupt: false};
      const passed = {hook_event_name: 'PostToolUse', tool_response: {stdout: '', stderr: '', interrupted: false}};

      // A run without a marker before the session started does not make the session ambiguous.
      expect(yield* capture('session-b', failed)).toBe(true);
      yield* markTestRunSessionBoundary(home, {cwd: repo, sessionId: 'session-a'});
      yield* TestClock.adjust('1 minute');
      expect(yield* capture('session-a', passed)).toBe(true);
      expect(statusOf(yield* resolve('succeeded'))).toBe('verified');

      expect(yield* capture('session-b', failed)).toBe(true);
      expect(yield* listStoringSessionTestRuns(home, repo)).toBeUndefined();
      expect(statusOf(yield* resolve('succeeded'))).toBe('reported');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a new Cursor conversation does not inherit the run of the previous one', () =>
    Effect.gen(function* () {
      const {config, home, repo, resolve} = yield* fixture;
      const system = yield* SystemInfo;
      const startConversation = (conversation: string) =>
        captureConsole(
          runCursorHook(config, 'sessionStart').pipe(
            Effect.provideService(SystemInfo, {...system, stdinIsTTY: false}),
            provideTestLayer(
              Stdio.layerTest({
                stdin: Stream.make(
                  new TextEncoder().encode(
                    JSON.stringify({
                      conversation_id: conversation,
                      session_id: conversation,
                      hook_event_name: 'sessionStart',
                      workspace_roots: [repo],
                    }),
                  ),
                ),
              }),
            ),
          ),
        ).pipe(Effect.tap(() => TestClock.adjust('1 minute')));
      const capture = captureTestRunFromPayload(home, {
        conversation_id: 'conversation-a',
        hook_event_name: 'postToolUse',
        tool_name: 'Shell',
        tool_input: {command: COMMAND, cwd: repo},
        tool_output: '{"output":"","exitCode":0}',
      });

      yield* startConversation('conversation-a');
      // Cursor does not report the directory of every call, so a start alone cannot say that no test ran.
      expect(yield* testRunSessionActive(home, repo, 'conversation-a')).toBe(false);
      expect(yield* capture).toBe(true);
      yield* TestClock.adjust('1 minute');
      yield* startConversation('conversation-a');
      expect(yield* testRunSessionActive(home, repo, 'conversation-a')).toBe(true);
      expect(statusOf(yield* resolve('succeeded'))).toBe('verified');

      yield* startConversation('conversation-b');
      expect(yield* listStoringSessionTestRuns(home, repo)).toEqual([]);
      expect(statusOf(yield* resolve('succeeded'))).toBe('reported');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt('covers targets by equality, by inclusion and by a whole-suite run only', () => {
    const covers = (captured: string, command: string, scope = {}) =>
      testRunCoversOutcome(
        recognizeTestRun(captured, '/repo', '/repo')!,
        recognizeTestRun(command, '/repo', '/repo')!,
        scope,
      );
    for (const [captured, command] of [
      ['bunx vitest run src', COMMAND],
      ['bunx vitest run', COMMAND],
      ['bunx vitest run', 'bunx vitest run'],
      ['bunx vitest run src/a.test.ts src/session.test.ts', COMMAND],
      ['bazel test //packages/memory:test', 'bazel test //packages/memory:test'],
      ['pytest tests/test_a.py::test_one', 'pytest tests/test_a.py::test_one'],
    ])
      expect(covers(captured, command), `${captured} -> ${command}`).toBe(true);
    for (const [captured, command] of [
      [COMMAND, 'bunx vitest run'],
      [COMMAND, 'bunx vitest run src/a.test.ts src/session.test.ts'],
      [COMMAND, 'bunx jest src/session.test.ts'],
      ['bunx vitest run', 'bunx vitest run src/session.ts'],
      ['pytest tests/test_a.py::test_one', 'pytest tests/test_a.py'],
    ])
      expect(covers(captured, command), `${captured} -> ${command}`).toBe(false);
    expect(covers('bunx vitest run', COMMAND, {vitest: {source: 'inferred'}})).toBe(false);
  });

  effectIt('redacts environment values and credential flags in a stored command', () => {
    for (const [command, stored] of [
      [`NPM_AUTH=${FAKE} bun test`, 'NPM_AUTH=[REDACTED] bun test'],
      [`export NPM_AUTH='${FAKE} with spaces'; bun test`, 'export NPM_AUTH=[REDACTED]; bun test'],
      [`A[0]=${FAKE} B+="a"'${FAKE}' bun test`, 'A[0]=[REDACTED] B+=[REDACTED] bun test'],
      [`bazel test --test_env=NPM_AUTH=${FAKE} //a:b`, 'bazel test --test_env=NPM_AUTH=[REDACTED] //a:b'],
      [`docker run -eNAME=${FAKE} -e OTHER=${FAKE} image`, 'docker run -eNAME=[REDACTED] -e OTHER=[REDACTED] image'],
      [`bun test --token ${FAKE} a.test.ts`, 'bun test --token [REDACTED] a.test.ts'],
      [`bun test --token --password ${FAKE}`, 'bun test --token [REDACTED] [REDACTED]'],
      [`bun test --api-key="a ${FAKE}"`, 'bun test --api-key=[REDACTED]'],
      [`curl -H "Authorization: Basic ${FAKE}" x | jq`, 'curl -H [REDACTED] x | jq'],
      [`curl -H 'Cookie: ${FAKE}' x`, 'curl -H [REDACTED] x'],
      [`bash -c "NPM_AUTH='a ${FAKE}' bun test"`, 'bash -c NPM_AUTH=[REDACTED]'],
      [`bash -c "bun test --token ${FAKE} A=b"`, 'bash -c [REDACTED]'],
      [`bun test '--url=token:${FAKE}=b'`, 'bun test [REDACTED]'],
    ])
      expect(redactCommandText(command), command).toBe(stored);
    for (const command of [
      ...UNREADABLE_COMMANDS,
      `NPM_AUTH="${FAKE} never closed`,
      `$env:A = '${FAKE}'`,
      `A=<(echo ${FAKE}) bun test`,
      `A=(x ${FAKE}) bun test`,
      `: ${'$'}{A:=${FAKE}}; bun test`,
      `NPM_AUTH=a\\ ${FAKE} bun test`,
      `NPM_AUTH=$(printf "%s" "${FAKE} x") bun test`,
      `NPM_AUTH=\`echo ${FAKE}\` bun test`,
      `bash -c $'NPM_AUTH=\\'a ${FAKE}\\' bun test'`,
      `cat <<< ${FAKE}`,
      `bun test --token ${FAKE}`,
    ])
      expect(redactCommandText(command), command).toBe('[REDACTED]');
    const plain = `bunx vitest run --config=vitest.ci.config.ts --passWithNoTests 'src/a b.test.ts' src/auth.test.ts && go test -run=TestX ./...`;
    expect(redactCommandText(`\n${plain}\n`)).toBe(plain);
  });

  effectIt.effect('remember_context stores no part of a command that the redaction cannot read', () =>
    Effect.gen(function* () {
      const {remember, start, stored} = yield* fixture;
      yield* start('session-a');
      for (const verification of [...UNREADABLE_COMMANDS, `bazel test --test_env=NPM_AUTH=${FAKE} //a:b`]) {
        const outcome = {attempted: 'Retry', result: 'succeeded', verification};
        const saved = yield* stored((yield* remember({outcome})).structuredContent);
        expect(saved.outcome?.verification?.command, verification).toContain('[REDACTED]');
        expect(saved.content, verification).not.toContain(FAKE);
      }
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('remember_context stores a verified outcome without the environment values', () =>
    Effect.gen(function* () {
      const {remember, run, start, stored} = yield* fixture;
      const command = `NPM_AUTH='${FAKE} with spaces' API_TOKEN=${FAKE} ${COMMAND}`;
      yield* start('session-a');
      yield* run('session-a', 0, command);

      const result = yield* remember({
        topic: 'session-lease',
        outcome: {attempted: `Retry\nstatus: archived password=${FAKE}`, result: 'succeeded', verification: command},
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({outcome: {status: 'verified'}});
      const first = yield* stored(result.structuredContent);
      expect(first.content).not.toContain(FAKE);
      expect(first.outcome).toMatchObject({
        attempted: 'Retry status: archived password=[REDACTED]',
        verification: {
          command: `NPM_AUTH=[REDACTED] API_TOKEN=[REDACTED] ${COMMAND}`,
          status: 'verified',
          run: {runner: 'vitest', exitStatus: 0},
        },
      });

      const replaced = yield* remember({topic: 'session-lease', replaceUri: first.uri});
      expect(replaced.structuredContent).toMatchObject({clearedOutcome: true});
      expect((yield* stored(replaced.structuredContent)).outcome).toBeUndefined();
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
      const partition = path.join(store, yield* onlyPartition(store));
      yield* fs.remove(partition, {recursive: true});
      yield* fs.writeFileString(partition, 'not a directory');

      const result = yield* remember({outcome: {attempted: 'Retry', result: 'succeeded', verification: COMMAND}});
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        outcome: {status: 'reported', reason: 'the captured test runs could not be read'},
      });
      expect((yield* stored(result.structuredContent)).outcome?.verification?.status).toBe('reported');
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
