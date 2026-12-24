import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Console, Effect, FileSystem, Redacted, Result} from 'effect';
import {TestClock, TestConsole} from 'effect/testing';
import {describe, expect, it} from 'vitest';

import {readExternalDocumentManifest, readExternalSourceReceipt} from '@threadnote/store/external-resource';
import {ResourceStore} from '@threadnote/store/resource-store';
import {createLinearClient} from '../src/client.js';
import {
  runLinearSourceAdd,
  runLinearSourceInventory,
  runLinearSourceStatus,
  runLinearSourceSync,
} from '../src/source.js';
import {renderLinearProject, linearDocumentId} from '../src/render.js';
import {provideLayer} from './layer.js';
import {
  connection,
  document,
  issue,
  project,
  projectFetch,
  projectSource,
  request,
  response,
  source,
  update,
  uuid,
} from './fixtures.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';
import {runtimeConfigForTest} from '@threadnote/workspace/test/helpers/runtime-config';

describe('Linear selected project evidence', () => {
  it('paginates >50 native documents and authored updates independently and double-checks revisions', async () => {
    const docs = Array.from({length: 51}, (_, i) => document(100 + i));
    const updates = Array.from({length: 51}, (_, i) => update(200 + i));
    let calls = 0;
    const client = createLinearClient(Redacted.make('synthetic-linear-private-key'), {
      fetch: async (url, init) => {
        const r = request(init);
        calls++;
        if (Effect2.pipe(r.query, EffectString.includes('LinearDocuments')))
          return response({
            project: {
              id: project.id,
              documents: r.variables.after ? connection(docs.slice(50)) : connection(docs.slice(0, 50), true, 'docs-2'),
            },
          });
        if (Effect2.pipe(r.query, EffectString.includes('LinearUpdates')))
          return response({
            project: {
              id: project.id,
              projectUpdates: r.variables.after
                ? connection(updates.slice(50))
                : connection(updates.slice(0, 50), true, 'updates-2'),
            },
          });
        return projectFetch(url, init);
      },
    });
    const snapshot = await client.projectSnapshot(projectSource, project.id);
    expect(snapshot.documents).toHaveLength(51);
    expect(snapshot.updates).toHaveLength(51);
    expect(calls).toBe(10);
    const objects = renderLinearProject(projectSource, snapshot);
    expect(objects).toHaveLength(103);
    expect(objects[0].chunks?.[0].body).toContain('native overview needle');
    expect(objects[1].chunks?.[0].body).toContain('Inline discussions excluded');
    expect(objects.at(-1)?.chunks?.[0].body).toContain('Update comments excluded');
    client.close();
  });
  it('requires known native schema fields and rejects changed documents', async () => {
    for (const omission of [true, false]) {
      let reads = 0;
      const client = createLinearClient(Redacted.make('synthetic-linear-private-key'), {
        fetch: async (url, init) => {
          if (Effect2.pipe(request(init).query, EffectString.includes('LinearDocuments'))) {
            reads++;
            return response({
              project: {
                id: project.id,
                documents: connection([
                  {...document(70), content: omission ? undefined : reads > 1 ? 'edited' : 'original'},
                ]),
              },
            });
          }
          return projectFetch(url, init);
        },
      });
      await expect(client.projectSnapshot(projectSource, project.id)).rejects.toMatchObject({
        code: omission ? 'contract-invalid' : 'revision-changed',
      });
      client.close();
    }
  });
  effectIt.effect(
    'publishes only selected projects and prunes absent issues after complete enumeration, preserving them after failed listing',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'linear-project-'}));
        const config = runtimeConfigForTest({agentContextHome: home, account: 'local', user: 'tester'});
        const location = {home, account: 'local', user: 'tester'};
        yield* runLinearSourceAdd(config, {
          ...projectSource,
          apply: true,
          apiToken: Redacted.make('synthetic-linear-private-key'),
        });
        yield* runLinearSourceSync(config, {id: source.id, apply: true, clientOptions: {fetch: projectFetch}});
        expect((yield* runLinearSourceInventory(config, source.id)).entries).toHaveLength(4);
        const doc = linearDocumentId(source.organizationId, 'issue', issue.id);
        const old = yield* readExternalDocumentManifest(location, source.id, doc, 'linear');
        expect(old?.status).toBe('active');
        yield* runLinearSourceSync(config, {
          id: source.id,
          apply: true,
          clientOptions: {
            fetch: async (url, init) =>
              Effect2.pipe(request(init).query, EffectString.includes('LinearProjectIssues'))
                ? response({}, 503)
                : projectFetch(url, init),
          },
        });
        expect((yield* readExternalDocumentManifest(location, source.id, doc, 'linear'))?.chunks).toEqual(old?.chunks);
        yield* runLinearSourceSync(config, {
          id: source.id,
          apply: true,
          clientOptions: {
            fetch: async (url, init) =>
              Effect2.pipe(request(init).query, EffectString.includes('LinearProjectIssues'))
                ? response({project: {id: project.id, issues: connection([])}})
                : projectFetch(url, init),
          },
        });
        expect(yield* readExternalDocumentManifest(location, source.id, doc, 'linear')).toBeUndefined();
        expect((yield* runLinearSourceInventory(config, source.id)).entries).toHaveLength(3);
      }).pipe(TestClock.withLive, provideLayer),
  );
  effectIt.effect('quarantines an issue with a credential, completes the source and restores a clean version', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'linear-credential-'}));
      const config = runtimeConfigForTest({agentContextHome: home, account: 'local', user: 'tester'});
      const location = {home, account: 'local', user: 'tester'};
      yield* runLinearSourceAdd(config, {
        ...projectSource,
        apply: true,
        apiToken: Redacted.make('synthetic-linear-private-key'),
      });
      const [first, second, third, fourth, fifth] = EffectArray.map([4, 14, 24, 34, 44], n => ({
        ...issue,
        id: uuid(n),
        identifier: `ABC-${n}`,
        project: {id: project.id, name: project.name},
      }));
      const sync = (issues: readonly (typeof first)[]) =>
        runLinearSourceSync(config, {
          id: source.id,
          apply: true,
          clientOptions: {
            fetch: async (url, init) => {
              const {query, variables} = request(init);
              if (Effect2.pipe(query, EffectString.includes('LinearProjectIssues')))
                return response({project: {id: project.id, issues: connection(issues)}});
              if (Effect2.pipe(query, EffectString.includes('LinearIssue(')))
                return response({issue: EffectArray.filter(issues, item => item.id === variables.id)[0]});
              if (Effect2.pipe(query, EffectString.includes('LinearComments')))
                return response({issue: {id: variables.id, comments: connection([])}});
              return projectFetch(url, init);
            },
          },
        });
      const documentId = (item: typeof first) => linearDocumentId(source.organizationId, 'issue', item.id);
      const stored = (item: typeof first) =>
        readExternalDocumentManifest(location, source.id, documentId(item), 'linear');
      const completedAt = Effect.map(
        readExternalSourceReceipt(location, source.id, 'linear'),
        value => value?.completedAt ?? 0,
      );
      yield* sync([first, second, third]);
      const uris = EffectRecord.keys((yield* stored(first))!.chunks);
      const store = yield* ResourceStore;
      expect(yield* store.read(location, uris[0])).toContain('needle requirements');
      const before = yield* completedAt;

      const changed = {...second, description: 'changed requirements'};
      const secret = {description: 'password: made-up'};
      const shown: unknown[] = [];
      const result = yield* sync([{...first, ...secret}, changed, {...fourth, ...secret}, {...fifth, ...secret}]).pipe(
        Effect.provideService(Console.Console, {
          ...(yield* Console.Console),
          warn: (...values) => void shown.push(...values),
        }),
      );
      const warnings = EffectArray.map(
        ['ABC-4', 'ABC-34', 'ABC-44'],
        key => `Linear issue ${key} was not imported: possible credential.`,
      );
      expect('warnings' in result ? result.warnings : undefined).toEqual(warnings);
      expect(shown).toEqual(warnings);
      expect(result.syncedDocuments).not.toContain(documentId(first));
      expect(result.syncedDocuments).toContain(documentId(second));
      expect((yield* stored(first))?.status).toBe('quarantined');
      expect(Result.isFailure(yield* store.read(location, uris[0]).pipe(Effect.result))).toBe(true);
      expect(yield* store.read(location, EffectRecord.keys((yield* stored(second))!.chunks)[0])).toContain(
        'changed requirements',
      );
      expect(yield* stored(third)).toBeUndefined();
      // An issue without an earlier version is quarantined too, so that the status shows it.
      yield* runLinearSourceStatus(config, source.id);
      for (const key of ['ABC-4', 'ABC-34', 'ABC-44'])
        expect(yield* TestConsole.logLines).toContain(`issue ${key}: quarantined, possible credential`);
      expect(yield* TestConsole.logLines).toContain(`${documentId(second)}: active; 1 local chunk(s)`);
      expect(yield* completedAt).toBeGreaterThan(before);

      yield* sync([{...first, description: 'clean requirements'}, changed, fourth]);
      for (const item of [first, fourth]) expect((yield* stored(item))?.status).toBe('active');
      expect(
        EffectArray.filter((yield* runLinearSourceInventory(config, source.id)).entries, e => 'label' in e),
      ).toEqual([]);
      expect(yield* store.read(location, uris[0])).toContain('clean requirements');
      expect(yield* stored(fifth)).toBeUndefined();
    }).pipe(TestClock.withLive, provideLayer),
  );
});
