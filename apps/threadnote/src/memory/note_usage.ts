import {Array as EffectArray, DateTime, Effect, FileSystem, Option, Order, Path} from 'effect';
import * as EffectString from 'effect/String';
import type {ContextBriefMemoryEvidenceV1} from '@threadnote/context/types';
import {readActiveProjectMemories} from '@threadnote/memory/candidate';
import {parseMemoryDocument, type MemoryRecord} from '@threadnote/memory/document';
import {isMemoryId, memoryIdFromIdentityAlias} from '@threadnote/memory/identity-alias';
import {readLocalMemoryRecordsByUri} from '@threadnote/memory/local-path';
import {MemoryOperationError} from '@threadnote/memory/migrations';
import {shellQuote} from '@threadnote/platform/command';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {safeNoteTitle} from '../context_brief/edit_note_text.js';
import {writeFinalCliOutput} from '../effect/cli/output.js';
import {sharedTeamNameForUri} from '../share/index.js';
import {isPlainAddress} from '../text/invisible.js';

/**
 * The local record of note use. Each entry is one empty file, and its name holds the memory identifier, the kind of the
 * use and the day (UTC). So a writer needs no lock. The first day of the record is one more empty file.
 */
export const NOTE_USAGE_DIRECTORY = 'note-usage';
export const NOTE_USAGE_RETENTION_DAYS = 180;
/** A note counts as unused after this number of days, and the record must cover them. */
export const NOTE_UNUSED_DAYS = 90;
/** The list shows at most this number of notes, the oldest first. */
export const NOTE_UNUSED_MAXIMUM_NOTES = 20;
/** The caller waits at most this long for an entry. */
const RECORD_TIMEOUT = '1 second';

/** `hook`: the edit hook showed the note. `brief`: `context_brief` gave its text. `read`: an agent read it. */
export type NoteUse = 'brief' | 'hook' | 'read';

const ENTRY_NAME = /^(tn_[A-Za-z0-9_-]+)\.(?:brief|hook|read)\.(\d{4}-\d{2}-\d{2})$/u;
const START_NAME = /^start\.(\d{4}-\d{2}-\d{2})$/u;

const dayOf = (time: DateTime.DateTime) => EffectString.slice(0, 10)(DateTime.formatIso(time));
const daysAgo = (days: number) => Effect.map(DateTime.now, now => dayOf(DateTime.subtract(now, {days})));

const usageDirectory = (home: string) => Effect.map(Path.Path, path => path.join(home, NOTE_USAGE_DIRECTORY));

const startDay = (names: readonly string[]) =>
  EffectArray.flatMap(names, name => START_NAME.exec(name)?.slice(1) ?? [])
    .sort()
    .at(0);

/** The output of the caller is complete, so nothing here can change it. Use it once for each record. */
const neverFails = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.catchDefect(Effect.fail), Effect.timeout(RECORD_TIMEOUT), Effect.ignore);

type UsedNote = {readonly metadata: Pick<MemoryRecord['metadata'], 'kind' | 'memoryId'>};

const addEntries = Effect.fn('noteUsage.record')(function* (home: string, use: NoteUse, notes: readonly UsedNote[]) {
  const ids = EffectArray.dedupe(
    EffectArray.flatMap(notes, ({metadata: {kind, memoryId}}) =>
      kind === 'durable' && memoryId !== undefined && isMemoryId(memoryId) ? [memoryId] : [],
    ),
  );
  if (ids.length === 0) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* usageDirectory(home);
  yield* fs.makeDirectory(directory, {mode: 0o700, recursive: true});
  const names = yield* fs.readDirectory(directory);
  const today = yield* daysAgo(0);
  const added = [
    ...(startDay(names) === undefined ? [`start.${today}`] : []),
    ...EffectArray.map(ids, id => `${id}.${use}.${today}`),
  ];
  // An entry that exists is the same entry, also when another process was faster.
  for (const name of EffectArray.difference(added, names))
    yield* fs.writeFileString(path.join(directory, name), '', {flag: 'wx', mode: 0o600}).pipe(Effect.ignore);
  const oldest = yield* daysAgo(NOTE_USAGE_RETENTION_DAYS);
  for (const name of names)
    if ((ENTRY_NAME.exec(name)?.[2] ?? oldest) < oldest)
      yield* fs.remove(path.join(directory, name), {force: true}).pipe(Effect.ignore);
});

/**
 * Adds an entry for each durable note. Call it when the output is ready. It takes no lock, waits at most one second, and
 * never fails.
 */
export const recordNoteUse = (home: string, use: NoteUse, notes: readonly UsedNote[]) =>
  neverFails(addEntries(home, use, notes));

/** Adds an entry for each durable note whose text a brief gives. The brief can name a note by its identifier alone. */
export const recordBriefNoteUse = Effect.fn('noteUsage.recordBrief')(function* (
  config: RuntimeConfig,
  decisions: readonly Pick<ContextBriefMemoryEvidenceV1, 'uri'>[],
) {
  const ids = EffectArray.flatMap(decisions, ({uri}) => EffectArray.fromNullishOr(memoryIdFromIdentityAlias(uri)));
  const records = yield* readLocalMemoryRecordsByUri(
    config,
    EffectArray.flatMap(decisions, ({uri}) => (memoryIdFromIdentityAlias(uri) === undefined ? [uri] : [])),
  );
  yield* addEntries(config.agentContextHome, 'brief', [
    ...records,
    ...EffectArray.map(ids, memoryId => ({metadata: {kind: 'durable' as const, memoryId}})),
  ]);
}, neverFails);

