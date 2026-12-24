import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Option, Path} from 'effect';
import * as EffectString from 'effect/String';
import {CommandSpec} from 'effect/cli';
import {TestClock} from 'effect/testing';
import {describe, expect, vi} from 'vitest';
import {captureMemoryCodeCitations} from '@threadnote/context/citation/capture';
import {validateContextHealthCitationBatch} from '@threadnote/context/citation_validation';
import {CodeGraphIndexer} from '@threadnote/graph/indexer';
import {runCommandEffect} from '@threadnote/platform/command';
import {errorMessage} from '@threadnote/platform/errors';
import {SystemInfo} from '@threadnote/platform/system';
import {installAgentIntegration, repairAgentIntegrations} from '@threadnote/threadnote/agent_integration/index';
import {purgeAllCodeGraphData} from '../../src/code_graph/commands/purge_all.js';
import {isCodeGraphOn, writeCodeGraphSetting} from '../../src/code_graph/setting.js';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {enabledMcpToolCapabilities} from '@threadnote/threadnote/mcp/toolset';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {EffectMcpServerAdapter} from '@threadnote/threadnote/effect/ai/mcp';
import {collectDoctorChecks} from '@threadnote/threadnote/lifecycle';
import {cliEffect} from '@threadnote/threadnote/threadnote';
import {threadnoteCommand} from '../../src/effect/cli.js';
import {mcpServerInstructions, registerTools} from '../../src/mcp/server/index.js';
import {buildOnboardingGuide} from '../../src/onboarding.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

/** A home and a Git repository. */
const graphOffFixture = Effect.fn('test.codeGraphSetting.fixture')(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-code-graph-setting-'});
  const home = path.join(root, 'home');
  const user = path.join(root, 'user');
  const repo = path.join(root, 'repo');
  yield* Effect.forEach([home, user, repo], directory => fs.makeDirectory(directory));
  const git = (...args: string[]) =>
    runCommandEffect('git', ['-C', repo, '-c', 'user.name=F', '-c', 'user.email=f@example.invalid', ...args]);
  yield* fs.writeFileString(path.join(repo, 'source.ts'), 'export const value = 1;\n');
  yield* git('init', '--quiet');
  yield* git('add', '.');
  yield* git('commit', '--quiet', '-m', 'Fixture');
  const config: RuntimeConfig = {
    account: 'local',
    agentContextHome: home,
    agentId: 'threadnote',
    codeGraph: 'off',
    manifestPath: path.join(home, 'manifest.yaml'),
    user: 'tester',
  };
  return {
    config,
    fs,
    home,
    path,
    repo,
    system: SystemInfo.of({
      ...system,
      homeDirectory: user,
    }),
    user,
  };
});

/** Each line that names the code graph. A paragraph is not a graph. */
const graphLines = (source: string, text: string) =>
  EffectArray.flatMap([...EffectString.linesIterator(text)], line =>
    /(?<!para)graph|cgs_|cgr_|semantic_|prefinish|\bimpact,/iu.test(line) ? [`${source}: ${line}`] : [],
  );

/** The path of each command that help lists, without the two graph commands. */
const listedCommands = (commandPath: readonly string[]): readonly (readonly string[])[] => [
  commandPath,
  ...EffectArray.flatMap(Option.getOrThrow(CommandSpec.resolve(threadnoteCommand, commandPath)).subcommands, command =>
    command.unlisted ||
    (commandPath.length === 1 && (command.name === 'graph' || command.name === 'semantic')) ||
    command.name === 'prefinish' ||
    command.name === 'dependencies'
      ? []
      : listedCommands([...commandPath, command.name]),
  ),
];

