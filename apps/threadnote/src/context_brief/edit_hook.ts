import {Array as EffectArray, Console, Effect, Option, Path, Ref} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {selectContextBriefEditMemories} from '@threadnote/context/memory-evidence';
import type {ContextBriefLogicalResultV1, ContextBriefV1} from '@threadnote/context/types';
import type {MemoryRecord} from '@threadnote/memory/document';
import {isMemoryId, memoryIdentityAlias} from '@threadnote/memory/identity-alias';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {turnOffConfiguredGitHooks} from '../hook_git.js';
import {readHookPayload} from '../hooks.js';
import {readMemoryRecordsByUri} from '../memory/index.js';
import {recordNoteUse} from '../memory/note_usage.js';
import {readRevertHistory} from '../recall/reverts.js';
import {openShownNotes, type ShownNotesReader, type ShownTool} from '../test_runs/store.js';
import {describeEditNote, renderEditText, type EditMemory, type EditNote} from './edit_note_text.js';
import {hookFileCall} from './edit_hook_entry.js';
import {findLinkedFiles} from './file_links.js';
import {findNamedFiles, openFiles, type FileCall, type NamedFile} from './named_files.js';
import {compileLinkedMemoryBrief} from './index.js';

export type CodeBriefHookStatus =
  | 'unsupported-event'
  | 'invalid-path'
  | 'outside-repository'
  | 'already-shown'
  | 'lookup-unavailable'
  | 'timed-out'
  | 'no-current-link'
  | 'unsafe-link'
  | 'evidence-omitted'
  | 'delivered';

/**
 * Closed, content-free status codes distinguish lack of a match from unsafe or omitted evidence. `unsafe-link`: linked
 * memories exist, but none is proven. Changed decisions count as delivered.
 */
export function classifyCodeBriefEditDelivery(brief: ContextBriefV1): {
  readonly memories: readonly EditMemory[];
  readonly status: 'lookup-unavailable' | 'no-current-link' | 'unsafe-link' | 'evidence-omitted' | 'delivered';
} {
  if (brief.coverage.memory.codeAnchors?.complete === false) return {memories: [], status: 'lookup-unavailable'};
  const memories = selectContextBriefEditMemories(brief);
  if (memories.length > 0) return {memories, status: 'delivered'};
  const selected = EffectArray.filter(
    [...brief.durableDecisions, ...brief.activeHandoffs],
    memory => memory.selectionBasis === 'code-citation',
  );
  if (selected.length > 0) return {memories, status: 'unsafe-link'};
  return (brief.coverage.memory.codeAnchors?.matchedMemories ?? 0) > selected.length
    ? {memories, status: 'evidence-omitted'}
    : {memories, status: 'no-current-link'};
}

/** Each of these can hide a memory that a later lookup finds. The first one also stands for an index that is only old. */
const UNFINISHED_GAPS: readonly string[] = [
  'code-anchor-recall-unavailable',
  'code-anchor-read-budget-exhausted',
  'code-anchor-resolution-unavailable',
  'memory-citation-budget-exhausted',
];

/**
 * Whether a later lookup gives the same memories. The summary of a memory counts all its unknown checks, but the brief
 * keeps at most one receipt with a reason. So the citation limit counts as a final result only for the edited file, and
 * only when no other check of the memory is unknown.
 */
export function isCompleteEditLookup(
  status: CodeBriefHookStatus,
  logical: ContextBriefLogicalResultV1 | undefined,
  notes: readonly Pick<LinkedEditNote, 'record'>[],
): boolean {
  return (
    status !== 'lookup-unavailable' &&
    logical !== undefined &&
    !EffectArray.some(logical.coverage.gaps, gap => UNFINISHED_GAPS.includes(gap)) &&
    EffectArray.every(
      [...logical.durableDecisions, ...logical.activeHandoffs],
      ({citationReceipts, citationSummary}) =>
        (citationSummary?.unknown ?? 0) <=
        EffectArray.filter(citationReceipts ?? [], ({reason}) => reason === 'citation-limit').length,
    ) &&
    EffectArray.every(notes, ({record}) => record !== undefined)
  );
}

