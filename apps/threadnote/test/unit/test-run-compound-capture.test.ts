import * as BunServices from '@effect/platform-bun/BunServices';
import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Layer, Path} from 'effect';
import * as EffectString from 'effect/String';
import {expect} from 'vitest';
import {cryptoLayer} from '@threadnote/platform/crypto';
import {captureTestRunFromPayload} from '../../src/test_runs/hook.js';
import {recognizeTestRun, splitLeadingDirectory} from '../../src/test_runs/recognizer.js';
import {listTestRuns} from '../../src/test_runs/store.js';

const layer = cryptoLayer.pipe(Layer.provideMerge(BunServices.layer));
const FIXTURE = new URL('../fixtures/test-run-hook/agent-vitest-commands.json', import.meta.url).pathname;

interface Call {
  readonly command: string;
  readonly stdout?: string;
  readonly stderr?: string;
  /** A failed call: `Exit code N` and the output. */
  readonly error?: string;
  readonly returnCodeInterpretation?: string;
}

const claudePayload = (cwd: string, {command, error, ...response}: Call) => ({
  cwd,
  tool_name: 'Bash',
  tool_input: {command},
  ...(error === undefined
    ? {hook_event_name: 'PostToolUse', tool_response: {stdout: '', stderr: '', interrupted: false, ...response}}
    : {hook_event_name: 'PostToolUseFailure', error, is_interrupt: false}),
});

/** Captures Claude calls, each with its own store. `/repo` and `/other` are worktrees; commands start in `/repo`. */
const workspace = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'test-run-compound-'}));
  const [repo, other] = [path.join(base, 'repo'), path.join(base, 'other')];
  for (const directory of [
    path.join(repo, '.git'),
    path.join(repo, 'packages/vite/src/node'),
    path.join(other, '.git'),
  ])
    yield* fs.makeDirectory(directory, {recursive: true});
  let calls = 0;
  const capture = Effect.fn(function* (payload: unknown) {
    calls += 1;
    const home = path.join(base, `home-${calls}`);
    const stored = yield* captureTestRunFromPayload(home, payload);
    const runs = [...(yield* listTestRuns(home, repo)), ...(yield* listTestRuns(home, other))];
    expect(runs).toHaveLength(stored ? 1 : 0);
    return runs[0]?.record;
  });
  const local = (command: string) =>
    EffectString.replace(/(^|[\s"])\/(repo|other)(?=[\s/;"]|$)/gu, `$1${base}/$2`)(command);
  return {
    capture,
    other,
    repo,
    local,
    run: (call: Call) => capture(claudePayload(repo, {...call, command: local(call.command)})),
  };
});

const NODE = 'packages/vite/src/node';
const TESTS = `${NODE}/__tests__`;
const BUILD = `${TESTS}/build.spec.ts`;

/** The expected record of each recorded agent call: its targets and what its output says, or no record. */
const AGENT_CALLS: readonly (readonly [targets: readonly string[], output?: 'failed' | 'passed'] | undefined)[] = [
  [[`${TESTS}/plugins/asset.spec.ts`, `${TESTS}/plugins/css.spec.ts`, BUILD], 'passed'],
  [[BUILD]],
  // `sed` failed before `&&`.
  undefined,
  [[BUILD, `${TESTS}/plugins`], 'failed'],
  // `-t` runs a part of the file, here and in 5, 7, 14 and 15.
  undefined,
  undefined,
  [[NODE], 'failed'],
  undefined,
  // `git diff` after the run prints file text.
  [[NODE]],
  [[BUILD, `${TESTS}/plugins/css.spec.ts`]],
  [[BUILD]],
  [[BUILD]],
  // Two runs: the last one, without a summary of its own.
  [[BUILD]],
  [[BUILD], 'failed'],
  undefined,
  undefined,
  [[TESTS]],
  [[BUILD], 'failed'],
  [[TESTS]],
  [[TESTS]],
  // The runner starts in `packages/vite`.
  [[`${TESTS}/plugins`]],
];

const SUMMARY = ' Test Files  2 passed (2)\n      Tests  9 passed (9)\n   Start at  10:00:00\n   Duration  1s\n';
const FAILED = ' Test Files  1 failed | 1 passed (2)\n      Tests  9 passed (9)\n   Start at  10:00:00\n';
const JEST = 'Test Suites: 1 skipped, 2 passed, 2 of 3 total\nTests:       9 passed, 9 total\nSnapshots:   0 total\n';
const V = 'npx vitest run a.test.ts';

