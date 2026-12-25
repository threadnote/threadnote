import {Array as EffectArray} from 'effect';
import {chmod, mkdtemp, mkdir, readFile, rename, rm, writeFile} from '@threadnote/testing/node-fs-promises';
import {tmpdir} from '@threadnote/testing/node-os';
import {join} from '@threadnote/testing/node-path';
import {inheritedProcessEnvironment} from '@threadnote/testing/process-environment';
import {it as effectIt} from '@effect/vitest';
import {Cause, Console, Effect, Exit, FileSystem, Stdio} from 'effect';
import {TestClock} from 'effect/testing';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {runClaudeSessionStartHook} from '@threadnote/threadnote/hooks';
import {
  reconcileClaudePluginManifests,
  refreshClaudePluginManifests,
  refreshClaudePluginManifestsQuietly,
  removeClaudePluginManifests,
} from '@threadnote/threadnote/share/artifact/claude_plugin';
import {SystemInfo} from '@threadnote/platform/system';
import {succeedUndefined} from '@threadnote/platform/optional';
import {ApplicationLayer, type ApplicationServices} from '@threadnote/threadnote/effect/runtime';
import * as fc from 'fast-check';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {shareAgentArtifact, shareBundlePack} from '@threadnote/threadnote/share/index';
import {
  installSharedAgentArtifacts as installSharedAgentArtifactsEffect,
  listSharedAgentArtifacts as listSharedAgentArtifactsEffect,
  runShareInstallArtifacts as runShareInstallArtifactsEffect,
} from '@threadnote/threadnote/effect/share';
import type {CommandResult} from '@threadnote/platform/command';
import type {ShareRuntime} from '@threadnote/threadnote/types';
import {runInstallSharedSkillTool} from '@threadnote/threadnote/mcp/server/share';
import * as utils from '@threadnote/threadnote/utils';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {runEffect} from '../helpers/effect-runtime.js';
import {createShareRepo} from '../helpers/share-sync.js';
import {gitIn} from '../helpers/team-memory-server.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';
import {Option as EffectOption} from 'effect';

const runShareInstallArtifacts = (...args: Parameters<typeof runShareInstallArtifactsEffect>) =>
  runEffect(runShareInstallArtifactsEffect(...args));
const listSharedAgentArtifacts = (...args: Parameters<typeof listSharedAgentArtifactsEffect>) =>
  runEffect(listSharedAgentArtifactsEffect(...args));
const installSharedAgentArtifacts = (...args: Parameters<typeof installSharedAgentArtifactsEffect>) =>
  runEffect(installSharedAgentArtifactsEffect(...args));
const provideApplicationTestLayer = <A, E>(effect: Effect.Effect<A, E, ApplicationServices>) =>
  effect.pipe(provideTestLayer(ApplicationLayer));

vi.mock('@threadnote/threadnote/utils', async importOriginal => {
  const actual = await importOriginal<typeof import('@threadnote/threadnote/utils')>();
  return {
    ...actual,
    maybeRun: vi.fn(),
    requiredExecutable: vi.fn().mockReturnValue(Effect.succeed('git')),
    runCommand: vi.fn(),
    sleep: vi.fn().mockReturnValue(Effect.void),
  };
});

const ok = (stdout = ''): CommandResult => ({exitCode: 0, stdout, stderr: ''});

async function makeRuntime(): Promise<ShareRuntime> {
  const home = await mkdtemp(join(tmpdir(), 'threadnote-share-artifacts-'));
  const worktree = join(home, 'shared', 'default');
  const gitdir = join(home, 'share', 'teams', 'default.gitdir');
  await mkdir(join(home, 'share'), {recursive: true});
  await mkdir(worktree, {recursive: true});
  await writeFile(
    join(home, 'share', 'teams.json'),
    `${JSON.stringify(
      {
        defaultTeam: 'default',
        teams: {
          default: {
            addedAt: '2026-06-10T00:00:00.000Z',
            gitdir,
            name: 'default',
            remote: 'git@example.com:team/memories.git',
            worktree,
          },
        },
        version: 1,
      },
      undefined,
      2,
    )}\n`,
  );
  return {
    account: 'local',
    agentContextHome: home,
    agentId: 'threadnote',
    user: 'test-user',
  };
}

function mockPublishCommands(): void {
  vi.mocked(utils.runCommand).mockImplementation((executable, args) => {
    if (executable === 'git' && (args.includes('add') || args.includes('commit') || args.includes('push'))) {
      return Effect.succeed(ok('ok'));
    }
    return Effect.succeed(ok());
  });
  vi.mocked(utils.maybeRun).mockImplementation((dryRun, executable, args, options) =>
    dryRun ? succeedUndefined : vi.mocked(utils.runCommand)(executable, args, options),
  );
}

