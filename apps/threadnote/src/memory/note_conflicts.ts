import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {Array as EffectArray, Effect, Fiber, FileSystem, Option, Order, Path} from 'effect';
import * as EffectString from 'effect/String';
import {contextBriefMemoryUriScope, memoryActionCardLines} from '@threadnote/context/memory-evidence';
import {readActiveProjectMemories} from '@threadnote/memory/candidate';
import type {MemoryRecord} from '@threadnote/memory/document';
import {isMemoryId, memoryIdentityAlias} from '@threadnote/memory/identity-alias';
import {readLocalMemoryRecordsByUri} from '@threadnote/memory/local-path';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {MAX_RECALL_CODE_LINK_ANCHORS} from '@threadnote/recall/code_links';
import {readRecallCodeLinks, readRecallIndexData} from '@threadnote/recall/index';
import {resourceIdIsWithin} from '@threadnote/store/resource-id';
import {uriSegment} from '@threadnote/store/resource-segment';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {safeNoteTitle} from '../context_brief/edit_note_text.js';
import {decideNoteRelations} from '../effect/ai/comparison_decision.js';
import {escapeDecisionText} from '../effect/ai/local_decision.js';
import {sharedTeamNameForUri} from '../share/index.js';

/**
 * The lowest probability of the answer `contradicts` that gives a warning. Rule: the middle between the highest wrong
 * answer (0.895) and the lowest correct one (0.947) of `thresholdPairs` in the fixture `note-conflict-v1`.
 */
export const NOTE_CONFLICT_THRESHOLD = 0.92;
/** A save compares its note with at most this number of other notes. */
export const NOTE_CONFLICT_MAXIMUM_NOTES = 5;
/** A save waits at most this long for the check, as the session review does. */
export const NOTE_CONFLICT_WAIT_MILLISECONDS = 10_000;
/** The model reads at most this many bytes of a note, so that five pairs of long notes end inside the wait. */
const COMPARED_TEXT_BYTES = 1_500;
/** The edit hook uses no record that takes longer. */
const OPEN_CONFLICTS_TIMEOUT = '1 second';

export const NOTE_CONFLICT_DIRECTORY = 'note-conflicts';
const HASH_CHARACTERS = 32;

/**
 * The local record of the open pairs. Each pair is one empty file, and its name holds the two memory identifiers, each
 * with a hash of the note body. So a writer needs no lock, and a pair with an old body closes itself.
 */
interface NoteVersion {
  readonly hash: string;
  readonly memoryId: string;
}

const versionOf = ({body, metadata: {memoryId}}: MemoryRecord): NoteVersion | undefined =>
  memoryId !== undefined && isMemoryId(memoryId)
    ? {hash: EffectString.slice(0, HASH_CHARACTERS)(sha256HexSync(EffectString.trim(body))), memoryId}
    : undefined;

const isSameVersion = (left: NoteVersion, right: NoteVersion) =>
  left.memoryId === right.memoryId && left.hash === right.hash;

const pairName = (pair: readonly [NoteVersion, NoteVersion]) =>
  EffectArray.join(EffectArray.map(pair, ({hash, memoryId}) => `${memoryId}.${hash}`).sort(), '.');

const PAIR_NAME = /^(tn_[A-Za-z0-9_-]+)\.([0-9a-f]{32})\.(tn_[A-Za-z0-9_-]+)\.([0-9a-f]{32})$/u;

const conflictDirectory = (home: string) => Effect.map(Path.Path, path => path.join(home, NOTE_CONFLICT_DIRECTORY));

const readPairs = Effect.fn('noteConflicts.readPairs')(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  const names = yield* fs.readDirectory(yield* conflictDirectory(home)).pipe(Effect.orElseSucceed(() => []));
  return EffectArray.flatMap(names, name => {
    const match = PAIR_NAME.exec(name);
    if (match === null) return [];
    const [, firstId, firstHash, secondId, secondHash] = match;
    return [
      {
        name,
        versions: [
          {hash: firstHash, memoryId: firstId},
          {hash: secondHash, memoryId: secondId},
        ] as const,
      },
    ];
  });
});

