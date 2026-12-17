import {expect, it} from '@effect/vitest';
import {DateTime, Effect, FileSystem, Path, String as EffectString} from 'effect';
import {TestClock} from 'effect/testing';
import {CommandExecutor} from '@threadnote/platform/command';
import {SystemInfo} from '@threadnote/platform/system';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {showCodeGraphOffNotice} from '@threadnote/threadnote/release/update';
import {provideTestLayer} from '../helpers/effect-layer.js';

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-graph-off-notice-'});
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
  const show = (overrides: Partial<RuntimeConfig> = {}) =>
    captureConsole(showCodeGraphOffNotice({...config, ...overrides})).pipe(
      Effect.map(result => result.output),
      Effect.provideService(
        SystemInfo,
        SystemInfo.of({
          ...system,
          environment: () => ({...system.environment(), THREADNOTE_INSTALL_ROOT: installRoot}),
          homeDirectory: root,
          platform: 'darwin',
          stdoutIsTTY: false,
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
          executeStreaming: () => Effect.die('not used'),
          spawnDetached: () => Effect.die('not used'),
        }),
      ),
    );
  return {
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
    index: () => fs.writeFileString(path.join(index, 'graph-v3.sqlite'), ''),
    notifications,
    setDelivered: (value: boolean) => void (delivered = value),
    show,
  };
});

it.effect('tells one time that the graph is off, and only for a home with a graph index', () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    expect(yield* f.show()).toBe('');
    yield* f.index();
    expect(yield* f.show({codeGraph: undefined})).toBe('');
    expect(yield* f.show()).toContain('threadnote graph enable');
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
    expect(f.notifications[1]).toContain('threadnote graph enable');
  }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);
