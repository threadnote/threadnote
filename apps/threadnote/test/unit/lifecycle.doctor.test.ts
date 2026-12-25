import {Array as EffectArray} from 'effect';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {mkdir, mkdtemp, rm, writeFile} from '@threadnote/testing/node-fs-promises';
import {tmpdir} from '@threadnote/testing/node-os';
import {dirname, join} from '@threadnote/testing/node-path';
import {it as effectIt} from '@effect/vitest';
import {Effect, FileSystem, Option, Path} from 'effect';
import {Base64Url} from 'effect/encoding';
import * as EffectString from 'effect/String';
import {afterEach, describe, expect, it} from 'vitest';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {CommandExecutor} from '@threadnote/platform/command';
import {SystemInfo} from '@threadnote/platform/system';
import {findGit} from '@threadnote/threadnote/utils';
import {LocalModelCatalog} from '@threadnote/inference/models/catalog';
import {writeModelSelection} from '@threadnote/inference/models/selection';
import {LocalModelStore} from '@threadnote/inference/models/store';
import {loadRecallIndexData, recallIndexStatus} from '@threadnote/recall/index';
import {
  RECALL_INVENTORY_POLICY_CHANGED_REASON,
  RECALL_LOGICAL_SCOPE_CHANGED_REASON,
} from '@threadnote/recall/index/freshness';
import {rebuildVectorIndex} from '@threadnote/recall/vector-index';
import {failRecallLexicalRefresh, requestRecallLexicalRefresh} from '@threadnote/recall/background/lexical-demand';
import {ResourceStore} from '@threadnote/store/resource-store';
import {
  recallIndexCheck,
  recallLexicalCatchUpState,
  runDoctor,
  telemetryDoctorCheck,
} from '@threadnote/threadnote/lifecycle';
import {memoryFileDoctorChecks} from '@threadnote/threadnote/memory/file_doctor';
import {
  imageProjectionConfiguration,
  imageProjectionDoctorCheck,
  renderImageProjectionConfiguration,
} from '@threadnote/threadnote/image_projection/config';
import {DEFAULT_TELEMETRY_ENDPOINT} from '@threadnote/threadnote/telemetry/config';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {runEffect} from '../helpers/effect-runtime.js';

const homes: string[] = [];

afterEach(async () => {
  await Promise.all(EffectArray.map(homes.splice(0), home => rm(home, {force: true, recursive: true})));
});

async function makeConfig(): Promise<RuntimeConfig> {
  const home = await mkdtemp(join(tmpdir(), 'threadnote-doctor-'));
  homes.push(home);
  return {
    account: 'local',
    agentContextHome: home,
    agentId: 'threadnote',
    manifestPath: join(home, 'manifest.json'),
    user: 'test-user',
  };
}

function memoriesDir(config: RuntimeConfig): string {
  return join(config.agentContextHome, 'data', config.account, 'user', config.user, 'memories');
}

async function writeMemory(root: string, relPath: string, project: string | undefined): Promise<void> {
  const full = join(root, relPath);
  await mkdir(dirname(full), {recursive: true});
  const header = EffectArray.join(
    EffectArray.filter(
      [
        'MEMORY',
        'kind: durable',
        'status: active',
        project ? `project: ${project}` : undefined,
        'topic: t',
        '',
        'Body.',
      ],
      (line): line is string => line !== undefined,
    ),
    '\n',
  );
  await writeFile(full, header);
}

/** The index is not ready, so only the files count. */
const memoryProjectConsistencyCheck = (config: RuntimeConfig) =>
  memoryFileDoctorChecks(config, {documentCount: 0, ready: false}).pipe(Effect.map(([check]) => check));

