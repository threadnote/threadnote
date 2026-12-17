import {Array as EffectArray, Clock, Effect, FileSystem, Path, Schema} from 'effect';
import * as EffectString from 'effect/String';
import {extendContextBriefDeadlines, type ContextBriefDeadlines} from '@threadnote/context/compiler';
import {contextBriefTaskPaths, readContextBriefLexicalEvidence} from '@threadnote/context/lexical_evidence';
import {retrieveContextBriefGraphEvidence, type ContextBriefGraphReadBudget} from '@threadnote/context/graph/evidence';
import type {ContextBriefLexicalEvidenceV1, ContextBriefPlanV1, ContextBriefScopeV1} from '@threadnote/context/types';
import {
  selectCodeGraphScopeProject,
  type CodeGraphScopeEvidence,
  type CodeGraphScopeEvidenceTier,
  type CodeGraphScopeRepository,
} from '@threadnote/graph/scope/selection';
import {graphProjectOfMemoryName, requestedCodeGraphProjectName} from '@threadnote/graph/scope/routing';
import {CommandExecutor} from '@threadnote/platform/command';
import {
  isReadCleanupUnconfirmed,
  ReadDeadlineExceeded,
  withinReadDeadline,
  type ReadDeadline,
} from '@threadnote/platform/read_deadline';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {readSeedManifest} from '@threadnote/workspace/manifest';
import {resolvePrefinishBase} from '../context_check/prefinish.js';

const TASK_PATHS_INCOMPLETE = 'The check of the paths in the task against your changes did not finish.';
const TEXT_SEARCH_INCOMPLETE = 'The text search for the task did not finish, so it could not select a project.';

