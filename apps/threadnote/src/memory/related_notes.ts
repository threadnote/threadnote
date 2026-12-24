import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {Array as EffectArray, Effect, Order} from 'effect';
import {contextBriefMemoryUriScope} from '@threadnote/context/memory-evidence';
import {readActiveProjectMemories} from '@threadnote/memory/candidate';
import type {MemoryRecord} from '@threadnote/memory/document';
import {isMemoryId, memoryIdentityAlias} from '@threadnote/memory/identity-alias';
import {readLocalMemoryRecordsByUri} from '@threadnote/memory/local-path';
import {readRecallCodeLinks} from '@threadnote/recall/index';
import {resourceIdIsWithin} from '@threadnote/store/resource-id';
import {uriSegment} from '@threadnote/store/resource-segment';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {safeNoteTitle} from '../context_brief/edit_note_text.js';
import {sharedTeamNameForUri} from '../share/index.js';
import {isPlainAddress} from '../text/invisible.js';

/** The answer of a save names at most this number of other notes. */
export const RELATED_NOTES_MAXIMUM = 3;
/** A longer address is not named. Only the operating system limits the depth of the folders in a share. */
const ADDRESS_MAXIMUM_CHARACTERS = 512;
/** The answer of the save waits at most this long for the search. */
const SEARCH_TIMEOUT = '2 seconds';

const stableId = ({metadata: {memoryId}}: MemoryRecord) =>
  memoryId !== undefined && isMemoryId(memoryId) ? memoryId : undefined;

/** A private and a shared copy of one note have the same identifier. */
const keyOf = (record: MemoryRecord) => stableId(record) ?? record.uri;

const namesNote = ({metadata: {relations}}: MemoryRecord, note: MemoryRecord) => {
  const id = stableId(note);
  return EffectArray.some(
    relations ?? [],
    ({uri}) => uri === note.uri || (id !== undefined && uri === memoryIdentityAlias(id)),
  );
};

const isActiveNote = ({metadata}: MemoryRecord) => metadata.kind === 'durable' && metadata.status === 'active';

const citedFiles = ({metadata: {codeCitations}}: MemoryRecord) =>
  new Set(EffectArray.map(codeCitations ?? [], ({path, repositoryId}) => `${repositoryId}\n${path}`));

const hasSameTopic = ({metadata: left}: MemoryRecord, {metadata: right}: MemoryRecord) =>
  left.topic !== undefined &&
  right.topic !== undefined &&
  uriSegment(left.topic) === uriSegment(right.topic) &&
  uriSegment(left.project ?? '') === uriSegment(right.project ?? '');

/** The stored notes that can share a file or the topic. The index finds a cited file in notes of all projects. */
const readCandidates = Effect.fn('relatedNotes.readCandidates')(function* (
  config: RuntimeConfig,
  {metadata: {codeCitations = [], project}}: MemoryRecord,
  allowedUriScopes: readonly string[],
) {
  const anchors = EffectArray.dedupeWith(
    codeCitations,
    (left, right) => left.repositoryId === right.repositoryId && left.path === right.path,
  );
  const links =
    anchors.length === 0
      ? []
      : yield* readRecallCodeLinks(config, {
          allowedUriScopes,
          anchors: EffectArray.map(anchors, ({path, repositoryId, repositoryIdentityKind}) => ({
            id: path,
            path,
            repositoryId,
            repositoryIdentityKind,
            target: {kind: 'path' as const},
          })),
          includeInactive: false,
        }).pipe(Effect.orElseSucceed(() => []));
  return [
    ...(project === undefined ? [] : yield* readActiveProjectMemories(config, project)),
    ...(yield* readLocalMemoryRecordsByUri(
      config,
      EffectArray.map(links, ({uri}) => uri),
    )),
  ] satisfies readonly MemoryRecord[];
});

