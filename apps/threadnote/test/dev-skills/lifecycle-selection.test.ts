import * as BunPath from '@effect/platform-bun/BunPath';
import {it as effectIt} from '@effect/vitest';
import {Context, Effect, FileSystem, Layer, Path} from 'effect';
import {userShell} from '@threadnote/platform/command';
import {SystemInfo} from '@threadnote/platform/system';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {selectDevSkillsTarget} from '../../src/dev_skills/plan.js';
import {resolveDevSkillsTarget} from '../../src/agent_integration/skill_targets.js';
import {
  consumerId,
  homeIndexPath,
  readHomeIndex,
  runDoctorText,
  runtimeIndexPath,
} from '../../src/dev_skills/registry.js';
import {setupMutationLockPaths} from '../../src/setup/lock.js';
import {devSkillsTestLayer, fixture, runShown, snapshot} from './service-fixture.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

/** Synthetic Windows files. Each other path is missing. */
const windowsFiles = Effect.fn(function* (
  f: Effect.Success<ReturnType<typeof fixture>>,
  files: ReadonlyMap<string, string>,
) {
  const info = yield* f.fs.stat(f.manifest);
  const missing = f.path.join(f.root, 'missing');
  return FileSystem.FileSystem.of({
    ...f.fs,
    readLink: () => f.fs.readLink(missing),
    realPath: file => Effect.succeed(file),
    stat: file => (files.has(file) ? Effect.succeed(info) : f.fs.stat(missing)),
    readFileString: file => (files.has(file) ? Effect.succeed(files.get(file)!) : f.fs.readFileString(missing)),
  });
});

