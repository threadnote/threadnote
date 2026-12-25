import {Array as EffectArray, Effect, Option} from 'effect';
import {shellQuote} from '@threadnote/platform/command';
import {ResourceStore} from '@threadnote/store/resource-store';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {isNote, notesRoot} from './list_notes.js';
import {resourceStoreLocation} from './migrations.js';

const counted = (count: number, name: string) => `${count} ${name}${count === 1 ? '' : 's'}`;

/** What a folder holds, for example "3 notes" or "1 note and 2 other files". The result is undefined for one file. */
export const folderContents = Effect.fn('memory.folderContents')(function* (config: RuntimeConfig, uri: string) {
  const store = yield* ResourceStore;
  const location = resourceStoreLocation(config);
  if ((yield* store.stat(location, uri)).type !== 'directory') return undefined;
  // The list refuses a folder with a symbolic link or an invalid name, but the delete must still work there.
  const entries = yield* store.list(location, uri, {recursive: true}).pipe(Effect.option);
  if (Option.isNone(entries)) return 'contents that could not be counted';
  const files = EffectArray.filter(entries.value, entry => entry.type === 'file');
  const notes = EffectArray.filter(files, file => isNote(file.uri, notesRoot(config))).length;
  const others = files.length - notes;
  if (others === 0) return counted(notes, 'note');
  return notes === 0 ? counted(others, 'file') : `${counted(notes, 'note')} and ${counted(others, 'other file')}`;
});

export const forgetFolderCommand = (uri: string) => `threadnote forget ${shellQuote(uri)} --recursive`;

/** One address must not delete many notes by mistake, so each surface asks for its own flag. */
export const folderRefusal = (uri: string, contents: string, next: string) =>
  `${uri} is a folder with ${contents}. Nothing was deleted. To delete the folder and all that it holds permanently, ${next}`;