const savePair = Effect.fn('noteConflicts.savePair')(function* (
  home: string,
  pair: readonly [NoteVersion, NoteVersion],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* conflictDirectory(home);
  yield* fs.makeDirectory(directory, {mode: 0o700, recursive: true});
  yield* fs.writeFileString(path.join(directory, pairName(pair)), '', {mode: 0o600});
});

/** Removes the pairs that the current body of a note closed. */
const removeClosedPairs = Effect.fn('noteConflicts.removeClosedPairs')(function* (home: string, note: NoteVersion) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* conflictDirectory(home);
  for (const {name, versions} of yield* readPairs(home))
    if (EffectArray.some(versions, ({hash, memoryId}) => memoryId === note.memoryId && hash !== note.hash))
      yield* fs.remove(path.join(directory, name), {force: true});
});

const namesNote = ({metadata: {relations}}: MemoryRecord, {metadata: {memoryId}, uri}: MemoryRecord) =>
  EffectArray.some(
    relations ?? [],
    relation =>
      relation.uri === uri ||
      (memoryId !== undefined && isMemoryId(memoryId) && relation.uri === memoryIdentityAlias(memoryId)),
  );

const areRelated = (left: MemoryRecord, right: MemoryRecord) => namesNote(left, right) || namesNote(right, left);

const isActiveNote = ({metadata}: MemoryRecord) => metadata.kind === 'durable' && metadata.status === 'active';

const newestFirst = Order.mapInput(Order.flip(Order.String), ({metadata}: MemoryRecord) => metadata.timestamp);

export interface OpenNoteConflict {
  readonly other: MemoryRecord;
  readonly otherIsNewer: boolean;
}

/**
 * The newest open conflict of each note, by the address of the note. The edit hook calls it, so it starts no model, takes
 * no lock, and gives nothing when the record or the index cannot be read in time.
 */
export const readOpenNoteConflicts = Effect.fn('noteConflicts.readOpen')(
  function* (config: RuntimeConfig, notes: readonly MemoryRecord[]) {
    const pairs = yield* readPairs(config.agentContextHome);
    const open = EffectArray.flatMap(notes, note => {
      const current = versionOf(note);
      if (current === undefined) return [];
      return EffectArray.flatMap(pairs, ({versions: [first, second]}) =>
        isSameVersion(first, current)
          ? [{note, other: second}]
          : isSameVersion(second, current)
            ? [{note, other: first}]
            : [],
      );
    });
    if (open.length === 0) return new Map<string, OpenNoteConflict>();
    const {candidates} = yield* readRecallIndexData(config, {
      allowedUriScopes: [contextBriefMemoryUriScope(config.user)],
      includeInactive: false,
      memoryIds: EffectArray.dedupe(EffectArray.map(open, ({other}) => other.memoryId)),
    });
    // The index only finds the address. The stored note decides if the pair is still open.
    const others = EffectArray.sort(
      yield* readLocalMemoryRecordsByUri(
        config,
        EffectArray.map(candidates, ({uri}) => uri),
      ),
      newestFirst,
    );
    return new Map(
      EffectArray.flatMap(notes, note => {
        const versions = EffectArray.flatMap(open, pair => (pair.note === note ? [pair.other] : []));
        const other = EffectArray.findFirst(others, record => {
          const current = versionOf(record);
          return (
            current !== undefined &&
            isActiveNote(record) &&
            EffectArray.some(versions, version => isSameVersion(version, current)) &&
            !areRelated(note, record)
          );
        });
        return EffectArray.map(
          Option.toArray(other),
          record =>
            [note.uri, {other: record, otherIsNewer: record.metadata.timestamp > note.metadata.timestamp}] as const,
        );
      }),
    );
  },
  Effect.timeoutOrElse({
    duration: OPEN_CONFLICTS_TIMEOUT,
    orElse: () => Effect.succeed(new Map<string, OpenNoteConflict>()),
  }),
  Effect.catchDefect(Effect.fail),
  Effect.orElseSucceed(() => new Map<string, OpenNoteConflict>()),
);

