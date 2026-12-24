import {Effect, FileSystem, Path, String as EffectString} from 'effect';
import {captureMemoryCodeCitations} from '@threadnote/context/citation/capture';
import {MEMORY_SCHEMA_VERSION, type MemoryCodeCitationV1} from '@threadnote/memory/code/citation';
import {formatMemoryDocument} from '@threadnote/memory/document';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {gitIdentity, gitIn} from './team-memory-server.js';

export const CITED_FILE = 'src/session.ts';

/**
 * The code repository of an agent, with an https origin and one committed file. `memory` gives a memory that cites it,
 * and the files in `others`, captured as on a laptop without the code graph.
 */
export const makeCitedRepository = Effect.fnUntraced(function* (root: string, name: string, origin: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repository = path.join(yield* fs.realPath(root), name);
  yield* fs.makeDirectory(path.join(repository, 'src'), {recursive: true});
  yield* fs.writeFileString(path.join(repository, CITED_FILE), `export function start() {\n  return '${name}';\n}\n`);
  yield* gitIn(repository, 'init', '-q');
  yield* gitIdentity(repository);
  yield* gitIn(repository, 'remote', 'add', 'origin', origin);
  yield* gitIn(repository, 'add', '.');
  yield* gitIn(repository, 'commit', '-q', '-m', 'source');
  const cite = (ref = CITED_FILE) =>
    captureMemoryCodeCitations(
      {
        account: 'local',
        agentContextHome: path.join(root, 'laptop'),
        agentId: 'threadnote',
        codeGraph: 'off',
        manifestPath: path.join(root, 'laptop', 'manifest.yaml'),
        user: 'laptop',
      },
      {callerCwd: repository, declarationNames: true, refs: [ref]},
    );
  const memory = (
    topic: string,
    options: {
      readonly others?: readonly MemoryCodeCitationV1[];
      readonly project?: string;
      readonly ref?: string;
    } = {},
  ) =>
    Effect.map(cite(options.ref), citations =>
      formatMemoryDocument(
        'MEMORY',
        {
          codeCitations: [...citations, ...(options.others ?? [])],
          kind: 'durable',
          memoryId: `tn_${EffectString.slice(0, 20)(sha256HexSync(topic))}`,
          project: options.project ?? 'demo',
          schemaVersion: MEMORY_SCHEMA_VERSION,
          sourceAgentClient: 'test',
          status: 'active',
          timestamp: '2026-12-01T00:00:00.000Z',
          topic,
        },
        `The ${topic} note holds a rule of the session file.`,
      ),
    );
  // The comparison that docs/team-memory-server.md gives to an agent.
  const fileHash = sha256HexSync(`git-object-v1\nsha1\n${yield* gitIn(repository, 'hash-object', CITED_FILE)}`);
  return {commit: yield* gitIn(repository, 'rev-parse', 'HEAD'), cite, fileHash, memory};
});
