import {parseMemoryDocument, type MemoryRecord} from './document.js';
import {Array as EffectArray, Effect, FileSystem, Option, Path} from 'effect';
import {threadnoteStorageLayout} from '@threadnote/store/layout';
import {parseResourceId} from '@threadnote/store/resource-id';
import {uriSegment} from '@threadnote/store/resource-segment';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

type LocalMemoryConfig = Pick<RuntimeConfig, 'account' | 'agentContextHome' | 'user'>;

export const localUserMemoriesRoot = Effect.fn('memory.localUserMemoriesRoot')(function* (config: LocalMemoryConfig) {
  const path = yield* Path.Path;
  return threadnoteStorageLayout(path, config.agentContextHome, config.account, uriSegment(config.user))
    .userMemoriesRoot;
});

const SYSTEM_MEMORY_NAMES: ReadonlySet<string> = new Set(['.abstract.md', '.overview.md', '.git', '.gitignore']);

/**
 * True for a name below the memories folder that is no note and no folder of notes. Other names that start with a dot
 * are legal: a project such as `.dotfiles` or a topic such as `.env-setup`. macOS writes `._name` files on some volumes.
 */
export const isSystemMemoryName = (name: string): boolean =>
  SYSTEM_MEMORY_NAMES.has(name) || EffectString.startsWith('._')(name);

/** The same for the names of a path below the memories folder. A kind or team folder cannot start with a dot. */
export const isSystemMemoryPath = (names: readonly string[]): boolean =>
  EffectArray.some(names, isSystemMemoryName) ||
  EffectArray.some(names.slice(0, names[0] === 'shared' ? 3 : 1), EffectString.startsWith('.'));

/** False only when the memories folder holds no note file for sure. A folder that cannot be read can hold one. */
export const hasLocalMemoryNotes = Effect.fn('memory.hasLocalMemoryNotes')(function* (config: LocalMemoryConfig) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pending = [yield* localUserMemoriesRoot(config)];
  for (let folder = pending.pop(); folder !== undefined; folder = pending.pop()) {
    // A name that is no folder gives BadResource.
    const names = yield* fs
      .readDirectory(folder)
      .pipe(
        Effect.catchTag('PlatformError', ({reason}) =>
          Effect.succeed(reason._tag === 'NotFound' || reason._tag === 'BadResource' ? [] : undefined),
        ),
      );
    if (names === undefined) return true;
    for (const name of names) {
      if (isSystemMemoryName(name)) continue;
      if (EffectString.endsWith('.md')(name)) return true;
      pending.push(path.join(folder, name));
    }
  }
  return false;
});

/**
 * Match canonical storage's segment validation, including valid names such as topic..md. A workflow record keeps its
 * memory URI, so a memory file that does not exist resolves to its record file when there is one.
 */
export const localMemoryPathForUri = Effect.fn('memory.localMemoryPathForUri')(function* (
  config: LocalMemoryConfig,
  uri: string,
) {
  if (!Effect2.pipe(uri, EffectString.startsWith(`threadnote://user/${uriSegment(config.user)}/memories/`)))
    return undefined;
  const parsed = yield* Effect.try(() => parseResourceId(uri)).pipe(Effect.option);
  if (Option.isNone(parsed) || parsed.value.anchor !== undefined) return undefined;
  const path = yield* Path.Path;
  const segments = parsed.value.segments.slice(2);
  const file = path.join(yield* localUserMemoriesRoot(config), ...segments);
  if (segments[0] === 'shared' || !EffectString.endsWith('.md')(file)) return file;
  const fs = yield* FileSystem.FileSystem;
  if (yield* fs.exists(file).pipe(Effect.orElseSucceed(() => true))) return file;
  const record = path.join(
    threadnoteStorageLayout(path, config.agentContextHome, config.account, uriSegment(config.user))
      .userWorkflowRecordsRoot,
    ...segments,
  );
  return (yield* fs.exists(record).pipe(Effect.orElseSucceed(() => false))) ? record : file;
});

/** Canonical personal hydration shared by recall composition and its owned reader. */
export const readLocalMemoryRecordsByUri = Effect.fn('memory.readMemoryRecordsByUri')(function* (
  config: LocalMemoryConfig,
  uris: readonly string[],
  /** The record that the caller already parsed from the unchanged file at this path. */
  known?: (uri: string, filename: string) => Effect.Effect<MemoryRecord | undefined>,
) {
  const fs = yield* FileSystem.FileSystem;
  const records = yield* Effect.forEach(
    uris,
    uri =>
      Effect.gen(function* () {
        const filename = yield* localMemoryPathForUri(config, uri);
        if (!filename) return undefined;
        const parsed = known === undefined ? undefined : yield* known(uri, filename);
        if (parsed !== undefined) return parsed;
        const info = yield* fs.stat(filename).pipe(Effect.option);
        if (Option.isNone(info) || info.value.type !== 'File') return undefined;
        const content = yield* fs.readFileString(filename).pipe(Effect.orElseSucceed(() => undefined));
        return content ? parseMemoryDocument(uri, content) : undefined;
      }),
    {concurrency: 16},
  );
  return EffectArray.filter(records, (record): record is MemoryRecord => record !== undefined);
});
