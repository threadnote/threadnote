import * as EffectString from 'effect/String';
import * as Effect from 'effect';
import {sha256HexSync} from '@threadnote/platform/sha256';

export function uriSegment(value: string): string {
  const normalized = withoutUnsafeRuns(value, /[^a-z0-9._-]+/g);
  return normalized.length > 0 ? normalized : 'unknown';
}

/**
 * The form in which two spellings of a project or topic name are the same name. For a name in Latin letters and digits
 * it is the path segment. It keeps the letters and digits of every other script, which a path segment loses.
 */
export function nameKey(value: string): string {
  const normalized = withoutUnsafeRuns(EffectString.normalize('NFC')(value), /[^\p{L}\p{M}\p{N}._-]+/gu);
  return normalized.length > 0 ? normalized : value;
}

/** The names that select the file of a note. */
export interface NoteNames {
  /** All preferences are in one folder, so the file of a `preference` does not depend on its project. */
  readonly kind?: string;
  readonly project?: string;
  readonly topic: string;
}

/**
 * The file name of a note. A path segment drops the letters of most scripts, so two names can have one segment. Then a
 * short hash keeps the files apart. The folder does not change, and names in Latin letters and digits keep the plain
 * file name. The hash has the project only when the project is one of the names that lose letters in the folder.
 */
export function noteFileName({kind, project = '', topic}: NoteNames): string {
  const isPlain = (name: string) => name === '' || nameKey(name) === uriSegment(name);
  const owner = kind === 'preference' || isPlain(project) ? '' : nameKey(project);
  if (owner === '' && isPlain(topic)) return plainNoteFileName(topic);
  const hash = EffectString.slice(0, 10)(sha256HexSync(`${owner}\n${nameKey(topic)}`));
  // Two spellings of one name have one key, but not always one segment. The limit leaves room for the hash.
  return `${EffectString.slice(0, 80)(uriSegment(nameKey(topic)))}-${hash}.md`;
}

/** The file name of each topic in earlier versions. Notes that have it stay there. */
export const plainNoteFileName = (topic: string): string => `${uriSegment(topic)}.md`;

/** True for the file name of a note, also for the one of earlier versions. */
export const isNoteFileName = (filename: string, names: NoteNames): boolean =>
  filename === noteFileName(names) || filename === plainNoteFileName(names.topic);

/** True when `topic` is only the file name of the note, as a person or an agent can read it in an address. */
export const isFileNameTopic = (filename: string, names: Partial<NoteNames>, topic: string | undefined): boolean =>
  names.topic !== undefined && filename === `${topic}.md` && isNoteFileName(filename, {...names, topic: names.topic});

function withoutUnsafeRuns(value: string, unsafe: RegExp): string {
  const replaced = Effect.pipe(value, EffectString.toLowerCase, EffectString.replace(unsafe, '-'));
  let start = 0;
  while (replaced[start] === '-') start += 1;

  let end = replaced.length;
  while (end > start && replaced[end - 1] === '-') end -= 1;

  return Effect.pipe(replaced, EffectString.slice(start, end));
}
