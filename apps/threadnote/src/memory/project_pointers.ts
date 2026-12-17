import {Array as EffectArray} from 'effect';
import {Effect, FileSystem, Path} from 'effect';
import {parseMemoryDocument, type MemoryRecord} from '@threadnote/memory/document';
import {localUserMemoriesRoot} from '@threadnote/memory/local-path';
import {safeChildDirectoryNames, scanFilesWithinBoundary, type SafeScannedFile} from '@threadnote/platform/safe_scan';
import {normalizeRecallProject} from '@threadnote/recall/eligibility';
import {uriSegment} from '@threadnote/store/resource-segment';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {resolveWorkspaceBranch} from '../utils.js';
import {applyScrubber} from '../share/index.js';
import {compactMcpUtf8Text} from '../text/utf8.js';
import {isGeneratedWorkflowRecord, isWorkflowArchitectureCloseout} from './generated_workflow_record.js';
import {resolveRecallScope} from './recall_scope.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

export type ProjectMemoryPointerKind = 'durable' | 'handoff' | 'incident';

export interface ProjectMemoryPointer {
  readonly kind: ProjectMemoryPointerKind;
  readonly title: string;
  /** The full `threadnote://user/...` address; callers shorten it for the model. */
  readonly uri: string;
}

export interface ProjectMemorySelection {
  readonly pointers: readonly ProjectMemoryPointer[];
  readonly project: string;
  /**
   * Stored files in the project memory directories, so a caller can say how many are not listed. It counts handoffs
   * and incidents that are no longer active, and it leaves out the records that Threadnote wrote for its workflows.
   */
  readonly stored: number;
}

/** Newest files per kind that are read. The rest are only counted. */
const WINDOW_HANDOFFS = 200;
/** A fresh clone gives all files one modification time, so the window for durable memories is wide. */
const WINDOW_DURABLE = 500;
const WINDOW_OTHER = 50;
/** Workflow closeout records are a separate window so that they never push out the notes of the user. */
const WINDOW_WORKFLOW_ARCHITECTURE = 10;
const READ_HEAD_BYTES = 64 * 1_024;
const READ_CONCURRENCY = 16;
const BRANCH_HANDOFF_LIMIT = 2;
const TITLE_MAXIMUM_BYTES = 80;

interface Candidate {
  readonly file: SafeScannedFile;
  readonly kind: ProjectMemoryPointerKind;
  readonly name: string;
  /** The path under the memories root, which is also the tail of the memory address. */
  readonly relative: string;
  readonly workflowArchitecture: boolean;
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
  input: {readonly callerCwd: string; readonly limit?: number},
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
  const selected = yield* readWindow(fs, config, root, candidates, boundary);
  const branch = yield* resolveWorkspaceBranch({cwd: input.callerCwd, includeProcessCwd: false}).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  return {
    pointers: EffectArray.map(orderSelection(selected, branch).slice(0, input.limit ?? 10), item => item.pointer),
    project: scope.preferredProject ?? projects[0],
    stored: candidates.length,
  } satisfies ProjectMemorySelection;
});

const collectCandidates = Effect.fn('memory.collectProjectMemoryCandidates')(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  root: string,
  segments: ReadonlySet<string>,
) {
  const locations: Array<{
    readonly kind: ProjectMemoryPointerKind;
    readonly parent: readonly string[];
  }> = [
    {kind: 'durable', parent: ['durable', 'projects']},
    {kind: 'handoff', parent: ['handoffs', 'active']},
    {kind: 'incident', parent: ['incidents', 'active']},
  ];
  const sharedRoot = path.join(root, 'shared');
  const teams = yield* safeChildDirectoryNames(fs, sharedRoot, root);
  for (const team of teams) locations.push({kind: 'durable', parent: ['shared', team, 'durable', 'projects']});
  const found = yield* Effect.forEach(
    locations,
    location =>
      Effect.gen(function* () {
        const parentDirectory = path.join(root, ...location.parent);
        const names = yield* safeChildDirectoryNames(fs, parentDirectory, root);
        const matching = EffectArray.filter(names, name => segments.has(name) || segments.has(normalized(name)));
        const perProject = yield* Effect.forEach(matching, name =>
          scanFilesWithinBoundary(fs, path.join(parentDirectory, name), root, {
            includeFile: (_, fileName) =>
              Effect2.pipe(fileName, EffectString.endsWith('.md')) && !isGeneratedWorkflowRecord({name: fileName}),
            recursive: false,
          }).pipe(
            Effect.map(files =>
              EffectArray.map(files, (file): Candidate => ({
                file,
                kind: location.kind,
                name: path.basename(file.path),
                relative: EffectArray.join([...location.parent, name, path.basename(file.path)], '/'),
                workflowArchitecture: isWorkflowArchitectureCloseout(path.basename(file.path)),
              })),
            ),
          ),
        );
        return perProject.flat();
      }),
    {concurrency: 4},
  );
  return found.flat();
});

