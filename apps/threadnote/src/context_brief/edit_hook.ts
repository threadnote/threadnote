import {Array as EffectArray, Console, Effect, FileSystem, Option, Path, Ref} from 'effect';
import * as EffectString from 'effect/String';
import {selectContextBriefEditMemories} from '@threadnote/context/memory-evidence';
import type {ContextBriefLogicalResultV1, ContextBriefV1} from '@threadnote/context/types';
import type {MemoryRecord} from '@threadnote/memory/document';
import {isMemoryId, memoryIdentityAlias} from '@threadnote/memory/identity-alias';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {turnOffConfiguredGitHooks} from '../hook_git.js';
import {readHookPayload} from '../hooks.js';
import {readMemoryRecordsByUri} from '../memory/index.js';
import {readRevertHistory} from '../recall/reverts.js';
import {boundedHookId} from '../test_runs/hook.js';
import {openShownNotes, type ShownNotesReader} from '../test_runs/store.js';
import {describeEditNote, renderEditText, type EditMemory, type EditNote} from './edit_note_text.js';
import {resolveEditWorktree} from './edit_worktree.js';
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
  notes: readonly Pick<LinkedEditNote, 'read'>[],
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
    EffectArray.every(notes, ({read}) => read)
  );
}

/** A note and its stored address. The address of the note text can be a short selector. */
interface LinkedEditNote {
  readonly note: EditNote;
  /** False when the stored note could not be read. Its text is then only the excerpt of the brief. */
  readonly read: boolean;
  readonly storedAddress: string;
}

export interface CodeBriefEditLookup {
  /** False when a later lookup can find more, so the file must not count as done. */
  readonly complete: boolean;
  readonly notes: readonly LinkedEditNote[];
  readonly status: CodeBriefHookStatus;
}

const withoutNotes = (status: CodeBriefHookStatus): CodeBriefEditLookup => ({complete: false, notes: [], status});

/** The brief selects and orders the memories. A second read by address gives their text. */
const lookUpEditNotes = Effect.fn('contextBrief.lookUpEditNotes')(function* (
  config: RuntimeConfig,
  file: {readonly callerCwd: string; readonly path: string},
) {
  const {brief, logical} = yield* compileLinkedMemoryBrief(config, file);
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
  const notes = EffectArray.map(linked, ({memory, storedAddress}) => {
    const record = EffectArray.findFirst(records, ({uri}) => uri === storedAddress);
    return {note: describeEditNote(memory, Option.getOrUndefined(record)), read: Option.isSome(record), storedAddress};
  });
  return {
    complete: isCompleteEditLookup(status, logical, notes),
    notes,
    status,
  } satisfies CodeBriefEditLookup;
});

/** The host waits for this hook before each edit, so a slow lookup gives up and the edit continues without memory. */
export const CODE_BRIEF_EDIT_HOOK_MILLISECONDS = 8_000;
/** A record that takes longer is not used, and the text is printed. */
const SHOWN_RECORD_TIMEOUT = '1 second';

/** The Claude Code hook. Only this function knows the names of its payload and the form of its output. */
export const runCodeBriefEditHook = Effect.fn('contextBrief.editHook')(function* (
  config: RuntimeConfig,
  options: {readonly diagnostic?: boolean} = {},
) {
  const payload = yield* readHookPayload();
  const {context, status} =
    payload?.toolName === 'Edit' || payload?.toolName === 'Write'
      ? yield* deliverCodeBriefEdit(
          resolveCodeBriefEdit(config, {
            agentId: payload.agentId,
            cwd: payload.cwd,
            filePath: payload.filePath,
            sessionId: boundedHookId(payload.sessionId),
          }),
        )
      : {context: undefined, status: 'unsupported-event' as const};
  if (context !== undefined) {
    yield* Console.log(JSON.stringify({hookSpecificOutput: {hookEventName: 'PreToolUse', additionalContext: context}}));
  }
  if (options.diagnostic) yield* Console.error(`threadnote code-brief-hook: ${status}`);
});

/** What one call shows. With `pointers`, each note is one line. */
interface ShownParts {
  readonly notes: 'full' | 'none' | 'pointers';
  readonly reverts: boolean;
}

const EVERYTHING: ShownParts = {notes: 'full', reverts: true};
const NOTHING: ShownParts = {notes: 'none', reverts: false};

/** The reverts of a file, or none when the Git history could not be read. */
type RevertHistory = Option.Option<readonly string[]>;

