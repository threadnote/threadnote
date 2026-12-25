import {Array as EffectArray} from 'effect';
import {Clock, Effect, FileSystem, Path} from 'effect';
import {parseMemoryDocument, type MemoryRecord} from '@threadnote/memory/document';
import {isSystemMemoryName, localUserMemoriesRoot} from '@threadnote/memory/local-path';
import {isWorkflowCloseout} from '@threadnote/memory/workflow-record';
import {safeChildDirectoryNames, scanFilesWithinBoundary, type SafeScannedFile} from '@threadnote/platform/safe_scan';
import {normalizeRecallProject} from '@threadnote/recall/eligibility';
import {uriSegment} from '@threadnote/store/resource-segment';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {canonicalResourceUri} from '@threadnote/store/resource-id';
import {redactPrivateKeys, redactSensitiveText} from '@threadnote/platform/scrubber';
import {compactPersonalMemoryReferences} from '../mcp/server/common.js';
import {resolveWorkspaceBranch, resolveWorkspaceRepoName} from '../utils.js';
import {applyScrubber} from '../share/index.js';
import {compactMcpUtf8Text} from '../text/utf8.js';
import {isGeneratedWorkflowRecord, WORKFLOW_NAME_PREFIX} from './generated_workflow_record.js';
import {resolveRecallScope} from './recall_scope.js';
import * as EffectString from 'effect/String';
import * as EffectRecord from 'effect/Record';
import * as Effect2 from 'effect';

export type ProjectMemoryPointerKind = 'durable' | 'handoff' | 'incident';

export interface ProjectMemoryPointer {
  readonly kind: ProjectMemoryPointerKind;
  readonly title: string;
  /** The full `threadnote://user/...` address; callers shorten it for the model. */
  readonly uri: string;
}

export interface ProjectMemorySelection {
  /** Eligible active memories that were read, so a caller knows whether more exist than it lists. */
  readonly available: number;
  /** The addresses of the active handoffs of the current branch, the newest first. */
  readonly branchHandoffs?: readonly string[];
  /** The same for the branches that the task names. */
  readonly namedBranchHandoffs?: readonly string[];
  readonly pointers: readonly ProjectMemoryPointer[];
  readonly project: string;
}

/**
 * Newest files that are read per group; the rest are not. A fresh clone gives all files one modification time, so
 * the durable window is wide. Files with a `workflow-` name have their own window, so they cannot fill the others.
 */
const WINDOWS = {durable: 500, handoff: 200, incident: 50, workflow: 200} as const;
const READ_HEAD_BYTES = 64 * 1_024;
const READ_CONCURRENCY = 16;
const BRANCH_HANDOFF_LIMIT = 2;
const TITLE_MAXIMUM_BYTES = 80;

interface Candidate {
  readonly file: SafeScannedFile;
  readonly kind: ProjectMemoryPointerKind;
  readonly name: string;
  /** The path segments under the memories root. */
  readonly segments: readonly string[];
}

interface Selected {
  readonly pointer: ProjectMemoryPointer;
  readonly record: MemoryRecord;
  readonly time: number;
}

/**
 * The newest active project memories that the stored files of this checkout hold, as short pointers. It reads storage,
 * not the recall index, so it works before any index exists and never depends on the words of a query. It uses the
 * project boundary of recall (repository name and configured checkout projects). Memories without a project and
 * memories of other projects are never listed. One unreadable file never fails the selection.
 */