describe('shared agent artifacts', () => {
  const homes: string[] = [];
  const originalHome = process.env.HOME;

  beforeEach(() => {
    vi.mocked(utils.runCommand).mockReset();
    mockPublishCommands();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    vi.restoreAllMocks();
    await Promise.all(EffectArray.map(homes.splice(0), home => rm(home, {force: true, recursive: true})));
  });

  async function blockNativeArtifactWrites(config: ShareRuntime): Promise<void> {
    const parent = join(config.agentContextHome, 'data', 'local', 'user', 'test-user', 'memories', 'shared', 'default');
    await mkdir(parent, {recursive: true});
    await writeFile(join(parent, 'agent-artifacts'), 'blocks canonical directory creation');
  }

  it('publishes a Codex skill into the shared artifact catalog and indexes it', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const sourcePath = join(config.agentContextHome, '.codex', 'skills', 'reviewer', 'SKILL.md');
    await mkdir(join(sourcePath, '..'), {recursive: true});
    await writeFile(sourcePath, '# Reviewer\n\nReview local diffs.\n');
    mockPublishCommands();

    const result = await runEffect(shareAgentArtifact(config, sourcePath, {}));

    expect(result.targetUri).toBe(
      'threadnote://user/test-user/memories/shared/default/agent-artifacts/skills/codex/reviewer/SKILL.md',
    );
    expect(vi.mocked(utils.runCommand).mock.calls).toEqual(
      expect.arrayContaining([
        [
          'git',
          [
            '-C',
            join(config.agentContextHome, 'shared', 'default'),
            'add',
            '--',
            'agent-artifacts/skills/codex/reviewer/SKILL.md',
          ],
          {allowFailure: true},
        ],
      ]),
    );
    await expect(
      readFile(
        join(
          config.agentContextHome,
          'data',
          'local',
          'user',
          'test-user',
          'memories',
          'shared',
          'default',
          'agent-artifacts',
          'skills',
          'codex',
          'reviewer',
          'SKILL.md',
        ),
        'utf8',
      ),
    ).resolves.toContain('Reviewer');
    await expect(
      readFile(
        join(
          config.agentContextHome,
          'shared',
          'default',
          'agent-artifacts',
          'skills',
          'codex',
          'reviewer',
          'SKILL.md',
        ),
        'utf8',
      ),
    ).resolves.toContain('Reviewer');
  });

  effectIt.effect('publishes and installs a Cursor skill under the native Cursor skill root', () =>
    Effect.gen(function* () {
      const config = yield* Effect.promise(makeRuntime);
      homes.push(config.agentContextHome);
      const installHome = yield* Effect.promise(() =>
        mkdtemp(join(tmpdir(), 'threadnote-cursor-artifact-install-home-')),
      );
      homes.push(installHome);
      inheritedProcessEnvironment().HOME = installHome;
      const sourcePath = join(config.agentContextHome, '.cursor', 'skills', 'reviewer', 'SKILL.md');
      yield* Effect.promise(() => mkdir(join(sourcePath, '..'), {recursive: true}));
      yield* Effect.promise(() => writeFile(sourcePath, '# Cursor Reviewer\n'));
      mockPublishCommands();

      const published = yield* provideApplicationTestLayer(shareAgentArtifact(config, sourcePath, {}));
      expect(published.artifact).toEqual({agent: 'cursor', kind: 'skill', name: 'reviewer'});
      expect(published.targetPath).toBe(
        join(
          config.agentContextHome,
          'shared',
          'default',
          'agent-artifacts',
          'skills',
          'cursor',
          'reviewer',
          'SKILL.md',
        ),
      );

      yield* provideApplicationTestLayer(
        installSharedAgentArtifactsEffect(config, {
          agent: 'cursor',
          apply: true,
          kind: 'skill',
          name: 'reviewer',
          sync: false,
        }),
      );
      const installed = yield* Effect.promise(() =>
        readFile(join(installHome, '.cursor', 'skills', 'threadnote', 'default', 'reviewer', 'SKILL.md'), 'utf8'),
      );
      expect(installed).toBe('# Cursor Reviewer\n');
    }),
  );

  effectIt.effect('keeps command artifacts Claude-only', () =>
    Effect.gen(function* () {
      const config = yield* Effect.promise(makeRuntime);
      homes.push(config.agentContextHome);
      const sourcePath = join(config.agentContextHome, 'review.md');
      yield* Effect.promise(() => writeFile(sourcePath, '# Review command\n'));

      for (const agent of ['codex', 'cursor'] as const) {
        const exit = yield* provideApplicationTestLayer(
          shareAgentArtifact(config, sourcePath, {agent, kind: 'command', name: 'review'}),
        ).pipe(Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.squash(exit.cause)).toMatchObject({message: 'Only Claude command artifacts are supported.'});
        }
      }
    }),
  );

  it('refuses to overwrite a different shared artifact unless forced', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const sourcePath = join(config.agentContextHome, '.claude', 'commands', 'review.md');
    const sharedPath = join(config.agentContextHome, 'shared', 'default', 'agent-artifacts', 'commands', 'claude');
    await mkdir(join(sourcePath, '..'), {recursive: true});
    await mkdir(sharedPath, {recursive: true});
    await writeFile(sourcePath, 'new command\n');
    await writeFile(join(sharedPath, 'review.md'), 'old command\n');
    mockPublishCommands();

    await expect(runEffect(shareAgentArtifact(config, sourcePath, {}))).rejects.toThrow(
      /already exists with different content/,
    );
    await expect(readFile(join(sharedPath, 'review.md'), 'utf8')).resolves.toBe('old command\n');
  });

  it('does not leave a shared artifact file behind when the native canonical write fails', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const sourcePath = join(config.agentContextHome, '.codex', 'skills', 'reviewer', 'SKILL.md');
    await mkdir(join(sourcePath, '..'), {recursive: true});
    await writeFile(sourcePath, '# Reviewer\n');
    await blockNativeArtifactWrites(config);

    await expect(runEffect(shareAgentArtifact(config, sourcePath, {}))).rejects.toThrow(
      /directory|path|exist|resource stat/i,
    );

    await expect(
      readFile(
        join(
          config.agentContextHome,
          'shared',
          'default',
          'agent-artifacts',
          'skills',
          'codex',
          'reviewer',
          'SKILL.md',
        ),
        'utf8',
      ),
    ).rejects.toThrow();
  });

  it('installs shared artifacts into namespaced local agent paths only when applied', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const installHome = await mkdtemp(join(tmpdir(), 'threadnote-artifact-install-home-'));
    homes.push(installHome);
    process.env.HOME = installHome;
    const sharedSkill = join(
      config.agentContextHome,
      'shared',
      'default',
      'agent-artifacts',
      'skills',
      'claude',
      'triage',
      'SKILL.md',
    );
    await mkdir(join(sharedSkill, '..'), {recursive: true});
    await writeFile(sharedSkill, '# Triage\n');

    await runShareInstallArtifacts(config, {apply: true, sync: false});

    await expect(
      readFile(join(installHome, '.claude', 'skills', 'threadnote', 'default', 'triage', 'SKILL.md'), 'utf8'),
    ).resolves.toBe('# Triage\n');
  });

  it('lists shared artifacts with install status', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const installHome = await mkdtemp(join(tmpdir(), 'threadnote-artifact-list-home-'));
    homes.push(installHome);
    process.env.HOME = installHome;
    const sharedSkill = join(
      config.agentContextHome,
      'shared',
      'default',
      'agent-artifacts',
      'skills',
      'codex',
      'reviewer',
      'SKILL.md',
    );
    await mkdir(join(sharedSkill, '..'), {recursive: true});
    await writeFile(sharedSkill, '# Reviewer\n');

    const result = await listSharedAgentArtifacts(config, {sync: false});

    expect(result.team).toBe('default');
    expect(result.artifacts).toMatchObject([
      {
        artifact: {agent: 'codex', kind: 'skill', name: 'reviewer'},
        installStatus: 'not_installed',
      },
    ]);
  });

  it('requires disambiguation when installing a shared artifact name with multiple matches', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const installHome = await mkdtemp(join(tmpdir(), 'threadnote-artifact-ambiguous-home-'));
    homes.push(installHome);
    process.env.HOME = installHome;
    const codexSkill = join(
      config.agentContextHome,
      'shared',
      'default',
      'agent-artifacts',
      'skills',
      'codex',
      'reviewer',
      'SKILL.md',
    );
    const claudeSkill = join(
      config.agentContextHome,
      'shared',
      'default',
      'agent-artifacts',
      'skills',
      'claude',
      'reviewer',
      'SKILL.md',
    );
    await mkdir(join(codexSkill, '..'), {recursive: true});
    await mkdir(join(claudeSkill, '..'), {recursive: true});
    await writeFile(codexSkill, '# Codex Reviewer\n');
    await writeFile(claudeSkill, '# Claude Reviewer\n');

    await expect(installSharedAgentArtifacts(config, {apply: true, name: 'reviewer', sync: false})).rejects.toThrow(
      /ambiguous/,
    );

    await installSharedAgentArtifacts(config, {
      agent: 'codex',
      apply: true,
      kind: 'skill',
      name: 'reviewer',
      sync: false,
    });

    await expect(
      readFile(join(installHome, '.codex', 'skills', 'threadnote', 'default', 'reviewer', 'SKILL.md'), 'utf8'),
    ).resolves.toBe('# Codex Reviewer\n');
  });

  it('reports update available when the shared artifact changes after install', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const installHome = await mkdtemp(join(tmpdir(), 'threadnote-artifact-update-home-'));
    homes.push(installHome);
    process.env.HOME = installHome;
    const sharedSkill = join(
      config.agentContextHome,
      'shared',
      'default',
      'agent-artifacts',
      'skills',
      'codex',
      'reviewer',
      'SKILL.md',
    );
    await mkdir(join(sharedSkill, '..'), {recursive: true});
    await writeFile(sharedSkill, '# Reviewer v1\n');

    await installSharedAgentArtifacts(config, {
      agent: 'codex',
      apply: true,
      kind: 'skill',
      name: 'reviewer',
      sync: false,
    });
    await writeFile(sharedSkill, '# Reviewer v2\n');

    const listed = await listSharedAgentArtifacts(config, {sync: false});

    expect(listed.artifacts).toMatchObject([
      {
        artifact: {agent: 'codex', kind: 'skill', name: 'reviewer'},
        installStatus: 'update_available',
      },
    ]);

    await installSharedAgentArtifacts(config, {
      agent: 'codex',
      apply: true,
      kind: 'skill',
      name: 'reviewer',
      sync: false,
    });

    await expect(
      readFile(join(installHome, '.codex', 'skills', 'threadnote', 'default', 'reviewer', 'SKILL.md'), 'utf8'),
    ).resolves.toBe('# Reviewer v2\n');
  });

  it('protects local modifications when the shared artifact changes too', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const installHome = await mkdtemp(join(tmpdir(), 'threadnote-artifact-local-mod-home-'));
    homes.push(installHome);
    process.env.HOME = installHome;
    const sharedSkill = join(
      config.agentContextHome,
      'shared',
      'default',
      'agent-artifacts',
      'skills',
      'codex',
      'reviewer',
      'SKILL.md',
    );
    const installPath = join(installHome, '.codex', 'skills', 'threadnote', 'default', 'reviewer', 'SKILL.md');
    await mkdir(join(sharedSkill, '..'), {recursive: true});
    await writeFile(sharedSkill, '# Reviewer v1\n');

    await installSharedAgentArtifacts(config, {
      agent: 'codex',
      apply: true,
      kind: 'skill',
      name: 'reviewer',
      sync: false,
    });
    await writeFile(sharedSkill, '# Reviewer v2\n');
    await writeFile(installPath, '# Local edit\n');

    const listed = await listSharedAgentArtifacts(config, {sync: false});

    expect(listed.artifacts[0]?.installStatus).toBe('remote_changed_and_local_modified');
    await expect(
      installSharedAgentArtifacts(config, {
        agent: 'codex',
        apply: true,
        kind: 'skill',
        name: 'reviewer',
        sync: false,
      }),
    ).rejects.toThrow(/Refusing to overwrite/);

    await installSharedAgentArtifacts(config, {
      agent: 'codex',
      apply: true,
      force: true,
      kind: 'skill',
      name: 'reviewer',
      sync: false,
    });

    await expect(readFile(installPath, 'utf8')).resolves.toBe('# Reviewer v2\n');
  });

  function findGitAddArgs(): readonly string[] | undefined {
    const call = EffectOption.getOrUndefined(
      EffectArray.findFirst(
        vi.mocked(utils.runCommand).mock.calls,
        __effectArrayValue =>
          !!(([executable, args]) => executable === 'git' && args.includes('add'))(__effectArrayValue),
      ),
    );
    return call?.[1];
  }

  it('publishes a multi-file skill as a bundle with a manifest', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const skillDir = join(config.agentContextHome, '.codex', 'skills', 'reviewer');
    await mkdir(join(skillDir, 'scripts'), {recursive: true});
    await writeFile(join(skillDir, 'SKILL.md'), '# Reviewer\n\nRun scripts/run.ts.\n');
    await writeFile(join(skillDir, 'scripts', 'run.ts'), 'export const run = () => 1;\n');
    mockPublishCommands();

    const result = await runEffect(shareAgentArtifact(config, join(skillDir, 'SKILL.md'), {}));

    expect(result.targetUri).toBe(
      'threadnote://user/test-user/memories/shared/default/agent-artifacts/skills/codex/reviewer/SKILL.md',
    );
    const sharedRoot = join(
      config.agentContextHome,
      'shared',
      'default',
      'agent-artifacts',
      'skills',
      'codex',
      'reviewer',
    );
    await expect(readFile(join(sharedRoot, 'scripts', 'run.ts'), 'utf8')).resolves.toBe(
      'export const run = () => 1;\n',
    );
    await expect(readFile(join(sharedRoot, 'SKILL.md'), 'utf8')).resolves.toContain('Reviewer');
    const manifest = JSON.parse(await readFile(join(sharedRoot, '.threadnote-bundle.json'), 'utf8'));
    expect(manifest.members.map((m: {path: string}) => m.path)).toEqual(['SKILL.md', 'scripts/run.ts']);
    const addArgs = findGitAddArgs();
    expect(addArgs).toContain('agent-artifacts/skills/codex/reviewer/SKILL.md');
    expect(addArgs).toContain('agent-artifacts/skills/codex/reviewer/scripts/run.ts');
    expect(addArgs).toContain('agent-artifacts/skills/codex/reviewer/.threadnote-bundle.json');
  });

  it('ignores runtime artifact dirs and local junk when bundling a skill', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const skillDir = join(config.agentContextHome, '.codex', 'skills', 'reviewer');
    await mkdir(join(skillDir, 'reviews', 'mobile', '1'), {recursive: true});
    await mkdir(join(skillDir, 'repos', 'coda'), {recursive: true});
    await writeFile(join(skillDir, 'SKILL.md'), '# Reviewer\n');
    await writeFile(join(skillDir, 'run.ts'), 'export const run = () => 1;\n');
    await writeFile(join(skillDir, '.DS_Store'), 'junk');
    await writeFile(join(skillDir, 'debug.log'), 'noise');
    await writeFile(join(skillDir, 'reviews', 'mobile', '1', 'state.json'), '{}');
    await writeFile(join(skillDir, 'repos', 'coda', 'CLAUDE.md'), '# nope\n');
    mockPublishCommands();

    await runEffect(shareAgentArtifact(config, join(skillDir, 'SKILL.md'), {}));

    const sharedRoot = join(
      config.agentContextHome,
      'shared',
      'default',
      'agent-artifacts',
      'skills',
      'codex',
      'reviewer',
    );
    const manifest = JSON.parse(await readFile(join(sharedRoot, '.threadnote-bundle.json'), 'utf8'));
    expect(manifest.members.map((m: {path: string}) => m.path)).toEqual(['SKILL.md', 'run.ts']);
    await expect(readFile(join(sharedRoot, 'reviews', 'mobile', '1', 'state.json'), 'utf8')).rejects.toThrow();
    await expect(readFile(join(sharedRoot, 'repos', 'coda', 'CLAUDE.md'), 'utf8')).rejects.toThrow();
  });

  it('blocks a binary skill member by default and includes it with allowBinary', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const skillDir = join(config.agentContextHome, '.codex', 'skills', 'reviewer');
    await mkdir(join(skillDir, 'assets'), {recursive: true});
    await writeFile(join(skillDir, 'SKILL.md'), '# Reviewer\n');
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x00, 0x01, 0x02, 0xff]);
    await writeFile(join(skillDir, 'assets', 'logo.png'), png);
    mockPublishCommands();

    await expect(runEffect(shareAgentArtifact(config, join(skillDir, 'SKILL.md'), {}))).rejects.toThrow(/binary file/);

    await runEffect(shareAgentArtifact(config, join(skillDir, 'SKILL.md'), {allowBinary: true}));
    const sharedRoot = join(
      config.agentContextHome,
      'shared',
      'default',
      'agent-artifacts',
      'skills',
      'codex',
      'reviewer',
    );
    await expect(readFile(join(sharedRoot, 'assets', 'logo.png'))).resolves.toEqual(png);
  });

  it('blocks a credential embedded in a binary member even with allowBinary', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const skillDir = join(config.agentContextHome, '.codex', 'skills', 'reviewer');
    await mkdir(skillDir, {recursive: true});
    await writeFile(join(skillDir, 'SKILL.md'), '# Reviewer\n');
    const secretBlob = Buffer.concat([
      Buffer.from([0x00, 0x01]),
      Buffer.from(`sk-${Effect2.pipe('a', EffectString.repeat(24))}`),
    ]);
    await writeFile(join(skillDir, 'helper.bin'), secretBlob);
    mockPublishCommands();

    await expect(
      runEffect(shareAgentArtifact(config, join(skillDir, 'SKILL.md'), {allowBinary: true})),
    ).rejects.toThrow(/embedded in binary file/);
  });

  it('publishes a companion script with a credential-shaped token unchanged', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const skillDir = join(config.agentContextHome, '.codex', 'skills', 'reviewer');
    const script = `const token = "ghp_${Effect2.pipe('b', EffectString.repeat(36))}";\n`;
    await mkdir(join(skillDir, 'scripts'), {recursive: true});
    await writeFile(join(skillDir, 'SKILL.md'), '# Reviewer\n');
    await writeFile(join(skillDir, 'scripts', 'run.ts'), script);
    mockPublishCommands();

    await runEffect(shareAgentArtifact(config, join(skillDir, 'SKILL.md'), {}));
    await expect(
      readFile(
        join(
          config.agentContextHome,
          'shared',
          'default',
          'agent-artifacts',
          'skills',
          'codex',
          'reviewer',
          'scripts',
          'run.ts',
        ),
        'utf8',
      ),
    ).resolves.toBe(script);
  });

  it('publishes skill markdown that mentions /tmp and JS escapes unchanged', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const sourcePath = join(config.agentContextHome, '.claude', 'skills', 'reviewer', 'SKILL.md');
    const body =
      '# Reviewer\n\nRun `bun scripts/digest-stats.ts > /tmp/digest-prompt.md`.\n\n' +
      "Normalize with `str.replace(/\\\\/g, '\\\\\\\\')`.\n";
    await mkdir(join(sourcePath, '..'), {recursive: true});
    await writeFile(sourcePath, body);
    mockPublishCommands();

    const result = await runEffect(shareAgentArtifact(config, sourcePath, {redact: true}));
    expect(EffectArray.join(result.messages, '\n')).toMatch(/--redact is ignored/);
    await expect(
      readFile(
        join(
          config.agentContextHome,
          'shared',
          'default',
          'agent-artifacts',
          'skills',
          'claude',
          'reviewer',
          'SKILL.md',
        ),
        'utf8',
      ),
    ).resolves.toBe(body);
  });

  it('does not materialize bundle companions when the native SKILL.md write fails', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const skillDir = join(config.agentContextHome, '.codex', 'skills', 'reviewer');
    await mkdir(join(skillDir, 'scripts'), {recursive: true});
    await writeFile(join(skillDir, 'SKILL.md'), '# Reviewer\n');
    await writeFile(join(skillDir, 'scripts', 'run.ts'), 'export const run = () => 1;\n');
    await blockNativeArtifactWrites(config);

    await expect(runEffect(shareAgentArtifact(config, join(skillDir, 'SKILL.md'), {}))).rejects.toThrow(
      /directory|path|exist|resource stat/i,
    );
    const sharedRoot = join(
      config.agentContextHome,
      'shared',
      'default',
      'agent-artifacts',
      'skills',
      'codex',
      'reviewer',
    );
    await expect(readFile(join(sharedRoot, 'scripts', 'run.ts'), 'utf8')).rejects.toThrow();
  });

  async function seedSharedBundle(config: ShareRuntime): Promise<string> {
    const root = join(config.agentContextHome, 'shared', 'default', 'agent-artifacts', 'skills', 'claude', 'reviewer');
    await mkdir(join(root, 'scripts'), {recursive: true});
    await writeFile(join(root, 'SKILL.md'), '# Reviewer v1\n');
    await writeFile(join(root, 'scripts', 'run.ts'), 'export const run = () => 1;\n');
    return root;
  }

  it('installs a multi-file bundle tree and tracks it with a bundle sidecar', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const installHome = await mkdtemp(join(tmpdir(), 'threadnote-bundle-install-home-'));
    homes.push(installHome);
    process.env.HOME = installHome;
    await seedSharedBundle(config);

    await installSharedAgentArtifacts(config, {
      agent: 'claude',
      apply: true,
      kind: 'skill',
      name: 'reviewer',
      sync: false,
    });

    const installRoot = join(installHome, '.claude', 'skills', 'threadnote', 'default', 'reviewer');
    await expect(readFile(join(installRoot, 'SKILL.md'), 'utf8')).resolves.toBe('# Reviewer v1\n');
    await expect(readFile(join(installRoot, 'scripts', 'run.ts'), 'utf8')).resolves.toBe(
      'export const run = () => 1;\n',
    );
    await expect(readFile(join(installRoot, '.threadnote-bundle-install.json'), 'utf8')).resolves.toMatch(
      /scripts\/run\.ts/,
    );
  });

  it('updates a bundle member and protects local edits across members', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const installHome = await mkdtemp(join(tmpdir(), 'threadnote-bundle-update-home-'));
    homes.push(installHome);
    process.env.HOME = installHome;
    const sharedRoot = await seedSharedBundle(config);
    const installRoot = join(installHome, '.claude', 'skills', 'threadnote', 'default', 'reviewer');

    await installSharedAgentArtifacts(config, {
      agent: 'claude',
      apply: true,
      kind: 'skill',
      name: 'reviewer',
      sync: false,
    });

    // Upstream changes one member; reinstall adopts it.
    await writeFile(join(sharedRoot, 'scripts', 'run.ts'), 'export const run = () => 2;\n');
    expect((await listSharedAgentArtifacts(config, {sync: false})).artifacts[0]?.installStatus).toBe(
      'update_available',
    );
    await installSharedAgentArtifacts(config, {
      agent: 'claude',
      apply: true,
      kind: 'skill',
      name: 'reviewer',
      sync: false,
    });
    await expect(readFile(join(installRoot, 'scripts', 'run.ts'), 'utf8')).resolves.toBe(
      'export const run = () => 2;\n',
    );

    // Local edit to one member + upstream edit to a different member -> conflict.
    await writeFile(join(installRoot, 'SKILL.md'), '# Locally edited\n');
    await writeFile(join(sharedRoot, 'scripts', 'run.ts'), 'export const run = () => 3;\n');
    expect((await listSharedAgentArtifacts(config, {sync: false})).artifacts[0]?.installStatus).toBe(
      'remote_changed_and_local_modified',
    );
    await expect(
      installSharedAgentArtifacts(config, {agent: 'claude', apply: true, kind: 'skill', name: 'reviewer', sync: false}),
    ).rejects.toThrow(/Refusing to overwrite/);

    await installSharedAgentArtifacts(config, {
      agent: 'claude',
      apply: true,
      force: true,
      kind: 'skill',
      name: 'reviewer',
      sync: false,
    });
    await expect(readFile(join(installRoot, 'SKILL.md'), 'utf8')).resolves.toBe('# Reviewer v1\n');
    await expect(readFile(join(installRoot, 'scripts', 'run.ts'), 'utf8')).resolves.toBe(
      'export const run = () => 3;\n',
    );
  });

  const PACK_TOKEN = '${THREADNOTE_PACK_ROOT}';

  async function makeReviewerManifestRepo(): Promise<string> {
    const repo = await mkdtemp(join(tmpdir(), 'threadnote-pack-src-'));
    homes.push(repo);
    await mkdir(join(repo, '.claude', 'skills', 'review-pr'), {recursive: true});
    await mkdir(join(repo, '.claude', 'skills', 'pr-status'), {recursive: true});
    await mkdir(join(repo, 'scripts'), {recursive: true});
    await mkdir(join(repo, 'lib'), {recursive: true});
    await writeFile(join(repo, '.claude', 'skills', 'review-pr', 'SKILL.md'), '# Review PR\n\nRun scripts/vcs.ts.\n');
    await writeFile(join(repo, '.claude', 'skills', 'pr-status', 'SKILL.md'), '# PR Status\n');
    await writeFile(
      join(repo, 'scripts', 'vcs.ts'),
      `const foreign = "/Users/yaroslavvoloshchuk/code/reviewer/scripts";\nconst here = "${repo}/scripts";\nimport "../lib/types";\n`,
    );
    await writeFile(join(repo, 'lib', 'types.ts'), 'export type T = string;\n');
    await writeFile(
      join(repo, 'threadnote-bundle.json'),
      `${JSON.stringify({
        agent: 'claude',
        deps: {cli: ['gh', 'glab'], mcp: ['mcp__pal__clink'], runtime: ['bun']},
        description: 'PR review constellation',
        include: ['scripts', 'lib'],
        name: 'reviewer',
        pathRewrites: [{from: '/Users/yaroslavvoloshchuk/code/reviewer'}],
        skills: ['.claude/skills/review-pr', '.claude/skills/pr-status'],
        version: 1,
      })}\n`,
    );
    return repo;
  }

  it('publishes a constellation pack, tokenizing hardcoded repo-root paths', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const repo = await makeReviewerManifestRepo();
    mockPublishCommands();

    const result = await runEffect(shareBundlePack(config, join(repo, 'threadnote-bundle.json'), {}));

    expect(result.targetUri).toBe(
      'threadnote://user/test-user/memories/shared/default/agent-artifacts/packs/claude/reviewer/reviewer.pack.md',
    );
    const packRoot = join(
      config.agentContextHome,
      'shared',
      'default',
      'agent-artifacts',
      'packs',
      'claude',
      'reviewer',
    );
    const sharedVcs = await readFile(join(packRoot, 'files', 'scripts', 'vcs.ts'), 'utf8');
    expect(sharedVcs).toContain(`${PACK_TOKEN}/scripts`);
    expect(sharedVcs).not.toContain('/Users/yaroslavvoloshchuk');
    expect(sharedVcs).not.toContain(repo);
    await expect(readFile(join(packRoot, 'reviewer.pack.md'), 'utf8')).resolves.toContain('# reviewer');
    await expect(
      readFile(join(packRoot, 'files', '.claude', 'skills', 'review-pr', 'SKILL.md'), 'utf8'),
    ).resolves.toContain('Review PR');
    const packJson = JSON.parse(await readFile(join(packRoot, 'reviewer.pack.json'), 'utf8'));
    expect(packJson.deps.mcp).toEqual(['mcp__pal__clink']);
    expect(packJson.members.map((m: {path: string}) => m.path)).toContain('scripts/vcs.ts');
    const addArgs = findGitAddArgs();
    expect(addArgs).toContain('agent-artifacts/packs/claude/reviewer/reviewer.pack.md');
    expect(addArgs).toContain('agent-artifacts/packs/claude/reviewer/files/scripts/vcs.ts');
  });

  it('publishes a residual local path that no pathRewrite covers unchanged', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const repo = await makeReviewerManifestRepo();
    const leak = 'const home = "/Users/someone/secret/notes";\n';
    await writeFile(join(repo, 'scripts', 'leak.ts'), leak);
    mockPublishCommands();

    await runEffect(shareBundlePack(config, join(repo, 'threadnote-bundle.json'), {}));
    await expect(
      readFile(
        join(
          config.agentContextHome,
          'shared',
          'default',
          'agent-artifacts',
          'packs',
          'claude',
          'reviewer',
          'files',
          'scripts',
          'leak.ts',
        ),
        'utf8',
      ),
    ).resolves.toBe(leak);
  });

  async function seedSharedPack(config: ShareRuntime): Promise<string> {
    const packRoot = join(
      config.agentContextHome,
      'shared',
      'default',
      'agent-artifacts',
      'packs',
      'claude',
      'reviewer',
    );
    await mkdir(join(packRoot, 'files', '.claude', 'skills', 'review-pr'), {recursive: true});
    await mkdir(join(packRoot, 'files', 'scripts'), {recursive: true});
    await writeFile(join(packRoot, 'reviewer.pack.md'), '---\nname: reviewer\nkind: pack\n---\n\n# reviewer\n');
    await writeFile(
      join(packRoot, 'reviewer.pack.json'),
      `${JSON.stringify({
        artifact: {agent: 'claude', kind: 'pack', name: 'reviewer'},
        deps: {cli: ['gh'], mcp: ['mcp__pal__clink'], os: [], runtime: ['bun']},
        members: [],
        version: 1,
      })}\n`,
    );
    await writeFile(join(packRoot, 'files', '.claude', 'skills', 'review-pr', 'SKILL.md'), '# Review PR\n');
    await writeFile(join(packRoot, 'files', 'scripts', 'vcs.ts'), 'const root = "${THREADNOTE_PACK_ROOT}/scripts";\n');
    return packRoot;
  }

  it('installs a pack tree, expands the pack-root token, and surfaces requirements', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const installHome = await mkdtemp(join(tmpdir(), 'threadnote-pack-install-home-'));
    homes.push(installHome);
    process.env.HOME = installHome;
    await seedSharedPack(config);

    const result = await installSharedAgentArtifacts(config, {
      agent: 'claude',
      apply: true,
      kind: 'pack',
      name: 'reviewer',
      sync: false,
    });

    const installRoot = join(installHome, '.claude', 'skills', 'threadnote-packs', 'default', 'reviewer');
    await expect(readFile(join(installRoot, '.claude', 'skills', 'review-pr', 'SKILL.md'), 'utf8')).resolves.toBe(
      '# Review PR\n',
    );
    const installedVcs = await readFile(join(installRoot, 'scripts', 'vcs.ts'), 'utf8');
    expect(installedVcs).toBe(`const root = "${installRoot}/scripts";\n`);
    expect(Effect2.pipe(installedVcs, EffectString.includes('${THREADNOTE_PACK_ROOT}'))).toBe(false);
    await expect(readFile(join(installRoot, '.threadnote-bundle-install.json'), 'utf8')).resolves.toMatch(
      /scripts\/vcs\.ts/,
    );
    expect(EffectArray.join(result.messages, '\n')).toContain('mcp__pal__clink');
  });

  effectIt.effect('publishes and installs a Cursor skill pack in the Cursor pack namespace', () =>
    Effect.gen(function* () {
      const config = yield* Effect.promise(makeRuntime);
      homes.push(config.agentContextHome);
      const installHome = yield* Effect.promise(() => mkdtemp(join(tmpdir(), 'threadnote-cursor-pack-install-home-')));
      homes.push(installHome);
      inheritedProcessEnvironment().HOME = installHome;
      const repo = yield* Effect.promise(() => mkdtemp(join(tmpdir(), 'threadnote-cursor-pack-src-')));
      homes.push(repo);
      const skillRoot = join(repo, '.cursor', 'skills', 'review-pr');
      yield* Effect.promise(() => mkdir(skillRoot, {recursive: true}));
      yield* Effect.promise(() => writeFile(join(skillRoot, 'SKILL.md'), '# Cursor Review\n'));
      const manifestPath = join(repo, 'threadnote-bundle.json');
      yield* Effect.promise(() =>
        writeFile(
          manifestPath,
          `${JSON.stringify({
            agent: 'cursor',
            deps: {},
            include: [],
            name: 'reviewer',
            pathRewrites: [],
            skills: ['.cursor/skills/review-pr'],
            version: 1,
          })}\n`,
        ),
      );
      mockPublishCommands();

      const published = yield* provideApplicationTestLayer(shareBundlePack(config, manifestPath, {}));
      expect(published.artifact).toEqual({agent: 'cursor', kind: 'pack', name: 'reviewer'});
      const packRoot = join(
        config.agentContextHome,
        'shared',
        'default',
        'agent-artifacts',
        'packs',
        'cursor',
        'reviewer',
      );
      const publishedManifest = yield* Effect.promise(() => readFile(join(packRoot, 'reviewer.pack.json'), 'utf8'));
      expect(JSON.parse(publishedManifest)).toMatchObject({
        artifact: {agent: 'cursor', kind: 'pack', name: 'reviewer'},
        members: [{binary: false, path: '.cursor/skills/review-pr/SKILL.md'}],
      });

      const listed = yield* provideApplicationTestLayer(
        listSharedAgentArtifactsEffect(config, {agent: 'cursor', kind: 'pack', sync: false}),
      );
      expect(listed.artifacts).toHaveLength(1);
      yield* provideApplicationTestLayer(
        installSharedAgentArtifactsEffect(config, {
          agent: 'cursor',
          apply: true,
          kind: 'pack',
          name: 'reviewer',
          sync: false,
        }),
      );
      const installRoot = join(installHome, '.cursor', 'skills', 'threadnote-packs', 'default', 'reviewer');
      const installed = yield* Effect.promise(() =>
        readFile(join(installRoot, '.cursor', 'skills', 'review-pr', 'SKILL.md'), 'utf8'),
      );
      expect(installed).toBe('# Cursor Review\n');
    }),
  );

  const prepareClaudeInstall = Effect.gen(function* () {
    const config = yield* Effect.promise(makeRuntime);
    const installHome = yield* Effect.promise(() => mkdtemp(join(tmpdir(), 'threadnote-claude-plugin-home-')));
    homes.push(config.agentContextHome, installHome);
    inheritedProcessEnvironment().HOME = installHome;
    const shared = join(config.agentContextHome, 'shared', 'default', 'agent-artifacts', 'skills');
    for (const agent of ['claude', 'codex', 'cursor']) {
      const dir = join(shared, agent, 'reviewer');
      yield* Effect.promise(() => mkdir(dir, {recursive: true}));
      yield* Effect.promise(() => writeFile(join(dir, 'SKILL.md'), '# Reviewer\n'));
    }
    const skills = join(installHome, '.claude', 'skills');
    return {
      config,
      installHome,
      installed: join(skills, 'threadnote', 'default', 'reviewer', 'SKILL.md'),
      manifest: join(skills, 'threadnote', '.claude-plugin', 'plugin.json'),
      packManifest: join(skills, 'threadnote-packs', '.claude-plugin', 'plugin.json'),
      skills,
    };
  });
  const install = (config: ShareRuntime, options: {agent?: 'claude' | 'codex' | 'cursor'; force?: boolean} = {}) =>
    provideApplicationTestLayer(
      installSharedAgentArtifactsEffect(config, {agent: 'claude', apply: true, sync: false, ...options}),
    );
  const readText = (path: string) => Effect.promise(() => readFile(path, 'utf8'));

  /** A publisher and a teammate with real clones of one bare remote, and a skill folder with two scripts. */
  const gitTeam = Effect.fn('test.gitTeam')(function* (installHome: string) {
    const actual = yield* Effect.promise(() =>
      vi.importActual<typeof import('@threadnote/threadnote/utils')>('@threadnote/threadnote/utils'),
    );
    vi.mocked(utils.runCommand).mockImplementation(actual.runCommand);
    vi.mocked(utils.maybeRun).mockImplementation(actual.maybeRun);
    const publisher = yield* Effect.promise(createShareRepo);
    const teammate = yield* Effect.promise(createShareRepo);
    homes.push(publisher.root, teammate.root);
    const teamsFile = join(teammate.home, 'share', 'teams.json');
    const teams = yield* readText(teamsFile);
    yield* Effect.promise(() =>
      writeFile(teamsFile, EffectString.replaceAll(teammate.remote, publisher.remote)(teams)),
    );
    yield* gitIn(teammate.worktree, 'remote', 'set-url', 'origin', publisher.remote);
    yield* gitIn(teammate.worktree, 'fetch', '--quiet', 'origin');
    yield* gitIn(teammate.worktree, 'reset', '--quiet', '--hard', 'origin/main');
    const source = join(publisher.root, '.claude', 'skills', 'deploy');
    yield* Effect.promise(() => mkdir(source, {recursive: true}));
    yield* writeText(join(source, 'SKILL.md'), '# Deploy\n');
    yield* writeText(join(source, 'run.sh'), '#!/bin/sh\necho first\n');
    yield* writeText(join(source, 'data.sh'), 'no program\n');
    yield* setMode(join(source, 'run.sh'), 0o755);
    const script = join(installHome, '.claude', 'skills', 'threadnote', 'default', 'deploy', 'run.sh');
    return {
      install: (options: Parameters<typeof installSharedAgentArtifactsEffect>[1] = {}) =>
        installSharedAgentArtifactsEffect(teammate.config, {apply: true, ...options}),
      publish: (options: Parameters<typeof shareAgentArtifact>[2] = {}) =>
        shareAgentArtifact(publisher.config, join(source, 'SKILL.md'), options),
      publisher,
      remoteModes: (path: string) =>
        Effect.map(gitIn(publisher.remote, 'ls-tree', '-r', 'main', '--', path), text =>
          EffectRecord.fromEntries(
            EffectArray.map(
              [...EffectString.matchAll(/^(\d+) .*\/(.+)$/gmu)(text)],
              ([, mode = '', name = '']) => [name, mode] as const,
            ),
          ),
        ),
      script,
      source,
      teammate,
    };
  });
  /** These tests run many real Git processes. */
  const GIT_TEAM_TIMEOUT_MILLISECONDS = 120_000;
  const writeText = (path: string, text: string) => Effect.promise(() => writeFile(path, text));
  const setMode = (path: string, mode: number) => Effect.promise(() => chmod(path, mode));
  const modeOf = (path: string) =>
    Effect.flatMap(FileSystem.FileSystem, fs => Effect.map(fs.stat(path), info => info.mode & 0o777));
  /**
   * Runs a test that installs into a temporary home. The application layer reads the environment when it starts, so the
   * temporary home comes first. A wrong home fails the test before the first install, so nothing is written there.
   */
  const withInstallHome = <A, E>(test: (installHome: string) => Effect.Effect<A, E, ApplicationServices>) =>
    Effect.acquireUseRelease(
      Effect.promise(async () => {
        const installHome = await mkdtemp(join(tmpdir(), 'threadnote-install-home-'));
        homes.push(installHome);
        vi.stubEnv('HOME', installHome);
        vi.stubEnv('USERPROFILE', installHome);
        vi.stubEnv('THREADNOTE_HOME', join(installHome, '.threadnote'));
        return installHome;
      }),
      installHome =>
        provideApplicationTestLayer(
          Effect.gen(function* () {
            expect((yield* SystemInfo).homeDirectory).toBe(installHome);
            return yield* test(installHome);
          }),
        ),
      () => Effect.sync(() => vi.unstubAllEnvs()),
    ).pipe(TestClock.withLive);

  describe.skipIf(process.platform === 'win32')('execute bit of a script', () => {
    effectIt.effect(
      'goes through Git to the installed skill, and goes away with the bit of the publisher',
      () =>
        withInstallHome(
          Effect.fn(function* (installHome) {
            const {install, publish, remoteModes, script, source} = yield* gitTeam(installHome);
            const skill = 'agent-artifacts/skills/claude/deploy';
            const preview = yield* publish({preview: true});
            expect(EffectArray.filter(preview.messages, EffectString.includes('[executable]'))).toHaveLength(1);
            yield* publish();
            expect(yield* remoteModes(skill)).toMatchObject({
              'SKILL.md': '100644',
              'data.sh': '100644',
              'run.sh': '100755',
            });
            yield* install();
            expect(yield* modeOf(script)).toBe(0o700);
            expect(yield* modeOf(join(script, '..', 'data.sh'))).toBe(0o600);
            expect((yield* utils.runCommand(script, [])).stdout).toBe('first\n');

            // Only the mode changes, so the publish needs no force.
            yield* setMode(join(source, 'run.sh'), 0o644);
            yield* publish();
            expect(yield* remoteModes(skill)).toMatchObject({'run.sh': '100644'});
            expect((yield* install()).installedCount).toBe(1);
            expect(yield* modeOf(script)).toBe(0o600);

            yield* setMode(join(source, 'run.sh'), 0o755);
            yield* publish();
            expect((yield* install()).installedCount).toBe(1);
            expect(yield* modeOf(script)).toBe(0o700);
          }),
        ),
      GIT_TEAM_TIMEOUT_MILLISECONDS,
    );

    effectIt.effect(
      'goes through Git in a pack, and a failed publish restores it',
      () =>
        withInstallHome(
          Effect.fn(function* (installHome) {
            const {install, publisher, remoteModes, source} = yield* gitTeam(installHome);
            const manifest = join(source, '..', 'bundle.json');
            yield* writeText(manifest, JSON.stringify({agent: 'claude', name: 'ops', skills: ['deploy']}));
            yield* shareBundlePack(publisher.config, manifest, {});
            expect(yield* remoteModes('agent-artifacts/packs/claude/ops')).toMatchObject({
              'data.sh': '100644',
              'run.sh': '100755',
            });
            yield* install();
            const installed = join(
              installHome,
              '.claude',
              'skills',
              'threadnote-packs',
              'default',
              'ops',
              'deploy',
              'run.sh',
            );
            expect((yield* utils.runCommand(installed, [])).stdout).toBe('first\n');

            // A directory at the path of the pack manifest stops the publish after it wrote the scripts.
            const pack = join(publisher.worktree, 'agent-artifacts', 'packs', 'claude', 'ops');
            yield* Effect.promise(() => rm(join(pack, 'ops.pack.json')));
            yield* Effect.promise(() => mkdir(join(pack, 'ops.pack.json')));
            yield* writeText(join(source, 'run.sh'), '#!/bin/sh\necho second\n');
            yield* setMode(join(source, 'run.sh'), 0o644);
            const failed = yield* Effect.exit(shareBundlePack(publisher.config, manifest, {force: true}));
            expect(Exit.isFailure(failed)).toBe(true);
            expect(yield* readText(join(pack, 'files', 'deploy', 'run.sh'))).toContain('first');
            expect(yield* modeOf(join(pack, 'files', 'deploy', 'run.sh'))).toBe(0o700);
          }),
        ),
      GIT_TEAM_TIMEOUT_MILLISECONDS,
    );

    effectIt.effect('repairs an older installation without force, and keeps a bit that the user set', () =>
      withInstallHome(
        Effect.fn(function* (installHome) {
          const config = yield* Effect.promise(makeRuntime);
          homes.push(config.agentContextHome);
          const shared = yield* Effect.promise(() => seedSharedBundle(config));
          const script = join(
            installHome,
            '.claude',
            'skills',
            'threadnote',
            'default',
            'reviewer',
            'scripts',
            'run.ts',
          );
          const status = Effect.map(
            listSharedAgentArtifactsEffect(config, {sync: false}),
            ({artifacts}) => artifacts[0]?.installStatus,
          );
          yield* install(config);
          expect(yield* modeOf(script)).toBe(0o600);

          yield* setMode(script, 0o755);
          expect(yield* status).toBe('current');
          yield* writeText(join(shared, 'scripts', 'run.ts'), 'export const run = () => 2;\n');
          yield* install(config);
          expect(yield* modeOf(script)).toBe(0o700);
          expect(yield* status).toBe('current');

          yield* setMode(script, 0o600);
          yield* setMode(join(shared, 'scripts', 'run.ts'), 0o755);
          expect(yield* status).toBe('update_available');
          yield* install(config);
          expect(yield* modeOf(script)).toBe(0o700);
          expect(yield* status).toBe('current');

          // After a lost sidecar, the publisher can still remove the bit.
          yield* Effect.promise(() => rm(join(script, '..', '..', '.threadnote-bundle-install.json')));
          yield* install(config);
          yield* setMode(join(shared, 'scripts', 'run.ts'), 0o644);
          yield* install(config);
          expect(yield* modeOf(script)).toBe(0o600);
        }),
      ),
    );
  });

  effectIt.effect(
    'asks the remote at each install, also right after a check, unless the sync is off',
    () =>
      withInstallHome(
        Effect.fn(function* (installHome) {
          const {install, publish, publisher, script, source, teammate} = yield* gitTeam(installHome);
          yield* publish();
          yield* install();
          yield* writeText(join(source, 'run.sh'), '#!/bin/sh\necho second\n');
          yield* publish({force: true});

          const head = yield* gitIn(teammate.worktree, 'rev-parse', 'origin/main');
          expect((yield* install({sync: false})).installedCount).toBe(0);
          expect(yield* gitIn(teammate.worktree, 'rev-parse', 'origin/main')).toBe(head);

          const preview = yield* install({dryRun: true});
          expect(preview.syncedTeams).toEqual(['default']);
          expect(yield* readText(script)).toContain('first');
          expect((yield* install()).installedCount).toBe(1);
          expect(yield* readText(script)).toContain('second');

          // The remote does not answer, but a background check already fetched the update.
          yield* writeText(join(source, 'run.sh'), '#!/bin/sh\necho third\n');
          yield* publish({force: true});
          yield* gitIn(teammate.worktree, 'fetch', '--quiet', 'origin');
          const receipt = join(teammate.home, 'share', 'fetch-receipts', 'default.json');
          const goodReceipt = yield* readText(receipt);
          const away = `${publisher.remote}.away`;
          yield* Effect.promise(() => rename(publisher.remote, away));
          const fetched = yield* install();
          expect(fetched).toMatchObject({installedCount: 1, syncedTeams: ['default']});
          expect(fetched.warnings).toHaveLength(1);
          expect(yield* readText(script)).toContain('third');
          expect(yield* readText(receipt)).toBe(goodReceipt);
          yield* Effect.promise(() => rename(away, publisher.remote));

          // Behind, but a local commit stops the sync.
          yield* writeText(join(source, 'run.sh'), '#!/bin/sh\necho fourth\n');
          yield* publish({force: true});
          yield* gitIn(teammate.worktree, 'commit', '--quiet', '--allow-empty', '-m', 'local work');
          expect((yield* install()).warnings).toHaveLength(1);

          yield* Effect.promise(() => rename(publisher.remote, away));
          const offline = yield* install();
          expect(offline).toMatchObject({installedCount: 0, syncedTeams: []});
          // The remote does not answer, and the local commit still stops the sync.
          expect(offline.warnings).toHaveLength(2);
          // The error of a stopped install has the warnings too, so an agent does not conclude that the skill is gone.
          const stopped = yield* runInstallSharedSkillTool(teammate.config, 'unknown', {});
          expect(stopped.isError).toBe(true);
          for (const warning of offline.warnings)
            expect(stopped.content).toMatchObject([{text: expect.stringContaining(warning)}]);
        }),
      ),
    GIT_TEAM_TIMEOUT_MILLISECONDS,
  );

  effectIt.effect('writes Claude plugin manifests for installed skills and packs only', () =>
    Effect.gen(function* () {
      const {config, installHome, manifest, packManifest} = yield* prepareClaudeInstall;
      yield* Effect.promise(() => seedSharedPack(config));

      yield* install(config, {agent: 'codex'});
      yield* install(config, {agent: 'cursor'});
      for (const agentDir of ['.codex', '.cursor']) {
        const path = join(installHome, agentDir, 'skills', 'threadnote', '.claude-plugin', 'plugin.json');
        expect(yield* utils.exists(path).pipe(provideApplicationTestLayer)).toBe(false);
      }
      expect(yield* utils.exists(manifest).pipe(provideApplicationTestLayer)).toBe(false);
      yield* install(config);

      expect(JSON.parse(yield* readText(manifest))).toMatchObject({
        agents: [],
        commands: [],
        outputStyles: [],
        name: 'threadnote',
        skills: ['./default/reviewer'],
      });
      expect(JSON.parse(yield* readText(packManifest))).toMatchObject({
        agents: [],
        commands: [],
        outputStyles: [],
        name: 'threadnote-packs',
        skills: ['./default/reviewer/.claude/skills/review-pr'],
      });
    }),
  );

  effectIt.effect('adds the Claude plugin manifest to an older installation', () =>
    Effect.gen(function* () {
      const {config, installed, manifest} = yield* prepareClaudeInstall;
      yield* install(config);
      yield* Effect.promise(() => rm(manifest));
      yield* provideApplicationTestLayer(installSharedAgentArtifactsEffect(config, {agent: 'claude', sync: false}));
      expect(yield* utils.exists(manifest).pipe(provideApplicationTestLayer)).toBe(false);

      const repeated = yield* install(config);
      expect(EffectArray.join(repeated.messages, '\n')).toContain('Already installed');
      expect(yield* readText(manifest)).toContain('./default/reviewer');

      yield* Effect.promise(() => rm(manifest));
      yield* Effect.promise(() => writeFile(installed, '# Local edit\n'));
      const refused = yield* Effect.exit(install(config));
      expect(Exit.isFailure(refused) && Cause.pretty(refused.cause)).toContain('Refusing to overwrite');
      expect(yield* readText(installed)).toBe('# Local edit\n');
      expect(yield* readText(manifest)).toContain('./default/reviewer');
    }),
  );

  effectIt.effect('keeps a foreign Claude plugin manifest, also with force', () =>
    Effect.gen(function* () {
      const {config, installed, manifest} = yield* prepareClaudeInstall;
      const foreign = '{"name":"threadnote","skills":["./default"]}\n';
      yield* Effect.promise(() => mkdir(join(manifest, '..'), {recursive: true}));
      yield* Effect.promise(() => writeFile(manifest, foreign));

      for (const force of [false, true]) {
        const result = yield* install(config, {force});
        expect(EffectArray.join(result.warnings, '\n')).toContain('Threadnote did not write');
        expect(yield* readText(manifest)).toBe(foreign);
      }

      const warn = vi.fn();
      yield* Effect.promise(() => writeFile(installed, '# Local edit\n'));
      const refused = yield* Effect.exit(
        install(config).pipe(Effect.provideService(Console.Console, {...console, warn})),
      );
      expect(Exit.isFailure(refused) && Cause.pretty(refused.cause)).toContain('Refusing to overwrite');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Threadnote did not write'));
    }),
  );

  effectIt.effect('updates its own Claude manifest and lists no leftover folders', () =>
    Effect.gen(function* () {
      const {config, manifest, packManifest, skills} = yield* prepareClaudeInstall;
      yield* Effect.promise(() => seedSharedPack(config));
      yield* install(config);

      const added = join(config.agentContextHome, 'shared/default/agent-artifacts/skills/claude/second');
      const leftover = join(skills, 'threadnote', 'default', 'reviewer.threadnote-old');
      const pack = join(skills, 'threadnote-packs', 'default', 'reviewer');
      yield* Effect.promise(async () => {
        for (const dir of [added, leftover]) {
          await mkdir(dir, {recursive: true});
          await writeFile(join(dir, 'SKILL.md'), '# Second\n');
        }
        await rename(pack, `${pack}.threadnote-old`);
      });
      const result = yield* install(config);

      expect(result.warnings).toEqual([]);
      expect(JSON.parse(yield* readText(manifest))).toMatchObject({
        skills: ['./default/reviewer', './default/second'],
      });
      expect(JSON.parse(yield* readText(packManifest))).toMatchObject({
        skills: ['./default/reviewer/.claude/skills/review-pr'],
      });
    }),
  );

  effectIt.effect('warns when two Claude skill folders have the same name', () =>
    Effect.gen(function* () {
      const {config, manifest, skills} = yield* prepareClaudeInstall;
      for (const [folder, name] of [
        ['first', 'code review # note'],
        ['second', '"code-review"'],
      ]) {
        const dir = join(skills, 'threadnote', 'other', folder);
        yield* Effect.promise(() => mkdir(dir, {recursive: true}));
        yield* Effect.promise(() => writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\n---\n`));
      }

      const invalid = join(skills, 'threadnote', 'other', 'third');
      yield* Effect.promise(() => mkdir(invalid, {recursive: true}));
      yield* Effect.promise(() => writeFile(join(invalid, 'SKILL.md'), '---\nname: [\n---\n'));

      const result = yield* install(config);

      expect(EffectArray.join(result.warnings, '\n')).toContain('name "code-review" (./other/first, ./other/second)');
      expect(JSON.parse(yield* readText(manifest))).toMatchObject({
        skills: ['./default/reviewer', './other/first', './other/second', './other/third'],
      });
    }),
  );

  effectIt.effect('keeps the Claude manifest in step with the installed folders and removes it on uninstall', () =>
    Effect.gen(function* () {
      const {manifest, packManifest, skills} = yield* prepareClaudeInstall;
      const skill = (name: string) => join(skills, 'threadnote', 'default', name);
      const addSkill = (name: string) =>
        Effect.promise(async () => {
          await mkdir(skill(name), {recursive: true});
          await writeFile(join(skill(name), 'SKILL.md'), `# ${name}\n`);
        });
      const remove = (path: string) => Effect.promise(() => rm(path, {recursive: true}));
      const run = <A, E>(effect: Effect.Effect<A, E, ApplicationServices>) =>
        captureConsole(effect).pipe(
          Effect.map(result => result.output),
          provideApplicationTestLayer,
        );
      const present = (path: string) => utils.exists(path).pipe(provideApplicationTestLayer);

      expect(yield* run(reconcileClaudePluginManifests({dryRun: false}))).toBe('');
      yield* addSkill('a');
      yield* addSkill('b');
      expect(yield* run(reconcileClaudePluginManifests({dryRun: true}))).toContain('Would write');
      expect(yield* present(manifest)).toBe(false);
      yield* run(reconcileClaudePluginManifests({dryRun: false}));
      yield* remove(skill('b'));
      yield* run(reconcileClaudePluginManifests({dryRun: false}));
      expect(JSON.parse(yield* readText(manifest))).toMatchObject({skills: ['./default/a']});

      yield* remove(skill('a'));
      expect(yield* run(reconcileClaudePluginManifests({dryRun: true}))).toContain('Would remove');
      expect(yield* present(manifest)).toBe(true);
      yield* run(reconcileClaudePluginManifests({dryRun: false}));
      expect(yield* present(join(manifest, '..'))).toBe(false);

      yield* addSkill('a');
      yield* run(reconcileClaudePluginManifests({dryRun: false}));
      yield* Effect.promise(async () => {
        await mkdir(join(packManifest, '..'), {recursive: true});
        await writeFile(packManifest, '{}\n');
      });
      yield* run(removeClaudePluginManifests({dryRun: true}));
      expect(yield* present(manifest)).toBe(true);
      expect(yield* run(removeClaudePluginManifests({dryRun: false}))).toContain('The skill files stay');
      expect(yield* present(manifest)).toBe(false);
      expect(yield* present(join(skill('a'), 'SKILL.md'))).toBe(true);
      expect(yield* readText(packManifest)).toBe('{}\n');
    }),
  );

  effectIt.effect('corrects the Claude manifest at session start without output of its own', () =>
    Effect.gen(function* () {
      const {config, installed, manifest} = yield* prepareClaudeInstall;
      vi.stubEnv('THREADNOTE_NO_UPDATE_CHECK', '1');
      const hook = captureConsole(
        runClaudeSessionStartHook({...config, manifestPath: join(config.agentContextHome, 'manifest.yaml')}),
      ).pipe(
        Effect.map(result => result.output),
        provideTestLayer(Stdio.layerTest({})),
        provideApplicationTestLayer,
        TestClock.withLive,
      );
      const before = yield* hook;
      yield* Effect.promise(async () => {
        await mkdir(join(installed, '..'), {recursive: true});
        await writeFile(installed, '# Reviewer\n');
      });

      expect(yield* hook).toBe(before);
      expect(yield* readText(manifest)).toContain('./default/reviewer');
    }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs()))),
  );

  // Runs the effect with a file system that a test changes at one operation.
  const withFileSystem = <A, E>(
    effect: Effect.Effect<A, E, ApplicationServices>,
    change: (fs: FileSystem.FileSystem) => Partial<FileSystem.FileSystem>,
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return yield* captureConsole(effect).pipe(Effect.provideService(FileSystem.FileSystem, {...fs, ...change(fs)}));
    }).pipe(provideApplicationTestLayer);

  effectIt.effect('keeps a Claude manifest that changes after the ownership check', () =>
    Effect.gen(function* () {
      const {installed, manifest, skills} = yield* prepareClaudeInstall;
      const addSkill = (path: string, text: string) =>
        Effect.promise(async () => {
          await mkdir(join(path, '..'), {recursive: true});
          await writeFile(path, text);
        });
      yield* addSkill(installed, '# Reviewer\n');
      yield* refreshClaudePluginManifests().pipe(provideApplicationTestLayer);
      const own = yield* readText(manifest);
      const userText = '{"name":"mine"}\n';
      // Another process writes the manifest directly after Threadnote read it.
      const changeAfterRead = (fs: FileSystem.FileSystem) => {
        let changed = false;
        return {
          readFileString: (path: string, encoding?: string) =>
            fs.readFileString(path, encoding).pipe(
              Effect.tap(() => {
                if (changed || path !== manifest) return Effect.void;
                changed = true;
                return fs.writeFileString(manifest, userText);
              }),
            ),
        };
      };
      const keeps = <A, E>(effect: Effect.Effect<A, E, ApplicationServices>) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => writeFile(manifest, own));
          const result = yield* withFileSystem(effect, changeAfterRead);
          expect(yield* readText(manifest)).toBe(userText);
          return result;
        });

      const removal = yield* keeps(removeClaudePluginManifests({dryRun: false}));
      expect(removal.output).toContain('WARN Could not remove');
      yield* addSkill(join(skills, 'threadnote', 'default', 'second', 'SKILL.md'), '# Second\n');
      const write = yield* keeps(refreshClaudePluginManifests());
      expect(EffectArray.join(write.value.warnings, '\n')).toContain('changed while');
      yield* Effect.promise(() => rm(join(skills, 'threadnote', 'default'), {recursive: true}));
      const emptied = yield* keeps(refreshClaudePluginManifests());
      expect(EffectArray.join(emptied.value.warnings, '\n')).toContain('changed while');
    }),
  );

  effectIt.effect('removes the second Claude manifest after the first one fails', () =>
    Effect.gen(function* () {
      const {config, manifest, packManifest} = yield* prepareClaudeInstall;
      yield* Effect.promise(() => seedSharedPack(config));
      yield* install(config);

      const result = yield* withFileSystem(removeClaudePluginManifests({dryRun: false}), fs => ({
        remove: (path, options) => fs.remove(path === manifest ? join(path, 'missing') : path, options),
      }));

      expect(result.output).toContain('WARN Could not remove');
      expect(yield* utils.exists(manifest).pipe(provideApplicationTestLayer)).toBe(true);
      expect(yield* utils.exists(packManifest).pipe(provideApplicationTestLayer)).toBe(false);
    }),
  );

  effectIt.effect('reads no SKILL.md in a quiet refresh and ignores a header over the limit', () =>
    Effect.gen(function* () {
      const {manifest, skills} = yield* prepareClaudeInstall;
      const header = `name: plain\n# ${EffectString.repeat(70_000)('x')}`;
      yield* Effect.promise(async () => {
        for (const [folder, text] of [
          ['plain', '# Plain\n'],
          ['huge', `---\n${header}\n---\n`],
        ]) {
          await mkdir(join(skills, 'threadnote', 'default', folder), {recursive: true});
          await writeFile(join(skills, 'threadnote', 'default', folder, 'SKILL.md'), text);
        }
      });
      const read: string[] = [];

      yield* withFileSystem(refreshClaudePluginManifestsQuietly, fs => ({
        readFileString: (path, encoding) => {
          read.push(path);
          return fs.readFileString(path, encoding);
        },
      }));

      expect(yield* readText(manifest)).toContain('./default/huge');
      expect(EffectArray.filter(read, EffectString.endsWith('SKILL.md'))).toEqual([]);
      // The declared name would be a duplicate of the folder name "plain".
      const result = yield* refreshClaudePluginManifests().pipe(provideApplicationTestLayer);
      expect(result.warnings).toEqual([]);
    }),
  );

  it('reports current after install despite token expansion, and update_available on change', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const installHome = await mkdtemp(join(tmpdir(), 'threadnote-pack-status-home-'));
    homes.push(installHome);
    process.env.HOME = installHome;
    const packRoot = await seedSharedPack(config);

    await installSharedAgentArtifacts(config, {
      agent: 'claude',
      apply: true,
      kind: 'pack',
      name: 'reviewer',
      sync: false,
    });

    // Token expansion changes installed bytes vs shared bytes; status must still
    // read as current (not perpetually update_available).
    expect((await listSharedAgentArtifacts(config, {sync: false})).artifacts[0]?.installStatus).toBe('current');

    await writeFile(join(packRoot, 'files', 'scripts', 'vcs.ts'), 'const root = "${THREADNOTE_PACK_ROOT}/scripts2";\n');
    expect((await listSharedAgentArtifacts(config, {sync: false})).artifacts[0]?.installStatus).toBe(
      'update_available',
    );
  });

  it('does not expand the pack-root token in a multi-file skill bundle', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const installHome = await mkdtemp(join(tmpdir(), 'threadnote-skill-token-home-'));
    homes.push(installHome);
    process.env.HOME = installHome;
    const root = join(config.agentContextHome, 'shared', 'default', 'agent-artifacts', 'skills', 'claude', 'docskill');
    await mkdir(join(root, 'scripts'), {recursive: true});
    await writeFile(join(root, 'SKILL.md'), '# Doc skill\n');
    await writeFile(join(root, 'scripts', 'note.ts'), 'const t = "${THREADNOTE_PACK_ROOT}";\n');

    await installSharedAgentArtifacts(config, {
      agent: 'claude',
      apply: true,
      kind: 'skill',
      name: 'docskill',
      sync: false,
    });

    const installRoot = join(installHome, '.claude', 'skills', 'threadnote', 'default', 'docskill');
    await expect(readFile(join(installRoot, 'scripts', 'note.ts'), 'utf8')).resolves.toBe(
      'const t = "${THREADNOTE_PACK_ROOT}";\n',
    );
  });

  it('reads a pristine pack as current even when the install sidecar is missing', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const installHome = await mkdtemp(join(tmpdir(), 'threadnote-pack-nosidecar-home-'));
    homes.push(installHome);
    process.env.HOME = installHome;
    await seedSharedPack(config);

    await installSharedAgentArtifacts(config, {
      agent: 'claude',
      apply: true,
      kind: 'pack',
      name: 'reviewer',
      sync: false,
    });
    const installRoot = join(installHome, '.claude', 'skills', 'threadnote-packs', 'default', 'reviewer');
    await rm(join(installRoot, '.threadnote-bundle-install.json'), {force: true});

    expect((await listSharedAgentArtifacts(config, {sync: false})).artifacts[0]?.installStatus).toBe('current');
  });

  it('installs only the .pack.json member list, not files orphaned in files/', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const installHome = await mkdtemp(join(tmpdir(), 'threadnote-pack-orphan-home-'));
    homes.push(installHome);
    process.env.HOME = installHome;
    const packRoot = join(
      config.agentContextHome,
      'shared',
      'default',
      'agent-artifacts',
      'packs',
      'claude',
      'reviewer',
    );
    await mkdir(join(packRoot, 'files', 'scripts'), {recursive: true});
    await writeFile(join(packRoot, 'reviewer.pack.md'), '---\nname: reviewer\nkind: pack\n---\n\n# reviewer\n');
    await writeFile(
      join(packRoot, 'reviewer.pack.json'),
      `${JSON.stringify({
        artifact: {agent: 'claude', kind: 'pack', name: 'reviewer'},
        deps: {cli: [], mcp: [], os: [], runtime: []},
        members: [{binary: false, path: 'scripts/keep.ts', sha256: 'x'}],
        version: 1,
      })}\n`,
    );
    await writeFile(join(packRoot, 'files', 'scripts', 'keep.ts'), 'keep\n');
    await writeFile(join(packRoot, 'files', 'scripts', 'orphan.ts'), 'orphan\n');

    await installSharedAgentArtifacts(config, {
      agent: 'claude',
      apply: true,
      kind: 'pack',
      name: 'reviewer',
      sync: false,
    });

    const installRoot = join(installHome, '.claude', 'skills', 'threadnote-packs', 'default', 'reviewer');
    await expect(readFile(join(installRoot, 'scripts', 'keep.ts'), 'utf8')).resolves.toBe('keep\n');
    await expect(readFile(join(installRoot, 'scripts', 'orphan.ts'), 'utf8')).rejects.toThrow();
  });

  it('rejects a pack manifest with a non-absolute pathRewrite', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const repo = await makeReviewerManifestRepo();
    await writeFile(
      join(repo, 'threadnote-bundle.json'),
      `${JSON.stringify({
        agent: 'claude',
        include: ['scripts', 'lib'],
        name: 'reviewer',
        pathRewrites: [{from: 'lib'}],
        skills: ['.claude/skills/review-pr'],
        version: 1,
      })}\n`,
    );
    mockPublishCommands();

    await expect(runEffect(shareBundlePack(config, join(repo, 'threadnote-bundle.json'), {}))).rejects.toThrow(
      /absolute repo-root path/,
    );
  });

  it('blocks publishing a pack whose member already contains the reserved token', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const repo = await makeReviewerManifestRepo();
    await writeFile(join(repo, 'scripts', 'tok.ts'), 'const x = "${THREADNOTE_PACK_ROOT}/y";\n');
    mockPublishCommands();

    await expect(runEffect(shareBundlePack(config, join(repo, 'threadnote-bundle.json'), {}))).rejects.toThrow(
      /reserved/,
    );
  });

  it('rejects a pack manifest include entry that escapes the pack root', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const repo = await makeReviewerManifestRepo();
    await writeFile(
      join(repo, 'threadnote-bundle.json'),
      `${JSON.stringify({
        agent: 'claude',
        include: ['../secret'],
        name: 'reviewer',
        skills: ['.claude/skills/review-pr'],
        version: 1,
      })}\n`,
    );
    mockPublishCommands();

    await expect(runEffect(shareBundlePack(config, join(repo, 'threadnote-bundle.json'), {}))).rejects.toThrow(
      /within the pack root/,
    );
  });

  it('keeps a pack and a same-named skill in separate install roots', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const installHome = await mkdtemp(join(tmpdir(), 'threadnote-collision-home-'));
    homes.push(installHome);
    process.env.HOME = installHome;
    await seedSharedBundle(config); // skills/claude/reviewer (multi-file skill)
    await seedSharedPack(config); // packs/claude/reviewer (pack)

    await installSharedAgentArtifacts(config, {
      agent: 'claude',
      apply: true,
      kind: 'pack',
      name: 'reviewer',
      sync: false,
    });
    await installSharedAgentArtifacts(config, {
      agent: 'claude',
      apply: true,
      kind: 'skill',
      name: 'reviewer',
      sync: false,
    });

    const skillRoot = join(installHome, '.claude', 'skills', 'threadnote', 'default', 'reviewer');
    const packRoot = join(installHome, '.claude', 'skills', 'threadnote-packs', 'default', 'reviewer');
    // Installing the skill must not have destroyed the pack tree (separate roots).
    await expect(readFile(join(packRoot, 'scripts', 'vcs.ts'), 'utf8')).resolves.toContain('/scripts');
    await expect(readFile(join(skillRoot, 'scripts', 'run.ts'), 'utf8')).resolves.toBe('export const run = () => 1;\n');
  });

  it('skips an incomplete pack index (no .pack.json) without breaking discovery of other artifacts', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const installHome = await mkdtemp(join(tmpdir(), 'threadnote-ghost-pack-home-'));
    homes.push(installHome);
    process.env.HOME = installHome;
    const skill = join(
      config.agentContextHome,
      'shared',
      'default',
      'agent-artifacts',
      'skills',
      'claude',
      'triage',
      'SKILL.md',
    );
    await mkdir(join(skill, '..'), {recursive: true});
    await writeFile(skill, '# Triage\n');
    const ghost = join(config.agentContextHome, 'shared', 'default', 'agent-artifacts', 'packs', 'claude', 'ghost');
    await mkdir(ghost, {recursive: true});
    await writeFile(join(ghost, 'ghost.pack.md'), '---\nname: ghost\nkind: pack\n---\n');

    const result = await listSharedAgentArtifacts(config, {sync: false});
    const names = EffectArray.map(result.artifacts, entry => entry.artifact.name);
    expect(names).toContain('triage');
    expect(names).not.toContain('ghost');
  });

  it('does not crash listing when a .pack.json member is missing from files/', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const installHome = await mkdtemp(join(tmpdir(), 'threadnote-missing-member-home-'));
    homes.push(installHome);
    process.env.HOME = installHome;
    const packRoot = join(
      config.agentContextHome,
      'shared',
      'default',
      'agent-artifacts',
      'packs',
      'claude',
      'reviewer',
    );
    await mkdir(join(packRoot, 'files', 'scripts'), {recursive: true});
    await writeFile(join(packRoot, 'reviewer.pack.md'), '---\nname: reviewer\nkind: pack\n---\n');
    await writeFile(
      join(packRoot, 'reviewer.pack.json'),
      `${JSON.stringify({
        artifact: {agent: 'claude', kind: 'pack', name: 'reviewer'},
        deps: {cli: [], mcp: [], os: [], runtime: []},
        members: [{binary: false, path: 'scripts/missing.ts', sha256: 'x'}],
        version: 1,
      })}\n`,
    );

    const result = await listSharedAgentArtifacts(config, {sync: false});
    expect(EffectArray.map(result.artifacts, entry => entry.artifact.name)).toContain('reviewer');
  });

  it('publishes a residual /home path in a pack member unchanged', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const repo = await makeReviewerManifestRepo();
    const deploy = 'const key = "/home/deploy/.ssh/id_rsa";\n';
    await writeFile(join(repo, 'scripts', 'deploy.ts'), deploy);
    mockPublishCommands();

    await runEffect(shareBundlePack(config, join(repo, 'threadnote-bundle.json'), {}));
    await expect(
      readFile(
        join(
          config.agentContextHome,
          'shared',
          'default',
          'agent-artifacts',
          'packs',
          'claude',
          'reviewer',
          'files',
          'scripts',
          'deploy.ts',
        ),
        'utf8',
      ),
    ).resolves.toBe(deploy);
  });

  it('treats --redact as a no-op and publishes a residual local path unchanged', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const repo = await makeReviewerManifestRepo();
    const leak = 'const home = "/Users/someone/secret/x";\n';
    await writeFile(join(repo, 'scripts', 'leak.ts'), leak);
    mockPublishCommands();

    const result = await runEffect(shareBundlePack(config, join(repo, 'threadnote-bundle.json'), {redact: true}));
    expect(EffectArray.join(result.messages, '\n')).toMatch(/--redact is ignored/);
    await expect(
      readFile(
        join(
          config.agentContextHome,
          'shared',
          'default',
          'agent-artifacts',
          'packs',
          'claude',
          'reviewer',
          'files',
          'scripts',
          'leak.ts',
        ),
        'utf8',
      ),
    ).resolves.toBe(leak);
  });

  it('publishes skill markdown with path-shaped literals unchanged', async () => {
    const fragment = fc.oneof(
      fc.constant('/tmp/digest-prompt.md'),
      fc.constant('/Users/someone/secret/notes'),
      fc.constant('/home/deploy/.ssh/id_rsa'),
      fc.constant("str.replace(/\\\\/g, '\\\\\\\\')"),
      fc
        .string({maxLength: 24})
        .map(value => `/tmp/${Effect2.pipe(value, EffectString.replaceAll(/[/\\\0]/g, '_')) || 'x'}`),
    );
    await fc.assert(
      fc.asyncProperty(fragment, async value => {
        const config = await makeRuntime();
        homes.push(config.agentContextHome);
        const sourcePath = join(config.agentContextHome, '.codex', 'skills', 'reviewer', 'SKILL.md');
        const body = `# Reviewer\n\nSee ${value}\n`;
        await mkdir(join(sourcePath, '..'), {recursive: true});
        await writeFile(sourcePath, body);
        mockPublishCommands();
        await runEffect(shareAgentArtifact(config, sourcePath, {}));
        await expect(
          readFile(
            join(
              config.agentContextHome,
              'shared',
              'default',
              'agent-artifacts',
              'skills',
              'codex',
              'reviewer',
              'SKILL.md',
            ),
            'utf8',
          ),
        ).resolves.toBe(body);
      }),
      {numRuns: 15},
    );
  });

  it('flags a locally-edited member removed upstream as a conflict, not a silent update', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const installHome = await mkdtemp(join(tmpdir(), 'threadnote-removed-member-home-'));
    homes.push(installHome);
    process.env.HOME = installHome;
    const packRoot = join(
      config.agentContextHome,
      'shared',
      'default',
      'agent-artifacts',
      'packs',
      'claude',
      'reviewer',
    );
    await mkdir(join(packRoot, 'files', 'scripts'), {recursive: true});
    await writeFile(join(packRoot, 'reviewer.pack.md'), '---\nname: reviewer\nkind: pack\n---\n');
    const writeManifest = async (members: Array<{path: string}>): Promise<void> =>
      writeFile(
        join(packRoot, 'reviewer.pack.json'),
        `${JSON.stringify({artifact: {agent: 'claude', kind: 'pack', name: 'reviewer'}, deps: {}, members, version: 1})}\n`,
      );
    await writeManifest([{path: 'scripts/a.ts'}, {path: 'scripts/b.ts'}]);
    await writeFile(join(packRoot, 'files', 'scripts', 'a.ts'), 'a\n');
    await writeFile(join(packRoot, 'files', 'scripts', 'b.ts'), 'b\n');
    await installSharedAgentArtifacts(config, {
      agent: 'claude',
      apply: true,
      kind: 'pack',
      name: 'reviewer',
      sync: false,
    });

    const installRoot = join(installHome, '.claude', 'skills', 'threadnote-packs', 'default', 'reviewer');
    await writeFile(join(installRoot, 'scripts', 'b.ts'), 'b-local-edit\n');
    await writeManifest([{path: 'scripts/a.ts'}]);
    await rm(join(packRoot, 'files', 'scripts', 'b.ts'), {force: true});

    expect((await listSharedAgentArtifacts(config, {sync: false})).artifacts[0]?.installStatus).toBe(
      'remote_changed_and_local_modified',
    );
    await expect(
      installSharedAgentArtifacts(config, {agent: 'claude', apply: true, kind: 'pack', name: 'reviewer', sync: false}),
    ).rejects.toThrow(/Refusing to overwrite/);
  });

  it('rolls back a pack publish, materializing nothing when the native canonical write fails', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const repo = await makeReviewerManifestRepo();
    await blockNativeArtifactWrites(config);

    await expect(runEffect(shareBundlePack(config, join(repo, 'threadnote-bundle.json'), {}))).rejects.toThrow(
      /directory|path|exist|resource stat/i,
    );
    const packRoot = join(
      config.agentContextHome,
      'shared',
      'default',
      'agent-artifacts',
      'packs',
      'claude',
      'reviewer',
    );
    await expect(readFile(join(packRoot, 'reviewer.pack.json'), 'utf8')).rejects.toThrow();
    await expect(readFile(join(packRoot, 'files', 'scripts', 'vcs.ts'), 'utf8')).rejects.toThrow();
  });

  it('tokenizes a repo-root path embedded in pack deps', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const repo = await makeReviewerManifestRepo();
    await writeFile(
      join(repo, 'threadnote-bundle.json'),
      `${JSON.stringify({
        agent: 'claude',
        deps: {cli: [`${repo}/bin/tool`]},
        include: ['scripts', 'lib'],
        name: 'reviewer',
        pathRewrites: [{from: '/Users/yaroslavvoloshchuk/code/reviewer'}],
        skills: ['.claude/skills/review-pr'],
        version: 1,
      })}\n`,
    );
    mockPublishCommands();

    await runEffect(shareBundlePack(config, join(repo, 'threadnote-bundle.json'), {}));

    const packRoot = join(
      config.agentContextHome,
      'shared',
      'default',
      'agent-artifacts',
      'packs',
      'claude',
      'reviewer',
    );
    const json = await readFile(join(packRoot, 'reviewer.pack.json'), 'utf8');
    expect(json).toContain('${THREADNOTE_PACK_ROOT}/bin/tool');
    expect(json).not.toContain(repo);
  });

  it('protects work when the sidecar is gone and a member differs: blocks without --force, applies with it', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const installHome = await mkdtemp(join(tmpdir(), 'threadnote-nosidecar-update-home-'));
    homes.push(installHome);
    process.env.HOME = installHome;
    const packRoot = await seedSharedPack(config);

    await installSharedAgentArtifacts(config, {
      agent: 'claude',
      apply: true,
      kind: 'pack',
      name: 'reviewer',
      sync: false,
    });
    const installRoot = join(installHome, '.claude', 'skills', 'threadnote-packs', 'default', 'reviewer');
    await rm(join(installRoot, '.threadnote-bundle-install.json'), {force: true});
    await writeFile(
      join(packRoot, 'files', 'scripts', 'vcs.ts'),
      'const root = "${THREADNOTE_PACK_ROOT}/scripts-v2";\n',
    );

    // Without a baseline the mismatch is ambiguous (local edit vs upstream
    // change), so it is treated protectively and blocked until --force.
    expect((await listSharedAgentArtifacts(config, {sync: false})).artifacts[0]?.installStatus).toBe('local_modified');
    await expect(
      installSharedAgentArtifacts(config, {agent: 'claude', apply: true, kind: 'pack', name: 'reviewer', sync: false}),
    ).rejects.toThrow(/Refusing to overwrite/);

    await installSharedAgentArtifacts(config, {
      agent: 'claude',
      apply: true,
      force: true,
      kind: 'pack',
      name: 'reviewer',
      sync: false,
    });
    await expect(readFile(join(installRoot, 'scripts', 'vcs.ts'), 'utf8')).resolves.toContain('/scripts-v2');
  });

  it('publishes a residual rewrite-root path the tokenizer leaves intact', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const repo = await makeReviewerManifestRepo();
    // `${repo}-logs` is a sibling of the repo root: the tokenizer will not rewrite
    // it (the `-` is not a path boundary). Residual-root blocking no longer applies.
    const log = `const dir = "${repo}-logs/run";\n`;
    await writeFile(join(repo, 'scripts', 'log.ts'), log);
    mockPublishCommands();

    await runEffect(shareBundlePack(config, join(repo, 'threadnote-bundle.json'), {}));
    await expect(
      readFile(
        join(
          config.agentContextHome,
          'shared',
          'default',
          'agent-artifacts',
          'packs',
          'claude',
          'reviewer',
          'files',
          'scripts',
          'log.ts',
        ),
        'utf8',
      ),
    ).resolves.toBe(log);
  });

  it('accepts a skill entry given as a path to SKILL.md', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const repo = await makeReviewerManifestRepo();
    await writeFile(
      join(repo, 'threadnote-bundle.json'),
      `${JSON.stringify({
        agent: 'claude',
        include: [],
        name: 'reviewer',
        pathRewrites: [{from: '/Users/yaroslavvoloshchuk/code/reviewer'}],
        skills: ['.claude/skills/review-pr/SKILL.md'],
        version: 1,
      })}\n`,
    );
    mockPublishCommands();

    const result = await runEffect(shareBundlePack(config, join(repo, 'threadnote-bundle.json'), {}));
    expect(result.targetUri).toContain('packs/claude/reviewer/reviewer.pack.md');
  });

  it('refuses to install a pack with an unreadable declared member without --force', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const installHome = await mkdtemp(join(tmpdir(), 'threadnote-incomplete-pack-home-'));
    homes.push(installHome);
    process.env.HOME = installHome;
    const packRoot = join(
      config.agentContextHome,
      'shared',
      'default',
      'agent-artifacts',
      'packs',
      'claude',
      'reviewer',
    );
    await mkdir(join(packRoot, 'files', 'scripts'), {recursive: true});
    await writeFile(join(packRoot, 'reviewer.pack.md'), '---\nname: reviewer\nkind: pack\n---\n');
    await writeFile(
      join(packRoot, 'reviewer.pack.json'),
      `${JSON.stringify({
        artifact: {agent: 'claude', kind: 'pack', name: 'reviewer'},
        deps: {cli: [], mcp: [], os: [], runtime: []},
        members: [
          {binary: false, path: 'scripts/a.ts', sha256: 'x'},
          {binary: false, path: 'scripts/missing.ts', sha256: 'y'},
        ],
        version: 1,
      })}\n`,
    );
    await writeFile(join(packRoot, 'files', 'scripts', 'a.ts'), 'a\n');
    // scripts/missing.ts is declared but absent from files/.

    await expect(
      installSharedAgentArtifacts(config, {agent: 'claude', apply: true, kind: 'pack', name: 'reviewer', sync: false}),
    ).rejects.toThrow(/unreadable|Retry after sync/);
  });

  it('warns (without blocking) about a non-home machine-local path it cannot rewrite', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const repo = await makeReviewerManifestRepo();
    await writeFile(join(repo, 'scripts', 'deploy.ts'), 'const dir = "/opt/work/secrets/run";\n');
    mockPublishCommands();

    const result = await runEffect(shareBundlePack(config, join(repo, 'threadnote-bundle.json'), {}));
    expect(EffectArray.join(result.messages, '\n')).toContain('/opt/work/secrets/run');
    expect(EffectArray.join(result.messages, '\n')).toMatch(/machine-local/);
  });

  it('re-publishes a changed pack with --force, leaving the new version in place', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const repo = await makeReviewerManifestRepo();
    mockPublishCommands();
    await runEffect(shareBundlePack(config, join(repo, 'threadnote-bundle.json'), {}));

    await writeFile(
      join(repo, 'scripts', 'vcs.ts'),
      `const v = 2;\nconst here = "${repo}/scripts";\nimport '../lib/types';\n`,
    );
    // Differing content must be refused without --force, then replace cleanly with it.
    await expect(runEffect(shareBundlePack(config, join(repo, 'threadnote-bundle.json'), {}))).rejects.toThrow(
      /already exists with different content/,
    );
    await runEffect(shareBundlePack(config, join(repo, 'threadnote-bundle.json'), {force: true}));

    const packRoot = join(
      config.agentContextHome,
      'shared',
      'default',
      'agent-artifacts',
      'packs',
      'claude',
      'reviewer',
    );
    const sharedVcs = await readFile(join(packRoot, 'files', 'scripts', 'vcs.ts'), 'utf8');
    expect(sharedVcs).toContain('v = 2');
    expect(sharedVcs).toContain('${THREADNOTE_PACK_ROOT}/scripts');
    expect(sharedVcs).not.toContain(repo);
  });

  it('skips a pack whose .pack.json member path escapes the pack root (no traversal write)', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const installHome = await mkdtemp(join(tmpdir(), 'threadnote-traversal-home-'));
    homes.push(installHome);
    process.env.HOME = installHome;
    const packRoot = join(
      config.agentContextHome,
      'shared',
      'default',
      'agent-artifacts',
      'packs',
      'claude',
      'reviewer',
    );
    await mkdir(join(packRoot, 'files'), {recursive: true});
    await writeFile(join(packRoot, 'reviewer.pack.md'), '---\nname: reviewer\nkind: pack\n---\n');
    await writeFile(
      join(packRoot, 'reviewer.pack.json'),
      `${JSON.stringify({
        artifact: {agent: 'claude', kind: 'pack', name: 'reviewer'},
        deps: {cli: [], mcp: [], os: [], runtime: []},
        members: [{binary: false, path: '../../../../../../escape.ts', sha256: 'x'}],
        version: 1,
      })}\n`,
    );
    await writeFile(join(packRoot, 'files', 'a.ts'), 'a\n');

    // The unsafe member path makes discovery skip the whole pack, so install finds
    // nothing to install — and crucially writes nothing outside the install root.
    await expect(
      installSharedAgentArtifacts(config, {agent: 'claude', apply: true, kind: 'pack', name: 'reviewer', sync: false}),
    ).rejects.toThrow(/No shared agent artifacts/);
    await expect(readFile(join(installHome, 'escape.ts'), 'utf8')).rejects.toThrow();
  });

  it('normalizes a trailing-slash pathRewrites entry so a bare-directory reference is rewritten', async () => {
    const config = await makeRuntime();
    homes.push(config.agentContextHome);
    const repo = await makeReviewerManifestRepo();
    await writeFile(
      join(repo, 'threadnote-bundle.json'),
      `${JSON.stringify({
        agent: 'claude',
        include: ['scripts', 'lib'],
        name: 'reviewer',
        pathRewrites: [{from: '/Users/yaroslavvoloshchuk/code/reviewer'}, {from: '/opt/acme/reviewer/'}],
        skills: ['.claude/skills/review-pr'],
        version: 1,
      })}\n`,
    );
    await writeFile(join(repo, 'scripts', 'opt.ts'), 'const d = "/opt/acme/reviewer";\n');
    mockPublishCommands();

    await runEffect(shareBundlePack(config, join(repo, 'threadnote-bundle.json'), {}));

    const packRoot = join(
      config.agentContextHome,
      'shared',
      'default',
      'agent-artifacts',
      'packs',
      'claude',
      'reviewer',
    );
    const sharedOpt = await readFile(join(packRoot, 'files', 'scripts', 'opt.ts'), 'utf8');
    expect(sharedOpt).toContain('${THREADNOTE_PACK_ROOT}');
    expect(sharedOpt).not.toContain('/opt/acme/reviewer');
  });
});