/** `unread` is a record without an output result. */
type Expected = 'failed' | 'none' | 'passed' | 'unread';

const CASES: readonly (readonly [expected: Expected, call: Call])[] = [
  // The summary belongs to the runner and is complete.
  ['passed', {command: `${V} 2>&1 | tail -15`, stdout: `x\n${SUMMARY}`}],
  [
    'passed',
    {
      command: `${V} | cat; git status --short`,
      stdout: `\u001b[2m Test Files \u001b[22m${EffectString.slice(12)(SUMMARY)}`,
    },
  ],
  ['failed', {command: `${V} | tail; git diff --stat`, error: `Exit code 1\n${FAILED}`}],
  ['failed', {command: `${V} | grep "Tests "`, stdout: '      Tests  1 failed | 8 passed (9)\n'}],
  ['passed', {command: 'npx jest a.test.ts 2>&1 | tail', stdout: `${JEST}Time:        1.2 s\n`}],
  ['failed', {command: 'npx jest a.test.ts | cat', stderr: 'Tests:       1 failed, 8 passed, 9 total\n'}],
  // A filter or the output hides or shows a failure.
  ['unread', {command: `${V} | grep "Tests "`, stdout: '      Tests  9 passed (9)\n'}],
  ['unread', {command: `${V} | head -50`, stdout: SUMMARY}],
  [
    'failed',
    {command: `${V} | tail`, stdout: EffectString.replace('   Start', '     Errors  1 error\n   Start')(SUMMARY)},
  ],
  [
    'unread',
    {command: `${V} | tail`, stdout: EffectString.replace('   Start', '      Leaks  1 leak\n   Start')(SUMMARY)},
  ],
  ['unread', {command: `${V} | tail -2`, stdout: '   Start at  10:00:00\n   Duration  1s\n'}],
  ['unread', {command: `${V} | tail`, stdout: EffectString.replace(/\d passed/gu, '0 passed')(SUMMARY)}],
  // A test prints the summary of another run.
  ['unread', {command: `${V} | tail -50`, stdout: `${SUMMARY}${SUMMARY}`}],
  // Another command can print the summary, or changes the tested files after the run.
  ['none', {command: 'cat old.log', stdout: SUMMARY}],
  ['none', {command: `echo "${V}"; tail old.log`, stdout: SUMMARY}],
  ['unread', {command: `cat old.log; ${V} | grep -v x | tail`, stdout: SUMMARY}],
  ['unread', {command: `${V} | tail; tail old.log`, stdout: SUMMARY}],
  ['unread', {command: `${V} | grep x old.log`, stdout: SUMMARY}],
  ['unread', {command: `${V} | tail < old.log`, stdout: SUMMARY}],
  ['unread', {command: `npx prettier old.log; ${V} | tail`, stdout: SUMMARY}],
  ['unread', {command: `git add -p; ${V} | tail`, stdout: SUMMARY}],
  // This reporter prints no summary, so a test printed it.
  ['unread', {command: `${V} --reporter=json | tail`, stdout: SUMMARY}],
  ['unread', {command: `git stash; ${V} | tail; git stash pop`, stdout: SUMMARY}],
  ['unread', {command: `npx vitest run b.test.ts | tail; ${V} | tail`, stdout: SUMMARY}],
  // The runner did not start, or only its own exit status could show it.
  ['none', {command: `if false; then\n${V}\nfi`, stdout: SUMMARY}],
  ['none', {command: `exit 1; ${V}`, error: 'Exit code 1'}],
  ['none', {command: `true || ${V}`}],
  ['none', {command: `npx tsc && ${V} | tail`, error: 'Exit code 2\na.ts(1,1): error'}],
  ['failed', {command: `npx tsc && ${V}; git diff --stat`, error: `Exit code 1\n${FAILED}`}],
  ['none', {command: `rm x && ${V} | grep FAIL`, returnCodeInterpretation: 'No matches found'}],
  ['none', {command: `grep x *.md; ${V} | tail`, error: 'Exit code 1\nno matches found: *.md'}],
  ['unread', {command: `grep x a.md; ${V} | tail`, error: 'Exit code 1'}],
  ['none', {command: `npx vitest run src/*.test.ts | tail`}],
  ['none', {command: `${V} > missing/run.log 2>&1; true`, stdout: SUMMARY}],
  ['none', {command: `sleep 999; ${V} | tail`, error: 'Exit code 143\nCommand timed out after 2m 0s'}],
  ['none', {command: `sleep 999; ${V} | tail`, error: 'Shell crashed'}],
  ['none', {command: `${V} | tail & wait`}],
  // zsh gives a meaning to these names, and only a known command is sure to leave the shell alone.
  ['none', {command: `status=0 ${V} | tail`}],
  ['none', {command: `env path=src ${V} | tail`}],
  ['none', {command: `timeout 60 CI=1 ${V} 2>&1 | tail`}],
  ['none', {command: `path[1]=/nowhere; ${V} | tail`}],
  ['none', {command: `env -u FOO_X PATH=/nowhere ${V} | tail`}],
  ['none', {command: `"CI=1" ${V} | tail`}],
  ['none', {command: `status=0; ${V} | tail`, error: 'Exit code 1'}],
  ['none', {command: `unset status; ${V} | tail`, error: 'Exit code 1'}],
  ['none', {command: `echo {a}b}; ${V} | tail`, error: 'Exit code 1'}],
  ['unread', {command: `NO_COLOR=1; CI=1 ${V} | tail`}],
  // Heredoc text is data, and a body that the shell expands is refused.
  ['none', {command: `cat > run.sh <<'E'\n${V}\nE`}],
  ['unread', {command: `cat <<E\nnpx vitest run b.test.ts\nE\n${V} | tail`, stdout: SUMMARY}],
  ['none', {command: `cat <<E\n$(${V})\nE\n${V}; true`}],
  ['none', {command: `cat <<-E\n\tE\n${V}; true`}],
  ['none', {command: `cat <<E\n${V}; true`}],
  ['none', {command: `cat <<E "a\nb"\nE\n${V}; true`}],
  // The directory of the runner is not certain.
  ['none', {command: `cd packages; ${V}`}],
  ['none', {command: `${V} | tail; cd packages`}],
  ['none', {command: `cd /repo/missing; cd ..; ${V}`}],
  ['none', {command: `cd /repo; cd ./missing/../../other; ${V}`}],
  ['none', {command: `true && cd /other; ${V}`}],
  ['none', {command: `cd /other || true; cd -; ${V}`}],
  ['unread', {command: `cd packages; cd /repo; ${V}`}],
  // A subdirectory can have its own configuration, so its summary is not used.
  ['unread', {command: `cd /repo/packages/vite; cd ..; npx vitest run ../a.test.ts | tail`, stdout: SUMMARY}],
];