/** The two reads for one file, and the record that decides after them what this call shows. */
interface CodeBriefEditReads<R> {
  readonly claim: (lookup: CodeBriefEditLookup, history: RevertHistory) => Effect.Effect<ShownParts, never, R>;
  readonly history: Effect.Effect<RevertHistory, never, R>;
  readonly memory: Effect.Effect<CodeBriefEditLookup, unknown, R>;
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
  const historyRead = yield* Ref.make<RevertHistory>(Option.none());
  const reads = yield* Ref.make<CodeBriefEditReads<R> | undefined>(undefined);
  const lookup = yield* Effect.gen(function* () {
    const resolved = yield* resolve;
    if ('status' in resolved) return withoutNotes(resolved.status);
    yield* Ref.set(reads, resolved);
    const memory = resolved.memory.pipe(
      Effect.catchDefect(Effect.fail),
      Effect.orElseSucceed(() => withoutNotes('lookup-unavailable')),
    );
    const [outcome] = yield* Effect.all(
      [memory, resolved.history.pipe(Effect.flatMap(lines => Ref.set(historyRead, lines)))],
      {concurrency: 2},
    );
    return outcome;
  }).pipe(
    Effect.catchDefect(Effect.fail),
    Effect.timeoutOrElse({
      duration: CODE_BRIEF_EDIT_HOOK_MILLISECONDS,
      orElse: () => Effect.succeed(withoutNotes('timed-out')),
    }),
    Effect.orElseSucceed(() => withoutNotes('lookup-unavailable')),
  );
  const resolved = yield* Ref.get(reads);
  if (resolved === undefined) return {context: undefined, status: lookup.status};
  const history = yield* Ref.get(historyRead);
  const reverts = Option.getOrElse(history, () => []);
  const shown = yield* resolved.claim(lookup, history);
  const context = renderEditText({
    full: shown.notes === 'full',
    notes: shown.notes === 'none' ? [] : EffectArray.map(lookup.notes, ({note}) => note),
    reverts: shown.reverts ? reverts : [],
  });
  const found = lookup.notes.length + reverts.length > 0;
  return {context, status: context === undefined && found ? ('already-shown' as const) : lookup.status};
});

/**
 * Marks what this call shows. The file is done only when nothing can be missing: the lookup is complete and the history
 * was read. While it stays open, its note lines show once, or again when the best note is new to the agent, and its
 * reverts show once. Without a session or a usable store, the call shows everything.
 */
export const claimEditNotes = Effect.fn('contextBrief.claimEditNotes')(
  function* (
    home: string,
    reader: ShownNotesReader | undefined,
    path: string,
    lookup: CodeBriefEditLookup,
    history: RevertHistory,
  ) {
    if (reader === undefined) return EVERYTHING;
    const shown = yield* openShownNotes(home, reader, 'create');
    const done = {kind: 'edit', path} as const;
    const complete = lookup.complete && Option.isSome(history);
    if (complete ? !(yield* shown.claim(done)) : yield* shown.has(done)) return NOTHING;
    const claimNotes = Effect.fn('contextBrief.claimNotes')(function* (best: LinkedEditNote) {
      const mark = {address: best.storedAddress, kind: 'full'} as const;
      // An excerpt in place of the rule does not count as the whole note.
      const full = best.read ? yield* shown.claim(mark, 'edit') : !(yield* shown.has(mark));
      const lines = complete || (yield* shown.claim({kind: 'lines', path})) || (best.read && full);
      return lines ? (full ? 'full' : 'pointers') : 'none';
    });
    const parts: ShownParts = {
      notes: lookup.notes.length === 0 ? 'none' : yield* claimNotes(lookup.notes[0]),
      reverts: Option.isSome(history) && history.value.length > 0 && (yield* shown.claim({kind: 'reverts', path})),
    };
    return parts;
  },
  Effect.timeoutOrElse({duration: SHOWN_RECORD_TIMEOUT, orElse: () => Effect.succeed(EVERYTHING)}),
  Effect.orElseSucceed(() => EVERYTHING),
);

/** One edit of one agent. */
interface CodeBriefEdit {
  readonly agentId: string | undefined;
  readonly cwd: string | undefined;
  readonly filePath: string | undefined;
  readonly sessionId: string | undefined;
}

const resolveCodeBriefEdit = Effect.fn('contextBrief.resolveEdit')(function* (
  config: RuntimeConfig,
  {agentId, cwd, filePath, sessionId}: CodeBriefEdit,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  if (!cwd || !path.isAbsolute(cwd) || !filePath) return {status: 'invalid-path' as const};
  const requested = path.resolve(cwd, filePath);
  if (!(yield* fs.exists(requested))) return {status: 'invalid-path' as const};
  const file = yield* fs.realPath(requested);
  const reader = sessionId === undefined ? undefined : {sessionId, ...(agentId === undefined ? {} : {agentId})};
  if (reader !== undefined) {
    const done = yield* openShownNotes(config.agentContextHome, reader, 'read').pipe(
      Effect.flatMap(shown => shown.has({kind: 'edit', path: file})),
      Effect.orElseSucceed(() => false),
    );
    if (done) return {status: 'already-shown' as const};
  }
  const worktree = yield* resolveEditWorktree(cwd, file);
  if (worktree === undefined) return {status: 'outside-repository' as const};
  // The configuration of one worktree can name more Git hooks than that of the session folder.
  if (!worktree.isSessionWorktree) yield* turnOffConfiguredGitHooks(worktree.root);
  const relative = EffectString.replaceAll('\\', '/')(path.relative(worktree.root, file));
  return {
    claim: (lookup: CodeBriefEditLookup, history: RevertHistory) =>
      claimEditNotes(config.agentContextHome, reader, file, lookup, history),
    history: readRevertHistory({cwd: worktree.root, paths: [relative]}),
    memory: lookUpEditNotes(config, {callerCwd: worktree.root, path: relative}),
  };
});