/** A note and its stored address. The address of the note text can be a short selector. */
interface LinkedEditNote {
  readonly note: EditNote;
  /** Undefined when the stored note could not be read. The note then has no text. */
  readonly record: MemoryRecord | undefined;
  readonly storedAddress: string;
}

interface LabeledFile {
  /** The name of the file in the text, when the call does not name its file alone. */
  readonly label?: string;
  /** The canonical path. */
  readonly path: string;
}

export interface CodeBriefEditLookup extends LabeledFile {
  /** False when a later lookup can find more, so the file must not count as done. */
  readonly complete: boolean;
  readonly notes: readonly LinkedEditNote[];
  readonly status: CodeBriefHookStatus;
}

const labeled = ({label, path}: LabeledFile): LabeledFile => ({...(label === undefined ? {} : {label}), path});

const withoutNotes = (file: LabeledFile, status: CodeBriefHookStatus): CodeBriefEditLookup => ({
  ...labeled(file),
  complete: false,
  notes: [],
  status,
});

/** The brief selects and orders the memories. A second read by address gives their text. */
const lookUpEditNotes = Effect.fn('contextBrief.lookUpEditNotes')(function* (
  config: RuntimeConfig,
  file: RepositoryFile,
) {
  const {brief, logical} = yield* compileLinkedMemoryBrief(config, {
    callerCwd: file.worktree.root,
    path: file.relative,
  });
  const {memories, status} = classifyCodeBriefEditDelivery(brief);
  const found = [...(logical?.durableDecisions ?? []), ...(logical?.activeHandoffs ?? [])];
  const storedAddresses = new Map(
    EffectArray.flatMap(found, ({memoryId, uri}) =>
      memoryId !== undefined && isMemoryId(memoryId) ? [[memoryIdentityAlias(memoryId), uri] as const] : [],
    ),
  );
  const linked = EffectArray.map(memories, memory => ({
    memory,
    storedAddress: storedAddresses.get(memory.uri) ?? memory.uri,
  }));
  const records = yield* readMemoryRecordsByUri(
    config,
    EffectArray.map(linked, ({storedAddress}) => storedAddress),
  ).pipe(Effect.orElseSucceed((): readonly MemoryRecord[] => []));
  const described = EffectArray.map(linked, ({memory, storedAddress}) => {
    const record = Option.getOrUndefined(EffectArray.findFirst(records, ({uri}) => uri === storedAddress));
    return {note: describeEditNote(memory, record), record, storedAddress};
  });
  // Only the first note shows its text, so a note that has no text to show comes last.
  const notes = [
    ...EffectArray.filter(described, ({note}) => !note.pointerOnly),
    ...EffectArray.filter(described, ({note}) => note.pointerOnly === true),
  ];
  return {
    ...labeled(file),
    complete: isCompleteEditLookup(status, logical, notes),
    notes,
    status,
  } satisfies CodeBriefEditLookup;
});

/** A named file with its path in the worktree, as a citation writes it. */
interface RepositoryFile extends LabeledFile, NamedFile {
  readonly relative: string;
}

/** One call shows the notes and the reverts of at most this number of files each. The next call shows the others. */
const NOTED_FILES_MAXIMUM = 3;

/**
 * The lookups of the named files. A link check in the index comes first, because most files have no memory. A linked file
 * above the maximum gets no lookup. Each file has its own lookup, so a change in one file gives no label to another one.
 */
const lookUpNamedFiles = Effect.fn('contextBrief.lookUpNamedFiles')(function* (
  config: RuntimeConfig,
  reader: ShownNotesReader | undefined,
  files: readonly RepositoryFile[],
) {
  const checked = yield* Effect.forEach(
    EffectRecord.values(EffectArray.groupBy(files, ({worktree}) => worktree.root)),
    group =>
      findLinkedFiles(
        config,
        group[0].worktree.root,
        EffectArray.map(group, ({relative}) => relative),
      ).pipe(
        Effect.catchDefect(Effect.fail),
        Effect.map(({complete, linked}) =>
          EffectArray.map(group, file => ({complete, file, linked: linked.has(file.relative)})),
        ),
        Effect.orElseSucceed(() => EffectArray.map(group, file => ({complete: undefined, file, linked: false}))),
      ),
  ).pipe(Effect.map(EffectArray.flatten));
  const linked = EffectArray.flatMap(checked, ({file, linked}) => (linked ? [file] : []));
  const looked = yield* Effect.forEach(
    EffectArray.take(yield* unseenFirst(config.agentContextHome, reader, linked), NOTED_FILES_MAXIMUM),
    file =>
      lookUpEditNotes(config, file).pipe(
        Effect.catchDefect(Effect.fail),
        Effect.orElseSucceed(() => withoutNotes(file, 'lookup-unavailable')),
      ),
    {concurrency: NOTED_FILES_MAXIMUM},
  );
  const unlinked = EffectArray.flatMap(checked, ({complete, file, linked}) => {
    if (linked) return [];
    const lookup = withoutNotes(file, complete === undefined ? 'lookup-unavailable' : 'no-current-link');
    return [{...lookup, complete: complete === true}];
  });
  return [...looked, ...unlinked];
});

