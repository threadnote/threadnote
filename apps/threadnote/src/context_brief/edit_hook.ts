import {Array as EffectArray, Console, Effect, FileSystem, Option, Path, Ref} from 'effect';
import * as EffectString from 'effect/String';
import {selectContextBriefEditMemories} from '@threadnote/context/memory-evidence';
import type {ContextBriefV1} from '@threadnote/context/types';
import type {MemoryRecord} from '@threadnote/memory/document';
import {isMemoryId, memoryIdentityAlias} from '@threadnote/memory/identity-alias';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {turnOffConfiguredGitHooks} from '../hook_git.js';
import {readHookPayload} from '../hooks.js';
import {readMemoryRecordsByUri} from '../memory/index.js';
import {readRecentReverts} from '../recall/reverts.js';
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
const UNFINISHED_CHECKS: readonly string[] = ['graph-stale', 'repository-unavailable', 'validation-error'];

/** Whether a lookup that shows no memory proves that there is none to show. */
export function isCompleteEditLookup(
  gaps: readonly string[],
  memories: readonly {readonly citationReceipts?: readonly {readonly reason: string}[]}[],
): boolean {
  return (
    !EffectArray.some(gaps, gap => UNFINISHED_GAPS.includes(gap)) &&
    !EffectArray.some(memories, memory =>
      EffectArray.some(memory.citationReceipts ?? [], ({reason}) => UNFINISHED_CHECKS.includes(reason)),
    )
  );
}

/** A note and its stored address. The address of the note text can be a short selector. */
interface LinkedEditNote {
  readonly note: EditNote;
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
  return {
    complete:
      status === 'delivered' ||
      (status !== 'lookup-unavailable' && logical !== undefined && isCompleteEditLookup(logical.coverage.gaps, found)),
    notes: EffectArray.map(linked, ({memory, storedAddress}) => ({
      note: describeEditNote(
        memory,
        Option.getOrUndefined(EffectArray.findFirst(records, record => record.uri === storedAddress)),
      ),
      storedAddress,
    })),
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

/** What one call can show, or undefined when a parallel call shows it. */
type ShownPart = {readonly full: boolean} | undefined;

/** The two reads for one file, and the record that decides after them what this call shows. */
interface CodeBriefEditReads<M, H, S> {
  readonly claim: (lookup: CodeBriefEditLookup) => Effect.Effect<ShownPart, never, S>;
  readonly history: Effect.Effect<readonly string[], never, H>;
  readonly memory: Effect.Effect<CodeBriefEditLookup, unknown, M>;
}

/**
 * Runs both reads together inside the limit of the hook, then claims what to show. The status is that of the memory
 * lookup. The context can hold reverts without any memory.
 */
export const deliverCodeBriefEdit = Effect.fn('contextBrief.editDelivery')(function* <E, R, M, H, S>(
  resolve: Effect.Effect<{readonly status: CodeBriefHookStatus} | CodeBriefEditReads<M, H, S>, E, R>,
) {
  // Held outside the lookup, so that a memory timeout or failure keeps them.
  const reverts = yield* Ref.make<readonly string[]>([]);
  const reads = yield* Ref.make<CodeBriefEditReads<M, H, S> | undefined>(undefined);
  const lookup = yield* Effect.gen(function* () {
    const resolved = yield* resolve;
    if ('status' in resolved) return withoutNotes(resolved.status);
    yield* Ref.set(reads, resolved);
    const memory = resolved.memory.pipe(Effect.orElseSucceed(() => withoutNotes('lookup-unavailable')));
    const history = resolved.history.pipe(Effect.flatMap(lines => Ref.set(reverts, lines)));
    const [outcome] = yield* Effect.all([memory, history], {concurrency: 2});
    return outcome;
  }).pipe(
    Effect.timeoutOrElse({
      duration: CODE_BRIEF_EDIT_HOOK_MILLISECONDS,
      orElse: () => Effect.succeed(withoutNotes('timed-out')),
    }),
    Effect.orElseSucceed(() => withoutNotes('lookup-unavailable')),
  );
  const resolved = yield* Ref.get(reads);
  if (resolved === undefined) return {context: undefined, status: lookup.status};
  const shown = yield* resolved.claim(lookup);
  if (shown === undefined) return {context: undefined, status: 'already-shown' as const};
  return {
    context: renderEditText({
      full: shown.full,
      notes: EffectArray.map(lookup.notes, ({note}) => note),
      reverts: yield* Ref.get(reverts),
    }),
    status: lookup.status,
  };
});

/** Marks the file and its best note. Without a session or a usable store, the call shows everything. */
export const claimEditNotes = Effect.fn('contextBrief.claimEditNotes')(
  function* (home: string, reader: ShownNotesReader | undefined, path: string, lookup: CodeBriefEditLookup) {
    if (reader === undefined || (!lookup.complete && lookup.notes.length === 0)) return {full: true};
    const shown = yield* openShownNotes(home, reader, 'create');
    if (lookup.complete && !(yield* shown.claim({kind: 'edit', path}))) return undefined;
    if (lookup.notes.length === 0) return {full: true};
    return {full: yield* shown.claim({address: lookup.notes[0].storedAddress, kind: 'full'}, 'edit')};
  },
  Effect.timeoutOrElse({duration: SHOWN_RECORD_TIMEOUT, orElse: () => Effect.succeed<ShownPart>({full: true})}),
  Effect.orElseSucceed((): ShownPart => ({full: true})),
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
    claim: (lookup: CodeBriefEditLookup) => claimEditNotes(config.agentContextHome, reader, file, lookup),
    history: readRecentReverts({cwd: worktree.root, paths: [relative]}),
    memory: lookUpEditNotes(config, {callerCwd: worktree.root, path: relative}),
  };
});