describe('memory project consistency', () => {
  it('is ok before any memories exist', async () => {
    const config = await makeConfig();
    const check = await runEffect(memoryProjectConsistencyCheck(config));
    expect(check.status).toBe('ok');
    expect(check.detail).toMatch(/no memories directory/);
  });

  it('flags a memory whose frontmatter project differs from its storage path', async () => {
    const config = await makeConfig();
    const root = memoriesDir(config);
    await writeMemory(root, 'durable/projects/mobile-native/consistent.md', 'mobile-native');
    await writeMemory(root, 'durable/projects/general/no-project.md', undefined); // absent project → not flagged
    await writeMemory(root, 'preferences/coding-style.md', 'whatever'); // project-less kind → skipped
    await writeMemory(root, 'shared/docs-desktop/durable/projects/coda/pagerduty.md', 'mobile-native'); // drift

    const check = await runEffect(memoryProjectConsistencyCheck(config));
    expect(check.status).toBe('warn');
    expect(check.detail).toContain('shared/docs-desktop/durable/projects/coda/pagerduty.md');
    expect(check.detail).toContain('frontmatter "mobile-native" vs path "coda"');
    expect(check.detail).toMatch(/^1 memory/); // exactly one divergence
  });

  it('is ok when every project-scoped memory matches its path', async () => {
    const config = await makeConfig();
    const root = memoriesDir(config);
    await writeMemory(root, 'durable/projects/mobile-native/a.md', 'mobile-native');
    await writeMemory(root, 'handoffs/active/threadnote/b.md', 'threadnote');
    await writeMemory(root, 'incidents/active/coda/c.md', 'coda');
    const check = await runEffect(memoryProjectConsistencyCheck(config));
    expect(check.status).toBe('ok');
    expect(check.detail).toMatch(/3 project-scoped memories consistent/);
  });

  it('skips non-.md files, summary sidecars, and unreadable entries without flagging', async () => {
    const config = await makeConfig();
    const root = memoriesDir(config);
    await writeMemory(root, 'durable/projects/coda/real.md', 'coda'); // the only real memory
    await writeMemory(root, 'durable/projects/coda/notes.txt', 'mobile-native'); // not .md → skipped
    await writeMemory(root, 'durable/projects/coda/.overview.md', 'mobile-native'); // sidecar → skipped
    await mkdir(join(root, 'durable/projects/coda/isdir.md'), {recursive: true}); // dir → readFile throws, skipped
    const check = await runEffect(memoryProjectConsistencyCheck(config));
    expect(check.status).toBe('ok');
    expect(check.detail).toMatch(/1 project-scoped memories consistent/);
  });

  it('caps the reported sample and notes the remainder', async () => {
    const config = await makeConfig();
    const root = memoriesDir(config);
    for (const project of ['a', 'b', 'c', 'd']) {
      await writeMemory(root, `durable/projects/${project}/m.md`, 'wrong');
    }
    const check = await runEffect(memoryProjectConsistencyCheck(config));
    expect(check.status).toBe('warn');
    expect(check.detail).toMatch(/^4 memory/);
    expect(check.detail).toContain('+1 more');
  });
});

