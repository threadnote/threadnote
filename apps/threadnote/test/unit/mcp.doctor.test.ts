import {Array as EffectArray} from 'effect';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {withoutOmpPathSelectors} from '@threadnote/testing/omp-environment';
import {expect, it} from '@effect/vitest';
import {Effect, FileSystem, Path} from 'effect';
import {describe} from 'vitest';
import {agentAdapterStatus, runAgentAdapterAction} from '@threadnote/threadnote/agent_integration/adapter_actions';
import {getAgentAdapter} from '@threadnote/threadnote/agent_integration/adapters';
import {readAgentIntegrationRegistry} from '@threadnote/threadnote/agent_integration/registry';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {repairRegisteredMcpClients} from '@threadnote/threadnote/lifecycle';
import {setupSurfaceAction} from '@threadnote/threadnote/setup/runtime';
import {CommandExecutor, CommandTimedOut} from '@threadnote/platform/command';
import * as EffectString from 'effect/String';
import {SystemInfo} from '@threadnote/platform/system';
import {installAgentIntegration, migrateLegacyAgentIntegrations} from '@threadnote/threadnote/agent_integration/index';
import {
  isPersonalThreadnoteHome,
  mcpConfigurationChecks,
  removeMcpConfigs,
  runMcpInstall,
} from '@threadnote/threadnote/mcp/index';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import type {RuntimeConfig} from '@threadnote/workspace/config';

function runtime(home: string): RuntimeConfig {
  return {
    account: 'local',
    agentContextHome: home,
    agentId: 'threadnote',
    manifestPath: `${home}/seed-manifest.yaml`,
    user: 'tester',
  };
}