export const selectProjectMemoryPointers = Effect.fn('memory.selectProjectMemoryPointers')(function* (
  config: RuntimeConfig,
  input: {readonly callerCwd: string; readonly limit?: number; readonly task?: string},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* resolveRecallScope(config, {
    callerCwd: input.callerCwd,
    inferScope: true,
    query: 'project memory',
  });
  const projects =
    scope.eligibility.kind === 'candidate-policy' &&
    scope.eligibility.projects.mode === 'allow-projects-and-projectless'
      ? scope.eligibility.projects.projects
      : [];
  if (projects.length === 0) return undefined;
  const boundary = new Set(projects);
  const segments = new Set(
    EffectArray.flatMap(projects, project => [uriSegment(project), normalizeRecallProject(project) ?? project]),
  );
  const root = yield* localUserMemoriesRoot(config);
  const candidates = yield* collectCandidates(fs, path, root, segments);
  const now = yield* Clock.currentTimeMillis;
  const selected = yield* readWindow(fs, config, candidates, boundary, now);
  const branch = yield* resolveWorkspaceBranch({cwd: input.callerCwd, includeProcessCwd: false}).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  // The repository names the project; a manifest project that the words of a query match must not.
  const repository = yield* resolveWorkspaceRepoName({cwd: input.callerCwd, includeProcessCwd: false}).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  const ordered = orderSelection(selected, branch);
  return {
    available: selected.length,
    branchHandoffs: EffectArray.map(ordered.branchHandoffs, item => item.pointer.uri),
    namedBranchHandoffs: EffectArray.map(
      handoffsOfBranches(selected, branchesNamedIn(input.task ?? '')),
      item => item.pointer.uri,
    ),
    pointers: EffectArray.map(ordered.items.slice(0, input.limit ?? 10), item => item.pointer),
    project: withoutControlCharacters(repository ?? projects[0]),
  } satisfies ProjectMemorySelection;
});

/** The pointer line for the hook and for `context_brief`: kind, title and the short `memories/` address. */
export function renderProjectMemoryPointer(pointer: ProjectMemoryPointer, user: string): string {
  return `- [unread] ${pointer.kind} "${pointer.title}" — ${compactPersonalMemoryReferences(pointer.uri, user)}`;
}

/** The note that says more memories exist than the caller lists. It is empty when the caller lists all of them. */
export function projectMemoryMoreNote(selection: ProjectMemorySelection, listed: number): readonly string[] {
  return selection.available > listed ? ['More are stored; `recall_context` searches them.'] : [];
}

/** Removes control, format and line separator characters; they can start a new line or hide text. */
export function withoutControlCharacters(value: string): string {
  return Effect2.pipe(value, EffectString.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ''));
}

const collectCandidates = Effect.fn('memory.collectProjectMemoryCandidates')(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  root: string,
  segments: ReadonlySet<string>,
) {
  const teams = yield* safeChildDirectoryNames(fs, path.join(root, 'shared'), root);
  const locations: ReadonlyArray<{readonly kind: ProjectMemoryPointerKind; readonly parent: readonly string[]}> = [
    {kind: 'durable', parent: ['durable', 'projects']},
    {kind: 'handoff', parent: ['handoffs', 'active']},
    {kind: 'incident', parent: ['incidents', 'active']},
    ...EffectArray.map(
      EffectArray.filter(teams, team => !EffectString.startsWith('.')(team)),
      team => ({kind: 'durable' as const, parent: ['shared', team, 'durable', 'projects']}),
    ),
  ];
  const found = yield* Effect.forEach(
    locations,
    location =>
      Effect.gen(function* () {
        const parentDirectory = path.join(root, ...location.parent);
        const names = yield* safeChildDirectoryNames(fs, parentDirectory, root);
        const matching = EffectArray.filter(
          names,
          name => segments.has(name) || segments.has(normalizeRecallProject(name) ?? name),
        );
        const perProject = yield* Effect.forEach(matching, project =>
          scanFilesWithinBoundary(fs, path.join(parentDirectory, project), root, {
            includeFile: (_, fileName) =>
              !isSystemMemoryName(fileName) && Effect2.pipe(fileName, EffectString.endsWith('.md')),
            recursive: false,
          }).pipe(
            Effect.map(files =>
              EffectArray.map(files, (file): Candidate => {
                const name = path.basename(file.path);
                return {file, kind: location.kind, name, segments: [...location.parent, project, name]};
              }),
            ),
          ),
        );
        return perProject.flat();
      }),
    {concurrency: 4},
  );
  return found.flat();
});

