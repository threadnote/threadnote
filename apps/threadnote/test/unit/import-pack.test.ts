import {expect, it} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Path, Record as EffectRecord} from 'effect';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import {formatMemoryDocument} from '@threadnote/memory/document';
import {ResourceStore} from '@threadnote/store/resource-store';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {captureConsole} from '../../src/effect/console.js';
import {ApplicationLayer} from '../../src/effect/runtime.js';
import {runImportPack} from '../../src/memory/commands.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const OLD = '2026-01-01T00:00:00.000Z';
const NEW = '2026-02-01T00:00:00.000Z';
const LATER = '2026-03-01T00:00:00.000Z';
const ROOT = 'threadnote://user/tester/memories/durable/projects/demo';

const note = (body: string, timestamp: string, updatedAt?: string) =>
  formatMemoryDocument(
    'MEMORY',
    {
      kind: 'durable',
      project: 'demo',
      sourceAgentClient: 'test',
      status: 'active',
      timestamp,
      topic: 'plan',
      updatedAt,
    },
    body,
  );
const undated = (body: string) =>
  EffectArray.join(
    EffectArray.filter(EffectString.split('\n')(note(body, OLD)), line => !EffectString.startsWith('timestamp:')(line)),
    '\n',
  );

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-import-pack-'});
  const packPath = path.join(home, 'pack.ovpack');
  const config: RuntimeConfig = {
    account: 'local',
    agentContextHome: home,
    agentId: 'test',
    manifestPath: path.join(home, 'seed-manifest.yaml'),
    user: 'tester',
  };
  const location = {account: 'local', home, user: 'tester'};
  const store = yield* ResourceStore;
  return {
    /** Stores each first text and imports a pack with each second text. */
    run: Effect.fn(function* (
      notes: Readonly<Record<string, readonly [stored: string | undefined, packed: string]>>,
      options: {readonly dryRun?: boolean; readonly root?: string} = {},
    ) {
      const root = options.root ?? ROOT;
      for (const [name, [stored]] of EffectRecord.toEntries(notes))
        if (stored !== undefined) yield* store.write(location, `${root}/${name}`, stored, {mode: 'upsert'});
      const resources = EffectArray.map(EffectRecord.toEntries(notes), ([relativeUri, [, content]]) => ({
        content,
        relativeUri,
      }));
      yield* fs.writeFileString(packPath, JSON.stringify({resources, sourceUri: root, version: 1}));
      const {output} = yield* captureConsole(runImportPack(config, {dryRun: options.dryRun, path: packPath}));
      const after = yield* Effect.forEach(EffectRecord.keys(notes), name =>
        store.read(location, `${root}/${name}`).pipe(
          Effect.orElseSucceed(() => undefined),
          Effect.map(content => [name, content] as const),
        ),
      );
      return {after: EffectRecord.fromEntries(after), output};
    }),
  };
});

it.effect('an import keeps a stored note unless the note of the pack is newer', () =>
  Effect.gen(function* () {
    const {run} = yield* fixture;
    const notes = {
      'added.md': [undefined, note('Pack text', OLD)],
      'hand-edited.md': [note('Edited by hand', OLD), note('Pack text', OLD)],
      'edited-later-in-home.md': [note('Home text', OLD, NEW), note('Pack text', OLD)],
      'future-in-pack.md': [note('Home text', OLD), note('Pack text', '2999-01-01T00:00:00.000Z')],
      'only-metadata-newer-in-pack.md': [note('Home text', NEW, NEW), note('Pack text', OLD, LATER)],
      'newer-in-home.md': [note('Home text', NEW), note('Pack text', OLD)],
      'newer-in-pack.md': [note('Home text', OLD), note('Pack text', NEW)],
      'same.md': [note('Same text', OLD), note('Same text', OLD)],
      'undated.md': [undated('Home text'), note('Pack text', NEW)],
    } as const;
    const stored = EffectRecord.fromEntries(
      EffectArray.map(EffectRecord.toEntries(notes), ([name, [content]]) => [name, content]),
    );

    const preview = yield* run(notes, {dryRun: true});
    expect(preview.after).toEqual(stored);
    expect(preview.output).toContain(`Would import: ${ROOT}/added.md`);
    expect(preview.output).toContain(`Would replace: ${ROOT}/newer-in-pack.md`);
    for (const name of [
      'edited-later-in-home.md',
      'future-in-pack.md',
      'hand-edited.md',
      'newer-in-home.md',
      'only-metadata-newer-in-pack.md',
      'undated.md',
    ])
      expect(preview.output).toContain(`Would keep: ${ROOT}/${name}`);
    expect(preview.output).not.toContain('same.md');

    const imported = yield* run(notes);
    expect(imported.after).toEqual({
      ...stored,
      'added.md': notes['added.md'][1],
      'newer-in-pack.md': notes['newer-in-pack.md'][1],
    });
    expect(imported.output).toContain(`Replaced: ${ROOT}/newer-in-pack.md`);
    expect(imported.output).toContain(`Kept: ${ROOT}/newer-in-home.md`);
    expect(imported.output).toContain('threadnote forget');
    expect(imported.output).toContain('Imported: 2. Unchanged: 1. Kept: 6.');
  }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);

it.effect('an import keeps a stored resource that is no memory', () =>
  Effect.gen(function* () {
    const {run} = yield* fixture;
    const {after, output} = yield* run(
      {'guide.md': ['Home guide', 'Pack guide'], 'new.md': [undefined, 'New guide']},
      {root: 'threadnote://resources/demo'},
    );
    expect(after).toEqual({'guide.md': 'Home guide', 'new.md': 'New guide'});
    expect(output).toContain('Imported: 1. Unchanged: 0. Kept: 1.');
  }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);
