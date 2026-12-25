import {Array as EffectArray} from 'effect';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {withoutOmpPathSelectors} from '@threadnote/testing/omp-environment';
import {expect, it} from '@effect/vitest';
import {Effect, FileSystem, Path} from 'effect';
import {describe} from 'vitest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {SystemInfo} from '@threadnote/platform/system';
import {CommandExecutor, CommandTimedOut} from '@threadnote/platform/command';
import {getAgentAdapter} from '@threadnote/threadnote/agent_integration/adapters';
import {
  installAgentIntegration,
  migrateLegacyAgentIntegrations,
  readAgentIntegrationRegistry,
} from '@threadnote/threadnote/agent_integration/index';
import {repairRegisteredMcpClients} from '@threadnote/threadnote/lifecycle';
import {ensureSurface} from '@threadnote/threadnote/setup/runtime';
import {
  isPersonalThreadnoteHome,
  mcpConfigurationChecks,
  removeMcpConfigs,
  runMcpInstall,
} from '@threadnote/threadnote/mcp/index';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {findWorkingExecutable} from '@threadnote/threadnote/utils';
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
          detail: expect.stringMatching(/threadnote mcp-install codex --apply.*CODEX_HOME/u),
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
          detail: expect.stringContaining('threadnote mcp-install codex --apply'),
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

  it.effect('an entry that claude does not show in time is not missing, and only a missing one is written', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const system = yield* SystemInfo;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-mcp-slow-claude-'}));
      const bin = path.join(root, 'bin');
      yield* fs.makeDirectory(bin);
      yield* fs.writeFileString(path.join(bin, 'claude'), '#!/bin/sh\nexit 1\n', {mode: 0o755});
      const config = runtime(path.join(root, '.threadnote'));
      const adapter = getAgentAdapter('claude-code')!;
      const changes: string[] = [];
      let entry: string | undefined;
      let isSlow = false;
      let isHung = false;
      let hungProgram: string | undefined;
      let serverHangs = false;
      const commands = CommandExecutor.of({
        execute: (executable, args, options) =>
          Effect.suspend(() => {
            if (path.basename(executable) !== 'claude') return Effect.die(`Unexpected command ${executable}`);
            const isChange = args[1] === 'add' || args[1] === 'remove';
            // Claude shows the entry of a server that hangs after 30 seconds.
            const isLate = serverHangs && args[1] === 'get' && (options?.timeoutMs ?? 0) <= 30_000;
            if ((isHung && isChange) || isLate || executable === hungProgram || (isSlow && !isChange))
              // The real executor hides a timeout from a caller that allows a failure.
              return options?.allowFailure === true
                ? Effect.succeed({exitCode: 124, stderr: 'claude timed out', stdout: ''})
                : CommandTimedOut.make({args, executable, message: 'claude timed out', timeoutMs: 1});
            if (isChange) {
              changes.push(args[1]);
              const command = args.slice(args.indexOf('--') + 1);
              entry =
                args[1] === 'remove'
                  ? undefined
                  : EffectArray.join(
                      [
                        'threadnote:',
                        '  Scope: User config (available in all your projects)',
                        '  Type: stdio',
                        `  Command: ${command[0]}`,
                        `  Args: ${EffectArray.join(command.slice(1), ' ')}`,
                        '  Environment:',
                        ...EffectArray.flatMap(args, (value, index) =>
                          args[index - 1] === '--env' ? [`    ${value}`] : [],
                        ),
                      ],
                      '\n',
                    );
            }
            const issue = serverHangs ? '  Issue: MCP server "threadnote" connection timed out after 30000ms\n' : '';
            return Effect.succeed({
              exitCode: args[1] === 'get' && entry === undefined ? 1 : 0,
              stderr: '',
              stdout: `${issue}${entry ?? ''}\n`,
            });
          }),
        executeStreaming: () => Effect.die('unexpected command'),
      });
      yield* Effect.gen(function* () {
        const status = Effect.map(mcpConfigurationChecks(config), checks => checks[0]);
        const repair = Effect.flatMap(readAgentIntegrationRegistry(config), registry =>
          captureConsole(repairRegisteredMcpClients(config, registry, ['claude'], false)),
        );
        // A first setup writes the entry, and does not fail when it cannot check the result.
        isSlow = true;
        const firstSetup = yield* captureConsole(ensureSurface(config, adapter, root, true));
        expect(entry).toBeDefined();
        expect(firstSetup.output).not.toContain('mcp-install claude');
        const correctEntry = entry;
        changes.length = 0;

        expect(yield* status).toMatchObject({name: 'claude MCP', notChecked: true, status: 'warn'});
        const nextStep = 'run: threadnote doctor';
        expect((yield* status)?.detail).toContain(nextStep);
        expect((yield* repair).output).toContain(nextStep);
        yield* captureConsole(ensureSurface(config, adapter, root, true));
        expect(changes).toEqual([]);

        isSlow = false;
        expect(yield* status).toMatchObject({status: 'ok'});
        serverHangs = true;
        yield* repair;
        expect(changes).toEqual([]);
        entry = 'threadnote:\n  Type: stdio\n  Command: /old/threadnote-mcp-server';
        yield* repair;
        expect(changes).toEqual(['remove', 'add']);
        expect(entry).toBe(correctEntry);
        serverHangs = false;

        entry = undefined;
        const missing = yield* status;
        expect(missing).toMatchObject({status: 'warn'});
        expect(missing).not.toHaveProperty('notChecked');
        yield* repair;
        expect(entry).toBe(correctEntry);

        isHung = true;
        entry = undefined;
        for (const [scope, mode, nextStep] of [
          ['user', 'setup', /run: threadnote mcp-install claude --apply$/mu],
          ['project', 'setup', /run: threadnote mcp-install claude --apply --scope project$/mu],
          ['project', 'repair', /run: threadnote repair$/mu],
        ] as const) {
          const hung = yield* captureConsole(
            Effect.flip(runMcpInstall(config, 'claude', {apply: true, cwd: root, scope}, mode)),
          );
          expect(hung.value).toMatchObject({message: expect.stringMatching(nextStep)});
          expect(hung.output).toContain('not removed: claude did not answer in time');
          expect(hung.output).toMatch(nextStep);
        }
        isSlow = true;
        // Another program on the PATH that answers is used instead of the first one.
        yield* fs.makeDirectory(path.join(root, 'other'));
        yield* fs.writeFileString(path.join(root, 'other', 'claude'), '#!/bin/sh\nexit 1\n', {mode: 0o755});
        expect(yield* findWorkingExecutable(['claude'])).toBe(path.join(bin, 'claude'));
        hungProgram = path.join(bin, 'claude');
        isSlow = false;
        expect(yield* findWorkingExecutable(['claude'])).toBe(path.join(root, 'other', 'claude'));
      }).pipe(
        Effect.provideService(CommandExecutor, commands),
        Effect.provideService(
          SystemInfo,
          SystemInfo.of({
            ...system,
            environment: () => ({PATH: `${bin}:${path.join(root, 'other')}`, THREADNOTE_BIN_DIR: bin}),
            homeDirectory: root,
            platform: 'linux',
          }),
        ),
      );
    }).pipe(Effect.scoped, provideTestLayer(ApplicationLayer)),
  );

  it.effect('says why claude did not remove an earlier entry, but not that there was none', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const system = yield* SystemInfo;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-mcp-kept-entry-'}));
      const install = Effect.fn('test.failedInstall')(function* (removal: string, mode: 'setup' | 'repair') {
        const script = EffectArray.join(
          [
            '#!/bin/sh',
            'case "$1 $2" in',
            '  "mcp get") echo "  Type: stdio" ;;',
            `  "mcp remove") echo '${removal}' >&2; exit 1 ;;`,
            '  "mcp add") echo "MCP server threadnote already exists in user config" >&2; exit 1 ;;',
            'esac',
            '',
          ],
          '\n',
        );
        yield* fs.writeFileString(path.join(root, 'claude'), script, {mode: 0o755});
        const {output, value} = yield* captureConsole(
          Effect.flip(runMcpInstall(runtime(path.join(root, '.threadnote')), 'claude', {apply: true}, mode)),
        );
        expect(value).toMatchObject({message: expect.stringContaining('already exists')});
        return output;
      });
      yield* Effect.gen(function* () {
        const failure = 'The file is read-only. password=correct-horse-battery';
        const installed = yield* install(failure, 'setup');
        expect(installed).toContain('The file is read-only.');
        expect(installed).not.toContain('correct-horse-battery');
        expect(installed).toMatch(/run: threadnote mcp-install claude --apply$/mu);
        expect(yield* install(failure, 'repair')).toMatch(/run: threadnote repair$/mu);
        expect(yield* install('No MCP server named "threadnote" in user scope', 'setup')).not.toContain('WARN');
      }).pipe(
        Effect.provideService(
          SystemInfo,
          SystemInfo.of({
            ...system,
            environment: () => ({...system.environment(), PATH: `${root}:/usr/bin:/bin`, THREADNOTE_BIN_DIR: root}),
            homeDirectory: root,
          }),
        ),
      );
    }).pipe(Effect.scoped, provideTestLayer(ApplicationLayer)),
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