const byNewestFile = (left: Candidate, right: Candidate) =>
  (right.file.modifiedAt?.getTime() ?? 0) - (left.file.modifiedAt?.getTime() ?? 0) ||
  (left.name < right.name ? -1 : left.name > right.name ? 1 : 0);

function newest(candidates: readonly Candidate[], limit: number): readonly Candidate[] {
  return [...candidates].sort(byNewestFile).slice(0, limit);
}

const windowOf = (candidate: Candidate): keyof typeof WINDOWS =>
  Effect2.pipe(candidate.name, EffectString.startsWith(WORKFLOW_NAME_PREFIX)) ? 'workflow' : candidate.kind;

/** The address, built as recall builds it: encoded segments. A name that is not a portable segment is skipped. */
function memoryAddress(user: string, segments: readonly string[]): string | undefined {
  try {
    return canonicalResourceUri('user', [
      uriSegment(user),
      'memories',
      ...EffectArray.map(segments, segment => Effect2.pipe(segment, EffectString.normalize('NFC'))),
    ]);
  } catch {
    return undefined;
  }
}

const readWindow = Effect.fn('memory.readProjectMemoryWindow')(function* (
  fs: FileSystem.FileSystem,
  config: RuntimeConfig,
  candidates: readonly Candidate[],
  boundary: ReadonlySet<string>,
  now: number,
) {
  const window = EffectArray.flatMap(EffectRecord.toEntries(WINDOWS), ([group, limit]) =>
    newest(
      EffectArray.filter(candidates, candidate => windowOf(candidate) === group),
      limit,
    ),
  );
  const read = yield* Effect.forEach(
    window,
    candidate =>
      readHead(fs, candidate.file.path).pipe(
        Effect.map(text => {
          const uri = text === undefined ? undefined : memoryAddress(config.user, candidate.segments);
          const record = uri === undefined || text === undefined ? undefined : parseMemoryDocument(uri, text);
          if (uri === undefined || record === undefined || record.metadata.status !== 'active') return undefined;
          const {project, sourceAgentClient, validFrom, validTo} = record.metadata;
          const outsideValidity =
            (validTo !== undefined && now > Date.parse(validTo)) ||
            (validFrom !== undefined && now < Date.parse(validFrom));
          const generated = isGeneratedWorkflowRecord({name: candidate.name, sourceAgentClient});
          const normalizedProject = normalizeRecallProject(project);
          if (outsideValidity || generated || normalizedProject === undefined || !boundary.has(normalizedProject))
            return undefined;
          return {
            pointer: {kind: candidate.kind, title: pointerTitle(record, candidate.kind), uri},
            record,
            time: recordTime(record),
          } satisfies Selected;
        }),
        Effect.orElseSucceed(() => undefined),
      ),
    {concurrency: READ_CONCURRENCY},
  );
  return EffectArray.filter(read, (item): item is Selected => item !== undefined);
});

/** The first bytes of one file. A long note costs no more than a short one. */
const readHead = (fs: FileSystem.FileSystem, file: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* fs.open(file, {flag: 'r'});
      const bytes = yield* handle.readAlloc(READ_HEAD_BYTES);
      return bytes._tag === 'Some' ? new TextDecoder().decode(bytes.value) : undefined;
    }),
  );

function recordTime(record: MemoryRecord): number {
  const time = Date.parse(record.metadata.updatedAt ?? record.metadata.timestamp);
  return Number.isNaN(time) ? 0 : time;
}

const byNewestRecord = (left: Selected, right: Selected) =>
  right.time - left.time || (left.pointer.uri < right.pointer.uri ? -1 : left.pointer.uri > right.pointer.uri ? 1 : 0);

