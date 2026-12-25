import {TestSystemInfoLayer} from '../helpers/system-layer.js';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {BunFileSystem, BunPath} from '@effect/platform-bun';
import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Layer, Path, Result} from 'effect';
import fc from 'fast-check';
import {describe, expect, it} from 'vitest';
import {
  cursorHooksAreCurrent,
  hasManagedCursorHooks,
  runCursorHooksInstall,
  withCursorHooks,
} from '@threadnote/threadnote/cursor/hooks';
import {openHookConfigFile} from '../../src/hook_config_file.js';
import {cryptoLayer} from '@threadnote/platform/crypto';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {SystemInfo} from '@threadnote/platform/system';
import {isJsonObject, type JsonObject} from '@threadnote/platform/json';
import * as EffectRecord from 'effect/Record';

const TestLayer = Layer.mergeAll(BunFileSystem.layer, BunPath.layer, TestSystemInfoLayer, cryptoLayer);
const managed = {_threadnote: 'managed', command: 'old threadnote command'};

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-cursor-hooks-'});
  const configPath = path.join(root, '.cursor', 'hooks.json');
  const system = yield* SystemInfo;
  return {
    fs,
    root,
    configPath,
    system: SystemInfo.of({...system, homeDirectory: root, currentDirectory: () => root, environment: () => ({})}),
  };
});

const orEmptyJson = (command: string) =>
  `sh -c 'out=$(${command} 2>/dev/null) || { cat >/dev/null; out=; }; [ -n "$out" ] || out="{}"; printf "%s" "$out"'`;

