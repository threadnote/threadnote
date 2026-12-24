import {Array as EffectArray, Effect, Path} from 'effect';
import * as EffectString from 'effect/String';
import {COMMAND_PATHS_MAXIMUM, isForeignShare, PATH_MAXIMUM_LENGTH} from './command_paths.js';

/** A line of the patch format that names a file. Each content line starts with another character. */
const FILE_LINE = /^\*\*\* (?:(?:Add|Delete|Update) File|Move to): (.+)$/gmu;

/** The absolute paths that a patch of Codex names, without a look at the disk. A relative path starts at the folder. */
export const patchPaths = Effect.fn('contextBrief.patchPaths')(function* (patch: string, folder: string) {
  const path = yield* Path.Path;
  const names = EffectArray.map([...EffectString.matchAll(FILE_LINE)(patch)], ([, name]) => EffectString.trim(name));
  const paths = EffectArray.flatMap(names, name =>
    name === '' || name.length > PATH_MAXIMUM_LENGTH || EffectString.includes('\0')(name)
      ? []
      : [path.resolve(folder, name)],
  );
  const local = EffectArray.filter([...new Set(paths)], file => !isForeignShare(path, folder, file));
  return EffectArray.take(local, COMMAND_PATHS_MAXIMUM);
});
