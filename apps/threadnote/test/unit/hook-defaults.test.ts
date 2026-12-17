import {BunFileSystem, BunPath} from '@effect/platform-bun';
import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Layer, Path} from 'effect';
import type {SecureRandom} from 'effect/crypto';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {describe, expect} from 'vitest';
import {SystemInfo} from '@threadnote/platform/system';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {
  writeAgentIntegrationRegistry,
  type AgentIntegrationMcpReceipt,
} from '@threadnote/threadnote/agent_integration/registry';
import {withCodexHooks} from '@threadnote/threadnote/codex/hooks';
import {withCursorHooks} from '@threadnote/threadnote/cursor/hooks';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {
  applyHookDefaults,
  hasCurrentHooks,
  HOOK_CLIENTS,
  hookFilePath,
  hooksDoctorCheck,
  readHookOptOuts,
  readHookStates,
  removeManagedHooks,
  runHooksCommand,
} from '@threadnote/threadnote/hook_defaults';
import {withThreadnoteHooks} from '@threadnote/threadnote/hooks';
import type {AgentClient} from '@threadnote/threadnote/types';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {TestSystemInfoLayer} from '../helpers/system-layer.js';

const TestLayer = Layer.mergeAll(BunFileSystem.layer, BunPath.layer, TestSystemInfoLayer);
const userReceipt = {name: 'threadnote', repair: true, toolset: 'core'} satisfies AgentIntegrationMcpReceipt;
const allConnected = {
  claude: {...userReceipt, scope: 'user'},
  codex: userReceipt,
  cursor: userReceipt,
  omp: userReceipt,
} as const;

const linesWith = (output: string, prefix: string) =>
  EffectArray.filter(
    [...EffectString.linesIterator(output)],
    line => line !== '' && EffectString.startsWith(prefix)(line),
  ).length;

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-hook-defaults-'}));
  const base = yield* SystemInfo;
  const config: RuntimeConfig = {
    account: 'local',
    agentContextHome: path.join(home, '.threadnote'),
    agentId: 'threadnote',
    manifestPath: path.join(home, 'manifest.yaml'),
    user: 'tester',
  };
  const at =
    (platform: NodeJS.Platform = 'linux') =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(
          SystemInfo,
          SystemInfo.of({...base, environment: () => ({}), homeDirectory: home, platform}),
        ),
      );
  const provide = at();
  const connect = (receipts: Partial<Record<AgentClient, AgentIntegrationMcpReceipt>>, target = config) =>
    provide(
      writeAgentIntegrationRegistry(target, {
        hosts: EffectRecord.map(receipts as Record<string, AgentIntegrationMcpReceipt>, mcp => ({
          artifacts: {},
          artifactVersion: 1 as const,
          installedVersion: '0.0.0',
          mcp,
          status: 'current' as const,
        })),
        legacyInstructionsMigrated: true,
        version: 2,
      }),
    );
  const files = {
    claude: yield* provide(hookFilePath('claude')),
    codex: yield* provide(hookFilePath('codex')),
    cursor: yield* provide(hookFilePath('cursor')),
    omp: yield* provide(hookFilePath('omp')),
  };
  const write = (file: string, content: string) =>
    fs.makeDirectory(path.dirname(file), {recursive: true}).pipe(Effect.andThen(fs.writeFileString(file, content)));
  const step = (options: Partial<Parameters<typeof applyHookDefaults>[1]> = {}) =>
    applyHookDefaults(config, {dryRun: false, ...options}).pipe(
      provide,
      captureConsole,
      Effect.map(result => result.output),
    );
  const command = (agent: AgentClient, remove = false) =>
    runHooksCommand(config, agent, {apply: true, remove}).pipe(provide, captureConsole);
  const current = Effect.filter(HOOK_CLIENTS, client => provide(hasCurrentHooks(client)));
  return {at, command, config, connect, current, files, fs, home, path, provide, step, write};
});

type ExampleServices = Effect.Services<typeof fixture> | SecureRandom.SecureRandom;
const example = (name: string, body: Effect.Effect<void, unknown, ExampleServices>) =>
  effectIt.effect(name, () => body.pipe(provideTestLayer(TestLayer)));

