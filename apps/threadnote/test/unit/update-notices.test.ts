import {expect, it} from '@effect/vitest';
import {Array as EffectArray, DateTime, Effect, FileSystem, Path, String as EffectString} from 'effect';
import {TestClock} from 'effect/testing';
import {CommandExecutor} from '@threadnote/platform/command';
import {SystemInfo} from '@threadnote/platform/system';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {runPostUpdate, showCodeGraphOffNotice} from '@threadnote/threadnote/release/update';
import {provideTestLayer} from '../helpers/effect-layer.js';

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-update-notices-'});
  const home = path.join(root, '.threadnote');
  const installRoot = path.join(root, 'install');
  const index = path.join(home, 'indexes', 'code-graph', 'repositories', EffectString.repeat(64)('a'));
  yield* fs.makeDirectory(index, {recursive: true});
  yield* fs.makeDirectory(installRoot, {recursive: true});
  const config: RuntimeConfig = {
    account: 'local',
    agentContextHome: home,
    agentId: 'threadnote',
    codeGraph: 'off',
    manifestPath: path.join(home, 'seed-manifest.yaml'),
    user: 'tester',
  };
  const notifications: string[] = [];
  let delivered = true;
  let terminal = false;
  const record = path.join(home, 'data', 'local', 'user', 'tester', 'memories', 'durable', 'projects', 'demo');
  const output = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    captureConsole(effect).pipe(
      Effect.map(result => result.output),
      Effect.provideService(
        SystemInfo,
        SystemInfo.of({
          ...system,
          environment: () => ({...system.environment(), THREADNOTE_INSTALL_ROOT: installRoot}),
          homeDirectory: root,
          platform: 'darwin',
          readLine: (_prompt, answer) => {
            answer('n');
            return () => undefined;
          },
          stdinIsTTY: terminal,
          stdoutIsTTY: terminal,
        }),
      ),
      Effect.provideService(
        CommandExecutor,
        CommandExecutor.of({
          execute: (_executable, args) =>
            Effect.sync(() => {
              notifications.push(args.at(-1) ?? '');
              return {exitCode: delivered ? 0 : 1, stderr: '', stdout: ''};
            }),
          executeStreaming: () => Effect.die('no migration runs'),
          spawnDetached: () => Effect.die('not used'),
        }),
      ),
    );
  return {
    config,
    /** The record of the development workflows of a home that had another path. */
    movedFrom: (recorded: string) =>
      Effect.andThen(
        fs.makeDirectory(path.join(home, 'dev-skills'), {recursive: true}),
        fs.writeFileString(
          path.join(home, 'dev-skills', 'index.json'),
          JSON.stringify({home: recorded, installationRoot: '/former/installation', schemaVersion: 2, targets: {}}),
        ),
      ),
    output,
    record: () =>
      Effect.andThen(
        fs.makeDirectory(record, {recursive: true}),
        fs.writeFileString(
          path.join(record, 'workflow-demo-source.md'),
          `MEMORY\nkind: durable\nstatus: active\nproject: demo\ntopic: workflow-demo-source\nsource_agent_client: threadnote\nsource_session_id: native-v1-task-${EffectString.repeat(48)('a')}\n\nA record.\n`,
        ),
      ),
    handoffs: (count: number) =>
      Effect.gen(function* () {
        const directory = path.join(home, 'data', 'local', 'user', 'tester', 'memories', 'handoffs', 'active', 'demo');
        yield* fs.makeDirectory(directory, {recursive: true});
        yield* Effect.forEach(EffectArray.range(1, count), index =>
          fs.writeFileString(
            path.join(directory, `task-${index}.md`),
            `MEMORY\nkind: handoff\nstatus: active\nproject: demo\ntopic: task-${index}\ntimestamp: 2026-01-01T00:00:00.000Z\nmemory_id: tn_${index}\nsource_agent_client: test\n\nState.\n`,
          ),
        );
      }),
    show: (overrides: Partial<RuntimeConfig> = {}) => output(showCodeGraphOffNotice({...config, ...overrides})),
    automaticUpdate: () =>
      Effect.flatMap(DateTime.now, now =>
        fs.writeFileString(
          path.join(installRoot, 'auto-update.json'),
          JSON.stringify({
            policy: 'automatic',
            running: {attempt: 1, fromVersion: '5.5.2', startedAt: DateTime.formatIso(now)},
            version: 1,
          }),
        ),
      ),
    index: () => fs.writeFileString(path.join(index, 'graph-v3.sqlite'), EffectString.repeat(2_048)('x')),
    notifications,
    setDelivered: (value: boolean) => void (delivered = value),
    setTerminal: (value: boolean) => void (terminal = value),
  };
});