/** The newest first. */
const handoffsOfBranches = (selected: readonly Selected[], branches: readonly (string | undefined)[]) =>
  EffectArray.filter(
    selected,
    item => item.pointer.kind === 'handoff' && EffectArray.some(branches, branch => isOnBranch(item.record, branch)),
  ).sort(byNewestRecord);

/**
 * At most two active handoffs of the current branch, then durable memories, then the other handoffs and incidents. The
 * reports of finished workflows come last: they are many, and they hold no rule.
 */
function orderSelection(selected: readonly Selected[], branch: string | undefined) {
  const sorted = [...selected].sort(byNewestRecord);
  const branchHandoffs = handoffsOfBranches(selected, [branch]);
  const first = branchHandoffs.slice(0, BRANCH_HANDOFF_LIMIT);
  const taken = new Set(first);
  const groupOf = ({pointer, record}: Selected) =>
    isWorkflowCloseout(record.metadata) ? 2 : pointer.kind === 'durable' ? 0 : 1;
  const others = EffectArray.filter(sorted, item => !taken.has(item));
  return {
    branchHandoffs,
    items: [...first, ...others.sort((left, right) => groupOf(left) - groupOf(right))],
  };
}

/** With a detached HEAD there is no branch, and a save records none. Only older handoffs name their branch in the text. */
function isOnBranch(record: MemoryRecord, branch: string | undefined): boolean {
  const {sourceBranch} = record.metadata;
  if (sourceBranch !== undefined) return sourceBranch === branch;
  return branch === undefined ? !NAMED_BRANCH_LINE.test(record.body) : recordIsOnBranch(record, branch);
}