/** The whole note, or the start of its action card, or the start of its text. Whole lines only. */
function comparedText(body: string): string {
  const fits = (text: string) => new TextEncoder().encode(escapeDecisionText(text)).byteLength <= COMPARED_TEXT_BYTES;
  if (fits(body)) return body;
  let text = '';
  for (const line of memoryActionCardLines(body) ?? EffectString.split('\n')(body)) {
    const longer = `${text}${line}\n`;
    if (!fits(longer)) break;
    text = longer;
  }
  return text;
}

const citedFiles = ({metadata: {codeCitations}}: MemoryRecord) =>
  new Set(EffectArray.map(codeCitations ?? [], ({path, repositoryId}) => `${repositoryId}\n${path}`));

const hasSameTopic = ({metadata: left}: MemoryRecord, {metadata: right}: MemoryRecord) =>
  left.topic !== undefined &&
  right.topic !== undefined &&
  uriSegment(left.topic) === uriSegment(right.topic) &&
  uriSegment(left.project ?? '') === uriSegment(right.project ?? '');

/** The active notes inside the scopes that share a cited file or the topic. A note with a relation is not compared. */
const relatedNotes = Effect.fn('noteConflicts.relatedNotes')(function* (
  config: RuntimeConfig,
  note: MemoryRecord,
  allowedUriScopes: readonly string[],
) {
  const {codeCitations = [], project} = note.metadata;
  const files = citedFiles(note);
  const anchors = EffectArray.take(
    EffectArray.dedupeWith(
      codeCitations,
      (left, right) => left.repositoryId === right.repositoryId && left.path === right.path,
    ),
    MAX_RECALL_CODE_LINK_ANCHORS,
  );
  // The index finds notes of other projects also. The folder of the project does not depend on the index.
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
  const records: readonly MemoryRecord[] = [
    ...(project === undefined ? [] : yield* readActiveProjectMemories(config, project)),
    ...(yield* readLocalMemoryRecordsByUri(
      config,
      EffectArray.map(links, ({uri}) => uri),
    )),
  ];
  const ranked = EffectArray.flatMap(
    [...new Map(EffectArray.map(records, record => [record.uri, record] as const)).values()],
    record => {
      const sameFiles = EffectArray.filter([...citedFiles(record)], file => files.has(file)).length;
      const sameTopic = hasSameTopic(note, record);
      return isActiveNote(record) &&
        (sameTopic || sameFiles > 0) &&
        record.uri !== note.uri &&
        // A shared copy has the identifier of its note.
        (record.metadata.memoryId === undefined || record.metadata.memoryId !== note.metadata.memoryId) &&
        EffectArray.some(allowedUriScopes, scope => resourceIdIsWithin(record.uri, scope)) &&
        !areRelated(note, record)
        ? [{record, shared: sameTopic ? Infinity : sameFiles}]
        : [];
    },
  );
  const order = Order.combine(
    Order.mapInput(Order.flip(Order.Number), ({shared}: (typeof ranked)[number]) => shared),
    Order.mapInput(newestFirst, ({record}: (typeof ranked)[number]) => record),
  );
  return EffectArray.map(
    EffectArray.take(EffectArray.sort(ranked, order), NOTE_CONFLICT_MAXIMUM_NOTES),
    ({record}) => record,
  );
});