/** A file can stay open after a call tried it. Such files come last, so they do not hide the others. */
const unseenFirst = Effect.fn('contextBrief.unseenFirst')(function* (
  home: string,
  reader: ShownNotesReader | undefined,
  files: readonly RepositoryFile[],
) {
  if (reader === undefined || files.length <= NOTED_FILES_MAXIMUM) return files;
  return yield* openShownNotes(home, reader, 'read').pipe(
    Effect.flatMap(shown =>
      Effect.forEach(files, file => Effect.map(shown.has({kind: 'lines', path: file.path}), seen => ({file, seen}))),
    ),
    Effect.map(marked => [
      ...EffectArray.flatMap(marked, ({file, seen}) => (seen ? [] : [file])),
      ...EffectArray.flatMap(marked, ({file, seen}) => (seen ? [file] : [])),
    ]),
    Effect.orElseSucceed(() => files),
  );
});

/** The host waits for this hook before each edit, so a slow lookup gives up and the edit continues without memory. */
export const CODE_BRIEF_EDIT_HOOK_MILLISECONDS = 8_000;
/** A record that takes longer is not used, and the text is printed. */
const SHOWN_RECORD_TIMEOUT = '1 second';

/** After this number of full notes for reads and shell calls, these calls show one line for each note. */
const READ_FULL_NOTES_MAXIMUM = 10;

/**
 * The hook of Claude Code, Codex and Grok Build. Only this function and `hookFileCall` know the payload and the form of
 * the output.
 */
export const runCodeBriefEditHook = Effect.fn('contextBrief.editHook')(function* (
  config: RuntimeConfig,
  options: {readonly diagnostic?: boolean} = {},
) {
  const payload = yield* readHookPayload({isToolCall: true});
  const call = payload === undefined ? undefined : hookFileCall(payload);
  const {context, notes, statuses} =
    call === undefined
      ? {context: undefined, notes: [], statuses: ['unsupported-event']}
      : yield* deliverCodeBriefEdit(resolveFileCall(config, call));
  if (context !== undefined) {
    const output = payload?.isGrokBuild
      ? {additional_context: context}
      : {hookSpecificOutput: {hookEventName: 'PreToolUse', additionalContext: context}};
    yield* Console.log(JSON.stringify(output));
    yield* recordNoteUse(config.agentContextHome, 'hook', notes);
  }
  if (options.diagnostic)
    yield* Console.error(`threadnote code-brief-hook: ${EffectArray.join(EffectArray.dedupe(statuses), ', ')}`);
});

/** What one call shows for a file. With `pointers`, each note is one line. */
interface ShownParts {
  readonly notes: 'full' | 'none' | 'pointers';
  readonly reverts: boolean;
}

const EVERYTHING: ShownParts = {notes: 'full', reverts: true};
const NOTHING: ShownParts = {notes: 'none', reverts: false};

/** The reverts of each file, by its path. A file is not in it when its Git history was not read. */
type RevertHistories = ReadonlyMap<string, readonly string[]>;

/** The two reads for the files of one call, and the record that decides after them what this call shows. */
interface CodeBriefEditReads<R> {
  /** Gives the parts of each lookup, in the same order. */
  readonly claim: (
    lookups: readonly CodeBriefEditLookup[],
    histories: RevertHistories,
  ) => Effect.Effect<readonly ShownParts[], never, R>;
  readonly files: readonly LabeledFile[];
  /** Only an edit reads them. */
  readonly histories: Effect.Effect<RevertHistories, never, R>;
  readonly memory: Effect.Effect<readonly CodeBriefEditLookup[], unknown, R>;
  readonly tool: ShownTool;
}

