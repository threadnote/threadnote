import {it as effectIt} from '@effect/vitest';
import {Effect, FileSystem, Path} from 'effect';
import {describe, expect} from 'vitest';
import {formatMemoryDocument} from '@threadnote/memory/document';
import {recallIndexStatus} from '@threadnote/recall/index';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {runIndexRebuild} from '@threadnote/threadnote/search/commands';
import {provideTestLayer} from '../helpers/effect-layer.js';

describe('index rebuild without an embedding model', () => {
  effectIt.effect('prepares the lexical index, names the next step, and succeeds', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-rebuild-no-model-'});
      const config: RuntimeConfig = {
        account: 'local',
        agentContextHome: home,
        agentId: 'threadnote',
        manifestPath: path.join(home, 'manifest.yaml'),
        user: 'tester',
      };
      const filename = path.join(home, 'data/local/user/tester/memories/durable/entry.md');
      yield* fs.makeDirectory(path.dirname(filename), {recursive: true});
      yield* fs.writeFileString(
        filename,
        formatMemoryDocument(
          'MEMORY',
          {
            kind: 'durable',
            status: 'active',
            project: 'allowed',
            memoryId: 'tn_rebuild_entry',
            topic: 'zebra proof',
            keywords: ['zebra'],
            sourceAgentClient: 'test',
            timestamp: '2026-11-04T00:00:00.000Z',
          },
          'zebra proof',
        ),
      );

      const report = yield* captureConsole(runIndexRebuild(config, {}));

      expect(report.output).toContain('Lexical recall prepared: 1 canonical document(s).');
      expect(report.output).toContain('Vector recall is unavailable');
      expect(report.output).toContain('`threadnote repair`');
      expect((yield* recallIndexStatus(config, false)).ready).toBe(true);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
