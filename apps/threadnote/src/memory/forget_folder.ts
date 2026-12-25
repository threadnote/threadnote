import {Array as EffectArray, Effect} from 'effect';
import {shellQuote} from '@threadnote/platform/command';
import {ResourceStore} from '@threadnote/store/resource-store';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {isNote, notesRoot} from './list_notes.js';
import {resourceStoreLocation} from './migrations.js';

const counted = (count: number, name: string) => `${count} ${name}${count === 1 ? '' : 's'}`;

/**
 * What a delete of the folder removes, for example "3 notes" or "1 note, 2 other files and 4 workflow records". The
 * result is undefined for one file.
 */
export const folderContents = Effect.fn('memory.folderContents')(function* (config: RuntimeConfig, uri: string) {
  const store = yield* ResourceStore;
  const location = resourceStoreLocation(config);
  if ((yield* store.stat(location, uri)).type !== 'directory') return undefined;
  const filesOf = (workflowRecords: boolean) =>
    store.list(location, uri, {recursive: true, workflowRecords}).pipe(
      Effect.catchTag('ResourceNotFound', () => Effect.succeed([])),
      Effect.map(entries => EffectArray.flatMap(entries, entry => (entry.type === 'file' ? [entry.uri] : []))),
    );
  return yield* Effect.gen(function* () {
    const files = yield* filesOf(false);
    // Without its own place for records, a folder gives the same files again.
    const listed = new Set(files);
    const records = EffectArray.filter(yield* filesOf(true), file => !listed.has(file)).length;
    const notes = EffectArray.filter(files, file => isNote(file, notesRoot(config))).length;
    const others = files.length - notes;
    const parts = [
      ...(notes > 0 || files.length + records === 0 ? [counted(notes, 'note')] : []),
      ...(others > 0 ? [counted(others, notes > 0 ? 'other file' : 'file')] : []),
      ...(records > 0 ? [counted(records, 'workflow record')] : []),
    ];
    return parts.length === 1
      ? parts[0]
      : `${EffectArray.join(parts.slice(0, -1), ', ')} and ${parts[parts.length - 1]}`;
  }).pipe(
    // The list refuses a folder with a symbolic link or an invalid file name, but the delete must still work there.
    Effect.catchDefect(Effect.fail),
    Effect.orElseSucceed(() => 'contents that could not be counted'),
  );
});

export const forgetFolderCommand = (uri: string) => `threadnote forget ${shellQuote(uri)} --recursive`;

/** One address must not delete many notes by mistake, so each surface asks for its own flag. */
export const folderRefusal = (uri: string, contents: string, next: string) =>
  `${uri} is a folder with ${contents}. Nothing was deleted. To delete the folder and all that it holds permanently, ${next}`;