const findRelatedNotes = Effect.fn('relatedNotes.find')(function* (
  config: RuntimeConfig,
  memoryUri: string,
  allowedUriScopes: readonly string[],
) {
  const [note] = yield* readLocalMemoryRecordsByUri(config, [memoryUri]);
  // A note with a relation gets no names. So an agent can end them, also for a file with many notes.
  if (note === undefined || !isActiveNote(note) || (note.metadata.relations ?? []).length > 0) return [];
  const team = sharedTeamNameForUri(config, note.uri);
  const files = citedFiles(note);
  const readable = EffectArray.filter(
    yield* readCandidates(config, note, allowedUriScopes),
    record =>
      isActiveNote(record) &&
      isPlainAddress(record.uri) &&
      record.uri.length <= ADDRESS_MAXIMUM_CHARACTERS &&
      EffectArray.some(allowedUriScopes, scope => resourceIdIsWithin(record.uri, scope)) &&
      // The readers of a shared note cannot read a private one or one of another team.
      (team === undefined || team === sharedTeamNameForUri(config, record.uri)),
  );
  const settled = new Set([
    keyOf(note),
    ...EffectArray.flatMap(readable, record => (namesNote(record, note) ? [keyOf(record)] : [])),
  ]);
  const related = EffectArray.flatMap(readable, record => {
    const sameFile = EffectArray.some([...citedFiles(record)], file => files.has(file));
    return !settled.has(keyOf(record)) && (sameFile || hasSameTopic(note, record))
      ? [{record, sameFile, shared: sharedTeamNameForUri(config, record.uri) !== undefined}]
      : [];
  });
  type Related = (typeof related)[number];
  // The last copy of a note stays, so a shared one wins over the private one.
  const copies = new Map(
    EffectArray.map(
      EffectArray.sort(
        related,
        Order.mapInput(Order.Boolean, ({shared}: Related) => shared),
      ),
      found => [keyOf(found.record), found],
    ),
  );
  const order = Order.combine(
    Order.mapInput(Order.flip(Order.Boolean), ({sameFile}: Related) => sameFile),
    Order.mapInput(Order.flip(Order.String), ({record}: Related) => record.metadata.timestamp),
  );
  return EffectArray.take(EffectArray.sort([...copies.values()], order), RELATED_NOTES_MAXIMUM);
});

/**
 * Names the stored notes that share a cited file or the topic with the saved note, so that the agent checks them. The
 * save is complete, and it never fails here. `scopes` are the roots that a limited profile can read; without them, the
 * caller reads all notes of the user. The save tool of a limited profile replaces a note only by its full address.
 */
export const withRelatedNotesReceipt = Effect.fn('relatedNotes.receipt')(function* (
  config: RuntimeConfig,
  result: CallToolResult,
  scopes?: readonly string[],
) {
  const memoryUri = result.structuredContent?.memoryUri;
  if (result.isError === true || typeof memoryUri !== 'string') return result;
  const related = yield* Effect.suspend(() =>
    findRelatedNotes(config, memoryUri, scopes ?? [contextBriefMemoryUriScope(config.user)]),
  ).pipe(
    Effect.map(
      EffectArray.map(({record, shared}) => {
        const id = scopes === undefined ? stableId(record) : undefined;
        return {address: id === undefined ? record.uri : memoryIdentityAlias(id), shared, title: safeNoteTitle(record)};
      }),
    ),
    Effect.catchDefect(Effect.fail),
    Effect.timeout(SEARCH_TIMEOUT),
    Effect.orElseSucceed(() => []),
  );
  if (related.length === 0) return result;
  const names = EffectArray.map(
    related,
    ({address, shared, title}) => `"${title}" (${address}${shared ? ', shared' : ''})`,
  );
  const text = EffectArray.join(
    [
      `The note is saved. These notes have the same file or topic: ${EffectArray.join(names, ', ')}.`,
      'Read them and check if they still agree with the new note.',
      'If one is wrong, replace it: save the correct text with its address as replaceUri.',
      `If both are correct, save the new note again with replaceUri: ${JSON.stringify(memoryUri)} and add {"type":"related_to","uri":"<address>"} to its relations for each such note.`,
      'In both cases, give the project, topic, codeRefs and relations of the note that you replace.',
      ...(EffectArray.some(related, ({shared}) => shared) ? ['Ask the user before you change a shared note.'] : []),
    ],
    ' ',
  );
  return {
    ...result,
    content: [...result.content, {type: 'text' as const, text}],
    structuredContent: {...result.structuredContent, relatedNotes: EffectArray.map(related, ({address}) => address)},
  } satisfies CallToolResult;
});