describe('MCP doctor checks', () => {
  // The fixture has a program without an extension, and Windows directory links need host privileges.
  it.effect.skipIf(process.platform === 'win32')(
    'repair keeps Claude on another home that exists, and doctor names that home',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const base = yield* SystemInfo;
        const executor = yield* CommandExecutor;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-claude-home-'}));
        const [user, bin] = [path.join(root, 'user'), path.join(root, 'bin')];
        const original = path.join(user, '.threadnote');
        const copy = path.join(root, 'copy');
        yield* fs.makeDirectory(user);
        yield* fs.makeDirectory(bin);
        yield* fs.writeFileString(path.join(bin, 'claude'), '#!/bin/sh\n');
        yield* fs.chmod(path.join(bin, 'claude'), 0o755);
        const environment = {PATH: bin, THREADNOTE_BIN_DIR: bin};
        const system = SystemInfo.of({...base, environment: () => environment, homeDirectory: user});
        let entry: readonly string[] | undefined;
        let isSlow = false;
        const commands = CommandExecutor.of({
          ...executor,
          execute: (executable, args) =>
            Effect.gen(function* () {
              if (args[1] === 'get') {
                if (isSlow)
                  return yield* CommandTimedOut.make({args, executable, message: 'timed out', timeoutMs: 5_000});
                // The program starts the server of the entry, and the server creates its home again.
                for (const home of claudeHome())
                  yield* fs.makeDirectory(path.join(home, 'runtime'), {recursive: true}).pipe(Effect.orDie);
              }
              if (args[1] === 'add') entry = args.slice(5);
              if (args[1] === 'remove') entry = undefined;
              const [command = '', ...rest] = entry?.slice(entry.indexOf('--') + 1) ?? [];
              const output = [
                'threadnote:',
                '  Scope: User config (available in all your projects)',
                '  Status: ✔ Connected',
                '  Type: stdio',
                `  Command: ${command}`,
                `  Args: ${EffectArray.join(rest, ' ')}`,
                '  Environment:',
                ...EffectArray.flatMap(entry ?? [], (value, index) =>
                  entry?.[index - 1] === '--env' ? [`    ${value}`] : [],
                ),
              ];
              return {
                exitCode: args[0] === '--version' || entry !== undefined ? 0 : 1,
                stderr: '',
                stdout: args[1] === 'get' && entry !== undefined ? EffectArray.join(output, '\n') : '',
              };
            }),
        });
        const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(Effect.provideService(SystemInfo, system), Effect.provideService(CommandExecutor, commands));
        const claudeHome = () =>
          EffectArray.map(
            EffectArray.filter(entry ?? [], EffectString.startsWith('THREADNOTE_HOME=')),
            EffectString.slice('THREADNOTE_HOME='.length),
          );
        const install = (home: string) =>
          runMcpInstall(runtime(home), 'claude', {apply: true}).pipe(captureConsole, run);
        const doctor = (home: string) => run(mcpConfigurationChecks(runtime(home)));
        const repair = (home: string, dryRun = false) =>
          Effect.flatMap(readAgentIntegrationRegistry(runtime(home)), registry =>
            repairRegisteredMcpClients(runtime(home), registry, ['claude'], dryRun).pipe(captureConsole, run),
          );

        yield* install(original);
        yield* fs.copy(original, copy);
        const command = `threadnote --home ${copy} mcp-install claude --apply`;
        for (const dryRun of [true, false]) {
          const {output} = yield* repair(copy, dryRun);
          expect(output).toContain(original);
          expect(output).toContain(command);
          expect(claudeHome()).toEqual([original]);
        }
        expect(yield* doctor(copy)).toMatchObject([{detail: expect.stringContaining(command), status: 'warn'}]);
        expect(yield* doctor(original)).toMatchObject([{name: 'claude MCP', status: 'ok'}]);

        // The shown command stops while the development workflows belong to the other path, so the text names that step.
        const index = path.join(copy, 'dev-skills', 'index.json');
        yield* fs.makeDirectory(path.dirname(index));
        yield* fs.writeFileString(
          index,
          JSON.stringify({home: original, installationRoot: root, schemaVersion: 2, targets: {}}),
        );
        expect((yield* Effect.result(install(copy)))._tag).toBe('Failure');
        expect(yield* doctor(copy)).toMatchObject([
          {detail: expect.stringMatching(/mcp-install claude --apply\nBefore that.*repair$/u), status: 'warn'},
        ]);
        yield* fs.remove(index);

        // An entry that was not read can belong to another home.
        isSlow = true;
        expect((yield* repair(copy)).output).toContain(`threadnote --home ${copy} repair`);
        expect(yield* doctor(copy)).toMatchObject([
          {detail: expect.stringContaining('did not answer in time'), status: 'warn'},
        ]);
        isSlow = false;
        expect(claudeHome()).toEqual([original]);

        // The user asks for the change: with the shown command, and with `threadnote setup claude`.
        yield* install(copy);
        expect(claudeHome()).toEqual([copy]);
        expect(yield* doctor(original)).toMatchObject([
          {detail: expect.stringContaining(`threadnote --home ${original} mcp-install claude --apply`), status: 'warn'},
        ]);
        const adapter = getAgentAdapter('claude-code')!;
        const {state} = yield* run(agentAdapterStatus(runtime(original), adapter));
        expect(setupSurfaceAction({detail: '', state})).toBe('repair');
        yield* runAgentAdapterAction(runtime(original), adapter, 'repair', true).pipe(captureConsole, run);
        expect(claudeHome()).toEqual([original]);

        // The old path of a moved home does not exist, and a link to a home is the same home.
        const moved = path.join(root, 'moved');
        yield* fs.rename(original, moved);
        expect(yield* doctor(moved)).toMatchObject([
          {detail: expect.stringContaining(`threadnote --home ${moved} repair`), status: 'warn'},
        ]);
        yield* repair(moved);
        expect(claudeHome()).toEqual([moved]);
        yield* fs.remove(original, {recursive: true});
        yield* fs.symlink(moved, original);
        expect(yield* doctor(original)).toMatchObject([{status: 'ok'}]);
        yield* repair(original);
        expect(claudeHome()).toEqual([original]);
      }).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('does not warn for installed hosts that were never configured', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const system = yield* SystemInfo;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-mcp-doctor-unregistered-'});
        const bin = path.join(root, 'bin');
        const codex = path.join(bin, 'codex');
        yield* fs.makeDirectory(bin, {recursive: true});
        yield* fs.writeFileString(
          codex,
          '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 1"; exit 0; fi\nexit 1\n',
        );
        yield* fs.chmod(codex, 0o755);
        const testSystem = SystemInfo.of({
          ...system,
          environment: () => ({...system.environment(), PATH: bin}),
          homeDirectory: path.join(root, 'user'),
        });

        const checks = yield* mcpConfigurationChecks(runtime(path.join(root, '.threadnote'))).pipe(
          Effect.provideService(SystemInfo, testSystem),
        );
        expect(checks).toEqual([]);
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('reports setup for an inferred Codex broker without a physical receipt', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const system = yield* SystemInfo;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-mcp-doctor-'});
        const bin = path.join(root, 'bin');
        const codex = path.join(bin, 'codex');
        yield* fs.makeDirectory(bin, {recursive: true});
        yield* fs.writeFileString(
          codex,
          '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 1"; exit 0; fi\nif [ "$1 $2 $3" = "mcp get threadnote" ]; then echo "command: /home/test/.local/bin/threadnote-mcp-server"; exit 0; fi\nexit 1\n',
        );
        yield* fs.chmod(codex, 0o755);
        const testSystem = SystemInfo.of({
          ...system,
          environment: () => ({...system.environment(), PATH: bin}),
          homeDirectory: path.join(root, 'user'),
        });

        const checks = yield* mcpConfigurationChecks(runtime(path.join(root, '.threadnote'))).pipe(
          Effect.provideService(SystemInfo, testSystem),
        );
        expect(checks).toContainEqual({
          detail: expect.stringContaining(
            'Set CODEX_HOME to the intended Codex home, then run `threadnote mcp-install codex --apply --name threadnote`',
          ),
          name: 'codex MCP',
          status: 'warn',
        });
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('checks only the registered host and uses its custom MCP name', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const system = yield* SystemInfo;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-mcp-doctor-custom-'});
        const user = path.join(root, 'user');
        const bin = path.join(root, 'bin');
        const calls = path.join(root, 'calls.txt');
        const codex = path.join(bin, 'codex');
        yield* fs.makeDirectory(bin, {recursive: true});
        yield* fs.writeFileString(
          codex,
          EffectArray.join(
            [
              '#!/bin/sh',
              'if [ "$1" = "--version" ]; then echo "codex-cli 1"; exit 0; fi',
              `printf '%s\\n' "$*" >> '${calls}'`,
              'if [ "$1 $2 $3" = "mcp get team-memory" ]; then',
              '  echo "command: /home/test/.local/bin/threadnote-mcp-server"',
              '  exit 0',
              'fi',
              'exit 1',
              '',
            ],
            '\n',
          ),
        );
        yield* fs.chmod(codex, 0o755);
        const testSystem = SystemInfo.of({
          ...system,
          environment: () => ({...system.environment(), PATH: bin}),
          homeDirectory: user,
        });
        const testRuntime = runtime(path.join(user, '.threadnote'));
        yield* installAgentIntegration(testRuntime, 'codex', {
          dryRun: false,
          name: 'team-memory',
          toolset: 'full',
        }).pipe(Effect.provideService(SystemInfo, testSystem));

        const checks = yield* mcpConfigurationChecks(testRuntime).pipe(Effect.provideService(SystemInfo, testSystem));

        expect(checks).toEqual([
          {
            detail: expect.stringContaining('threadnote mcp-install codex --apply --name team-memory'),
            name: 'codex MCP',
            status: 'warn',
          },
        ]);
        expect(yield* fs.exists(calls)).toBe(false);
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('warns when Codex and JSON hosts still invoke the direct MCP server', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const system = yield* SystemInfo;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-mcp-doctor-legacy-'});
        const bin = path.join(root, 'bin');
        const codex = path.join(bin, 'codex');
        const user = path.join(root, 'user');
        yield* fs.makeDirectory(path.join(user, '.cursor'), {recursive: true});
        yield* fs.makeDirectory(bin, {recursive: true});
        yield* fs.writeFileString(
          codex,
          '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 1"; exit 0; fi\nif [ "$1 $2 $3" = "mcp get threadnote" ]; then echo "command: /home/test/.local/bin/threadnote\nargs: mcp-server"; exit 0; fi\nexit 1\n',
        );
        yield* fs.chmod(codex, 0o755);
        yield* fs.writeFileString(
          path.join(user, '.cursor', 'mcp.json'),
          JSON.stringify({
            mcpServers: {threadnote: {args: ['mcp-server'], command: '/home/test/.local/bin/threadnote'}},
          }),
        );
        yield* fs.makeDirectory(path.join(user, '.omp', 'agent'), {recursive: true});
        yield* fs.writeFileString(
          path.join(user, '.omp', 'agent', 'mcp.json'),
          JSON.stringify({
            mcpServers: {threadnote: {args: ['mcp-server'], command: '/home/test/.local/bin/threadnote'}},
          }),
        );
        const testSystem = SystemInfo.of({
          ...system,
          environment: () => ({...system.environment(), PATH: bin}),
          homeDirectory: user,
          platform: 'linux',
        });

        const checks = yield* mcpConfigurationChecks(runtime(path.join(user, '.threadnote'))).pipe(
          Effect.provideService(SystemInfo, testSystem),
        );
        expect(checks).toContainEqual({
          detail: expect.stringContaining('has no receipt for a physical Codex home'),
          name: 'codex MCP',
          status: 'warn',
        });
        for (const name of ['cursor MCP', 'omp MCP']) {
          expect(checks).toContainEqual({
            detail: expect.stringContaining('legacy direct server command'),
            name,
            status: 'warn',
          });
        }
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('names a half-written JSON host file as the cause, and accepts an empty one', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const system = yield* SystemInfo;
      const user = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-mcp-doctor-invalid-'});
      const copilotFile = path.join(user, 'copilot.json');
      const testSystem = SystemInfo.of({
        ...system,
        environment: () => ({
          ...system.environment(),
          THREADNOTE_COPILOT_MCP_CONFIG: copilotFile,
        }),
        homeDirectory: user,
        platform: 'linux',
      });
      const testRuntime = runtime(path.join(user, '.threadnote'));
      const files = {
        copilot: copilotFile,
        cursor: path.join(user, '.cursor', 'mcp.json'),
      };
      yield* Effect.gen(function* () {
        for (const agent of ['copilot', 'cursor'] as const) {
          yield* installAgentIntegration(testRuntime, agent, {dryRun: false, name: 'threadnote', toolset: 'core'});
          yield* fs.makeDirectory(path.dirname(files[agent]), {recursive: true});
          for (const [content, detail] of [
            [
              '{"mcpServers": {',
              `${files[agent]} is not a valid JSON object. Correct this file, then run: threadnote repair`,
            ],
            ['\n', `${files[agent]} missing entry; run \`threadnote repair\``],
          ] as const) {
            yield* fs.writeFileString(files[agent], content);
            expect(yield* mcpConfigurationChecks(testRuntime)).toContainEqual({
              detail,
              name: `${agent} MCP`,
              status: 'warn',
            });
          }
        }
      }).pipe(Effect.provideService(SystemInfo, testSystem));
    }).pipe(Effect.scoped, provideTestLayer(ApplicationLayer)),
  );

  it.effect('recognizes a Windows JSON host that launches the broker through ComSpec', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const system = yield* SystemInfo;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-mcp-doctor-windows-broker-'});
        const user = path.join(root, 'user');
        const cursorConfig = path.join(user, '.cursor', 'mcp.json');
        yield* fs.makeDirectory(path.dirname(cursorConfig), {recursive: true});
        yield* fs.writeFileString(
          cursorConfig,
          JSON.stringify({
            mcpServers: {
              threadnote: {
                args: ['/d', '/c', 'C:\\Threadnote\\bin\\threadnote-mcp-server.cmd'],
                command: 'C:\\Windows\\System32\\cmd.exe',
              },
            },
          }),
        );
        const testSystem = SystemInfo.of({...system, homeDirectory: user, platform: 'win32'});

        const checks = yield* mcpConfigurationChecks(runtime(path.join(user, '.threadnote'))).pipe(
          Effect.provideService(SystemInfo, testSystem),
        );
        expect(checks).toContainEqual({
          detail: `threadnote broker configured in ${cursorConfig}`,
          name: 'cursor MCP',
          status: 'ok',
        });
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('reports a configured omp MCP broker in the native user config', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const system = yield* SystemInfo;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-mcp-doctor-omp-'});
        const user = path.join(root, 'user');
        const configPath = path.join(user, '.omp', 'agent', 'mcp.json');
        yield* fs.makeDirectory(path.dirname(configPath), {recursive: true});
        yield* fs.writeFileString(
          configPath,
          JSON.stringify({
            mcpServers: {threadnote: {command: path.join(root, 'bin', 'threadnote-mcp-server')}},
          }),
        );
        const testSystem = SystemInfo.of({
          ...system,
          environment: () => withoutOmpPathSelectors(system.environment()),
          homeDirectory: user,
          platform: 'linux',
        });

        const checks = yield* mcpConfigurationChecks(runtime(path.join(user, '.threadnote'))).pipe(
          Effect.provideService(SystemInfo, testSystem),
        );

        expect(checks).toContainEqual({
          detail: `threadnote broker configured in ${configPath}`,
          name: 'omp MCP',
          status: 'ok',
        });
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('reports each native omp disable mechanism independently', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const system = yield* SystemInfo;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-mcp-doctor-omp-disabled-'});
        for (const scenario of ['denylist', 'entry', 'both'] as const) {
          const user = path.join(root, scenario, 'user');
          const agentRoot = path.join(user, '.omp', 'agent');
          const configPath = path.join(agentRoot, 'mcp.json');
          const testRuntime = runtime(path.join(user, '.threadnote'));
          const testSystem = SystemInfo.of({
            ...system,
            environment: () => ({
              ...withoutOmpPathSelectors(system.environment()),
              PI_CODING_AGENT_DIR: agentRoot,
            }),
            homeDirectory: user,
            platform: 'linux',
          });
          yield* fs.makeDirectory(path.dirname(configPath), {recursive: true});
          yield* fs.writeFileString(
            configPath,
            JSON.stringify({
              ...(scenario === 'entry' ? {} : {disabledServers: ['threadnote']}),
              mcpServers: {
                threadnote: {
                  command: path.join(root, 'bin', 'threadnote-mcp-server'),
                  ...(scenario === 'denylist' ? {} : {enabled: false}),
                },
              },
            }),
          );
          yield* installAgentIntegration(testRuntime, 'omp', {
            dryRun: false,
            name: 'threadnote',
            toolset: 'core',
          }).pipe(Effect.provideService(SystemInfo, testSystem));

          const checks = yield* mcpConfigurationChecks(testRuntime).pipe(Effect.provideService(SystemInfo, testSystem));
          expect(checks, scenario).toContainEqual({
            detail: expect.stringContaining('disabled'),
            name: 'omp MCP',
            status: 'warn',
          });
        }
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('treats enabledServers as overriding an omp entry disabled flag', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const system = yield* SystemInfo;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-mcp-doctor-omp-enabled-'});
        const user = path.join(root, 'user');
        const configPath = path.join(user, '.omp', 'agent', 'mcp.json');
        const testRuntime = runtime(path.join(user, '.threadnote'));
        const testSystem = SystemInfo.of({
          ...system,
          environment: () => withoutOmpPathSelectors(system.environment()),
          homeDirectory: user,
          platform: 'linux',
        });
        yield* fs.makeDirectory(path.dirname(configPath), {recursive: true});
        yield* fs.writeFileString(
          configPath,
          JSON.stringify({
            enabledServers: ['threadnote'],
            mcpServers: {
              threadnote: {command: path.join(root, 'bin', 'threadnote-mcp-server'), enabled: false},
            },
          }),
        );
        yield* installAgentIntegration(testRuntime, 'omp', {
          dryRun: false,
          name: 'threadnote',
          toolset: 'core',
        }).pipe(Effect.provideService(SystemInfo, testSystem));

        const checks = yield* mcpConfigurationChecks(testRuntime).pipe(Effect.provideService(SystemInfo, testSystem));
        expect(checks).toContainEqual({
          detail: `threadnote broker configured in ${configPath}`,
          name: 'omp MCP',
          status: 'ok',
        });
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('does not promise automatic repair for a disabled legacy omp receipt', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const system = yield* SystemInfo;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-mcp-doctor-omp-legacy-disabled-'});
        const user = path.join(root, 'user');
        const agentRoot = path.join(user, '.omp', 'agent');
        const configPath = path.join(agentRoot, 'mcp.json');
        const testRuntime = runtime(path.join(user, '.threadnote'));
        const testSystem = SystemInfo.of({
          ...system,
          environment: () => ({
            ...withoutOmpPathSelectors(system.environment()),
            PI_CODING_AGENT_DIR: agentRoot,
          }),
          homeDirectory: user,
          platform: 'linux',
        });
        yield* fs.makeDirectory(path.dirname(configPath), {recursive: true});
        yield* fs.writeFileString(
          configPath,
          JSON.stringify({
            disabledServers: ['threadnote'],
            mcpServers: {threadnote: {command: path.join(root, 'bin', 'threadnote-mcp-server')}},
          }),
        );
        yield* migrateLegacyAgentIntegrations(testRuntime, ['omp'], false).pipe(
          Effect.provideService(SystemInfo, testSystem),
        );

        const checks = yield* mcpConfigurationChecks(testRuntime).pipe(Effect.provideService(SystemInfo, testSystem));
        expect(checks).toContainEqual({
          detail: expect.stringContaining('threadnote mcp-install omp --apply'),
          name: 'omp MCP',
          status: 'warn',
        });
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('does not inspect Cursor MCP when THREADNOTE_HOME is not the personal home', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const system = yield* SystemInfo;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-mcp-doctor-enterprise-'});
        const user = path.join(root, 'user');
        const enterpriseHome = path.join(root, 'homes', 'contributor-a');
        const cursorConfig = path.join(user, '.cursor', 'mcp.json');
        yield* fs.makeDirectory(path.dirname(cursorConfig), {recursive: true});
        yield* fs.makeDirectory(enterpriseHome, {recursive: true});
        yield* fs.writeFileString(
          cursorConfig,
          JSON.stringify({
            mcpServers: {
              threadnote: {command: '/home/test/.local/bin/threadnote-mcp-server'},
              'threadnote-org': {
                headers: {'threadnote-share-id': 'default'},
                url: 'http://127.0.0.1:18788/mcp',
              },
            },
          }),
        );
        const testSystem = SystemInfo.of({...system, homeDirectory: user, platform: 'linux'});
        const checks = yield* mcpConfigurationChecks(runtime(enterpriseHome)).pipe(
          Effect.provideService(SystemInfo, testSystem),
        );
        expect(
          EffectArray.filter(checks, check => check.name === 'cursor MCP' || check.name === 'copilot MCP'),
        ).toEqual([]);
        expect(JSON.stringify(yield* fs.readFileString(cursorConfig))).toContain('threadnote-org');
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  const endpoint = {headers: {'threadnote-share-id': 'engineering'}, url: 'https://composer.example.test/mcp'};
  const cursorOrgEntry = {
    auth: {
      CLIENT_ID: 'threadnote-composer',
      scopes: [
        'memory:read',
        'memory:propose:durable',
        'memory:review:durable',
        'memory:write:durable',
        'memory:write:handoff',
      ],
    },
    ...endpoint,
  };
  const copilotOrgEntry = {type: 'http', ...endpoint, oauth: {clientId: 'threadnote-composer'}};
  const retiredOrgFixture = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const system = yield* SystemInfo;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-mcp-retired-org-'}));
    const user = path.join(root, 'user');
    const bin = path.join(root, 'bin');
    const copilotConfig = path.join(user, 'copilot.json');
    yield* fs.makeDirectory(path.join(user, '.cursor'), {recursive: true});
    yield* fs.makeDirectory(bin, {recursive: true});
    yield* fs.writeFileString(path.join(bin, 'threadnote-mcp-server'), '');
    const testSystem = SystemInfo.of({
      ...system,
      environment: () => ({
        ...system.environment(),
        THREADNOTE_BIN_DIR: bin,
        THREADNOTE_COPILOT_MCP_CONFIG: copilotConfig,
      }),
      homeDirectory: user,
      platform: 'linux',
    });
    return {copilotConfig, cursorConfig: path.join(user, '.cursor', 'mcp.json'), fs, path, root, testSystem, user};
  });

  for (const {agent, container, entry, kept, name} of [
    {agent: 'cursor', container: 'mcpServers', entry: cursorOrgEntry, kept: false, name: 'managed Cursor'},
    {agent: 'copilot', container: 'servers', entry: copilotOrgEntry, kept: false, name: 'managed Copilot'},
    {
      agent: 'cursor',
      container: 'mcpServers',
      entry: {...cursorOrgEntry, auth: {...cursorOrgEntry.auth, CLIENT_ID: 'registered-client'}},
      kept: true,
      name: 'customized Cursor',
    },
    {
      agent: 'cursor',
      container: 'mcpServers',
      entry: {...cursorOrgEntry, url: 'http://composer.example.test/mcp'},
      kept: true,
      name: 'plain HTTP Cursor',
    },
  ] as const) {
    it.effect(`repairs and uninstalls beside a ${name} entry of the retired organization service`, () =>
      Effect.scoped(
        Effect.gen(function* () {
          const {copilotConfig, cursorConfig, fs, path, testSystem, user} = yield* retiredOrgFixture;
          const config = runtime(path.join(user, '.threadnote'));
          const configPath = agent === 'cursor' ? cursorConfig : copilotConfig;
          const servers = fs.readFileString(configPath).pipe(Effect.map(text => JSON.parse(text)[container]));
          const other = {command: 'other'};
          yield* fs.writeFileString(configPath, JSON.stringify({[container]: {other, 'threadnote-org': entry}}));
          yield* Effect.gen(function* () {
            for (const mode of ['setup', 'repair'] as const) {
              yield* captureConsole(runMcpInstall(config, agent, {apply: true}, mode));
              expect(yield* servers).toMatchObject({other, 'threadnote-org': entry});
            }
            expect(yield* mcpConfigurationChecks(config)).toContainEqual(
              expect.objectContaining({name: `${agent} MCP`, status: 'ok'}),
            );
            yield* captureConsole(removeMcpConfigs(agent, false));
          }).pipe(Effect.provideService(SystemInfo, testSystem));
          expect(yield* servers).toEqual(kept ? {other, 'threadnote-org': entry} : {other});
        }),
      ).pipe(provideTestLayer(ApplicationLayer)),
    );
  }

  it.effect('checks the project entry of another Threadnote home and refuses its user entry', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const {cursorConfig, fs, path, root, testSystem} = yield* retiredOrgFixture;
        const config = runtime(path.join(root, 'homes', 'contributor-a'));
        const project = path.join(root, 'repository');
        yield* fs.makeDirectory(project);
        yield* Effect.gen(function* () {
          const error = yield* runMcpInstall(config, 'cursor', {apply: true}).pipe(Effect.flip);
          expect(error).toMatchObject({message: expect.stringContaining('--project')});
          expect(yield* fs.exists(cursorConfig)).toBe(false);
          yield* captureConsole(runMcpInstall(config, 'cursor', {apply: true, project}));
          expect(yield* mcpConfigurationChecks(config)).toMatchObject([{name: 'cursor MCP', status: 'ok'}]);
        }).pipe(Effect.provideService(SystemInfo, testSystem));
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it('treats only ~/.threadnote as the personal home', () => {
    const resolve = (...parts: string[]) => EffectArray.join(parts, '/');
    expect(isPersonalThreadnoteHome('/home/tester/.threadnote', '/home/tester', resolve)).toBe(true);
    expect(isPersonalThreadnoteHome('/homes/contributor-a', '/home/tester', resolve)).toBe(false);
  });
});
