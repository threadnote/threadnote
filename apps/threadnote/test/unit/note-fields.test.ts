import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {isJsonObject} from '@threadnote/platform/json';
import {runCommandEffect} from '@threadnote/platform/command';
import {EffectMcpServerRegistry} from '../../src/effect/ai/mcp.js';
import {ApplicationLayer} from '../../src/effect/runtime.js';
import {registerStoreTool} from '../../src/mcp/server/store.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const FULL = 'Applies to: a retry\nInvariant: keep the request id';

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-note-fields-'}));
  const home = path.join(base, 'home');
  const repo = path.join(base, 'repository');
  yield* fs.makeDirectory(home);
  yield* fs.makeDirectory(path.join(repo, 'src'), {recursive: true});
  yield* fs.writeFileString(path.join(repo, 'src/retry.ts'), 'export const retry = 1;\n');
  const git = (...args: readonly string[]) =>
    runCommandEffect('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args]);
  yield* git('init', '--quiet');
  yield* git('add', '.');
  yield* git('commit', '--quiet', '--no-gpg-sign', '-m', 'base');
  const manifestPath = path.join(home, 'manifest.yaml');
  yield* fs.writeFileString(manifestPath, 'version: 1\nprojects: []\n');
  const server = new EffectMcpServerRegistry();
  registerStoreTool(
    server,
    {account: 'local', agentContextHome: home, agentId: 'test', manifestPath, user: 'tester'},
    'remember_context',
    'Store memory.',
  );
  /** The missing lines in the structured result, the text that names them, and the stored address. */
  const save = (input: Readonly<Record<string, unknown>>) =>
    Effect.map(
      server.invokeTool('remember_context', {
        callerCwd: repo,
        codeRefs: ['src/retry.ts'],
        kind: 'durable',
        project: 'threadnote',
        ...input,
      }),
      result => {
        const structured = isJsonObject(result.structuredContent) ? result.structuredContent : {};
        const texts = EffectArray.flatMap(result.content, part => (part.type === 'text' ? [part.text] : []));
        return {
          failed: result.isError === true,
          hints: EffectArray.filter(texts, EffectString.includes('save the note again')),
          missing: structured.missingNoteLines,
          uri: structured.memoryUri,
        };
      },
    );
  /** The header of the only stored file with this name. */
  const header = Effect.fn(function* (name: string) {
    const files = EffectArray.filter(
      yield* fs.readDirectory(home, {recursive: true}),
      EffectString.endsWith(`/${name}`),
    );
    expect(files).toHaveLength(1);
    return yield* fs.readFileString(path.join(home, files[0]));
  });
  return {header, save};
});

describe('the lines of a note that cites code', () => {
  effectIt.effect('a save succeeds and names the missing lines with the address for a replacement', () =>
    Effect.gen(function* () {
      const {header, save} = yield* fixture;
      const other = yield* save({text: FULL, topic: 'other'});
      const relations = [{type: 'depends_on', uri: other.uri}];
      const none = yield* save({relations, text: 'Keep the request id.', topic: 'none'});
      expect(none).toMatchObject({failed: false, missing: ['Applies to', 'Invariant']});
      expect(none.hints).toEqual([
        expect.stringContaining(
          `replaceUri: "${String(none.uri)}" and the same project, topic, codeRefs and relations.`,
        ),
      ]);
      const relationLines = (text: string) =>
        EffectArray.filter(EffectString.split('\n')(text), line => /^relation/u.test(line));
      const before = relationLines(yield* header('none.md'));
      expect(before).not.toEqual([]);
      expect(yield* save({text: 'Applies to: a retry\n\nKeep the id.', topic: 'one'})).toMatchObject({
        failed: false,
        missing: ['Invariant'],
      });
      // A sample is not a line of the note.
      expect(yield* save({text: `\`\`\`\n${FULL}\n\`\`\``, topic: 'sample'})).toMatchObject({
        missing: ['Applies to', 'Invariant'],
      });
      // The hint tells how to repair the note.
      expect(yield* save({relations, replaceUri: none.uri, text: FULL, topic: 'none'})).toMatchObject({
        failed: false,
        hints: [],
        uri: none.uri,
      });
      const after = yield* header('none.md');
      expect(after).toContain('\nproject: threadnote\ntopic: none\n');
      expect(after).toContain(FULL);
      expect(relationLines(after)).toEqual(before);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('other saves have no such text', () =>
    Effect.gen(function* () {
      const {save} = yield* fixture;
      const text = 'Keep the request id.';
      for (const input of [
        {text: FULL, topic: 'full'},
        {kind: 'handoff', text, topic: 'handoff'},
        {kind: 'preference', text, topic: 'preference'},
        {codeRefs: [], text, topic: 'no-code'},
        {outcome: {attempted: 'A retry', result: 'failed'}, text, topic: 'outcome'},
      ]) {
        const saved = yield* save(input);
        expect(saved, input.topic).toMatchObject({failed: false, hints: []});
        expect(saved.missing, input.topic).toBeUndefined();
      }
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );
});