describe('Cursor hook config', () => {
  it('uses Cursor flat commands, captures Shell test runs, and omits sessionStart in hosted Cloud', () => {
    const capture = {
      _threadnote: 'managed',
      type: 'command',
      command: `sh -c 'threadnote test-run-hook >/dev/null 2>&1 || cat >/dev/null'`,
      matcher: 'Shell',
      timeout: 5,
    };
    expect(withCursorHooks({}, 'desktop')).toEqual({
      version: 1,
      hooks: {
        sessionStart: [
          {
            _threadnote: 'managed',
            type: 'command',
            command: orEmptyJson('threadnote cursor-hook sessionStart'),
            timeout: 15,
          },
        ],
        postToolUse: [
          {
            _threadnote: 'managed',
            type: 'command',
            command: orEmptyJson('threadnote code-brief-hook'),
            matcher: 'Shell|Read|Write',
            timeout: 12,
          },
          capture,
        ],
        postToolUseFailure: [capture],
        beforeSubmitPrompt: [
          {
            _threadnote: 'managed',
            type: 'command',
            command: `sh -c 'threadnote prefinish-hook --host cursor >/dev/null 2>&1 || cat >/dev/null'`,
            timeout: 5,
          },
        ],
        stop: [
          {
            _threadnote: 'managed',
            type: 'command',
            command: `sh -c 'out=$(threadnote prefinish-hook --host cursor 2>/dev/null) && printf "%s" "$out" || cat >/dev/null'`,
            loop_limit: 1,
            timeout: 12,
          },
        ],
      },
    });
    expect(cursorHooksAreCurrent(withCursorHooks({}, 'desktop'), 'desktop')).toBe(true);
    expect(cursorHooksAreCurrent(withCursorHooks({}, 'cloud'), 'desktop')).toBe(false);
    const desktop = withCursorHooks({}, 'desktop');
    if (!isJsonObject(desktop.hooks)) throw new Error('Expected desktop cursor hooks.');
    expect(withCursorHooks(desktop, 'cloud').hooks).toEqual({
      ...desktop.hooks,
      sessionStart: [],
    });
    const {stop: _stop, ...withoutStop} = desktop.hooks;
    expect(cursorHooksAreCurrent({...desktop, hooks: withoutStop}, 'desktop')).toBe(false);
  });

  it('keeps the note entry without the code graph, and the position of its event', () => {
    const user = {command: 'own'};
    const installed = withCursorHooks({hooks: {postToolUse: [user], stop: [user]}}, 'desktop', false, false);
    if (!isJsonObject(installed.hooks) || !EffectArray.isArray(installed.hooks.postToolUse))
      throw new Error('Expected cursor hooks.');
    expect(EffectRecord.keys(installed.hooks)).toEqual(['postToolUse', 'stop', 'sessionStart']);
    expect(installed.hooks.postToolUse).toEqual([user, expect.objectContaining({matcher: 'Shell|Read|Write'})]);
    const postToolUse = EffectArray.drop(installed.hooks.postToolUse, 1);
    const before = {version: 1, hooks: {sessionStart: installed.hooks.sessionStart, postToolUse, stop: [user]}};
    expect(cursorHooksAreCurrent(before, 'desktop', false)).toBe(true);
    expect(withCursorHooks({hooks: {stop: [user]}}, 'cloud', false, false).hooks).toEqual({postToolUse, stop: [user]});
    expect(withCursorHooks(before, 'desktop', true, false).hooks).toEqual({sessionStart: [], stop: [user]});
  });

  it.each(['desktop', 'cloud'] as const)('removes only its own old preCompact entry for %s', target => {
    const old = {...managed, command: 'threadnote cursor-hook preCompact'};
    const user = {command: 'own'};
    const {hooks} = withCursorHooks({}, target);
    if (!isJsonObject(hooks)) throw new Error('Expected cursor hooks.');
    for (const [before, after] of [
      [[old], {}],
      [[user, old], {preCompact: [user]}],
      [[], {preCompact: []}],
    ] as const) {
      const input = {version: 1, hooks: {preCompact: before, ...hooks}};
      expect(cursorHooksAreCurrent(input, target)).toBe(before.length === 0);
      const installed = withCursorHooks(input, target);
      expect(installed.hooks).toEqual({...after, ...hooks});
      expect(cursorHooksAreCurrent(installed, target)).toBe(true);
    }
  });

  it('preserves unrelated hooks through idempotent installs, target changes, and removal', () => {
    fc.assert(
      fc.property(
        fc.dictionary(
          fc.constantFrom('sessionStart', 'preCompact', 'workspaceOpen', 'beforeSubmitPrompt', 'stop', 'custom'),
          fc.array(fc.record({command: fc.string(), timeout: fc.nat({max: 120})}), {maxLength: 5}),
        ),
        fc.jsonValue(),
        (hooks, metadata) => {
          const original: JsonObject = {version: 1, hooks, metadata};
          const before = structuredClone(original);
          const desktop = withCursorHooks(original, 'desktop');
          expect(withCursorHooks(desktop, 'desktop')).toEqual(desktop);
          const cloud = withCursorHooks(desktop, 'cloud');
          expect(withCursorHooks(cloud, 'cloud')).toEqual(cloud);
          const removed = withCursorHooks(cloud, 'cloud', true);
          expect(withCursorHooks(removed, 'cloud', true)).toEqual(removed);
          const remaining = removed.hooks;
          if (!isJsonObject(remaining)) throw new Error('Expected remaining cursor hooks.');
          for (const [event, entries] of EffectRecord.toEntries(hooks)) expect(remaining[event]).toEqual(entries);
          expect(removed.metadata).toEqual(metadata);
          expect(original).toEqual(before);
        },
      ),
      {numRuns: 100},
    );
  });

  effectIt.effect('previews without writing, installs once, and removes only managed entries', () =>
    Effect.gen(function* () {
      const {fs, root, configPath, system} = yield* fixture;
      const run = (options: Parameters<typeof runCursorHooksInstall>[0]) =>
        captureConsole(runCursorHooksInstall(options, true).pipe(Effect.provideService(SystemInfo, system)));
      const preview = yield* run({apply: true, dryRun: true});
      expect(preview.output).toContain('Would update');
      expect(preview.output).toContain('Local user hooks do not carry into Cloud VMs');
      expect(preview.output).toContain('needs no change on desktop');
      expect(yield* fs.exists(configPath)).toBe(false);
      yield* fs.makeDirectory(`${root}/.cursor`);
      const user = {command: 'custom-audit', matcher: 'Shell'};
      yield* fs.writeFileString(
        configPath,
        JSON.stringify({version: 1, metadata: {preserve: true}, hooks: {sessionStart: [user, managed], stop: []}}),
      );
      yield* run({apply: true});
      expect(yield* hasManagedCursorHooks().pipe(Effect.provideService(SystemInfo, system))).toBe(true);
      const once = yield* fs.readFileString(configPath);
      const second = yield* run({apply: true});
      expect(second.output).toContain('already managed');
      expect(yield* fs.readFileString(configPath)).toBe(once);
      const removal = yield* run({apply: true, remove: true});
      expect(removal.output).not.toContain('needs no change on desktop');
      expect(yield* hasManagedCursorHooks().pipe(Effect.provideService(SystemInfo, system))).toBe(false);
      expect(JSON.parse(yield* fs.readFileString(configPath))).toEqual({
        version: 1,
        metadata: {preserve: true},
        hooks: {
          sessionStart: [user],
          stop: [],
          postToolUse: [],
          postToolUseFailure: [],
          beforeSubmitPrompt: [],
        },
      });
    }).pipe(provideTestLayer(TestLayer)),
  );

  effectIt.effect('writes no link, no non-file and no file that changed during the update', () =>
    Effect.gen(function* () {
      const {fs, root, configPath, system} = yield* fixture;
      const install = runCursorHooksInstall({apply: true}, true).pipe(Effect.provideService(SystemInfo, system));
      const directory = `${root}/.cursor`;
      const target = `${root}/linked.json`;
      yield* fs.makeDirectory(directory);
      yield* fs.symlink(target, configPath);
      expect((yield* Effect.flip(install)).message).toContain('Cursor hooks config through a symbolic link');
      expect(yield* fs.exists(target)).toBe(false);
      yield* fs.remove(configPath);
      yield* fs.makeDirectory(configPath);
      expect((yield* Effect.flip(install)).message).toContain('non-file Cursor hooks config');
      yield* fs.remove(configPath, {recursive: true});

      yield* fs.writeFileString(configPath, '{}', {mode: 0o644});
      const file = yield* openHookConfigFile('Cursor', configPath, message => Effect.fail(message));
      yield* fs.writeFileString(configPath, '{"version":1}');
      expect(yield* Effect.flip(file.replace('{}'))).toContain('No change was applied');
      expect(yield* fs.readFileString(configPath)).toBe('{"version":1}');
      expect(yield* fs.readDirectory(directory)).toEqual(['hooks.json']);
    }).pipe(provideTestLayer(TestLayer)),
  );

  effectIt.effect('keeps the mode of a file and writes none that its owner cannot write', () =>
    Effect.gen(function* () {
      const {fs, root, configPath, system} = yield* fixture;
      const install = runCursorHooksInstall({apply: true}, true).pipe(Effect.provideService(SystemInfo, system));
      const mode = (file: string) => Effect.map(fs.stat(file), info => info.mode & 0o777);
      yield* install;
      expect(yield* mode(configPath)).toBe(0o600);
      yield* fs.writeFileString(configPath, '{}');
      yield* fs.chmod(configPath, 0o664);
      yield* install;
      expect(yield* mode(configPath)).toBe(0o664);
      yield* fs.writeFileString(configPath, '{}');
      yield* fs.chmod(configPath, 0o444);
      expect((yield* Effect.flip(install)).message).toContain('without owner write permission');
      expect(yield* fs.readFileString(configPath)).toBe('{}');
      expect(yield* mode(configPath)).toBe(0o444);
      expect(yield* fs.readDirectory(`${root}/.cursor`)).toEqual(['hooks.json']);

      // Other accounts can use the checkout of a project, so its new files have the default mode.
      const project = `${root}/project`;
      yield* fs.makeDirectory(project);
      yield* runCursorHooksInstall({project, apply: true}, true).pipe(Effect.provideService(SystemInfo, system));
      yield* fs.makeDirectory(`${root}/default`);
      yield* fs.writeFileString(`${root}/default/file`, '');
      expect(yield* mode(`${project}/.cursor`)).toBe(yield* mode(`${root}/default`));
      expect(yield* mode(`${project}/.cursor/hooks.json`)).toBe(yield* mode(`${root}/default/file`));
    }).pipe(provideTestLayer(TestLayer)),
  );

  effectIt.effect('requires a project for hosted Cloud and updates only the managed entries of that project', () =>
    Effect.gen(function* () {
      const {fs, root, configPath, system} = yield* fixture;
      const rejected = yield* runCursorHooksInstall({target: 'cloud', apply: true}, true).pipe(Effect.result);
      expect(Result.isFailure(rejected)).toBe(true);
      const project = `${root}/project`;
      const user = {command: 'custom-stop'};
      yield* fs.makeDirectory(`${project}/.cursor`, {recursive: true});
      yield* fs.writeFileString(
        `${project}/.cursor/hooks.json`,
        JSON.stringify({version: 1, hooks: {preCompact: [managed], postToolUse: [managed], stop: [user]}}),
      );
      const installed = yield* captureConsole(
        runCursorHooksInstall({target: 'cloud', project, apply: true}, true).pipe(
          Effect.provideService(SystemInfo, system),
        ),
      );
      expect(installed.output).toContain('sessionStart, sessionEnd, and workspaceOpen are unavailable');
      expect(installed.output).toContain('pre-finish check (beforeSubmitPrompt, stop)');
      expect(installed.output).toContain('threadnote graph index --no-vectors');
      expect(yield* fs.exists(configPath)).toBe(false);
      const saved = JSON.parse(yield* fs.readFileString(`${project}/.cursor/hooks.json`));
      const fresh = withCursorHooks({}, 'cloud').hooks;
      if (!isJsonObject(fresh) || !EffectArray.isArray(fresh.stop)) throw new Error('Expected cloud cursor hooks.');
      expect(saved.hooks).toEqual({...fresh, stop: [user, ...fresh.stop]});
      const again = yield* captureConsole(
        runCursorHooksInstall({target: 'cloud', project, apply: true}, true).pipe(
          Effect.provideService(SystemInfo, system),
        ),
      );
      expect(again.output).toContain('already managed');
      yield* runCursorHooksInstall({target: 'cloud', project, apply: true, remove: true}, true);
      expect(JSON.parse(yield* fs.readFileString(`${project}/.cursor/hooks.json`)).hooks).toEqual({
        postToolUse: [],
        postToolUseFailure: [],
        beforeSubmitPrompt: [],
        stop: [user],
      });
    }).pipe(provideTestLayer(TestLayer)),
  );

  effectIt.effect.each(['{broken', '[]', '{"version":2}', '{"hooks":[]}', '{"hooks":{"preCompact":{}}}'])(
    'preserves unsupported or invalid config %s',
    raw =>
      Effect.gen(function* () {
        const {fs, root, configPath, system} = yield* fixture;
        yield* fs.makeDirectory(`${root}/.cursor`);
        yield* fs.writeFileString(configPath, raw);
        for (const remove of [false, true]) {
          const result = yield* runCursorHooksInstall({apply: true, remove}, true).pipe(
            Effect.provideService(SystemInfo, system),
            Effect.result,
          );
          expect(Result.isFailure(result)).toBe(true);
          expect(yield* fs.readFileString(configPath)).toBe(raw);
        }
      }).pipe(provideTestLayer(TestLayer)),
  );
});
