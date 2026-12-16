import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';
import * as EffectString from 'effect/String';
import {contextBriefTaskPaths, readContextBriefLexicalEvidence} from '@threadnote/context/lexical_evidence';
import type {ContextBriefLexicalEvidenceV1, ContextBriefScopeV1} from '@threadnote/context/types';
import {
  selectCodeGraphScopeProject,
  type CodeGraphScopeEvidence,
  type CodeGraphScopeEvidenceTier,
  type CodeGraphScopeRepository,
} from '@threadnote/graph/scope/selection';
import {CommandExecutor} from '@threadnote/platform/command';
import {
  isReadCleanupUnconfirmed,
  withinReadDeadline,
  type ReadDeadline,
  type ReadDeadlineExceeded,
} from '@threadnote/platform/read_deadline';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {resolvePrefinishBase} from '../context_check/prefinish.js';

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
  const base = yield* resolvePrefinishBase(repository.root, undefined);
  const command = yield* CommandExecutor;
  const changed = yield* command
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
        ...missing,
      ],
      {cwd: repository.root, maxOutputBytes: 1_048_576, timeoutMs: 2_000},
    )
    .pipe(
      Effect.map(result => EffectString.split('\0')(result.stdout)),
      Effect.catchIf(
        error => !isReadCleanupUnconfirmed(error),
        () => Effect.succeed<readonly string[]>([]),
      ),
    );
  const inDiff = (candidate: string) =>
    EffectArray.some(changed, file => file === candidate || EffectString.startsWith(`${candidate}/`)(file));
  return {paths: [...existing, ...EffectArray.filter(missing, inDiff)]};
});

type EvidenceRead = ReturnType<typeof taskPathEvidence> | ReturnType<typeof readContextBriefLexicalEvidence>;
type ContextBriefEvidenceTier = CodeGraphScopeEvidenceTier<
  Effect.Error<EvidenceRead> | ReadDeadlineExceeded,
  Effect.Services<EvidenceRead>
>;

/**
 * Select the graph project of a brief before its reads start, strongest evidence first: code refs, then paths in the
 * task, then live text matches. `lexical` is the finished text search, so the brief does not repeat it. A text match
 * is a weak reason: a brief that binds one symbol or resumes a handoff sets `textMatches` to false.
 */
export const selectContextBriefProject = Effect.fn('contextBrief.selectProject')(function* (
  config: Pick<RuntimeConfig, 'manifestPath'>,
  request: {readonly scope: ContextBriefScopeV1; readonly codeRefs: readonly string[]; readonly task: string},
  options: {readonly readDeadline: ReadDeadline; readonly textMatches: boolean},
) {
  if (request.scope.kind !== 'repository') return {selection: undefined, lexical: undefined};
  let lexical: ContextBriefLexicalEvidenceV1 | undefined;
  const codeRef: ContextBriefEvidenceTier = {
    selectedFrom: 'code-ref',
    read: repository => Effect.succeed(codeRefEvidence(repository, request.codeRefs)),
  };
  const taskPath: ContextBriefEvidenceTier = {
    selectedFrom: 'task-path',
    read: repository => taskPathEvidence(repository, request.task),
  };
  const textMatch: ContextBriefEvidenceTier = {
    selectedFrom: 'text-match',
    read: ({root}) =>
      withinReadDeadline(
        options.readDeadline,
        readContextBriefLexicalEvidence(root, request.task, options.readDeadline),
      ).pipe(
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
  const selection = yield* selectCodeGraphScopeProject({
    manifestPath: config.manifestPath,
    cwd: request.scope.callerCwd,
    project: request.scope.project,
    tiers: options.textMatches ? [codeRef, taskPath, textMatch] : [codeRef, taskPath],
  });
  return {selection, lexical};
});
