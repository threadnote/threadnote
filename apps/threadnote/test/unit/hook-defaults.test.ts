import {BunFileSystem, BunPath} from '@effect/platform-bun';
import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, DateTime, Effect, FileSystem, Layer, Path} from 'effect';
import type {SecureRandom} from 'effect/crypto';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {describe, expect} from 'vitest';
import {CommandExecutor} from '@threadnote/platform/command';
import {isJsonObject, type JsonObject} from '@threadnote/platform/json';
import {SystemInfo} from '@threadnote/platform/system';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {
  writeAgentIntegrationRegistry,
  type AgentIntegrationMcpReceipt,
} from '@threadnote/threadnote/agent_integration/registry';
import {OTHER_CLAUDE_HOOK_COMMANDS} from '@threadnote/threadnote/constants';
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
  recordHookChoice,
  removeManagedHooks,
  runHooksCommand,
} from '@threadnote/threadnote/hook_defaults';
import {hasManagedClaudeHooks, withThreadnoteHooks} from '@threadnote/threadnote/hooks';
import type {AgentClient} from '@threadnote/threadnote/types';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {TestSystemInfoLayer} from '../helpers/system-layer.js';

/** No test may show a real notification or run a real agent. The fake Claude Code prints its registration. */
const commands = (sent: string[], claude: {scope: string}, home: string) =>
  CommandExecutor.of({
    execute: (executable, args, options) =>
      Effect.suspend(() => {
        if (EffectString.endsWith('/claude')(executable))
          return Effect.succeed({
            exitCode: args[0] === '--version' || options?.cwd === home ? 0 : 1,
            stderr: '',
            stdout: `threadnote:\n  Scope: ${claude.scope}\n  Type: stdio\n`,
          });
        sent.push(EffectArray.join(args, ' '));
        return Effect.die('the notifier failed');
      }),
    executeStreaming: () => Effect.die('unexpected command'),
  });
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
  const notifications: string[] = [];
  const claude = {scope: 'User config (available in all your projects)'};
  const bin = path.join(home, 'bin');
  yield* fs.makeDirectory(bin);
  yield* fs.writeFileString(path.join(bin, 'claude'), '#!/bin/sh\nexit 1\n', {mode: 0o755});
  const installRoot = path.join(home, 'install');
  const optOutFile = path.join(home, '.threadnote', 'integrations', 'hooks.json');
  const at =
    (platform: NodeJS.Platform = 'linux') =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(CommandExecutor, commands(notifications, claude, home)),
        Effect.provideService(
          SystemInfo,
          SystemInfo.of({
            ...base,
            environment: () => ({PATH: bin, THREADNOTE_INSTALL_ROOT: installRoot}),
            homeDirectory: home,
            platform,
            stdoutIsTTY: false,
          }),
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
  const current = Effect.filter(HOOK_CLIENTS, client => provide(hasCurrentHooks(config, client)));
  return {
    at,
    claude,
    command,
    config,
    connect,
    current,
    files,
    fs,
    home,
    installRoot,
    notifications,
    optOutFile,
    path,
    provide,
    step,
    write,
  };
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
    'installs the finish check only while the code graph is on, and keeps user hooks',
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.connect(allConnected);
      const own = {hooks: [{type: 'command', command: 'own-hook'}]};
      yield* f.write(f.files.claude, JSON.stringify({hooks: {Stop: [{...own, matcher: ''}]}}));
      yield* f.write(f.files.codex, JSON.stringify({hooks: {Stop: [own]}}));
      const files = [f.files.claude, f.files.codex, f.files.cursor];
      const contents = Effect.forEach(files, file => f.fs.readFileString(file));
      yield* f.step();
      const on = yield* contents;
      for (const content of on) expect(content).toContain('prefinish-hook');

      const off: RuntimeConfig = {...f.config, codeGraph: 'off'};
      yield* f.provide(applyHookDefaults(off, {dryRun: false}));
      const [claude, codex, cursor] = yield* contents;
      for (const content of [claude, codex, cursor]) expect(content).not.toContain('prefinish-hook');
      expect(JSON.parse(claude)).toMatchObject({hooks: {Stop: [own]}});
      expect(JSON.parse(codex)).toMatchObject({hooks: {Stop: [own]}});
      // Claude test runs also verify the outcome of a stored memory. Cursor test runs serve only the finish check.
      expect(claude).toContain('test-run-hook');
      expect(EffectRecord.keys(JSON.parse(cursor).hooks)).toEqual(['sessionStart', 'postToolUse']);
      for (const client of HOOK_CLIENTS) expect(yield* f.provide(hasCurrentHooks(off, client))).toBe(true);

      yield* f.step();
      expect(yield* contents).toEqual(on);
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
        cursor: {artifactProfile: 'cursor-cloud-personal', external: true, name: 'threadnote', repair: false},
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
      expect(yield* f.at('win32')(hasCurrentHooks(f.config, 'cursor'))).toBe(true);
    }),
  );

  example(
    'calls the commands of earlier versions outdated, replaces them in place, and keeps plain commands on Windows',
    Effect.gen(function* () {
      const f = yield* fixture;
      const own = {type: 'command', command: 'own-hook'};
      const group = (command: string) => ({hooks: [{type: 'command', command}, own]});
      const entry = (command: string) => ({_threadnote: 'managed', type: 'command', command});
      const failsOpen = (command: string) => `sh -c 'out=$(${command} 2>/dev/null) && printf "%s" "$out" || true'`;
      // Claude Code can drop the marker, and Codex has none.
      const claude = {
        PreToolUse: [group('threadnote code-brief-hook')],
        SessionStart: [group('threadnote session-start-hook --claude-payload')],
      };
      const codex = {
        PreToolUse: [group('threadnote code-brief-hook')],
        Stop: [group(failsOpen('threadnote prefinish-hook --host codex'))],
        UserPromptSubmit: [group('threadnote codex-resume-hook')],
      };
      const cursor = {
        sessionStart: [entry('threadnote cursor-hook sessionStart')],
        stop: [entry(failsOpen('threadnote prefinish-hook --host cursor'))],
      };
      const read = (file: string) => Effect.map(f.fs.readFileString(file), (content): unknown => JSON.parse(content));
      yield* f.connect({claude: userReceipt, codex: userReceipt, cursor: userReceipt});
      const clients = ['claude', 'codex', 'cursor'];
      for (const [platform, isPlain] of [
        ['linux', false],
        ['win32', true],
      ] as const) {
        yield* f.write(f.files.claude, JSON.stringify({hooks: claude}));
        yield* f.write(f.files.codex, JSON.stringify({hooks: codex}));
        yield* f.write(f.files.cursor, JSON.stringify({version: 1, hooks: cursor}));
        const before = yield* f.at(platform)(readHookStates(f.config));
        expect(EffectArray.map(before, state => state.client)).toEqual(clients);
        for (const {detail} of before) expect(detail).toMatch(/^outdated; run threadnote repair/u);

        yield* f.at(platform)(applyHookDefaults(f.config, {dryRun: false}));
        const after = yield* f.at(platform)(readHookStates(f.config));
        for (const {detail} of after) expect(detail).toMatch(/^installed;/u);
        const command = (plain: string) =>
          isPlain ? plain : EffectString.replace('|| true', '|| cat >/dev/null')(failsOpen(plain));
        // Codex stores trust by position, so each new command takes the place of the old one.
        expect(yield* read(f.files.codex)).toMatchObject({
          hooks: {
            PreToolUse: [{hooks: [{command: command('threadnote code-brief-hook')}, own]}],
            UserPromptSubmit: [{hooks: [{command: command('threadnote codex-resume-hook')}, own]}],
          },
        });
        expect(yield* read(f.files.claude)).toMatchObject({
          hooks: {
            PreToolUse: [{hooks: [own]}, {hooks: [{command: command('threadnote code-brief-hook')}]}],
            SessionStart: [
              {hooks: [own]},
              {hooks: [{command: command('threadnote session-start-hook --claude-payload')}]},
            ],
          },
        });
        const plain = EffectString.includes('"command":"threadnote cursor-hook sessionStart"');
        expect(plain(JSON.stringify(yield* read(f.files.cursor)))).toBe(isPlain);
      }
      // A removal also finds the old commands.
      yield* f.write(f.files.codex, JSON.stringify({hooks: codex}));
      yield* f.command('codex', true);
      expect(yield* read(f.files.codex)).toEqual({hooks: EffectRecord.map(codex, () => [{hooks: [own]}])});
    }),
  );

  example(
    'writes the hooks of a project only into that project',
    Effect.gen(function* () {
      const f = yield* fixture;
      for (const [agent, folder, name] of [
        ['claude', '.claude', 'settings.json'],
        ['cursor', '.cursor', 'hooks.json'],
      ] as const) {
        const project = `${f.home}/${agent}-project`;
        // The name starts with the name of the project.
        const outside = `${project}-other`;
        yield* f.fs.makeDirectory(outside);
        const run = (remove = false) =>
          runHooksCommand(f.config, agent, {apply: true, project, remove, target: 'cloud'}).pipe(
            f.provide,
            captureConsole,
          );
        expect(String(yield* Effect.flip(run()))).toContain('does not exist');
        expect(yield* f.fs.exists(project)).toBe(false);
        yield* f.fs.writeFileString(project, '');
        expect(String(yield* Effect.flip(run()))).toContain('is not a folder');
        yield* f.fs.remove(project);

        yield* f.fs.makeDirectory(`${project}/settings`, {recursive: true});
        const link = `${project}/${folder}`;
        for (const target of [outside, `${f.home}/missing`]) {
          yield* f.fs.symlink(target, link);
          expect(String(yield* Effect.flip(run()))).toContain('Refusing to write through the link');
          yield* f.fs.remove(link);
        }
        expect(yield* f.fs.readDirectory(outside)).toEqual([]);
        expect(yield* f.fs.exists(`${f.home}/missing`)).toBe(false);

        yield* f.fs.symlink('settings', link);
        expect((yield* run()).output).toContain('is not the root of a Git repository');
        expect(yield* f.fs.readDirectory(`${project}/settings`)).toEqual([name]);

        // A removal without its own entry keeps each byte, also with another Threadnote hook in the file.
        const other = {hooks: {SessionStart: [{hooks: [{type: 'command', command: 'threadnote session-start-hook'}]}]}};
        yield* f.fs.makeDirectory(`${project}/.git`);
        for (const content of [
          '{"hooks": {}}',
          '{"hooks": {"PreToolUse": [], "postToolUse": []}}',
          JSON.stringify(other),
        ]) {
          yield* f.write(`${link}/${name}`, content);
          const {output} = yield* run(true);
          expect(output).toContain('already absent');
          expect(output).not.toContain('Git repository');
          expect(yield* f.fs.readFileString(`${link}/${name}`)).toBe(content);
        }
      }
    }),
  );

  example(
    'refuses the options of a project for an agent that has only user hooks',
    Effect.gen(function* () {
      const f = yield* fixture;
      const project = `${f.home}/project`;
      yield* f.fs.makeDirectory(project);
      yield* f.command('codex', true);
      for (const agent of ['codex', 'omp'] as const)
        for (const options of [{project}, {target: 'cloud'}, {project, target: 'cloud'}] as const)
          expect(
            String(
              yield* runHooksCommand(f.config, agent, {apply: true, ...options}).pipe(
                f.provide,
                captureConsole,
                Effect.flip,
              ),
            ),
          ).toContain('--target and --project');
      expect(yield* f.fs.readDirectory(project)).toEqual([]);
      expect(yield* f.fs.exists(f.files.codex)).toBe(false);
      expect(yield* f.fs.exists(f.files.omp)).toBe(false);
      expect(yield* f.provide(readHookOptOuts)).toEqual(['codex']);

      const empty = '{"hooks": {"Stop": []}}';
      for (const agent of ['claude', 'codex'] as const) {
        yield* f.write(f.files[agent], empty);
        yield* f.command(agent, true);
        expect(yield* f.fs.readFileString(f.files[agent])).toBe(empty);
      }
    }),
  );

  example(
    'keeps removed hooks away until the user installs them again',
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.connect(allConnected);
      // The entries are already absent, and an explicit choice for a project file does not count.
      yield* f.command('cursor', true);
      yield* f.fs.makeDirectory(`${f.home}/project`);
      yield* f.provide(
        runHooksCommand(f.config, 'cursor', {apply: true, project: `${f.home}/project`, target: 'cloud'}),
      );
      yield* f.command('claude', true);
      const inProject = {apply: true, project: `${f.home}/project`, target: 'cloud'} as const;
      const cloudHooks = (options: Parameters<typeof runHooksCommand>[2]) =>
        runHooksCommand(f.config, 'claude', options).pipe(f.provide, captureConsole);
      expect((yield* cloudHooks(inProject)).output).toContain('commit this file');
      expect((yield* cloudHooks(inProject)).output).toContain('already managed');
      expect(yield* f.fs.readFileString(`${f.home}/project/.claude/settings.json`)).toContain('code-brief-hook');
      for (const {project, target} of [
        {...inProject, project: undefined},
        {...inProject, target: undefined},
      ])
        expect(String(yield* Effect.flip(cloudHooks({apply: true, project, target})))).toContain('--target cloud');
      expect(yield* f.fs.exists(f.files.claude)).toBe(false);
      expect(yield* f.provide(readHookOptOuts)).toEqual(['cursor', 'claude']);
      yield* f.command('claude');
      expect(yield* f.provide(readHookOptOuts)).toEqual(['cursor']);
      expect((yield* f.fs.stat(f.optOutFile)).mode & 0o777).toBe(0o600);
      expect(yield* f.step({reportOptOut: true})).toContain('threadnote install-hooks cursor --apply');
      expect(yield* f.current).toEqual(['claude', 'codex', 'omp']);

      // An opted-out agent gets no refresh, also from another Threadnote home.
      const old = JSON.stringify({version: 1, hooks: {stop: [{_threadnote: 'managed', command: 'threadnote old'}]}});
      yield* f.write(f.files.cursor, old);
      expect(yield* f.step()).toBe('');
      const other = {...f.config, agentContextHome: `${f.home}/other-home`};
      yield* f.provide(applyHookDefaults(other, {dryRun: false}));
      expect(yield* f.fs.readFileString(f.files.cursor)).toBe(old);

      yield* f.command('cursor');
      expect(yield* f.provide(readHookOptOuts)).toEqual([]);
      expect(yield* f.current).toEqual([...HOOK_CLIENTS]);

      const off = yield* f.step({choice: 'off', dryRun: true});
      expect(off).toContain('threadnote install-hooks omp --remove --apply');
      expect(yield* f.provide(readHookOptOuts)).toEqual([]);
      yield* f.provide(recordHookChoice(f.config, 'off'));
      yield* f.step({choice: 'off'});
      expect(yield* f.provide(readHookOptOuts)).toEqual([...HOOK_CLIENTS]);
      expect(yield* f.current).toEqual([...HOOK_CLIENTS]);
      yield* f.fs.remove(f.files.cursor);
      yield* f.provide(recordHookChoice(f.config, 'on'));
      yield* f.step({choice: 'on'});
      expect(yield* f.current).toEqual([...HOOK_CLIENTS]);
    }),
  );

  example(
    'never drops a choice that it cannot read, and replaces the file only for all agents',
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.connect(allConnected);
      const missing = `${f.home}/missing.json`;
      for (const damage of [f.write(f.optOutFile, '{broken'), f.fs.symlink(missing, f.optOutFile)]) {
        yield* f.fs.remove(f.optOutFile, {force: true});
        yield* damage;
        expect(yield* f.step()).toContain('WARN');
        expect(String(yield* Effect.flip(f.command('cursor')))).toContain(f.optOutFile);
        expect(String(yield* Effect.flip(f.command('cursor', true)))).toContain(f.optOutFile);
        const single = f.provide(recordHookChoice(f.config, 'off', 'cursor'));
        expect(String(yield* Effect.flip(single))).toContain(f.optOutFile);
        expect(yield* f.current).toEqual([]);
      }
      yield* f.provide(recordHookChoice(f.config, 'off'));
      expect(yield* f.provide(readHookOptOuts)).toEqual([...HOOK_CLIENTS]);
      expect(yield* f.fs.exists(missing)).toBe(false);
    }),
  );

  example(
    'recognizes Claude hooks after Claude Code dropped the marker',
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.connect({claude: userReceipt});
      const ownHook = {hooks: [{type: 'command', command: 'own-hook'}], matcher: 'Bash'};
      const own = {hooks: {Stop: [ownHook]}};
      const managed = withThreadnoteHooks(own);
      const stripped = EffectString.replaceAll('"_threadnote":"managed",', '')(JSON.stringify(managed));
      expect(stripped).not.toContain('_threadnote');
      yield* f.write(f.files.claude, stripped);
      expect(yield* f.step()).toBe('');
      expect(yield* f.fs.readFileString(f.files.claude)).toBe(stripped);

      const read = Effect.map(f.fs.readFileString(f.files.claude), (content): unknown => JSON.parse(content));
      const once = withThreadnoteHooks({}).hooks;
      const doubled = EffectRecord.map(isJsonObject(once) ? once : {}, groups => {
        const marked = EffectArray.isArray(groups) ? groups : [];
        return [
          ownHook,
          ...marked,
          ...EffectArray.map(marked, group => (isJsonObject(group) ? {...group, _threadnote: undefined} : group)),
          ...EffectArray.map(OTHER_CLAUDE_HOOK_COMMANDS, command => ({hooks: [{type: 'command', command}]})),
        ];
      });
      yield* f.write(f.files.claude, JSON.stringify({hooks: doubled}));
      yield* f.step();
      expect(yield* read).toEqual(withThreadnoteHooks({hooks: EffectRecord.map(doubled, () => [ownHook])}));

      // Claude Code also drops the marker of a group that got a hook of the user.
      const kept = {hooks: [{type: 'command', command: 'own-c'}], matcher: ''};
      const mixed = {...kept, hooks: [{type: 'command', command: 'threadnote session-start-hook'}, ...kept.hooks]};
      yield* f.write(f.files.claude, JSON.stringify({hooks: {SessionStart: [mixed]}}));
      expect(yield* f.provide(hasManagedClaudeHooks())).toBe(true);
      yield* f.step();
      expect(yield* read).toEqual(withThreadnoteHooks({hooks: {SessionStart: [kept]}}));
      const repaired = yield* f.fs.readFileString(f.files.claude);
      expect(yield* f.step()).toBe('');
      expect(yield* f.fs.readFileString(f.files.claude)).toBe(repaired);
      yield* f.write(f.files.claude, JSON.stringify({hooks: {SessionStart: [mixed]}}));
      yield* f.command('claude', true);
      expect(yield* read).toEqual({hooks: {SessionStart: [kept]}});

      yield* f.write(f.files.claude, stripped);
      yield* f.command('claude', true);
      expect(yield* read).toEqual(own);
    }),
  );

  example(
    'reports and removes an old pre-compaction entry, and then changes nothing',
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.connect(allConnected);
      yield* f.step();
      const read = (file: string) =>
        Effect.map(f.fs.readFileString(file), (content): JsonObject => JSON.parse(content));
      const claude = yield* read(f.files.claude);
      const cursor = yield* read(f.files.cursor);
      const omp = yield* f.fs.readFileString(f.files.omp);
      const withEvent = (settings: JsonObject, event: string, entries: readonly unknown[]) => {
        const hooks = isJsonObject(settings.hooks) ? settings.hooks : {};
        return {...settings, hooks: {[event]: entries, ...hooks}};
      };
      const hook = {type: 'command', command: 'threadnote pre-compact-hook'};
      const unmarked = {matcher: '', hooks: [hook]};
      const marked = {_threadnote: 'managed', ...unmarked};
      const own = {matcher: 'auto', hooks: [{type: 'command', command: 'own-compact'}]};
      const old = {_threadnote: 'managed', command: 'threadnote cursor-hook preCompact', timeout: 15};

      for (const [entries, kept] of [
        [[marked], undefined],
        [[unmarked], undefined],
        [
          [own, marked, {...own, hooks: [hook, ...own.hooks]}],
          [own, own],
        ],
      ] as const) {
        yield* f.write(f.files.claude, JSON.stringify(withEvent(claude, 'PreCompact', entries)));
        yield* f.write(f.files.cursor, JSON.stringify(withEvent(cursor, 'preCompact', [old])));
        yield* f.write(f.files.omp, `${omp}// pi.on('session_before_compact')\n`);
        expect(yield* f.current).toEqual(['codex']);
        const states = yield* f.provide(readHookStates(f.config));
        for (const {client, detail} of states)
          expect([client, EffectString.startsWith('outdated')(detail)]).toEqual([client, client !== 'codex']);
        expect(yield* f.provide(hooksDoctorCheck(f.config))).toMatchObject({status: 'warn'});

        expect(linesWith(yield* f.step(), 'Updated ')).toBe(3);
        expect(yield* read(f.files.claude)).toEqual(
          kept === undefined ? claude : withEvent(claude, 'PreCompact', kept),
        );
        expect(yield* read(f.files.cursor)).toEqual(cursor);
        expect(yield* f.fs.readFileString(f.files.omp)).toBe(omp);
        expect(yield* f.step()).toBe('');
        expect(yield* f.provide(hooksDoctorCheck(f.config))).toMatchObject({status: 'ok'});
      }

      // An empty array of the user stays.
      const empty = JSON.stringify(withEvent(claude, 'PreCompact', []));
      yield* f.write(f.files.claude, empty);
      expect(yield* f.step()).toBe('');
      expect(yield* f.fs.readFileString(f.files.claude)).toBe(empty);
      // The direct commands also remove the entry.
      yield* f.write(f.files.claude, JSON.stringify(withEvent(claude, 'PreCompact', [unmarked])));
      yield* f.command('claude');
      expect(yield* read(f.files.claude)).toEqual(claude);
      yield* f.write(f.files.claude, JSON.stringify({hooks: {PreCompact: [own, unmarked]}}));
      yield* f.command('claude', true);
      expect(yield* read(f.files.claude)).toEqual({hooks: {PreCompact: [own]}});
    }),
  );

  example(
    'keeps a hook that the user added to a marked Claude group',
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.connect({claude: userReceipt});
      const own = {type: 'command', command: 'own-stop'};
      const old = {type: 'command', command: 'threadnote old-stop-hook'};
      const group = {matcher: '', timeoutNote: 'own field'};
      const mixed = {Stop: [{_threadnote: 'managed', ...group, hooks: [old, own]}]};
      const kept = {hooks: {Stop: [{...group, hooks: [own]}]}};
      const read = Effect.map(f.fs.readFileString(f.files.claude), (content): unknown => JSON.parse(content));

      yield* f.write(f.files.claude, JSON.stringify({hooks: mixed}));
      yield* f.step();
      expect(yield* read).toEqual(withThreadnoteHooks(kept));
      const repaired = yield* f.fs.readFileString(f.files.claude);
      expect(yield* f.step()).toBe('');
      expect(yield* f.fs.readFileString(f.files.claude)).toBe(repaired);

      yield* f.write(f.files.claude, JSON.stringify({hooks: mixed}));
      yield* f.command('claude', true);
      expect(yield* read).toEqual(kept);
    }),
  );

  example(
    'adds Claude hooks for an old registration only when Claude Code has it in the user scope',
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.connect({claude: {name: 'threadnote', repair: false}});
      for (const scope of ['Project config (shared via .mcp.json)', 'Local config (private to you)', 'new text']) {
        f.claude.scope = scope;
        expect(yield* f.step()).toBe('');
        expect(yield* f.current).toEqual([]);
        expect(yield* f.provide(hooksDoctorCheck(f.config))).toMatchObject({
          detail: expect.stringContaining('threadnote install-hooks claude --apply'),
          status: 'ok',
        });
        const all = yield* f.step({choice: 'on'});
        expect(all).toContain('threadnote install-hooks <agent> --apply');
      }
      f.claude.scope = 'User config (available in all your projects)';
      expect(yield* f.provide(hooksDoctorCheck(f.config))).toMatchObject({status: 'warn'});
      expect(yield* f.step({choice: 'on'})).not.toContain('<agent>');
      expect(yield* f.current).toEqual(['claude']);
    }),
  );

  example(
    'notifies once about hooks that an automatic update adds, and a failing notifier changes nothing',
    Effect.gen(function* () {
      const f = yield* fixture;
      // The first repair writes this receipt for an entry from before the registry.
      yield* f.connect({claude: {name: 'threadnote', repair: false}, cursor: userReceipt});
      yield* f.command('cursor');
      const state = f.path.join(f.installRoot, 'auto-update.json');
      const startedAt = DateTime.formatIso(yield* DateTime.now);
      const running = {attempt: 1, fromVersion: '6.0.0-beta.3', startedAt};
      yield* f.write(state, JSON.stringify({policy: 'automatic', running, version: 1}));
      yield* f.step({dryRun: true});
      expect(f.notifications).toEqual([]);
      yield* f.step();
      yield* f.step();
      expect(yield* f.current).toEqual(['claude', 'cursor']);
      expect(f.notifications).toHaveLength(1);
      expect(f.notifications[0]).toContain('claude');
      expect(f.notifications[0]).not.toContain('cursor');

      // A repair of the user has no running update.
      yield* f.fs.remove(state);
      yield* f.fs.remove(f.files.claude);
      yield* f.step();
      expect(yield* f.current).toEqual(['claude', 'cursor']);
      expect(f.notifications).toHaveLength(1);
    }),
  );

  example(
    'says that Codex needs a review of its hooks: after an automatic update that adds or changes them, and in doctor',
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.connect({codex: userReceipt, cursor: userReceipt});
      const startedAt = DateTime.formatIso(yield* DateTime.now);
      const running = {attempt: 1, fromVersion: '6.0.0-beta.8', startedAt};
      yield* f.write(
        f.path.join(f.installRoot, 'auto-update.json'),
        JSON.stringify({policy: 'automatic', running, version: 1}),
      );
      yield* f.step();
      expect(f.notifications).toHaveLength(1);
      expect(f.notifications[0]).toMatch(/\/hooks.*codex, cursor.*update --status/u);

      yield* f.write(f.files.codex, JSON.stringify(withCodexHooks({}, false, false)));
      yield* f.step();
      expect(yield* f.current).toEqual(['codex', 'cursor']);
      expect(f.notifications).toHaveLength(2);
      expect(f.notifications[1]).toContain('/hooks');
      expect(f.notifications[1]).not.toContain('added');
      // A changed hook of another agent needs no review.
      yield* f.write(f.files.cursor, JSON.stringify({version: 1, hooks: {stop: [{_threadnote: 'managed'}]}}));
      yield* f.step();
      expect(f.notifications).toHaveLength(2);

      const {detail, status} = yield* f.provide(hooksDoctorCheck(f.config));
      expect(status).toBe('ok');
      expect(detail).toMatch(/^codex: installed; [^|]*\/hooks[^|]*\| cursor: installed; (?!.*\/hooks)/u);
    }),
  );

  example(
    'removes the omp hook from its recorded root',
    Effect.gen(function* () {
      const f = yield* fixture;
      const hostRoot = `${f.home}/other-omp`;
      yield* f.connect({omp: {...userReceipt, hostRoot}});
      yield* f.step();
      expect(yield* f.provide(hasCurrentHooks(f.config, 'omp', hostRoot))).toBe(true);
      yield* f.command('omp', true);
      expect(yield* f.provide(hasCurrentHooks(f.config, 'omp', hostRoot))).toBe(false);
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
    'uninstall names each hook file that it cannot read, and does not change it',
    Effect.gen(function* () {
      const f = yield* fixture;
      const remove = (dryRun: boolean) =>
        captureConsole(f.provide(removeManagedHooks(f.config, undefined, dryRun))).pipe(
          Effect.map(result => result.output),
        );
      expect(yield* remove(false)).not.toContain('WARN');
      const cut = (settings: JsonObject) => EffectString.slice(0, -1)(JSON.stringify(settings));
      const broken = {
        claude: cut(withThreadnoteHooks({})),
        codex: cut(withCodexHooks({})),
        cursor: cut(withCursorHooks({}, 'desktop')),
      };
      for (const client of ['claude', 'codex', 'cursor'] as const) {
        for (const other of ['{"hooks":{}}', '{"model":"threadnote"}', '{broken']) {
          yield* f.write(f.files[client], other);
          expect(yield* remove(false)).not.toContain('WARN');
        }
        yield* f.write(f.files[client], broken[client]);
        for (const dryRun of [true, false]) {
          const output = yield* remove(dryRun);
          expect(linesWith(output, 'WARN ')).toBe(1);
          expect(output).toContain(f.files[client]);
          // The command is gone after an uninstall, but not after a dry run.
          expect(EffectString.includes('run: threadnote uninstall')(output)).toBe(dryRun);
        }
        expect(yield* f.fs.readFileString(f.files[client])).toBe(broken[client]);
        yield* f.fs.remove(f.files[client]);
      }
    }),
  );

  example(
    'reports the live hook states, and warns only about hooks that the automatic step should keep current',
    Effect.gen(function* () {
      const f = yield* fixture;
      const states = (platform?: NodeJS.Platform) =>
        f
          .at(platform)(readHookStates(f.config))
          .pipe(
            Effect.map(found =>
              EffectRecord.fromIterableWith(found, ({client, detail}) => [client, /^\w+/u.exec(detail)?.[0]]),
            ),
          );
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
      expect(yield* states()).toEqual({claude: 'missing', codex: 'Refusing', cursor: 'outdated'});
      expect(yield* status()).toBe('warn');
      expect(yield* states('win32')).toMatchObject({claude: 'missing', codex: 'missing'});
      expect(yield* status('win32')).toBe('ok');

      yield* f.fs.remove(f.files.codex);
      yield* f.step();
      yield* f.command('codex', true);
      expect(yield* states()).toEqual({claude: 'installed', codex: 'off', cursor: 'installed'});
      expect(yield* status()).toBe('ok');
      yield* f.write(f.optOutFile, '{"version":2}');
      expect(yield* status()).toBe('warn');
    }),
  );
});