/**
 * Runs both reads together inside the limit of the hook, then claims what to show. The status is that of the memory
 * lookup. The context can hold reverts without any memory. A name that a check refuses can throw, for example one with
 * a control character, and that must not end the hook either.
 */
export const deliverCodeBriefEdit = Effect.fn('contextBrief.editDelivery')(function* <R>(
  resolve: Effect.Effect<{readonly status: CodeBriefHookStatus} | CodeBriefEditReads<R>, unknown, R>,
) {
  // Held outside the lookup, so that a memory timeout or failure keeps them.
  const historiesRead = yield* Ref.make<RevertHistories>(new Map());
  const reads = yield* Ref.make<CodeBriefEditReads<R> | undefined>(undefined);
  const outcome = yield* Effect.gen(function* () {
    const resolved = yield* resolve;
    if ('status' in resolved) return resolved.status;
    yield* Ref.set(reads, resolved);
    const memory = resolved.memory.pipe(
      Effect.catchDefect(Effect.fail),
      Effect.orElseSucceed(() => 'lookup-unavailable' as const),
    );
    if (resolved.tool === 'read') return yield* memory;
    const [found] = yield* Effect.all(
      [memory, resolved.histories.pipe(Effect.flatMap(read => Ref.set(historiesRead, read)))],
      {concurrency: 2},
    );
    return found;
  }).pipe(
    Effect.catchDefect(Effect.fail),
    Effect.timeoutOrElse({
      duration: CODE_BRIEF_EDIT_HOOK_MILLISECONDS,
      orElse: () => Effect.succeed('timed-out' as const),
    }),
    Effect.orElseSucceed(() => 'lookup-unavailable' as const),
  );
  const resolved = yield* Ref.get(reads);
  if (resolved === undefined)
    return {context: undefined, notes: [], statuses: typeof outcome === 'string' ? [outcome] : []};
  const lookups =
    typeof outcome === 'string' ? EffectArray.map(resolved.files, file => withoutNotes(file, outcome)) : outcome;
  const histories = yield* Ref.get(historiesRead);
  const parts = yield* resolved.claim(lookups, histories);
  const shown = EffectArray.map(EffectArray.zip(lookups, parts), ([lookup, part]) => {
    const reverts = histories.get(lookup.path) ?? [];
    const text = renderEditText({
      ...(lookup.label === undefined ? {} : {file: lookup.label}),
      full: part.notes === 'full',
      notes: part.notes === 'none' ? [] : EffectArray.map(lookup.notes, ({note}) => note),
      reverts: part.reverts ? reverts : [],
    });
    const hidden = text === undefined && (lookup.notes.length > 0 || (lookup.complete && reverts.length > 0));
    // Too long a text has no second note.
    const notes = EffectArray.flatMap(lookup.notes, ({note, record}) =>
      record !== undefined && text !== undefined && part.notes !== 'none' && EffectString.includes(note.address)(text)
        ? [record]
        : [],
    );
    return {notes, status: hidden ? ('already-shown' as const) : lookup.status, text};
  });
  const texts = EffectArray.flatMap(shown, ({text}) => (text === undefined ? [] : [text]));
  return {
    context: texts.length === 0 ? undefined : EffectArray.join(texts, '\n\n'),
    /** The stored notes that the context shows. */
    notes: EffectArray.flatMap(shown, ({notes}) => notes),
    statuses: EffectArray.map(shown, ({status}) => status),
  };
});

/**
 * Marks what this call shows. A file is done only when nothing can be missing: the lookup is complete and, for an edit,
 * the history was read. Its note lines show once, or again when its notes are not the same ones, and its reverts show
 * once. Without a session or a usable store, the call shows everything.
 */