/** A code ref names a path, with or without a symbol. A graph node id names no path before a project is open. */
const codeRefEvidence = (repository: CodeGraphScopeRepository, codeRefs: readonly string[]): CodeGraphScopeEvidence => {
  const located = EffectArray.map(codeRefs, ref => ({
    ref,
    path: EffectString.startsWith('cgs_')(ref)
      ? undefined
      : repository.relative(EffectString.replace(/#.*$/u, '')(ref)),
  }));
  return {
    paths: EffectArray.flatMap(located, ({path}) => (path === undefined ? [] : [path])),
    unresolved: EffectArray.flatMap(located, ({path, ref}) => (path === undefined ? [ref] : [])),
  };
};

/** Prose such as `client/server` looks like a path, so only a file of the checkout or of its diff is evidence. */
const taskPathEvidence = Effect.fn('contextBrief.taskPathEvidence')(function* (
  repository: CodeGraphScopeRepository,
  task: string,
  readDeadline: ReadDeadline,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const written = EffectArray.dedupe(
    EffectArray.flatMap(contextBriefTaskPaths(task), word => {
      const relative = repository.relative(EffectString.replace(/#.*$/u, '')(word));
      return relative === undefined ? [] : [relative];
    }),
  );
  const existing = yield* Effect.filter(written, candidate =>
    fs.exists(path.join(repository.root, candidate)).pipe(Effect.orElseSucceed(() => false)),
  );
  const missing = EffectArray.filter(written, candidate => !existing.includes(candidate));
  if (missing.length === 0) return {paths: existing};
  const changed = yield* withinReadDeadline(readDeadline, changedTaskPaths(repository.root, missing)).pipe(
    Effect.catchIf(Schema.is(ReadDeadlineExceeded), () => Effect.void),
  );
  if (changed === undefined) return {paths: existing, incomplete: TASK_PATHS_INCOMPLETE};
  const inDiff = (candidate: string) =>
    EffectArray.some(changed, file => file === candidate || EffectString.startsWith(`${candidate}/`)(file));
  return {paths: [...existing, ...EffectArray.filter(missing, inDiff)]};
});

/** The changed files of the checkout at or below the paths. */
const changedTaskPaths = Effect.fn('contextBrief.changedTaskPaths')(function* (root: string, paths: readonly string[]) {
  const base = yield* resolvePrefinishBase(root, undefined);
  const command = yield* CommandExecutor;
  return yield* command
    .execute(
      'git',
      [
        '--literal-pathspecs',
        'diff',
        '--name-only',
        '--no-renames',
        '--no-ext-diff',
        '-z',
        'unavailable' in base ? 'HEAD' : base.commit,
        '--',
        ...paths,
      ],
      {cwd: root, maxOutputBytes: 1_048_576, timeoutMs: 2_000},
    )
    .pipe(
      Effect.map(result => EffectString.split('\0')(result.stdout)),
      Effect.catchIf(
        error => !isReadCleanupUnconfirmed(error),
        () => Effect.succeed<readonly string[]>([]),
      ),
    );
});

type EvidenceRead = ReturnType<typeof taskPathEvidence> | ReturnType<typeof readContextBriefLexicalEvidence>;
type ContextBriefEvidenceTier = CodeGraphScopeEvidenceTier<
  Effect.Error<EvidenceRead> | ReadDeadlineExceeded,
  Effect.Services<EvidenceRead>
>;

/** The scope for the graph reads of a brief. Its project name also selects memories, so here it can be only a label. */
export const contextBriefGraphScope = Effect.fn('contextBrief.graphScope')(function* (
  config: Pick<RuntimeConfig, 'manifestPath'>,
  {project: name, ...scope}: Extract<ContextBriefScopeV1, {readonly kind: 'repository'}>,
) {
  const project = yield* graphProjectOfMemoryName(config.manifestPath, name);
  return project === undefined ? scope : {...scope, project};
});

/** The graph read of a brief, in this process and in the native worker. A failed scope check fails only this read. */
export const readContextBriefGraphEvidence = Effect.fn('contextBrief.readGraphEvidence')(function* <R = never>(
  config: RuntimeConfig,
  plan: ContextBriefPlanV1['graph'],
  sourceEvidence?: Parameters<typeof retrieveContextBriefGraphEvidence<R>>[2],
  readBudget?: ContextBriefGraphReadBudget,
) {
  const scope = plan.scope.kind === 'repository' ? yield* contextBriefGraphScope(config, plan.scope) : plan.scope;
  return yield* retrieveContextBriefGraphEvidence(config, {...plan, scope}, sourceEvidence, readBudget);
});

/**
 * The configured project that the requested name or graph root selects, for a graph read that expired or failed before
 * it could report its project. Absent without a project list and for a name that the list does not know: that is only
 * a memory label.
 */
export const configuredContextBriefProject = (config: Pick<RuntimeConfig, 'manifestPath'>, requested: string) =>
  Effect.gen(function* () {
    const name = yield* graphProjectOfMemoryName(config.manifestPath, requested);
    if (name === undefined) return undefined;
    return requestedCodeGraphProjectName((yield* readSeedManifest(config.manifestPath)).projects, name);
  }).pipe(Effect.orElseSucceed(() => undefined));

/**
 * Select the graph project of a brief before its reads start, strongest evidence first: code refs, then paths in the
 * task, then live text matches. `lexical` is the finished text search, so the brief does not repeat it. A text match
 * is a weak reason: a brief that binds one symbol or resumes a handoff sets `textMatches` to false. The returned
 * deadlines give the reads that wait for the selection the time that it took.
 */
export const selectContextBriefProject = Effect.fn('contextBrief.selectProject')(function* (
  config: Pick<RuntimeConfig, 'manifestPath'>,
  request: {readonly scope: ContextBriefScopeV1; readonly codeRefs: readonly string[]; readonly task: string},
  options: {readonly deadlines: ContextBriefDeadlines; readonly textMatches: boolean},
) {
  const {deadlines} = options;
  if (request.scope.kind !== 'repository') return {deadlines, selection: undefined, lexical: undefined};
  const {readDeadline} = deadlines;
  const startedAt = yield* Clock.monotonicTimeNanos;
  let lexical: ContextBriefLexicalEvidenceV1 | undefined;
  const codeRef: ContextBriefEvidenceTier = {
    selectedFrom: 'code-ref',
    read: repository => Effect.succeed(codeRefEvidence(repository, request.codeRefs)),
  };
  const taskPath: ContextBriefEvidenceTier = {
    selectedFrom: 'task-path',
    read: repository => taskPathEvidence(repository, request.task, readDeadline),
  };
  const textMatch: ContextBriefEvidenceTier = {
    selectedFrom: 'text-match',
    read: ({root}) =>
      withinReadDeadline(readDeadline, readContextBriefLexicalEvidence(root, request.task, readDeadline)).pipe(
        Effect.catchIf(
          error => !isReadCleanupUnconfirmed(error),
          () => Effect.succeed<ContextBriefLexicalEvidenceV1>({gaps: ['lexical-scan-deadline'], hits: []}),
        ),
        Effect.map(read => {
          lexical = read;
          return {
            paths: EffectArray.map(read.hits, hit => hit.path),
            ...(read.gaps.length === 0 ? {} : {incomplete: TEXT_SEARCH_INCOMPLETE}),
          };
        }),
      ),
  };
  const {selection} = yield* selectCodeGraphScopeProject({
    manifestPath: config.manifestPath,
    cwd: request.scope.callerCwd,
    project: request.scope.project,
    tiers: options.textMatches ? [codeRef, taskPath, textMatch] : [codeRef, taskPath],
  });
  const finishedAt = yield* Clock.monotonicTimeNanos;
  return {deadlines: extendContextBriefDeadlines(deadlines, finishedAt - startedAt), selection, lexical};
});