effectIt.layer(layer)(it => {
  it.effect('records 15 of 21 agent calls that a plain command shape misses', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const {repo, run} = yield* workspace;
      const calls: readonly Call[] = JSON.parse(yield* fs.readFileString(FIXTURE));
      const records = yield* Effect.forEach(calls, run);

      const plain = EffectArray.filter(calls, ({command}) => {
        const leading = splitLeadingDirectory(command);
        return recognizeTestRun(leading?.command ?? command, repo, repo) !== undefined;
      });
      expect(plain).toEqual([]);
      expect(EffectArray.map(records, record => record && {...record, observedAt: undefined})).toEqual(
        EffectArray.map(
          AGENT_CALLS,
          expected =>
            expected && {
              runner: 'vitest',
              targets: expected[0],
              wholeSuite: false,
              inexact: true,
              exitStatus: 'unknown',
              output: expected[1],
            },
        ),
      );
      expect(EffectArray.filter(records, record => record !== undefined)).toHaveLength(15);
    }),
  );

  it.effect('reads a summary only when the runner printed all of it, and records a run only when it started', () =>
    Effect.gen(function* () {
      const {run} = yield* workspace;
      const actual = yield* Effect.forEach(CASES, ([, call]) =>
        Effect.map(run(call), record => {
          if (record !== undefined)
            expect(record).toMatchObject({targets: ['a.test.ts'], exitStatus: 'unknown', inexact: true});
          return [record === undefined ? 'none' : (record.output ?? 'unread'), call];
        }),
      );
      expect(actual).toEqual(CASES);
    }),
  );

  it.effect('credits a run to the worktree of its last directory and reads Cursor output', () =>
    Effect.gen(function* () {
      const {capture, local, other, repo} = yield* workspace;
      const command = local(`cd /repo; cd ../other && ${V} | tail`);
      const payload = {
        hook_event_name: 'postToolUse',
        tool_name: 'Shell',
        tool_input: {command, cwd: repo},
        tool_output: JSON.stringify({output: SUMMARY, exitCode: 0}),
      };
      expect(yield* capture(payload)).toMatchObject({targets: ['a.test.ts'], output: 'passed'});
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(`${other}/.git`, {recursive: true});
      expect(yield* capture(payload)).toBeUndefined();
    }),
  );
});