describe('hook defaults', () => {
  example(
    'adds missing hooks to each connected agent, refreshes old ones, and keeps user hooks and file modes',
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.connect(allConnected);
      const ownHook = {hooks: [{type: 'command', command: 'own-hook'}], matcher: 'Bash'};
      const oldHook = {_threadnote: 'managed', hooks: [{type: 'command', command: 'threadnote old'}], matcher: ''};
      yield* f.write(f.files.claude, JSON.stringify({model: 'own-secret', hooks: {Stop: [ownHook, oldHook]}}));
      yield* f.fs.chmod(f.files.claude, 0o644);

      const preview = yield* f.step({dryRun: true});
      expect(linesWith(preview, 'Would ')).toBe(4);
      expect(yield* f.current).toEqual([]);
      expect(yield* f.fs.exists(f.files.cursor)).toBe(false);

      const output = yield* f.step();
      for (const client of HOOK_CLIENTS)
        expect(output).toContain(`threadnote install-hooks ${client} --remove --apply`);
      expect(linesWith(output, '')).toBe(4);
      expect(output).toContain('/hooks');
      expect(output).not.toContain('own-secret');
      expect(yield* f.current).toEqual([...HOOK_CLIENTS]);
      expect(JSON.parse(yield* f.fs.readFileString(f.files.claude))).toMatchObject({
        model: 'own-secret',
        hooks: {Stop: [ownHook, {_threadnote: 'managed'}]},
      });
      expect((yield* f.fs.stat(f.files.claude)).mode & 0o777).toBe(0o644);
      expect(yield* f.step()).toBe('');
    }),
  );

  example(
    'adds nothing without a personal user-scope receipt or on Windows, and still refreshes managed hooks',
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.step();
      yield* f.connect({
        claude: {...userReceipt, cwd: f.home, scope: 'project'},
        codex: {...userReceipt, hostRoot: `${f.home}/other-codex`},
        cursor: {name: 'threadnote', repair: false},
        omp: {...userReceipt, external: true},
      });
      yield* f.step();
      expect(yield* f.current).toEqual([]);

      const other = {...f.config, agentContextHome: `${f.home}/other-home`};
      yield* f.connect(allConnected, other);
      yield* f.provide(applyHookDefaults(other, {dryRun: false}));
      yield* f.connect(allConnected);
      yield* f.at('win32')(applyHookDefaults(f.config, {dryRun: false}));
      expect(yield* f.current).toEqual([]);

      const old = {_threadnote: 'managed', command: 'threadnote old'};
      yield* f.write(f.files.cursor, JSON.stringify({version: 1, hooks: {stop: [old]}}));
      yield* f.at('win32')(applyHookDefaults(f.config, {dryRun: false}));
      expect(yield* f.current).toEqual(['cursor']);
    }),
  );

  example(
    'keeps removed hooks away until the user installs them again',
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.connect(allConnected);
      // The entries are already absent, and an explicit choice for a project file does not count.
      yield* f.command('cursor', true);
      yield* f.provide(
        runHooksCommand(f.config, 'cursor', {apply: true, project: `${f.home}/project`, target: 'cloud'}),
      );
      expect(yield* f.provide(readHookOptOuts(f.config))).toEqual(['cursor']);
      expect((yield* f.fs.stat(`${f.config.agentContextHome}/integrations/hooks.json`)).mode & 0o777).toBe(0o600);
      expect(yield* f.step({reportOptOut: true})).toContain('threadnote install-hooks cursor --apply');
      expect(yield* f.current).toEqual(['claude', 'codex', 'omp']);

      // An opted-out agent gets no refresh.
      const old = JSON.stringify({version: 1, hooks: {stop: [{_threadnote: 'managed', command: 'threadnote old'}]}});
      yield* f.write(f.files.cursor, old);
      expect(yield* f.step()).toBe('');
      expect(yield* f.fs.readFileString(f.files.cursor)).toBe(old);

      yield* f.command('cursor');
      expect(yield* f.provide(readHookOptOuts(f.config))).toEqual([]);
      expect(yield* f.current).toEqual([...HOOK_CLIENTS]);

      const off = yield* f.step({choice: 'off', dryRun: true});
      expect(off).toContain('threadnote install-hooks omp --remove --apply');
      expect(yield* f.provide(readHookOptOuts(f.config))).toEqual([]);
      yield* f.step({choice: 'off'});
      expect(yield* f.provide(readHookOptOuts(f.config))).toEqual([...HOOK_CLIENTS]);
      expect(yield* f.current).toEqual([...HOOK_CLIENTS]);
      yield* f.fs.remove(f.files.cursor);
      yield* f.step({choice: 'on'});
      expect(yield* f.current).toEqual([...HOOK_CLIENTS]);

      yield* f.write(`${f.config.agentContextHome}/integrations/hooks.json`, '{broken');
      yield* f.fs.remove(f.files.cursor);
      expect(yield* f.step()).toContain('WARN');
      expect(yield* f.fs.exists(f.files.cursor)).toBe(false);
    }),
  );

  example(
    'removes the omp hook from its recorded root',
    Effect.gen(function* () {
      const f = yield* fixture;
      const hostRoot = `${f.home}/other-omp`;
      yield* f.connect({omp: {...userReceipt, hostRoot}});
      yield* f.step();
      expect(yield* f.provide(hasCurrentHooks('omp', hostRoot))).toBe(true);
      yield* f.command('omp', true);
      expect(yield* f.provide(hasCurrentHooks('omp', hostRoot))).toBe(false);
    }),
  );

  example(
    'warns about a refused file, leaves it unchanged, and continues with the next agent',
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.connect(allConnected);
      const settings = '{"model":"own"}';
      const target = `${f.home}/linked.json`;
      yield* f.write(target, settings);
      yield* f.write(f.files.codex, settings);
      yield* f.fs.chmod(f.files.codex, 0o444);
      yield* f.write(f.files.omp, 'export default function own() {}\n');
      yield* f.fs.makeDirectory(f.path.dirname(f.files.claude), {recursive: true});
      yield* f.fs.symlink(target, f.files.claude);

      expect(linesWith(yield* f.step(), 'WARN ')).toBe(3);
      expect(yield* f.current).toEqual(['cursor']);
      expect(yield* f.fs.readFileString(target)).toBe(settings);
      expect(yield* f.fs.readFileString(f.files.codex)).toBe(settings);
      expect(yield* f.fs.readFileString(f.files.omp)).toBe('export default function own() {}\n');

      // A direct command follows the Claude link and keeps it.
      yield* f.command('claude');
      expect(yield* f.fs.readLink(f.files.claude)).toBe(target);
      expect(yield* f.current).toEqual(['claude', 'cursor']);
      yield* f.command('claude', true);
      expect(yield* f.fs.readLink(f.files.claude)).toBe(target);
      expect(JSON.parse(yield* f.fs.readFileString(target))).toEqual({model: 'own'});

      yield* f.fs.remove(f.files.claude);
      for (const invalid of ['{broken', '[]', '{"hooks":[]}', '{"hooks":{"Stop":{}}}']) {
        yield* f.write(f.files.claude, invalid);
        expect(String(yield* Effect.flip(f.command('claude')))).toContain(f.files.claude);
        expect(yield* f.fs.readFileString(f.files.claude)).toBe(invalid);
      }
    }),
  );

  example(
    'uninstall removes the Codex hooks, continues after a refused file, and records no opt-out',
    Effect.gen(function* () {
      const f = yield* fixture;
      const claude = JSON.stringify(withThreadnoteHooks({}));
      yield* f.write(f.files.claude, claude);
      yield* f.fs.chmod(f.files.claude, 0o444);
      yield* f.write(f.files.codex, JSON.stringify(withCodexHooks({})));
      yield* f.write(f.files.cursor, JSON.stringify(withCursorHooks({}, 'desktop')));
      const {output} = yield* captureConsole(f.provide(removeManagedHooks(f.config, undefined, false)));
      expect(output).toContain(`WARN The claude hooks in ${f.files.claude}`);
      expect(yield* f.fs.readFileString(f.files.claude)).toBe(claude);
      expect(yield* f.current).toEqual(['claude']);
      expect(yield* f.fs.exists(f.config.agentContextHome)).toBe(false);
    }),
  );

  example(
    'reports the live hook states, and warns only about hooks that the automatic step should keep current',
    Effect.gen(function* () {
      const f = yield* fixture;
      const states = (platform?: NodeJS.Platform) =>
        f
          .at(platform)(readHookStates(f.config))
          .pipe(Effect.map(found => EffectRecord.fromIterableWith(found, ({client, state}) => [client, state])));
      const status = (platform?: NodeJS.Platform) =>
        f
          .at(platform)(hooksDoctorCheck(f.config))
          .pipe(Effect.map(check => check.status));
      expect(yield* states()).toEqual({});
      expect(yield* status()).toBe('ok');

      yield* f.connect({claude: userReceipt, codex: userReceipt, cursor: userReceipt});
      yield* f.write(f.files.codex, '{broken');
      yield* f.write(
        f.files.cursor,
        JSON.stringify({version: 1, hooks: {stop: [{_threadnote: 'managed', command: 'threadnote old'}]}}),
      );
      expect(yield* states()).toEqual({claude: 'missing', codex: 'refused', cursor: 'outdated'});
      expect(yield* status()).toBe('warn');
      expect(yield* states('win32')).toMatchObject({claude: 'missing', codex: 'missing'});
      expect(yield* status('win32')).toBe('ok');

      yield* f.fs.remove(f.files.codex);
      yield* f.step();
      yield* f.command('codex', true);
      expect(yield* states()).toEqual({claude: 'installed', codex: 'off', cursor: 'installed'});
      expect(yield* status()).toBe('ok');
      yield* f.write(`${f.config.agentContextHome}/integrations/hooks.json`, '{"version":2}');
      expect(yield* status()).toBe('warn');
    }),
  );
});