describe('doctor report resilience', () => {
  effectIt.effect('checks telemetry consent locally without creating state or contacting an endpoint', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-doctor-telemetry-'});
        const config = {agentContextHome: home};

        expect(yield* telemetryDoctorCheck(config)).toEqual({
          detail: 'disabled; no telemetry is sent',
          name: 'anonymous telemetry',
          status: 'ok',
        });
        expect(yield* fs.exists(path.join(home, 'telemetry'))).toBe(false);

        yield* fs.makeDirectory(path.join(home, 'telemetry'), {recursive: true});
        yield* fs.writeFileString(path.join(home, 'telemetry', 'config.json'), '{invalid-json}\n');
        expect(yield* telemetryDoctorCheck(config)).toEqual({
          detail: 'invalid or unreadable configuration; telemetry fails closed',
          name: 'anonymous telemetry',
          status: 'warn',
        });

        yield* fs.writeFileString(
          path.join(home, 'telemetry', 'config.json'),
          `${JSON.stringify({
            consentVersion: 6,
            enabled: true,
            endpoint: DEFAULT_TELEMETRY_ENDPOINT,
            sessionSalt: Base64Url.encode(new Uint8Array(32).fill(9)),
            version: 1,
          })}\n`,
        );
        expect(yield* telemetryDoctorCheck(config)).toEqual({
          detail:
            'disabled; consent v6 needs explicit renewal for v7; run `threadnote telemetry enable`, then `threadnote telemetry enable --apply` after review',
          name: 'anonymous telemetry',
          status: 'warn',
        });

        yield* fs.writeFileString(
          path.join(home, 'telemetry', 'config.json'),
          `${JSON.stringify({
            autoAccept: true,
            consentVersion: 6,
            enabled: true,
            endpoint: DEFAULT_TELEMETRY_ENDPOINT,
            sessionSalt: Base64Url.encode(new Uint8Array(32).fill(9)),
            version: 1,
          })}\n`,
        );
        expect(yield* telemetryDoctorCheck(config)).toEqual({
          detail: `enabled by explicit consent with automatic future scope acceptance; endpoint ${DEFAULT_TELEMETRY_ENDPOINT}`,
          name: 'anonymous telemetry',
          status: 'ok',
        });
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('checks image projection locally without creating state', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-doctor-image-projection-'});
        const config = {agentContextHome: home};

        expect(yield* imageProjectionDoctorCheck(config)).toEqual({
          detail: 'disabled; MCP read_context returns complete text',
          name: 'MCP image projection',
          status: 'ok',
        });
        expect(yield* fs.exists(path.join(home, 'image-projection'))).toBe(false);

        yield* fs.makeDirectory(path.join(home, 'image-projection'), {recursive: true});
        yield* fs.writeFileString(path.join(home, 'image-projection', 'config.json'), '{invalid-json}\n');
        expect(yield* imageProjectionDoctorCheck(config)).toEqual({
          detail: 'invalid or unreadable configuration; image projection fails closed',
          name: 'MCP image projection',
          status: 'warn',
        });

        yield* fs.writeFileString(
          path.join(home, 'image-projection', 'config.json'),
          renderImageProjectionConfiguration(imageProjectionConfiguration(true)),
        );
        expect(yield* imageProjectionDoctorCheck(config)).toEqual({
          detail: 'enabled; MCP read_context still returns complete text, not PNG pages',
          name: 'MCP image projection',
          status: 'ok',
        });

        const system = yield* SystemInfo;
        expect(
          yield* imageProjectionDoctorCheck(config).pipe(
            Effect.provideService(
              SystemInfo,
              SystemInfo.of({
                ...system,
                environment: () => ({...system.environment(), THREADNOTE_IMAGE_PROJECTION: 'off'}),
              }),
            ),
          ),
        ).toEqual({
          detail: 'persisted enabled but suppressed by THREADNOTE_IMAGE_PROJECTION',
          name: 'MCP image projection',
          status: 'ok',
        });
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  // The macOS file opens an installation dialog when it runs without the developer tools.
  effectIt.effect.skipIf(process.platform === 'win32')('finds the macOS git without running it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const system = yield* SystemInfo;
      const commands = yield* CommandExecutor;
      const tools = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-developer-tools-'});
      const find = (exitCode: number) =>
        findGit().pipe(
          Effect.provideService(SystemInfo, {...system, environment: () => ({PATH: '/usr/bin'}), platform: 'darwin'}),
          Effect.provideService(CommandExecutor, {
            ...commands,
            execute: executable =>
              executable === '/usr/bin/xcode-select'
                ? Effect.succeed({exitCode, stderr: '', stdout: `${tools}\n`})
                : Effect.die(`Unexpected command: ${executable}`),
          }),
        );
      expect(yield* find(2)).toBeUndefined();
      expect(yield* find(0)).toBeUndefined();
      yield* fs.makeDirectory(`${tools}/usr/bin`, {recursive: true});
      yield* fs.writeFileString(`${tools}/usr/bin/git`, '', {mode: 0o755});
      expect(yield* find(0)).toBe('/usr/bin/git');
    }).pipe(Effect.scoped, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('prints a complete fail-soft report when an individual check cannot read its state', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const system = yield* SystemInfo;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-doctor-resilience-'});
        const userHome = path.join(root, 'user');
        const threadnoteHome = path.join(userHome, '.threadnote');
        yield* fs.makeDirectory(path.join(threadnoteHome, 'layout.json'), {recursive: true});
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: threadnoteHome,
          agentId: 'threadnote',
          manifestPath: path.join(threadnoteHome, 'manifest.yaml'),
          user: 'tester',
        };
        const testSystem = SystemInfo.of({
          ...system,
          environment: () => ({...system.environment(), PATH: ''}),
          homeDirectory: userHome,
        });

        const report = yield* captureConsole(runDoctor(config, {dryRun: true})).pipe(
          Effect.provideService(SystemInfo, testSystem),
        );

        expect(report.output).toContain('Running Threadnote doctor checks.');
        expect(report.output).toContain('FAIL storage layout:');
        expect(report.output).toMatch(/WARN git: [^\n]*Install git/u);
        expect(report.output).not.toMatch(/WARN (?:MCP configuration|codex MCP|claude MCP|cursor MCP|copilot MCP):/);
        expect(report.output).not.toMatch(/WARN (?:codex|claude|cursor|copilot) agent integration:/);
        expect(report.output).toContain('WARN embedding model:');
        expect(report.output).toContain('WARN vector recall index:');
        expect(report.output).toMatch(/WARN vector recall index: [^\n]*`threadnote repair`/u);
        expect(report.output).toContain(
          'read state structurally-unavailable; waiting unknown; lexical-only reason no embedding model selected; last refresh none',
        );
        expect(report.output).toContain('FAIL lexical recall index:');
        expect(report.output).toContain('FAIL native vector reader:');
        expect(report.output).toContain('Summary: 3 failure(s)');
        for (const [line] of EffectString.matchAll(/^FAIL .*$/gmu)(report.output))
          expect(line).toContain('`threadnote ');
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('reports the durable refresh with the current read state', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const system = yield* SystemInfo;
      const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-doctor-refresh-'});
      const config: RuntimeConfig = {
        account: 'local',
        agentContextHome: home,
        agentId: 'threadnote',
        manifestPath: path.join(home, 'manifest.yaml'),
        user: 'tester',
      };
      const catalog = yield* LocalModelCatalog;
      const manifest = Option.getOrThrow(EffectArray.head(yield* catalog.list('embedding')));
      yield* writeModelSelection(home, {version: 1, roles: {embedding: manifest.id}});
      const lexical = yield* loadRecallIndexData(config, {includeInactive: false});
      const store = yield* LocalModelStore;
      yield* rebuildVectorIndex(config, manifest, lexical.candidates, {corpusGeneration: lexical.generation}).pipe(
        Effect.provideService(
          LocalModelStore,
          LocalModelStore.of({
            ...store,
            verify: () =>
              Effect.succeed({
                bytes: manifest.size,
                installed: true,
                modelId: manifest.id,
                partialBytes: 0,
                path: path.join(home, 'test-model.gguf'),
                verified: true,
              }),
          }),
        ),
      );
      const report = yield* captureConsole(runDoctor(config, {dryRun: true})).pipe(
        Effect.provideService(SystemInfo, SystemInfo.of({...system, homeDirectory: home})),
        Effect.provideService(
          LocalModelStore,
          LocalModelStore.of({
            ...store,
            status: () =>
              Effect.succeed({
                bytes: manifest.size,
                installed: true,
                modelId: manifest.id,
                partialBytes: 0,
                path: path.join(home, 'test-model.gguf'),
                verified: true,
              }),
          }),
        ),
      );
      expect(report.output).toMatch(
        /OK\s+vector recall index: [^\n]+\n {2}read state current; waiting 0; last refresh full, changed 0, copied chunks 0, reused chunks 0, embedded chunks 0, build \d+ ms, stale unknown/u,
      );
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('names notes that recall cannot find, and is silent after the files are correct', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const store = yield* ResourceStore;
      const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-doctor-files-'}));
      const config: RuntimeConfig = {
        account: 'local',
        agentContextHome: home,
        agentId: 'threadnote',
        manifestPath: path.join(home, 'manifest.yaml'),
        user: 'tester',
      };
      const project = 'threadnote://user/tester/memories/durable/projects/demo';
      const note = 'MEMORY\nkind: durable\nstatus: active\nproject: demo\n\nHippo pool.';
      yield* store.write({account: 'local', home, user: 'tester'}, `${project}/saved.md`, note, {mode: 'create'});
      const indexAndCheck = Effect.gen(function* () {
        yield* loadRecallIndexData(config, {forceRefresh: true, includeInactive: false});
        return yield* memoryFileDoctorChecks(config, yield* recallIndexStatus(config, false));
      });
      expect(yield* indexAndCheck).toEqual([expect.objectContaining({status: 'ok'})]);

      const folder = path.join(home, 'data/local/user/tester/memories/durable/projects/demo');
      yield* fs.writeFileString(path.join(folder, '.copied.md'), note);
      yield* fs.writeFileString(
        path.join(folder, 'damaged.md'),
        EffectString.replace('kind:', 'kind: other\nkind:')(note),
      );
      // No address can hold this name on each system, and an index scan stops at it.
      yield* fs.writeFileString(path.join(folder, 'aux.md'), note);
      // The index leaves these out on purpose, so a repair would not add them.
      yield* fs.makeDirectory(path.join(folder, 'archived'));
      yield* fs.writeFileString(path.join(folder, 'archived/old.md'), note);
      yield* fs.writeFileString(path.join(folder, '.overview.md'), 'Folder summary.');
      yield* fs.symlink(config.manifestPath, path.join(folder, 'linked.md'));
      yield* fs.writeFileString(config.manifestPath, 'version: 1');

      const checks = yield* memoryFileDoctorChecks(config, yield* recallIndexStatus(config, false));
      expect(checks).toEqual([
        expect.objectContaining({name: 'memory project consistency', status: 'ok'}),
        {
          detail: expect.stringMatching(
            /^recall cannot find 2 note\(s\) .*\/demo\/aux\.md; .*\/demo\/damaged\.md; .*`threadnote repair`$/u,
          ),
          name: 'unreadable notes',
          status: 'warn',
        },
        {
          detail: `recall cannot find 1 note file(s) that another program added: ${project}/.copied.md; run \`threadnote repair\``,
          name: 'notes missing from the index',
          status: 'warn',
        },
      ]);

      yield* fs.remove(path.join(folder, 'aux.md'));
      yield* fs.writeFileString(path.join(folder, 'damaged.md'), note);
      expect(yield* indexAndCheck).toEqual([expect.objectContaining({status: 'ok'})]);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect(
    'reports a lexical index behind concurrent writes as catching up only while demand can converge',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const store = yield* ResourceStore;
        const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-doctor-catch-up-'}));
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath: `${home}/manifest.yaml`,
          user: 'tester',
        };
        const write = (id: number) =>
          store.mutateChecked(
            {account: 'local', user: 'tester', home},
            [
              {
                type: 'write',
                uri: `threadnote://user/tester/memories/durable/${id}.md`,
                content: `MEMORY\nkind: durable\nstatus: active\nmemory_id: tn_${id}\nsource_agent_client: test\ntimestamp: 2026-11-03T00:00:00.000Z\n\nalpha ${id}`,
                options: {mode: 'upsert'},
              },
            ],
            Effect.void,
          );
        yield* write(0);
        yield* loadRecallIndexData(config, {includeInactive: false, memoryIds: []});
        // Another session writes; nothing has queued maintenance for it yet.
        yield* write(1);
        const stale = yield* recallIndexStatus(config, false);
        expect(stale.reason).toBe('canonical documents changed; run `threadnote repair`');
        expect(yield* recallLexicalCatchUpState(config, stale)).toBe('none');
        expect(recallIndexCheck(stale, 'none')).toMatchObject({detail: stale.reason, status: 'fail'});
        for (const reason of [RECALL_INVENTORY_POLICY_CHANGED_REASON, RECALL_LOGICAL_SCOPE_CHANGED_REASON])
          expect(recallIndexCheck({...stale, reason}, 'none').detail).toContain('run `threadnote repair`');

        const scope = {...config, includeInactive: false};
        const revision = yield* requestRecallLexicalRefresh(scope);
        expect(yield* recallLexicalCatchUpState(config, stale)).toBe('queued');
        expect(recallIndexCheck(stale, 'queued')).toMatchObject({
          name: 'lexical recall index',
          status: 'warn',
          detail: expect.stringContaining('catching up with concurrent memory changes'),
        });

        // Exhausted retry budget cannot converge on its own.
        if (revision !== 'current') yield* failRecallLexicalRefresh(scope, revision, true);
        expect(yield* recallLexicalCatchUpState(config, stale)).toBe('none');
      }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