describe('pinned project selection', () => {
  effectIt.effect('selects the recorded Windows project spelling and identity before resolving native roots', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const path = Context.get(yield* Layer.build(BunPath.layerWin32), Path.Path);
      const home = 'C:\\Users\\Fixture\\Threadnote';
      const installationRoot = 'C:\\Threadnote';
      const cwd = 'C:\\Work\\Project';
      const config = {...f.config, agentContextHome: home};
      const system = SystemInfo.of({
        ...f.system,
        platform: 'win32',
        homeDirectory: 'C:\\Users\\Fixture',
        currentDirectory: () => 'c:\\work\\project',
        environment: () => ({THREADNOTE_INSTALL_ROOT: installationRoot}),
      });
      const target = yield* resolveDevSkillsTarget(config, {agent: 'roo', cwd}).pipe(
        Effect.provideService(SystemInfo, system),
        Effect.provideService(Path.Path, path),
      );
      const consumer = {home, installationRoot, target};
      const id = consumerId(consumer);
      const entry = {...consumer, state: 'enrolled'};
      const files = new Map([
        [homeIndexPath(path, home), JSON.stringify({schemaVersion: 1, home, installationRoot, targets: {[id]: entry}})],
        [
          runtimeIndexPath(path, installationRoot),
          JSON.stringify({schemaVersion: 1, installationRoot, enrollments: {[id]: entry}}),
        ],
      ]);
      const fs = yield* windowsFiles(f, files);
      const before = yield* snapshot(f.root);
      for (const spelling of [undefined, 'c:\\work\\project', 'C:/WORK/Project/']) {
        const selected = yield* selectDevSkillsTarget(config, {agent: 'roo', cwd: spelling}).pipe(
          Effect.provideService(Path.Path, path),
          Effect.provideService(SystemInfo, system),
          Effect.provideService(FileSystem.FileSystem, fs),
        );
        expect(selected).toEqual(target);
        expect(consumerId({...consumer, target: selected})).toBe(id);
      }
      expect(yield* snapshot(f.root)).toEqual(before);
    }).pipe(provideTestLayer(devSkillsTestLayer)),
  );

  effectIt.effect('uses canonical Windows paths for the setup locks and PowerShell steps for a moved home', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const path = Context.get(yield* Layer.build(BunPath.layerWin32), Path.Path);
      const home = "C:\\Users\\Ann O'Brien\\Threadnote";
      const locks = setupMutationLockPaths(path, home);
      expect(locks).toEqual([`${home}.setup-mutation.lock`, `${home}\\.setup-mutation.lock`]);

      const installationRoot = 'C:\\Threadnote';
      const target = {
        agentId: 'roo',
        cwd: 'C:\\Work\\$Project',
        discoveryRoots: [],
        layout: 'directory',
        profile: 'desktop',
        scope: 'project',
        skillRoot: 'C:\\Work\\$Project\\.roo\\skills',
        surfaceId: 'roo-vscode',
      } as const;
      const consumer = {home: 'C:\\Former', installationRoot, target};
      const entry = {...consumer, enabled: true, state: 'enrolled'};
      const index = {schemaVersion: 2, home: consumer.home, installationRoot, targets: {[consumerId(consumer)]: entry}};
      const files = new Map([
        [homeIndexPath(path, home), JSON.stringify(index)],
        [`${home}\\dev-skills.old`, ''],
      ]);
      const {message} = yield* readHomeIndex({...f.config, agentContextHome: home}, 'update').pipe(
        Effect.provideService(Path.Path, path),
        Effect.provideService(SystemInfo, SystemInfo.of({...f.system, platform: 'win32'})),
        Effect.provideService(FileSystem.FileSystem, yield* windowsFiles(f, files)),
        Effect.flip,
      );
      const quoted = "'C:\\Users\\Ann O''Brien\\Threadnote";
      expect(message).toContain(
        `run in PowerShell \`mv -LiteralPath ${quoted}\\dev-skills.old' -Destination ${quoted}\\dev-skills.old.1'; if ($?) { ` +
          `mv -LiteralPath ${quoted}\\dev-skills' -Destination ${quoted}\\dev-skills.old'; if ($?) { ` +
          `threadnote --home ${quoted}' dev-skills install --agent roo-vscode --profile desktop --scope project ` +
          "--cwd 'C:\\Work\\$Project' } }`",
      );
      expect(runDoctorText('win32', home)).toBe(`run in PowerShell: threadnote --home ${quoted}' doctor`);
      const posix = userShell('linux');
      expect(posix.sequence([posix.move(["/home/Ann O'Brien/a", '/b'], '/c'), 'threadnote update'])).toBe(
        `mv '/home/Ann O'"'"'Brien/a' /b /c && threadnote update`,
      );
    }).pipe(provideTestLayer(devSkillsTestLayer)),
  );

  // Only Windows has the PowerShell version for which these commands are written.
  effectIt.effect.skipIf(process.platform !== 'win32')('shows steps that Windows PowerShell 5.1 can run', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const shell = userShell('win32');
      const root = f.path.join(f.root, "Ann's [new] $home");
      const [first, second, aside] = [f.path.join(root, 'a'), f.path.join(root, 'b'), f.path.join(root, 'aside')];
      yield* f.fs.makeDirectory(first, {recursive: true});
      yield* f.fs.makeDirectory(second);
      yield* runShown(shell.sequence([shell.makeDirectory(aside), shell.move([first, second], aside)]));
      expect((yield* f.fs.readDirectory(aside)).sort()).toEqual(['a', 'b']);
      yield* runShown(shell.sequence([shell.move([first], second), shell.makeDirectory(first)]));
      expect(yield* f.fs.exists(first)).toBe(false);
      yield* runShown(shell.sequence([shell.makeDirectory(aside), shell.makeDirectory(first)]));
      expect(yield* f.fs.exists(first)).toBe(false);
      const {stdout} = yield* runShown(
        shell.withVariable('THREADNOTE_USER', "o'brien", '[Console]::Out.Write($env:THREADNOTE_USER)'),
      );
      expect(EffectString.trim(stdout)).toBe("o'brien");
    }).pipe(TestClock.withLive, provideTestLayer(devSkillsTestLayer)),
  );
});
