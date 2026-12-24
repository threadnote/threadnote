import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';
import {isJsonObject} from '@threadnote/platform/json';
import {runCommandEffect} from '@threadnote/platform/command';
import {formatMemoryDocument, type MemoryMetadata} from '@threadnote/memory/document';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {EffectMcpServerRegistry} from '../../src/effect/ai/mcp.js';
import {registerStoreTool} from '../../src/mcp/server/store.js';

/** Writes a note file. `folder` is empty for a private note. */
export const noteWriter = (home: string, project: string, user = 'tester') =>
  Effect.fn(function* (folder: string, name: string, body: string, metadata: Partial<MemoryMetadata> = {}) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const relative = `${folder}durable/projects/${project}/${name}.md`;
    const file = path.join(home, 'data/local/user', user, 'memories', relative);
    yield* fs.makeDirectory(path.dirname(file), {recursive: true});
    yield* fs.writeFileString(
      file,
      formatMemoryDocument(
        'MEMORY',
        {
          kind: 'durable',
          memoryId: `tn_${name}`,
          project,
          sourceAgentClient: 'test',
          status: 'active',
          timestamp: '2026-12-01T10:00:00.000Z',
          topic: 'retry',
          ...metadata,
        },
        body,
      ),
    );
    return `threadnote://user/${user}/memories/${relative}`;
  });

/** A home and a repository with `src/retry.ts` and `src/other.ts`, and the save tool with a citation of the first. */
export const makeNoteSaveFixture = Effect.fn(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix}));
  const home = path.join(base, 'home');
  const repo = path.join(base, 'repository');
  yield* fs.makeDirectory(home);
  yield* fs.makeDirectory(path.join(repo, 'src'), {recursive: true});
  yield* fs.writeFileString(path.join(repo, 'src/retry.ts'), 'export const retry = 1;\n');
  yield* fs.writeFileString(path.join(repo, 'src/other.ts'), 'export const other = 1;\n');
  const git = (...args: readonly string[]) =>
    runCommandEffect('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args]);
  yield* git('init', '--quiet');
  yield* git('add', '.');
  yield* git('commit', '--quiet', '--no-gpg-sign', '-m', 'base');
  const manifestPath = path.join(home, 'manifest.yaml');
  yield* fs.writeFileString(manifestPath, 'version: 1\nprojects: []\n');
  const config: RuntimeConfig = {
    account: 'local',
    agentContextHome: home,
    agentId: 'test',
    codeGraph: 'off',
    manifestPath,
    user: 'tester',
  };
  const server = new EffectMcpServerRegistry();
  registerStoreTool(server, config, 'remember_context', 'Store memory.');
  const save = (input: Readonly<Record<string, unknown>>) =>
    Effect.map(
      server.invokeTool('remember_context', {
        callerCwd: repo,
        codeRefs: ['src/retry.ts'],
        kind: 'durable',
        project: 'repository',
        ...input,
      }),
      result => {
        const structured = isJsonObject(result.structuredContent) ? result.structuredContent : {};
        return {
          failed: result.isError === true,
          structured,
          texts: EffectArray.flatMap(result.content, part => (part.type === 'text' ? [part.text] : [])),
          uri: String(structured.memoryUri),
        };
      },
    );
  return {config, home, repo, save};
});