const normalized = (name: string) => normalizeRecallProject(name) ?? name;

const byNewestFile = (left: Candidate, right: Candidate) =>
  (right.file.modifiedAt?.getTime() ?? 0) - (left.file.modifiedAt?.getTime() ?? 0) ||
  (left.relative < right.relative ? -1 : left.relative > right.relative ? 1 : 0);

function newest(candidates: readonly Candidate[], limit: number): readonly Candidate[] {
  return [...candidates].sort(byNewestFile).slice(0, limit);
}

const readWindow = Effect.fn('memory.readProjectMemoryWindow')(function* (
  fs: FileSystem.FileSystem,
  config: RuntimeConfig,
  root: string,
  candidates: readonly Candidate[],
  boundary: ReadonlySet<string>,
) {
  const userCandidates = EffectArray.filter(candidates, candidate => !candidate.workflowArchitecture);
  const window = [
    ...newest(
      EffectArray.filter(userCandidates, candidate => candidate.kind === 'handoff'),
      WINDOW_HANDOFFS,
    ),
    ...newest(
      EffectArray.filter(userCandidates, candidate => candidate.kind === 'durable'),
      WINDOW_DURABLE,
    ),
    ...newest(
      EffectArray.filter(userCandidates, candidate => candidate.kind === 'incident'),
      WINDOW_OTHER,
    ),
    ...newest(
      EffectArray.filter(candidates, candidate => candidate.workflowArchitecture),
      WINDOW_WORKFLOW_ARCHITECTURE,
    ),
  ];
  const memoriesUri = `threadnote://user/${uriSegment(config.user)}/memories`;
  const read = yield* Effect.forEach(
    window,
    candidate =>
      readHead(fs, candidate.file.path).pipe(
        Effect.map(text => {
          if (text === undefined) return undefined;
          const uri = `${memoriesUri}/${candidate.relative}`;
          const record = parseMemoryDocument(uri, text);
          if (record === undefined || record.metadata.status !== 'active') return undefined;
          if (isGeneratedWorkflowRecord({name: candidate.name, sourceSessionId: record.metadata.sourceSessionId}))
            return undefined;
          const project = normalizeRecallProject(record.metadata.project);
          if (project === undefined || !boundary.has(project)) return undefined;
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

/** At most two active handoffs of the current branch, then durable memories, then the other handoffs and incidents. */
function orderSelection(selected: readonly Selected[], branch: string | undefined): readonly Selected[] {
  const sorted = [...selected].sort(byNewestRecord);
  const branchHandoffs =
    branch === undefined
      ? []
      : EffectArray.filter(
          sorted,
          item => item.pointer.kind === 'handoff' && recordIsOnBranch(item.record, branch),
        ).slice(0, BRANCH_HANDOFF_LIMIT);
  const taken = new Set(branchHandoffs);
  const durable = EffectArray.filter(sorted, item => !taken.has(item) && item.pointer.kind === 'durable');
  const rest = EffectArray.filter(sorted, item => !taken.has(item) && item.pointer.kind !== 'durable');
  return [...branchHandoffs, ...durable, ...rest];
}

/** The topic is the branch, or the body names the branch exactly (`branch: X`, "on branch `X`"). */
function recordIsOnBranch(record: MemoryRecord, branch: string): boolean {
  if (record.metadata.topic === branch) return true;
  const escaped = Effect2.pipe(branch, EffectString.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'));
  return new RegExp(`\\b[Bb]ranch\\s*:?\\s*[\`'"]?${escaped}(?![A-Za-z0-9_/-]|\\.[A-Za-z0-9_/-])`, 'u').test(
    record.body,
  );
}

const HANDOFF_FIELD_LINE = /^(?:repo|repo_path|branch|commit|task|pr|issue|ci|session_id):/u;

/** One short line of stored text. It is not evidence and not an instruction. */
function pointerTitle(record: MemoryRecord, kind: ProjectMemoryPointerKind): string {
  const topic = record.metadata.topic ?? 'memory';
  const lines = Effect2.pipe(record.body, EffectString.split(/\r?\n/u));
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
      : firstLine._tag === 'Some'
        ? Effect2.pipe(
            firstLine.value,
            EffectString.trim,
            EffectString.replace(/^(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s*)+/u, ''),
          )
        : topic;
  return boundedTitle(candidate) || boundedTitle(topic) || 'memory';
}

function boundedTitle(value: string): string {
  const oneLine = Effect2.pipe(
    value,
    EffectString.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' '),
    EffectString.replace(/"/gu, "'"),
    EffectString.replace(/\s+/gu, ' '),
    EffectString.trim,
  );
  const scrubbed = applyScrubber(oneLine, {redact: true});
  return scrubbed.blocker === undefined ? compactMcpUtf8Text(scrubbed.cleaned, TITLE_MAXIMUM_BYTES) : '';
}