describe('code graph setting', () => {
  effectIt.effect('gives agents no graph wording in MCP tools, installed files and help while off', () =>
    Effect.gen(function* () {
      const {config, fs, home, path, system, user} = yield* graphOffFixture();
      const found: string[] = [];
      for (const toolset of ['coding', 'core', 'full', 'cursor-cloud-personal'] as const) {
        const server = new EffectMcpServerAdapter('threadnote-test', '0.0.0', '');
        registerTools(server, config, toolset, {heartbeatMilliseconds: 1_000}, true);
        for (const tool of server.advertisedTools())
          found.push(...graphLines(`${toolset} ${tool.name}`, JSON.stringify(tool, undefined, 1)));
        found.push(...graphLines(`${toolset} instructions`, mcpServerInstructions(toolset, false)));
        found.push(
          ...graphLines(
            `${toolset} guide`,
            buildOnboardingGuide({codeGraph: false, seededProjects: [], teams: [], toolset}),
          ),
        );
      }
      for (const client of ['claude', 'codex', 'copilot', 'cursor'] as const)
        yield* installAgentIntegration(config, client, {dryRun: false, name: 'threadnote', toolset: 'full'}).pipe(
          Effect.provideService(SystemInfo, system),
        );
      const installed = EffectArray.filter(
        yield* fs.readDirectory(user, {recursive: true}),
        EffectString.endsWith('.md'),
      );
      expect(installed.length).toBeGreaterThan(4);
      for (const file of installed) found.push(...graphLines(file, yield* fs.readFileString(path.join(user, file))));
      const commands = listedCommands(['threadnote']);
      expect(commands.length).toBeGreaterThan(100);
      for (const command of commands) {
        const {output} = yield* captureConsole(
          cliEffect([...command.slice(1), '--help']).pipe(
            Effect.provideService(
              SystemInfo,
              SystemInfo.of({...system, environment: () => ({NO_COLOR: '1', THREADNOTE_HOME: home})}),
            ),
          ),
        );
        expect(output).toContain('USAGE');
        found.push(...graphLines(EffectArray.join(command, ' '), output));
      }
      // `seed --graph` writes dependency facts of the seed manifest. It does not use the code graph.
      expect(EffectArray.filter(found, line => !/^threadnote seed: +--graph /u.test(line))).toEqual([]);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('is off until the user turns it on, and the environment overrides it', () =>
    Effect.gen(function* () {
      const {home, system} = yield* graphOffFixture();
      const on = (override?: string) =>
        isCodeGraphOn(home).pipe(
          Effect.provideService(
            SystemInfo,
            SystemInfo.of({...system, environment: () => ({THREADNOTE_CODE_GRAPH: override})}),
          ),
        );
      expect(yield* on()).toBe(false);
      expect(yield* on('on')).toBe(true);
      yield* writeCodeGraphSetting(home, true);
      expect(yield* on()).toBe(true);
      expect(yield* on('off')).toBe(false);
      yield* writeCodeGraphSetting(home, false);
      expect(yield* on()).toBe(false);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('refuses every graph build while off and creates no graph files', () =>
    Effect.gen(function* () {
      const {fs, home, path, repo} = yield* graphOffFixture();
      // The application layer holds the process environment, so the override must be in the process itself.
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.stubEnv('THREADNOTE_CODE_GRAPH', 'off')),
        () => Effect.sync(() => vi.unstubAllEnvs()),
      );
      const indexer = yield* CodeGraphIndexer;
      const refused = yield* indexer.index({cwd: repo, ensureVectors: false, threadnoteHome: home}).pipe(Effect.flip);
      expect(errorMessage(refused)).not.toMatch(/graph/iu);
      expect(yield* fs.exists(path.join(home, 'indexes'))).toBe(false);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('tells only a person at a terminal how to turn the graph on', () =>
    Effect.gen(function* () {
      const {home, system} = yield* graphOffFixture();
      const exitCodes: number[] = [];
      const status = (terminal: boolean) =>
        captureConsole(
          cliEffect(['graph', 'status']).pipe(
            Effect.provideService(
              SystemInfo,
              SystemInfo.of({
                ...system,
                environment: () => ({NO_COLOR: '1', THREADNOTE_CODE_GRAPH: 'off', THREADNOTE_HOME: home}),
                setExitCode: code => void exitCodes.push(code),
                stderrIsTTY: terminal,
                stdoutIsTTY: terminal,
              }),
            ),
          ),
        ).pipe(Effect.map(result => result.output));
      const agent = yield* status(false);
      expect(agent).toContain('This command is not available in this setup.');
      expect(agent).not.toMatch(/graph/iu);
      expect(yield* status(true)).toContain('To turn it on, run: threadnote graph enable');
      expect(exitCodes).toEqual([1, 1]);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('hides graph and semantic tools in every toolset', () =>
    Effect.sync(() => {
      for (const toolset of ['coding', 'core', 'full'] as const) {
        expect(enabledMcpToolCapabilities({codeGraph: 'off'}, toolset)).toMatchObject({graphLocal: false});
        expect(enabledMcpToolCapabilities({}, toolset).graphLocal).toBe(true);
      }
    }),
  );

  effectIt.effect('removes the graph skill and instructions when an existing integration is refreshed', () =>
    Effect.gen(function* () {
      const {config, fs, path, system, user} = yield* graphOffFixture();
      const {codeGraph: _off, ...graphOn} = config;
      const skill = path.join(user, '.claude', 'skills', 'threadnote-code-graph', 'SKILL.md');
      const instructions = path.join(user, '.claude', 'CLAUDE.md');
      yield* installAgentIntegration(graphOn, 'claude', {dryRun: false, name: 'threadnote', toolset: 'coding'}).pipe(
        Effect.provideService(SystemInfo, system),
      );
      expect(yield* fs.exists(skill)).toBe(true);
      expect(yield* fs.readFileString(instructions)).toContain('inspect_code_graph');
      yield* repairAgentIntegrations(config, false).pipe(Effect.provideService(SystemInfo, system));
      expect(yield* fs.exists(skill)).toBe(false);
      expect(yield* fs.readFileString(instructions)).not.toContain('code_graph');
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('cites files from Git and detects a changed, a deleted and an unchanged file', () =>
    Effect.gen(function* () {
      const {config, fs, path, repo} = yield* graphOffFixture();
      const source = path.join(repo, 'source.ts');
      const citations = yield* captureMemoryCodeCitations(config, {callerCwd: repo, refs: ['source.ts']});
      expect(citations).toMatchObject([{path: 'source.ts', sourceDirty: false, target: {kind: 'file'}}]);
      const status = validateContextHealthCitationBatch(config, {callerCwd: repo, kind: 'repository'}, [
        {codeCitations: citations, uri: 'threadnote://user/tester/memories/fixture.md'},
      ]).pipe(Effect.map(({validations}) => validations[0]?.receipts[0]?.status));
      expect(yield* status).toBe('exact');
      yield* fs.writeFileString(source, 'export const value = 2;\n');
      expect(yield* status).toBe('changed');
      yield* fs.remove(source);
      expect(yield* status).toBe('deleted');
      yield* captureMemoryCodeCitations(config, {callerCwd: repo, refs: ['absent.ts']}).pipe(Effect.flip);
      const symbol = yield* captureMemoryCodeCitations(config, {
        callerCwd: repo,
        refs: [`cgs_${EffectString.repeat(32)('a')}`],
      }).pipe(Effect.flip);
      expect(errorMessage(symbol)).toContain('Cite the file path');
      expect(errorMessage(symbol)).not.toMatch(/graph/iu);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('keeps a clean file current when its line endings were committed before the Git filter', () =>
    Effect.gen(function* () {
      const {config, fs, path, repo} = yield* graphOffFixture();
      const git = (...args: string[]) =>
        runCommandEffect('git', ['-C', repo, '-c', 'user.name=F', '-c', 'user.email=f@example.invalid', ...args]);
      yield* fs.writeFileString(path.join(repo, 'crlf.ts'), 'export const a = 1;\r\nexport const b = 2;\r\n');
      yield* git('-c', 'core.autocrlf=false', 'add', 'crlf.ts');
      yield* git('commit', '--quiet', '-m', 'CRLF');
      yield* fs.writeFileString(path.join(repo, '.gitattributes'), '* text=auto\n');
      yield* git('add', '.gitattributes');
      yield* git('commit', '--quiet', '-m', 'Filter');
      const head = EffectString.trim((yield* git('rev-parse', 'HEAD')).stdout);
      const cited = yield* captureMemoryCodeCitations(config, {callerCwd: repo, refs: ['crlf.ts']});
      expect(cited).toMatchObject([{sourceDirty: false}]);
      const delivered = yield* captureMemoryCodeCitations(config, {
        callerCwd: repo,
        deliveredCommit: head,
        refs: ['crlf.ts'],
      });
      const {validations} = yield* validateContextHealthCitationBatch(config, {callerCwd: repo, kind: 'repository'}, [
        {codeCitations: delivered, uri: 'threadnote://user/tester/memories/fixture.md'},
      ]);
      expect(validations[0]?.receipts[0]?.status).toBe('exact');
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('shows the size of the graph data and deletes it only on request', () =>
    Effect.gen(function* () {
      const {config, fs, home, path, system} = yield* graphOffFixture();
      const data = path.join(home, 'indexes', 'code-graph', 'repositories', EffectString.repeat(64)('a'));
      yield* fs.makeDirectory(data, {recursive: true});
      yield* fs.writeFileString(path.join(data, 'graph-v3.sqlite'), EffectString.repeat(2_048)('x'));
      const preview = yield* captureConsole(purgeAllCodeGraphData(config, false));
      expect(preview.output).toContain('2.0');
      expect(yield* fs.exists(data)).toBe(true);
      // Agents read the doctor output without a terminal, and they get no graph wording while the graph is off.
      const doctor = (codeGraph: 'off' | undefined, stdoutIsTTY: boolean) =>
        collectDoctorChecks({...config, codeGraph}).pipe(
          Effect.provideService(
            SystemInfo,
            SystemInfo.of({
              ...system,
              // A test must not ask the agents of this machine.
              environment: () => ({...system.environment(), PATH: '/usr/bin:/bin'}),
              stdoutIsTTY,
            }),
          ),
          Effect.map(checks => EffectArray.filter(checks, check => check.name === 'code graph data')),
        );
      expect(yield* doctor('off', true)).toEqual([
        {
          detail: expect.stringMatching(/2\.00 KiB.*threadnote graph purge --all --apply/u),
          name: 'code graph data',
          status: 'ok',
        },
      ]);
      expect(yield* doctor('off', false)).toEqual([]);
      expect(yield* doctor(undefined, true)).toEqual([]);
      yield* captureConsole(purgeAllCodeGraphData(config, true));
      expect(yield* fs.exists(data)).toBe(false);
      expect(yield* doctor('off', true)).toEqual([]);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );
});
