import {Array as EffectArray, Effect, pipe} from 'effect';
import * as EffectString from 'effect/String';
import {parseMemoryDocument, type MemoryMetadata, type MemoryRecord} from '@threadnote/memory/document';
import {
  isFileNameTopic,
  nameKey,
  noteFileName,
  plainNoteFileName,
  uriSegment,
} from '@threadnote/store/resource-segment';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {withoutInvisibleCharacters} from '../text/invisible.js';
import {safeTimestamp, sha256} from '../utils.js';
import {localMemoryPathForUri, memoryDirectoryUri, readTextIfExists} from './migrations.js';

/** The metadata that names a note. */
export type NoteName = Pick<MemoryMetadata, 'kind' | 'project' | 'topic'>;

type StoreConfig = Pick<RuntimeConfig, 'account' | 'agentContextHome' | 'user'>;

export const readStoredNote = Effect.fn('memory.readStoredNote')(function* (config: StoreConfig, uri: string) {
  const path = yield* localMemoryPathForUri(config, uri);
  const content = path === undefined ? undefined : yield* readTextIfExists(path);
  return content ? parseMemoryDocument(uri, content) : undefined;
});

export const shouldUseStableMemoryUri = (metadata: Pick<MemoryMetadata, 'kind' | 'status' | 'topic'>): boolean =>
  metadata.status === 'active' && metadata.topic !== undefined && metadata.kind !== 'smoke';

/** All preferences are in one folder, so their address has no project. */
const projectOf = ({kind, project}: NoteName) => (kind === 'preference' ? undefined : (project ?? 'general'));

/** The file name now, and the one of earlier versions. For names in Latin letters and digits they are the same. */
const fileNamesOf = ({kind, project, topic = 'current'}: NoteName) => ({
  current: noteFileName({kind, project, topic}),
  earlier: plainNoteFileName(topic),
});

const isSameKey = (left: string | undefined, right: string | undefined) => nameKey(left ?? '') === nameKey(right ?? '');

/** True when two notes have the same project and topic, in any spelling. */
export const hasSameNoteNameKey = (left: NoteName, right: NoteName): boolean =>
  left.topic !== undefined && isSameKey(left.topic, right.topic) && isSameKey(projectOf(left), projectOf(right));

/**
 * The address of a note in its folder. An earlier version stored notes with different names in one file. Such a note
 * stays there: it is the note of its own names, and a note with other names gets its own file.
 */
export const resolveNoteUri = Effect.fn('memory.resolveNoteUri')(function* <E, R>(
  directoryUri: string,
  name: NoteName,
  replaceUri: string | undefined,
  read: (uri: string) => Effect.Effect<MemoryRecord | undefined, E, R>,
) {
  const names = fileNamesOf(name);
  const uri = `${directoryUri}/${names.current}`;
  const earlierUri = `${directoryUri}/${names.earlier}`;
  if (uri === earlierUri || replaceUri === uri) return uri;
  const earlier = yield* read(earlierUri);
  if (earlier === undefined || !hasSameNoteNameKey(earlier.metadata, name)) return uri;
  return replaceUri === earlierUri || (yield* read(uri)) === undefined ? earlierUri : uri;
});

/** The stored note with the names of `name` in the folder of `uri`, when it has the other one of its two file names. */
export const otherAddressOfNote = Effect.fn('memory.otherAddressOfNote')(function* (
  config: StoreConfig,
  uri: string,
  name: NoteName | undefined,
) {
  if (name?.topic === undefined) return undefined;
  const names = fileNamesOf(name);
  const segments = EffectString.split('/')(uri);
  const fileName = segments.at(-1);
  if (names.current === names.earlier || (fileName !== names.current && fileName !== names.earlier)) return undefined;
  const other = EffectArray.join(
    [...segments.slice(0, -1), fileName === names.current ? names.earlier : names.current],
    '/',
  );
  const stored = yield* readStoredNote(config, other);
  return stored !== undefined && hasSameNoteNameKey(stored.metadata, name) ? other : undefined;
});

/** The address that a save writes to. */
export const memoryUriFor = Effect.fn('memory.memoryUriFor')(function* (
  config: RuntimeConfig,
  memory: string,
  metadata: NoteName & Pick<MemoryMetadata, 'status'>,
  replaceUri?: string,
) {
  const directoryUri = memoryDirectoryUri(config, metadata);
  if (shouldUseStableMemoryUri(metadata))
    return yield* resolveNoteUri(directoryUri, metadata, replaceUri, uri => readStoredNote(config, uri));
  return `${directoryUri}/threadnote-${safeTimestamp()}-${pipe(yield* sha256(memory), EffectString.slice(0, 12))}.md`;
});

/** These characters can be the only difference of two names, for example of `C++` and `C#`. A file name drops them. */
const signsOf = (name = '') => EffectString.replace(/[^+#&@%*$=~^]+/gu, '')(name);

/** True when two names differ only in their spelling. */
export const isSameName = (left: string | undefined, right: string | undefined): boolean =>
  isSameKey(left, right) && signsOf(left) === signsOf(right);

/**
 * The topic of a replacement. A call that gives only the file name of the note keeps the stored topic. Only a call that
 * names the note to replace can do this: for a new note, such a topic is the name of another note.
 */
export const topicOfReplacement = (
  replaced: Pick<MemoryRecord, 'metadata' | 'uri'> | undefined,
  topic: string | undefined,
): string | undefined =>
  replaced !== undefined &&
  isFileNameTopic(EffectString.split('/')(replaced.uri).at(-1) ?? '', replaced.metadata, topic)
    ? replaced.metadata.topic
    : topic;

/** A stored name as one short quoted text of a message. */
export const shownName = (name: string): string =>
  pipe(name, withoutInvisibleCharacters, EffectString.replace(/^(.{120}).+$/su, '$1\u2026'), text =>
    JSON.stringify(text),
  );

/**
 * The refusal when the address of the requested note holds a note with another name; `undefined` when it does not. The
 * text never offers a replacement, because it would remove the other note.
 */
export function otherNoteNameRefusal(
  stored: Pick<MemoryRecord, 'metadata' | 'uri'>,
  requested: NoteName,
): string | undefined {
  const {metadata, uri} = stored;
  if (requested.topic === undefined || metadata.topic === undefined) return undefined;
  const names = fileNamesOf(requested);
  const segments = EffectString.split('/')(uri);
  const [folder, filename] = [segments.at(-2), segments.at(-1)];
  const project = projectOf(requested);
  const hasAddress =
    (filename === names.current || filename === names.earlier) &&
    (project === undefined || folder === uriSegment(project));
  if (!hasAddress) return undefined;
  // A file can be in the folder of a project that its header does not name. Then the header says nothing here.
  const otherProject =
    project !== undefined &&
    metadata.project !== undefined &&
    uriSegment(metadata.project) === folder &&
    !isSameName(metadata.project, project);
  if (!otherProject && isSameName(metadata.topic, requested.topic)) return undefined;
  const shown = (topic: string, owner: string | undefined) =>
    `topic ${shownName(topic)}${otherProject && owner !== undefined ? ` in project ${shownName(owner)}` : ''}`;
  const advice =
    filename === names.current
      ? `Save this note with another topic${otherProject ? ' or project' : ''}.`
      : 'Save this note as a new one, with no address to replace.';
  return `Memory ${uri} is another note: it has the ${shown(metadata.topic, metadata.project)}, and this note has the ${shown(requested.topic, project)}. Nothing was saved. Do not replace it. ${advice}`;
}
