import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';

/**
 * A line of the patch format that names a file. Only `\n` ends a line. Codex accepts spaces before the first file line,
 * but not before each later one, where they can start a content line.
 */
const FILE_LINE = /(?:^\s*\*\*\* Begin Patch\s+|\n)\*\*\* (?:(?:Add|Delete|Update) File|Move to): ([^\n]+)/gu;

/** The files that a patch of Codex names, as the patch writes them. */
export const patchFiles = (patch: string): readonly string[] =>
  EffectArray.map([...EffectString.matchAll(FILE_LINE)(patch)], ([, name]) => EffectString.trim(name));