/** The words of a task that can be a branch: with a slash, or a name such as `fix-3` next to the word "branch". */
export function branchesNamedIn(task: string): readonly string[] {
  const words = EffectArray.map(
    Effect2.pipe(task, EffectString.replace(/[*`'"(]/gu, ''), EffectString.split(/\s+/u)),
    withoutClosingPunctuation,
  );
  const isLabel = (word: string | undefined) => word !== undefined && EffectString.toLowerCase(word) === 'branch';
  return EffectArray.filter(
    words,
    (word, index) =>
      EffectString.includes('/')(word) ||
      (/[-_.\d]/u.test(word) && (isLabel(words[index - 1]) || isLabel(words[index + 1]))),
  );
}

const BRANCH_VALUE_ENDINGS = new Set(['.', ',', ';', ':', '!', '?', ')', ']']);

/** Removes closing punctuation from the end, one character at a time, so a long token costs linear time. */
function withoutClosingPunctuation(token: string): string {
  let end = token.length;
  while (end > 0 && BRANCH_VALUE_ENDINGS.has(Effect2.pipe(token, EffectString.slice(end - 1, end)))) end -= 1;
  return Effect2.pipe(token, EffectString.slice(0, end));
}

/**
 * The topic is the branch, or a line says "branch X" (with or without a colon) at its start, after a sentence end or
 * a label word (`on`, `current`, `State:`). X is the next word, compared exactly after quotes, `*`, backticks and
 * closing punctuation are removed. "Merged into branch X" does not count. One pass over the words of each line.
 */
export function recordIsOnBranch(
  record: {readonly body: string; readonly metadata: {readonly topic?: string}},
  branch: string,
): boolean {
  if (record.metadata.topic === branch) return true;
  return EffectArray.some(Effect2.pipe(record.body, EffectString.split(/\r?\n/u)), line => {
    const words = EffectArray.filter(
      Effect2.pipe(line, EffectString.replace(/[*`'"]/gu, ''), EffectString.split(/\s+/u)),
      word => word !== '',
    );
    return EffectArray.some(words, (word, index) => {
      const label = Effect2.pipe(word, EffectString.toLowerCase);
      if (label !== 'branch' && label !== 'branch:') return false;
      const previous = index === 0 ? undefined : Effect2.pipe(words[index - 1], EffectString.toLowerCase);
      const atStart =
        previous === undefined ||
        previous === 'on' ||
        previous === 'current' ||
        previous === '-' ||
        previous === '+' ||
        BRANCH_VALUE_ENDINGS.has(Effect2.pipe(previous, EffectString.slice(-1)));
      const valueIndex = label === 'branch' && words[index + 1] === ':' ? index + 2 : index + 1;
      const value = words[valueIndex];
      return atStart && value !== undefined && withoutClosingPunctuation(value) === branch;
    });
  });
}

/** A line with a branch name. `threadnote handoff` writes `unknown` with a detached HEAD, and people write other words. */
const NAMED_BRANCH_LINE = /^[ \t>*+-]*branch[ \t*]*:[ \t*`]*(?!\(|(?:unknown|detached|none|head)\b)[^\s*`]/imu;

const HANDOFF_FIELD_LINE = /^(?:repo|repo_path|branch|commit|task|pr|issue|ci|session_id):/u;

/** The first section of the text that `threadnote handoff` writes. It has no summary line. */
const GENERATED_HANDOFF_SECTION = 'files_touched:';

/** One short line of stored text. It is not evidence and not an instruction. */
export function pointerTitle(record: MemoryRecord, kind: ProjectMemoryPointerKind): string {
  const topic = record.metadata.topic ?? 'memory';
  // One line of a private key has no known form, so keys go before the split.
  const lines = Effect2.pipe(redactPrivateKeys(record.body), EffectString.split(/\r?\n/u));
  const task =
    kind === 'handoff'
      ? EffectArray.findFirst(lines, line => /^task:/u.test(Effect2.pipe(line, EffectString.trim)))
      : undefined;
  const taskText =
    task?._tag === 'Some'
      ? Effect2.pipe(task.value, EffectString.trim, EffectString.replace(/^task:\s*/u, ''))
      : undefined;
  const firstLine = EffectArray.findFirst(lines, line => {
    const text = Effect2.pipe(line, EffectString.trim);
    return text !== '' && !(kind === 'handoff' && HANDOFF_FIELD_LINE.test(text));
  });
  const candidate =
    taskText !== undefined && taskText !== '' && Effect2.pipe(taskText, EffectString.toLowerCase) !== 'unspecified'
      ? taskText
      : firstLine._tag === 'Some' &&
          !(kind === 'handoff' && EffectString.trim(firstLine.value) === GENERATED_HANDOFF_SECTION)
        ? Effect2.pipe(
            firstLine.value,
            EffectString.trim,
            EffectString.replace(/^(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s*)+/u, ''),
          )
        : topic;
  return boundedTitle(candidate) || boundedTitle(topic) || 'memory';
}

/** Redacts secrets that the shared redaction and the scrubber know. `undefined` when the scrubber blocks the text. */
export function redactedText(text: string): string | undefined {
  const scrubbed = applyScrubber(redactSensitiveText(text), {redact: true});
  return scrubbed.blocker === undefined ? scrubbed.cleaned : undefined;
}

/**
 * Redaction runs on the original text and again after the characters that can hide or split a secret are removed:
 * line breaks, tabs and line separators become a space; other control, format (zero-width, bidi) characters go.
 */
function boundedTitle(value: string): string {
  const first = redactedText(value);
  if (first === undefined) return '';
  const flat = Effect2.pipe(
    first,
    EffectString.replace(/[\r\n\t\p{Zl}\p{Zp}]+/gu, ' '),
    withoutControlCharacters,
    EffectString.replace(/"/gu, "'"),
    EffectString.replace(/\s+/gu, ' '),
    EffectString.trim,
  );
  const second = redactedText(flat);
  return second === undefined ? '' : compactMcpUtf8Text(second, TITLE_MAXIMUM_BYTES);
}