/** The other notes that the model calls a contradiction. It records these pairs, also after the save stopped the wait. */
const compareNotes = Effect.fn('noteConflicts.compare')(function* (
  config: RuntimeConfig,
  note: MemoryRecord,
  others: readonly MemoryRecord[],
) {
  const proposedText = comparedText(note.body);
  const pairs = EffectArray.filter(
    EffectArray.map(others, other => ({other, proposedText, storedText: comparedText(other.body)})),
    ({storedText}) => proposedText !== '' && storedText !== '',
  );
  if (pairs.length === 0) return [];
  const answers = yield* decideNoteRelations(config.agentContextHome, pairs);
  const found = EffectArray.flatMap(pairs, ({other}, index) => {
    const answer = answers?.[index];
    return answer?.option === 'contradicts' && answer.probability >= NOTE_CONFLICT_THRESHOLD ? [other] : [];
  });
  const version = versionOf(note);
  for (const other of found) {
    const otherVersion = versionOf(other);
    // A record that cannot be written only removes the line in the hook.
    if (version !== undefined && otherVersion !== undefined)
      yield* savePair(config.agentContextHome, [version, otherVersion]).pipe(Effect.ignore);
  }
  return found;
});

const findNoteConflicts = Effect.fn('noteConflicts.find')(function* (
  config: RuntimeConfig,
  memoryUri: string,
  allowedUriScopes: readonly string[],
) {
  const [note] = yield* readLocalMemoryRecordsByUri(config, [memoryUri]);
  if (note === undefined || !isActiveNote(note)) return undefined;
  const version = versionOf(note);
  if (version !== undefined) yield* removeClosedPairs(config.agentContextHome, version).pipe(Effect.ignore);
  const others = yield* relatedNotes(config, note, allowedUriScopes);
  if (others.length === 0) return undefined;
  // Detached: the end of the wait must not stop the model, and a later answer still goes to the record.
  const request = yield* compareNotes(config, note, others).pipe(Effect.forkDetach);
  return {note, others: yield* Fiber.join(request)};
});

const quoted = (value: string) => JSON.stringify(value);

function conflictWarning(config: RuntimeConfig, note: MemoryRecord, other: MemoryRecord): string {
  const team = sharedTeamNameForUri(config, note.uri);
  const otherTeam = sharedTeamNameForUri(config, other.uri);
  const {project, topic} = other.metadata;
  const names = EffectArray.join(
    [
      ...(project === undefined ? [] : [`project: ${quoted(project)}`]),
      ...(topic === undefined ? [] : [`topic: ${quoted(topic)}`]),
      `replaceUri: ${quoted(other.uri)}`,
    ],
    ', ',
  );
  return EffectArray.join(
    [
      `The note is saved, but it can contradict another note: "${safeNoteTitle(other)}" (${other.uri}). Read that note.`,
      `If it is wrong, replace it: save the correct text and its codeRefs with ${names}.`,
      // A shared note cannot name a note that its team cannot read.
      ...(team === undefined || team === otherTeam
        ? [
            `If both are correct, save the new note again as before, with replaceUri: ${quoted(note.uri)} and relations: [{"type":"related_to","uri":${quoted(other.uri)}}].`,
          ]
        : []),
      ...(otherTeam === undefined ? [] : ['That note is shared, so ask the user before you change it.']),
    ],
    ' ',
  );
}

/** Adds a warning for each stored note that the saved note can contradict. The save is complete, and it never fails here. */
export const withNoteConflictReceipt = Effect.fn('noteConflicts.receipt')(function* (
  config: RuntimeConfig,
  result: CallToolResult,
  /** The addresses that the caller can read. */
  allowedUriScopes: readonly string[],
) {
  const memoryUri = result.structuredContent?.memoryUri;
  if (result.isError === true || typeof memoryUri !== 'string') return result;
  const conflicts = yield* findNoteConflicts(config, memoryUri, allowedUriScopes).pipe(
    Effect.catchDefect(Effect.fail),
    Effect.timeout(NOTE_CONFLICT_WAIT_MILLISECONDS),
    Effect.orElseSucceed(() => undefined),
  );
  if (conflicts === undefined || conflicts.others.length === 0) return result;
  const {note, others} = conflicts;
  return {
    ...result,
    content: [
      ...result.content,
      ...EffectArray.map(others, other => ({type: 'text' as const, text: conflictWarning(config, note, other)})),
    ],
    structuredContent: {...result.structuredContent, possibleContradictions: EffectArray.map(others, ({uri}) => uri)},
  } satisfies CallToolResult;
});