export const claimEditNotes = Effect.fn('contextBrief.claimEditNotes')(function* (
  home: string,
  reader: ShownNotesReader | undefined,
  tool: ShownTool,
  lookups: readonly CodeBriefEditLookup[],
  histories: RevertHistories,
) {
  const everything = EffectArray.map(lookups, () => EVERYTHING);
  if (reader === undefined) return everything;
  return yield* Effect.gen(function* () {
    const shown = yield* openShownNotes(home, reader, 'create');
    const claimNotes = Effect.fn('contextBrief.claimNotes')(function* ({complete, notes, path}: CodeBriefEditLookup) {
      if (notes.length === 0) {
        // The file stays open. The mark lets the other files of the same command come first in the next call.
        if (!complete) yield* shown.claim({kind: 'lines', path});
        return 'none';
      }
      const best = notes[0];
      const mark = {address: best.storedAddress, kind: 'full'} as const;
      const allowed =
        !best.note.pointerOnly && (tool === 'edit' || (yield* shown.countReadFull()) < READ_FULL_NOTES_MAXIMUM);
      // A note that could not be read shows no text, so it does not count as the whole note.
      const full = allowed && (best.record !== undefined ? yield* shown.claim(mark, tool) : !(yield* shown.has(mark)));
      const lines = yield* shown.claimLines(
        path,
        EffectArray.map(notes, ({storedAddress}) => storedAddress),
      );
      return lines || (best.record !== undefined && full) ? (full ? 'full' : 'pointers') : 'none';
    });
    const parts: ShownParts[] = [];
    // One after the other, so that the first file has the rule of a note that two files share.
    for (const lookup of lookups) {
      const {path} = lookup;
      const reverts = histories.get(path);
      const complete = lookup.complete && (tool === 'read' || reverts !== undefined);
      if ((yield* shown.isDone(tool, path)) || (complete && !(yield* shown.claim({kind: tool, path}))))
        parts.push(NOTHING);
      else
        parts.push({
          notes: yield* claimNotes(lookup),
          reverts: reverts !== undefined && reverts.length > 0 && (yield* shown.claim({kind: 'reverts', path})),
        });
    }
    return parts;
  }).pipe(
    Effect.timeoutOrElse({duration: SHOWN_RECORD_TIMEOUT, orElse: () => Effect.succeed(everything)}),
    Effect.orElseSucceed(() => everything),
  );
});

/** The reverts of the first files of an edit. The other files stay open, so the next call reads their history. */
const readRevertHistories = Effect.fn('contextBrief.readRevertHistories')(function* (files: readonly RepositoryFile[]) {
  const read = yield* Effect.forEach(
    EffectArray.take(files, NOTED_FILES_MAXIMUM),
    ({path, relative, worktree}) =>
      Effect.map(readRevertHistory({cwd: worktree.root, paths: [relative]}), lines =>
        Option.isSome(lines) ? [[path, lines.value] as const] : [],
      ),
    {concurrency: NOTED_FILES_MAXIMUM},
  );
  return new Map(EffectArray.flatten(read));
});

const resolveFileCall = Effect.fn('contextBrief.resolveFileCall')(function* (config: RuntimeConfig, call: FileCall) {
  const path = yield* Path.Path;
  const {files: named, reason} = yield* findNamedFiles(call);
  if (named.length === 0) return {status: reason};
  const open = yield* openFiles(config.agentContextHome, call, named);
  if (open.length === 0) return {status: 'already-shown' as const};
  // The configuration of one worktree can name more Git hooks than that of the session folder.
  const others = EffectArray.flatMap(open, ({worktree}) => (worktree.isSessionWorktree ? [] : [worktree.root]));
  for (const root of EffectArray.dedupe(others)) yield* turnOffConfiguredGitHooks(root);
  const namesOneFile = call.target !== undefined && 'files' in call.target && call.target.files.length === 1;
  const files = EffectArray.map(open, file => {
    const relative = EffectString.replaceAll('\\', '/')(path.relative(file.worktree.root, file.path));
    return {...file, relative, ...(namesOneFile ? {} : {label: relative})};
  });
  return {
    claim: (lookups: readonly CodeBriefEditLookup[], histories: RevertHistories) =>
      claimEditNotes(config.agentContextHome, call.reader, call.tool, lookups, histories),
    files,
    histories: readRevertHistories(files),
    memory: lookUpNamedFiles(config, call.reader, files),
    tool: call.tool,
  };
});