it.effect('tells a person in a terminal one time, and only for a home with a graph index', () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    f.setTerminal(true);
    expect(yield* f.show()).toBe('');
    yield* f.index();
    expect(yield* f.show({codeGraph: undefined})).toBe('');
    // Output that is no terminal can go to an agent, so it gets no notice and the notice stays due.
    f.setTerminal(false);
    expect(yield* f.show()).toBe('');
    f.setTerminal(true);
    const notice = yield* f.show();
    expect(notice).toContain('threadnote graph enable');
    expect(notice).toContain('Restart your agents');
    expect(notice).toContain('2.00 KiB');
    expect(notice).toContain('threadnote graph purge --all --apply');
    expect(yield* f.show()).toBe('');
    expect(f.notifications).toEqual([]);
  }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);

it.effect('sends the notice as a notification during an automatic update, and tries again after a failure', () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.index();
    yield* f.automaticUpdate();
    f.setDelivered(false);
    expect(yield* f.show()).toBe('');
    f.setDelivered(true);
    yield* f.show();
    yield* f.show();
    expect(f.notifications).toHaveLength(2);
    expect(f.notifications[1]).toBe(
      'Restart your agents. The code graph is off; its old data uses 2.00 KiB. To see how to delete it, run: threadnote doctor',
    );
  }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);

it.effect('tells one time about a moved or copied home, and only during an automatic update', () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const update = () => f.output(runPostUpdate(f.config, {fromVersion: '6.0.0', toVersion: '6.0.1', yes: true}));
    yield* f.movedFrom('/former/home');
    f.setTerminal(true);
    expect(yield* update()).toBe('');
    f.setTerminal(false);
    expect(yield* update()).toBe('');
    expect(f.notifications).toEqual([]);

    yield* f.automaticUpdate();
    f.setDelivered(false);
    yield* update();
    f.setDelivered(true);
    yield* update();
    expect(yield* update()).toBe('');
    expect(f.notifications).toHaveLength(2);
    expect(f.notifications[1]).toBe(
      'Your Threadnote home has another path than before. The development workflows need one step. Run: threadnote doctor',
    );
  }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);

it.effect('sends no notice about the path of a normal home', () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const fs = yield* FileSystem.FileSystem;
    yield* f.movedFrom(yield* fs.realPath(f.config.agentContextHome));
    yield* f.automaticUpdate();
    yield* f.output(runPostUpdate(f.config, {fromVersion: '6.0.0', toVersion: '6.0.1', yes: true}));
    expect(f.notifications).toEqual([]);
  }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);

it.effect('leaves workflow records in place during an automatic update and says so', () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.record();
    yield* f.automaticUpdate();
    const output = yield* f.output(runPostUpdate(f.config, {fromVersion: '5.5.2', toVersion: '6.0.0', yes: true}));
    expect(output).toContain('does not move the records');
    expect(f.notifications).toEqual([expect.stringContaining('threadnote migrate-workflow-records --apply')]);
  }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);

it.effect('shows how many records and handoffs wait before it asks a person', () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.record();
    yield* f.handoffs(30);
    f.setTerminal(true);
    const output = yield* f.output(runPostUpdate(f.config, {fromVersion: '5.5.2', toVersion: '6.0.0'}));
    expect(output).toMatch(/\b1 workflow record[^]*Skipped[^]*\b30 old handoff[^]*Skipped/u);
    expect(output).toContain('counts by folder first, answer N and run `threadnote migrate-workflow-records`');
    expect(output).toContain('counts by reason first, answer N and run `threadnote retire-handoffs`');
  }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);
