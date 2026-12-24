import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';

/** A line of the patch format that names a file. Each content line starts with another character. */
const FILE_LINE = /^\*\*\* (?:(?:Add|Delete|Update) File|Move to): (.+)$/gmu;

/** The files that a patch of Codex names, as the patch writes them. */
export const patchFiles = (patch: string): readonly string[] =>
  EffectArray.map([...EffectString.matchAll(FILE_LINE)(patch)], ([, name]) => EffectString.trim(name));