/** Adds an entry for each durable note that an agent or a person read. */
export const recordReadNoteUse = (home: string, reads: readonly {readonly text: string; readonly uri: string}[]) =>
  neverFails(
    Effect.suspend(() =>
      addEntries(
        home,
        'read',
        EffectArray.flatMap(reads, ({text, uri}) => EffectArray.fromNullishOr(parseMemoryDocument(uri, text))),
      ),
    ),
  );

const RECORD_LIMITS = [
  'A note that only a recall showed counts as unused.',
  'The record does not include uses through the team memory server, `threadnote context brief` or MCP resources.',
];

/** The last recorded day of each note. */
function lastUses(names: readonly string[]): ReadonlyMap<string, string> {
  const last = new Map<string, string>();
  for (const name of names) {
    const [, id, day] = ENTRY_NAME.exec(name) ?? [];
    if (id !== undefined && day > (last.get(id) ?? '')) last.set(id, day);
  }
  return last;
}

/** The day of the last save, or undefined when the note has no valid time. */
const savedDay = ({metadata}: MemoryRecord) =>
  Option.getOrUndefined(Option.map(DateTime.make(metadata.timestamp), dayOf));

const readNames = Effect.fn('noteUsage.readNames')(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readDirectory(yield* usageDirectory(home)).pipe(
    Effect.catchTag('PlatformError', error =>
      error.reason._tag === 'NotFound'
        ? Effect.succeed([])
        : Effect.fail(
            MemoryOperationError.make({
              message: 'The record of note use cannot be read. Delete it with --delete-record, and it starts again.',
            }),
          ),
    ),
  );
});

/** The text of `threadnote context unused`. It reads only. */
const describeUnusedNotes = Effect.fn('noteUsage.describeUnused')(function* (config: RuntimeConfig, project: string) {
  const names = yield* readNames(config.agentContextHome);
  const start = startDay(names);
  if (start === undefined)
    return `The record of note use is empty. It starts at the next use of a note, and the list is useful ${NOTE_UNUSED_DAYS} days later.`;
  const oldest = yield* daysAgo(NOTE_UNUSED_DAYS);
  if (start > oldest) {
    const useful = dayOf(DateTime.add(DateTime.makeUnsafe(start), {days: NOTE_UNUSED_DAYS}));
    return `The record of note use started on ${start}. The list is useful from ${useful}, when the record covers ${NOTE_UNUSED_DAYS} days.`;
  }
  const last = lastUses(names);
  const notes = EffectArray.filter(
    yield* readActiveProjectMemories(config, project),
    ({metadata}) => metadata.kind === 'durable',
  );
  const old = EffectArray.flatMap(notes, record => {
    const {memoryId, outcome} = record.metadata;
    const saved = savedDay(record);
    return outcome?.result !== 'failed' && saved !== undefined && saved <= oldest
      ? [
          {
            known: memoryId !== undefined && isMemoryId(memoryId) && isPlainAddress(record.uri),
            lastUse: last.get(memoryId ?? ''),
            record,
            saved,
          },
        ]
      : [];
  });
  const unused = EffectArray.sort(
    EffectArray.filter(old, ({known, lastUse}) => known && (lastUse ?? '') < oldest),
    Order.mapInput(Order.String, ({record, saved}: (typeof old)[number]) => `${saved} ${record.uri}`),
  );
  const unknown = EffectArray.filter(old, ({known}) => !known).length;
  const shown = EffectArray.take(unused, NOTE_UNUSED_MAXIMUM_NOTES);
  return EffectArray.join(
    [
      `Notes of the project ${JSON.stringify(project)} without a use on this computer in the last ${NOTE_UNUSED_DAYS} days: ${unused.length}.`,
      ...(notes.length === 0 ? ['No active durable note with this project name is stored. Check the name.'] : []),
      ...(shown.length < unused.length ? [`These are the ${shown.length} oldest ones.`] : []),
      ...EffectArray.flatMap(shown, ({lastUse, record, saved}) => {
        const team = sharedTeamNameForUri(config, record.uri);
        return [
          '',
          `- "${safeNoteTitle(record)}" (saved ${saved}, ${lastUse === undefined ? 'no use in the record' : `last use ${lastUse}`})`,
          `  ${record.uri}`,
          team === undefined
            ? `  To archive it: threadnote archive ${shellQuote(record.uri)}`
            : `  Shared with the team ${JSON.stringify(team)}. Other people can still use it.`,
        ];
      }),
      '',
      ...(unused.length === 0 ? [] : ['This command changes no note. Read a note before you archive it.']),
      ...RECORD_LIMITS,
      ...(unknown === 0
        ? []
        : [
            `Old notes that are not checked: ${unknown}.`,
            'They have no valid memory identifier or an address with special characters.',
          ]),
    ],
    '\n',
  );
});

export const runContextUnused = Effect.fn('noteUsage.command')(function* (
  config: RuntimeConfig,
  options: {readonly deleteRecord: boolean; readonly project?: string},
) {
  if (options.deleteRecord) {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.remove(yield* usageDirectory(config.agentContextHome), {
      force: true,
      recursive: true,
    });
    return yield* writeFinalCliOutput('Deleted the record of note use. It starts again at the next use of a note.');
  }
  const project = EffectString.trim(options.project ?? '');
  if (project === '') return yield* MemoryOperationError.make({message: 'Give the project with --project <name>.'});
  yield* writeFinalCliOutput(yield* describeUnusedNotes(config, project));
});
