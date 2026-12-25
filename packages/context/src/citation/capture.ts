import * as EffectArray from 'effect/Array';
import * as EffectOption from 'effect/Option';
import * as EffectString from 'effect/String';
import {Clock, Effect, Exit, FileSystem, Option, Path, pipe, Result, Schema} from 'effect';
import {
  CODE_GRAPH_SOURCE_SPAN_CANONICALIZATION_V1,
  createCodeGraphSourceSpanCanonicalizer,
} from '@threadnote/graph/citation/primitives';
import {codeGraphCitationSourceKey, readCodeGraphCitationSources} from '@threadnote/graph/citation/source';
import {retainCodeGraphCitationEvidence} from '@threadnote/graph/citation/capsule';
import {graphShareCommitIsAncestor} from '@threadnote/graph/sharing/git';
import {decodeUtf8} from '@threadnote/graph/inventory/content';
import {codeGraphInventoryExclusionReason, isCodeGraphHiddenDirectory} from '@threadnote/graph/inventory/policy';
import {CodeGraphQueryService, observationFromCodeGraphStatus} from '@threadnote/graph/query';
import {codeGraphScopeAdmitsPath} from '@threadnote/graph/scope/applicability';
import {BUILTIN_LANGUAGE_PACK_REGISTRY} from '@threadnote/graph/languages/registry';
import {memoryProjectLabelNote, resolveMemoryGraphProject} from '@threadnote/graph/scope/routing';
import {assignCodeGraphScopeProjects} from '@threadnote/graph/scope/selection';
import {CodeGraphStore} from '@threadnote/graph/store';
import {
  CodeGraphStoreBusyError,
  type CodeGraphSnapshot,
  type CodeGraphStatus,
  type CodeGraphSymbol,
  isCodeGraphStoreError,
} from '@threadnote/graph/types';
import {
  resolveCodeGraphQualifiedRefTargets,
  type ResolvedCodeGraphQualifiedRefTargetV1,
} from '@threadnote/graph/workset/query_v2';
import {shellQuote} from '@threadnote/platform/command';
import {sha256Hex} from '@threadnote/platform/digest';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {SystemInfo} from '@threadnote/platform/system';
import {
  assertMemoryCodeCitation,
  createMemoryCodeCitation,
  MAX_MEMORY_CODE_CITATIONS,
  MEMORY_CODE_CITATION_VERSION,
  type MemoryCodeCitationV1,
  type MemoryCodeCitationSymbolTargetV1,
} from '@threadnote/memory/code/citation';
import {codeGraphEnabled, type RuntimeConfig} from '@threadnote/workspace/config';
import {findCodeGraphSymbolPaths} from './graph_scope.js';
import {
  CITED_SOURCE_PARSE_MILLISECONDS,
  type DeclarationSource,
  declarationTarget,
  hasDeclarationSource,
  readDeclarationSource,
  splitDeclarationRef,
} from './declaration.js';
import {captureGitCodeCitations} from './git.js';
const LOCAL_SYMBOL_REF = /^cgs_(?:[0-9a-f]{32}|[0-9a-f]{40}|[0-9a-f]{64})$/u;
const QUALIFIED_SYMBOL_REF = /^cgr_[0-9a-f]{40}$/u;
/** A reference that only the code graph can resolve, as opposed to a file path. */
export const isCodeGraphSymbolRef = (ref: string): boolean => /^cg[rs]_/u.test(ref);
export const MEMORY_CODE_CITATION_GRAPH_PREPARATION_COMMAND = 'threadnote graph index --no-vectors' as const;
/** The command that indexes one project, or the project that the directory selects. */
export function graphIndexCommand(project?: string): string {
  return project === undefined
    ? MEMORY_CODE_CITATION_GRAPH_PREPARATION_COMMAND
    : `${MEMORY_CODE_CITATION_GRAPH_PREPARATION_COMMAND} --project ${shellQuote(project)}`;
}
/** An index command of this module, with or without a project, so records without a project stay valid. */
export function isMemoryCodeCitationGraphPreparationCommand(value: unknown): value is string {
  // The two forms of `shellQuote`.
  const word = String.raw`(?:[\w./:@=-]+|'[^']*'(?:"'"'[^']*')*)`;
  return (
    typeof value === 'string' &&
    new RegExp(`^${MEMORY_CODE_CITATION_GRAPH_PREPARATION_COMMAND}(?: --project ${word})?$`, 'u').test(value)
  );
}
export const MEMORY_CODE_CITATION_WORKSET_PREPARATION_COMMAND = 'threadnote workset prepare' as const;
export type MemoryCodeCitationCaptureRecoveryCode = 'exact-current-evidence-unavailable' | 'ready-graph-unavailable';
export type MemoryCodeCitationCaptureFailureCode = 'code-reference-unresolved' | 'outside-project-graph';

function codeCitationFileEligibility(path: string): 'supported' | 'unsupported' {
  return Option.isSome(BUILTIN_LANGUAGE_PACK_REGISTRY.match(path)) ? 'supported' : 'unsupported';
}

/**
 * A plain path ref that no graph snapshot can hold: no language pack reads it, it is under a hidden directory, or
 * inventory excludes it at this size.
 */
export function memoryCodeRefIsNeverIndexed(ref: string, size: number): boolean {
  if (isCodeGraphSymbolRef(ref)) return false;
  return (
    codeCitationFileEligibility(ref) === 'unsupported' ||
    EffectArray.some(EffectString.split('/')(ref).slice(0, -1), isCodeGraphHiddenDirectory) ||
    codeGraphInventoryExclusionReason(ref, size) !== undefined
  );
}

export type MemoryCodeCitationGraphPreparationV1 =
  | {
      readonly action: 'index-current-graph';
      readonly arguments: readonly [];
      /** See `graphIndexCommand`. */
      readonly command: string;
      readonly target: 'callerCwd';
    }
  | {
      readonly action: 'prepare-workset';
      readonly arguments: readonly [worksetName: string];
      readonly command: typeof MEMORY_CODE_CITATION_WORKSET_PREPARATION_COMMAND;
      readonly target: 'workset';
    };
export type MemoryCodeCitationCaptureRecoveryV1 =
  | {
      readonly code: MemoryCodeCitationCaptureRecoveryCode;
      readonly indexingStarted: false;
      readonly observedGraph: {
        readonly freshness: CodeGraphStatus['freshness'];
        readonly readySnapshot: 'absent' | 'available';
        readonly stale: boolean;
      };
      readonly preparation: MemoryCodeCitationGraphPreparationV1;
      readonly recovery: 'prepare-current-graph';
      readonly retryCondition: 'after-current-graph-ready';
      readonly retryable: true;
      readonly type: 'memory-code-citation-capture-recovery';
      readonly version: 1;
    }
  | {
      readonly code: 'graph-writer-busy';
      readonly indexingStarted: false;
      readonly observedGraph: {
        readonly freshness: CodeGraphStatus['freshness'];
        readonly readySnapshot: 'absent' | 'available';
        readonly stale: boolean;
      };
      readonly recovery: 'retry-capture';
      readonly retryCondition: 'after-writer-available';
      readonly retryable: true;
      readonly type: 'memory-code-citation-capture-recovery';
      readonly version: 1;
    };
export interface ExpectedMemoryCodeCitationCallerIdentity {
  readonly repositoryId: string;
  readonly worktreeId: string;
}
/** Private proof that a deferred capture still targets its original project graph. */
export interface MemoryCodeCitationProjectScopeReceiptV1 {
  readonly closureDigest: string;
  readonly definitionDigest: string;
  readonly project: string;
  readonly scopeKey: string;
}
export type MemoryCodeCitationProjectScopeExpectationV1 =
  MemoryCodeCitationProjectScopeReceiptV1 | {readonly kind: 'full'};

/** Foreground selected-run fence; deferred anchor receipts retain their original wire shape. */
export type MemoryCodeCitationCaptureScopeExpectationV1 =
  MemoryCodeCitationProjectScopeExpectationV1 | {readonly kind: 'selected-project'; readonly project: string};

export function memoryCodeCitationProjectScopeReceipt(
  status: CodeGraphStatus,
): MemoryCodeCitationProjectScopeReceiptV1 | undefined {
  const selection = observationFromCodeGraphStatus(status)?.projectScope;
  if (selection?.scope === undefined) return undefined;
  return {
    closureDigest: selection.scope.closureDigest,
    definitionDigest: selection.scope.definitionDigest,
    project: selection.project.name,
    scopeKey: selection.scope.scopeKey,
  };
}
export function memoryCodeCitationProjectScopeMatches(
  status: CodeGraphStatus,
  expected: MemoryCodeCitationCaptureScopeExpectationV1,
): boolean {
  const actual = memoryCodeCitationProjectScopeReceipt(status);
  return 'kind' in expected
    ? expected.kind === 'full'
      ? actual === undefined
      : observationFromCodeGraphStatus(status)?.projectScope?.project.name === expected.project
    : actual !== undefined &&
        actual.project === expected.project &&
        actual.scopeKey === expected.scopeKey &&
        actual.definitionDigest === expected.definitionDigest &&
        actual.closureDigest === expected.closureDigest;
}
export class MemoryCodeCitationCaptureError extends Schema.TaggedError<
  MemoryCodeCitationCaptureError,
  {
    readonly brand: unique symbol;
  }
>()('MemoryCodeCitationCaptureError', {
  failureCode: Schema.optionalKey(Schema.Literals(['code-reference-unresolved', 'outside-project-graph'])),
  /** See `MemoryCodeCitationOrigin`. `message` has the same note. */
  labelNote: Schema.optionalKey(Schema.String),
  message: Schema.String,
  recovery: Schema.optionalKey(Schema.Any),
  retryable: Schema.Boolean,
}) {
  static of(
    message: string,
    recovery?: MemoryCodeCitationCaptureRecoveryV1,
    failureCode?: MemoryCodeCitationCaptureFailureCode,
    retryable = false,
  ): MemoryCodeCitationCaptureError {
    return MemoryCodeCitationCaptureError.make({
      message,
      retryable,
      ...(failureCode === undefined ? {} : {failureCode}),
      ...(recovery === undefined ? {} : {recovery}),
    });
  }
}
/** The graph project that gave citations, with the cited paths. */
export interface MemoryCodeCitationGraphProject {
  readonly project: string;
  readonly paths: readonly string[];
}
/** The graphs that gave citations. */
export interface MemoryCodeCitationOrigin {
  /** Says that the requested project name selected no graph. See `memoryProjectLabelNote`. */
  readonly labelNote?: string;
  readonly projects: readonly MemoryCodeCitationGraphProject[];
}
export interface CapturedMemoryCodeCitations extends MemoryCodeCitationOrigin {
  readonly citations: readonly MemoryCodeCitationV1[];
}
/** One line that names the graph of the citations. Undefined for a graph without a project that no name asked for. */
export function renderMemoryCodeCitationOrigin({labelNote, projects}: MemoryCodeCitationOrigin): string | undefined {
  if (projects.length === 0 && labelNote === undefined) return undefined;
  const graph =
    projects.length === 0
      ? 'full-repository graph'
      : `graph project ${EffectArray.join(
          EffectArray.map(projects, ({paths, project}) =>
            projects.length === 1 ? project : `${project} (${EffectArray.join(paths, ', ')})`,
          ),
          ', ',
        )}`;
  return `Code citations: ${graph}${labelNote === undefined ? '' : ` (${labelNote})`}.`;
}
export interface MemoryCodeRefRoute {
  /** The graph project that the request names. Absent when the directory decides, or when each ref has its own. */
  readonly project?: string;
  /** The project of each local ref, when neither the request nor the directory selects one. */
  readonly byRef: ReadonlyMap<string, string>;
}
/**
 * The graph project of each code ref. A project name that is no graph project is only a label for memories. Then the
 * directory decides; if it selects none of several projects, each ref uses the project that contains its file.
 * A ref without one project fails, so no ref is dropped and no project is read for a file that it does not contain.
 */
export const routeMemoryCodeRefs = Effect.fn('memoryCodeCitation.routeRefs')(function* (
  config: RuntimeConfig,
  input: {readonly callerCwd: string; readonly project?: string; readonly refs: readonly string[]},
) {
  // The bundled example manifest is instructional fallback metadata, not a configured graph catalog.
  const {choices: projects, project} =
    config.manifestSource === 'bundled-example'
      ? {}
      : yield* resolveMemoryGraphProject(config.manifestPath, input.callerCwd, input.project);
  const unrouted: MemoryCodeRefRoute = {...(project === undefined ? {} : {project}), byRef: new Map()};
  if (projects === undefined) return unrouted;
  const refs = EffectArray.filter(input.refs, ref => !QUALIFIED_SYMBOL_REF.test(ref));
  const symbolIds = EffectArray.filter(refs, ref => LOCAL_SYMBOL_REF.test(ref));
  const symbols = yield* findCodeGraphSymbolPaths(config, input.callerCwd, projects, symbolIds).pipe(
    Effect.mapError(error => captureError('symbol references', error)),
  );
  const unknown = EffectArray.filter(symbolIds, id => !symbols.has(id));
  if (unknown.length > 0)
    return yield* MemoryCodeCitationCaptureError.of(
      `No ready project graph of this repository has ${EffectArray.join(unknown, ', ')}, so its project is not known. Cite the file path, or set project to one of: ${EffectArray.join(
        EffectArray.map(projects, ({name}) => name),
        ', ',
      )}.`,
      undefined,
      'code-reference-unresolved',
    );
  const names = yield* assignCodeGraphScopeProjects(
    projects,
    EffectArray.map(refs, ref => symbols.get(ref) ?? {path: ref}),
    'code-ref',
  ).pipe(
    Effect.mapError(error =>
      MemoryCodeCitationCaptureError.of(
        `${error.message}\nOr keep the memory project name and use callerCwd (CLI: run the command) in a folder of one project.`,
        undefined,
        'outside-project-graph',
      ),
    ),
  );
  const routed: MemoryCodeRefRoute = {...unrouted, byRef: new Map(EffectArray.zip(refs, names))};
  return routed;
});
interface CapturedCitation {
  readonly citation: MemoryCodeCitationV1;
  readonly index: number;
  /** The graph project that gave the citation. */
  readonly project?: string;
}
interface CaptureTarget {
  readonly project?: string;
  readonly cwd: string;
  readonly index: number;
  readonly preparation: MemoryCodeCitationGraphPreparationV1;
  readonly ref: string;
  readonly target:
    | {
        readonly kind: 'file';
        readonly path: string;
      }
    | {
        readonly kind: 'symbol';
        readonly nodeId: string;
      };
}
/**
 * Capture immutable code evidence only from an already-published, exact-current
 * graph. This path never attaches, indexes, refreshes, or requests maintenance.
 */
export const captureMemoryCodeCitations = (
  config: RuntimeConfig,
  input: Parameters<typeof captureMemoryCodeCitationsWithProjects>[1],
) => captureMemoryCodeCitationsWithProjects(config, input).pipe(Effect.map(captured => captured.citations));
/** As `captureMemoryCodeCitations`, with the origin of the citations. A failure also says that the name is a label. */
export const captureMemoryCodeCitationsWithProjects = Effect.fn('memoryCodeCitation.captureWithOrigin')(function* (
  config: RuntimeConfig,
  input: Parameters<typeof captureRoutedCitations>[1],
) {
  if (!codeGraphEnabled(config)) {
    const captured: CapturedMemoryCodeCitations = {
      citations: yield* captureCitationsFromGit(config, input),
      projects: [],
    };
    return captured;
  }
  if (input.declarationNames === true) yield* refuseDeclarationNames(input);
  const captured = yield* captureRoutedCitations(config, input).pipe(Effect.result);
  const labelNote =
    input.project === undefined ||
    config.manifestSource === 'bundled-example' ||
    (Result.isSuccess(captured) &&
      (captured.success.citations.length === 0 ||
        EffectArray.some(captured.success.projects, ({project}) => project === input.project)))
      ? undefined
      : yield* memoryProjectLabelNote(config.manifestPath, input.callerCwd, input.project);
  if (Result.isFailure(captured)) {
    const error = captured.failure;
    return yield* labelNote === undefined
      ? error
      : MemoryCodeCitationCaptureError.make({...error, labelNote, message: `${error.message}\n${labelNote}.`});
  }
  const noted: CapturedMemoryCodeCitations = {
    ...captured.success,
    ...(labelNote === undefined ? {} : {labelNote}),
  };
  return noted;
});
/** The path of `path:line`, `path:line:column` or `path:line-line`; `undefined` for a reference without a line. */
export const codeRefWithoutLine = (ref: string): string | undefined => /^([^#]+?):\d+(?::\d+|-\d+)?$/u.exec(ref)?.[1];
/** A reference as one short line of a message. */
export const shownRef = (ref: string) =>
  pipe(ref, EffectString.replace(/[\p{Cc}\u2028\u2029]+/gu, ' '), EffectString.replace(/^(.{200}).+$/u, '$1\u2026'));
/** The refusal of a `path#name` reference. It has no recovery, so no write omits the reference or stores it for later. */
const declarationRefusal = (ref: string, reason: string, path: string, advice = 'Cite') =>
  MemoryCodeCitationCaptureError.of(
    `Cannot cite ${shownRef(ref)}: ${reason}. ${advice} the file path ${shownRef(path)} instead.`,
    undefined,
    'code-reference-unresolved',
  );
const FILES_ONLY = 'this save can cite only whole files';
const normalizedRefs = (refs: readonly string[] | undefined) =>
  Effect.try({
    try: () => normalizeMemoryCodeRefs(refs ?? []),
    catch: cause => captureError('code references', cause),
  });
type GitCaptureInput = Pick<
  Parameters<typeof captureRoutedCitations>[1],
  'callerCwd' | 'declarationNames' | 'deliveredCommit' | 'expectedCallerIdentity' | 'omitUnresolved' | 'refs'
>;
const gitCitations = (input: GitCaptureInput, paths: readonly string[]) =>
  captureGitCodeCitations(input.callerCwd, paths, input.deliveredCommit).pipe(
    Effect.mapError(error => captureError('from Git', error)),
  );
/** The code graph cites a declaration by its symbol id. A `#` in the path of a real file is only a path. */
const refuseDeclarationNames = Effect.fn('memoryCodeCitation.refuseDeclarationNames')(function* (
  input: GitCaptureInput,
) {
  const refs = EffectArray.filter(yield* normalizedRefs(input.refs), EffectString.includes('#'));
  if (refs.length === 0) return;
  const {identity, unresolved} = yield* gitCitations(input, refs);
  for (const ref of unresolved)
    return yield* declarationRefusal(ref, FILES_ONLY, (yield* splitDeclarationRef(identity.repoRoot, ref)).path);
});
/** The citation of each `path#name` reference. One reference that does not name one declaration refuses them all. */
const captureDeclarationCitations = Effect.fn('memoryCodeCitation.captureDeclarations')(function* (
  config: RuntimeConfig,
  input: GitCaptureInput,
  root: string,
  refs: readonly string[],
) {
  const sources = new Map<string, Effect.Success<ReturnType<typeof readDeclarationSource>>>();
  const targets: {
    readonly path: string;
    readonly ref: string;
    readonly source: DeclarationSource;
    readonly target: MemoryCodeCitationSymbolTargetV1;
  }[] = [];
  const deadline = (yield* Clock.currentTimeMillis) + CITED_SOURCE_PARSE_MILLISECONDS;
  for (const ref of refs) {
    const {found, name, path} = yield* splitDeclarationRef(root, ref);
    if (input.deliveredCommit !== undefined) return yield* declarationRefusal(ref, FILES_ONLY, path);
    if (!found)
      return yield* MemoryCodeCitationCaptureError.of(
        `Cannot cite ${shownRef(ref)}: ${shownRef(path)} is not a regular file in this checkout. Cite the path of a file, relative to the repository root.`,
        undefined,
        'code-reference-unresolved',
      );
    if (!sources.has(path)) {
      const remaining = Math.max(0, deadline - (yield* Clock.currentTimeMillis));
      sources.set(path, yield* readDeclarationSource(root, path, config.agentContextHome, remaining));
    }
    const source = sources.get(path);
    if (source === 'timeout')
      return yield* declarationRefusal(ref, 'the parser did not answer in time', path, 'Try again, or cite');
    if (source === 'parser-stopped')
      return yield* declarationRefusal(
        ref,
        'the parser cannot start again in this process',
        path,
        'Start the agent again, or cite',
      );
    if (source === undefined) return yield* declarationRefusal(ref, 'its file cannot be parsed', path);
    const target = declarationTarget(source, name);
    if (typeof target === 'string') return yield* declarationRefusal(ref, target, path);
    targets.push({path, ref, source, target});
  }
  const {citations} = yield* gitCitations(input, [...sources.keys()]);
  const files = new Map(EffectArray.map(citations, citation => [citation.path, citation] as const));
  const declared: (readonly [string, MemoryCodeCitationV1])[] = [];
  for (const {path, ref, source, target} of targets) {
    const cited = files.get(path);
    // Git reads the file after the parser. The two must describe the same bytes.
    if (cited === undefined || !(yield* hasDeclarationSource(root, path, source)))
      return yield* declarationRefusal(ref, 'its file changed during the save', path);
    const {id: _id, ...file} = cited;
    declared.push([ref, yield* createCitation({...file, target})]);
  }
  return declared;
});
/**
 * Capture with the code graph off. A symbol id names graph evidence, so only file paths resolve, and `path#name` where
 * the caller allows it.
 */
const captureCitationsFromGit = Effect.fn('memoryCodeCitation.captureFromGit')(function* (
  config: RuntimeConfig,
  input: GitCaptureInput,
) {
  const refs = yield* normalizedRefs(input.refs);
  if (refs.length === 0) return [];
  const path = yield* Path.Path;
  if (!path.isAbsolute(input.callerCwd))
    return yield* MemoryCodeCitationCaptureError.of('Code citation callerCwd must be absolute.');
  const symbols = EffectArray.filter(refs, isCodeGraphSymbolRef);
  const paths = EffectArray.difference(refs, symbols);
  const lineFiles = EffectArray.map(paths, ref => codeRefWithoutLine(ref) ?? ref);
  const {citations, identity} = yield* gitCitations(input, EffectArray.dedupe([...paths, ...lineFiles]));
  const files = new Map(EffectArray.map(citations, citation => [citation.path, citation] as const));
  // A file with the exact name wins. Without one, `path:line` cites the whole file.
  const fileOf = (ref: string) => files.get(ref) ?? files.get(codeRefWithoutLine(ref) ?? ref);
  const withoutFile = EffectArray.filter(paths, ref => fileOf(ref) === undefined);
  const named = input.declarationNames === true ? EffectArray.filter(withoutFile, EffectString.includes('#')) : [];
  const unresolved = EffectArray.difference(withoutFile, named);
  const expected = input.expectedCallerIdentity;
  if (
    expected !== undefined &&
    (identity.repositoryId !== expected.repositoryId || identity.worktreeId !== expected.worktreeId)
  )
    return yield* MemoryCodeCitationCaptureError.of('Code citation caller repository identity changed during capture.');
  if (input.omitUnresolved !== true && symbols.length > 0)
    return yield* MemoryCodeCitationCaptureError.of(
      `Symbol IDs are not available in this setup, so ${EffectArray.join(symbols, ', ')} cannot be cited. Cite the file path.`,
      undefined,
      'code-reference-unresolved',
    );
  if (input.omitUnresolved !== true && unresolved.length > 0) {
    for (const ref of EffectArray.filter(unresolved, EffectString.includes('#'))) {
      const {found, path: file} = yield* splitDeclarationRef(identity.repoRoot, ref);
      if (found) return yield* declarationRefusal(ref, FILES_ONLY, file);
    }
    return yield* MemoryCodeCitationCaptureError.of(
      `No regular file at ${EffectArray.join(EffectArray.map(unresolved, shownRef), ', ')}${input.deliveredCommit === undefined ? ' in this checkout' : ` in commit ${input.deliveredCommit}`}. Use paths relative to the repository root.`,
      undefined,
      'code-reference-unresolved',
    );
  }
  const declared = new Map(
    named.length === 0 ? [] : yield* captureDeclarationCitations(config, input, identity.repoRoot, named),
  );
  const requested = EffectArray.getSomes(
    EffectArray.map(refs, ref => Option.fromUndefinedOr(declared.get(ref) ?? fileOf(ref))),
  );
  return EffectArray.dedupeWith(requested, (left, right) => left.id === right.id);
});
const captureRoutedCitations = Effect.fn('memoryCodeCitation.capture')(function* (
  config: RuntimeConfig,
  input: {
    readonly callerCwd: string;
    readonly project?: string;
    readonly expectedCallerIdentity?: ExpectedMemoryCodeCitationCallerIdentity;
    readonly expectedProjectScope?: MemoryCodeCitationCaptureScopeExpectationV1;
    /** Application-internal preview: derive exact deterministic identities without retaining capsules. */
    readonly planOnly?: boolean;
    /** Application-internal fixed capture time from an approved write-ahead intent. */
    readonly retainedAt?: string;
    readonly omitUnresolved?: boolean;
    /** The refs of a private or shared memory save, which can name one declaration as `path#name`. */
    readonly declarationNames?: boolean;
    readonly refs?: readonly string[];
    /** Foreground adapters may bound lease writer waits; omitted preserves internal/background admission. */
    readonly writerWaitTimeoutMilliseconds?: number;
    /**
     * Accept a ready graph that is stale elsewhere: each cited file must still match its indexed bytes in the
     * worktree, so only a changed cited file needs a current graph.
     */
    readonly allowStaleGraph?: boolean;
    /**
     * Cite the source of this delivered commit. Any ready clean snapshot of the repository qualifies when every cited
     * file has the same content at this commit; bytes come from the commit objects, so the worktree may have moved on.
     */
    readonly deliveredCommit?: string;
    /**
     * The merge commit that delivered `deliveredCommit`, such as a squash merge. A snapshot whose commit contains this
     * merge commit also qualifies, as long as every cited file has the delivered commit's content.
     */
    readonly deliveredMergeCommit?: string;
  },
) {
  const refs = yield* Effect.try({
    try: () => normalizeMemoryCodeRefs(input.refs ?? []),
    catch: cause => captureError('code references', cause),
  });
  if (refs.length === 0) return {citations: [], projects: []};
  const path = yield* Path.Path;
  if (!path.isAbsolute(input.callerCwd)) {
    return yield* MemoryCodeCitationCaptureError.of('Code citation callerCwd must be absolute.');
  }
  const invalidQualifiedRef = EffectOption.getOrUndefined(
    EffectArray.findFirst(refs, ref => EffectString.startsWith('cgr_')(ref) && !QUALIFIED_SYMBOL_REF.test(ref)),
  );
  if (invalidQualifiedRef !== undefined) {
    return yield* MemoryCodeCitationCaptureError.of(`Invalid qualified code graph reference: ${invalidQualifiedRef}.`);
  }
  const route = yield* routeCaptureRefs(config, input, refs);
  // Every project of the caller has the same repository identity.
  const project = route.project ?? [...route.byRef.values()][0];
  const qualifiedRefs = EffectArray.filter(refs, ref => QUALIFIED_SYMBOL_REF.test(ref));
  // Local groups already fence the caller before and after capture. Qualified
  // references can target another checkout, so they need a separate caller fence.
  const fenceCallerSeparately =
    qualifiedRefs.length > 0 &&
    (input.expectedCallerIdentity !== undefined || input.expectedProjectScope !== undefined);
  const query = yield* CodeGraphQueryService;
  if (fenceCallerSeparately) {
    const callerBefore = yield* query
      .status(config.agentContextHome, input.callerCwd, {
        project,
        manifestPath: config.manifestPath,
        observeWorktree: true,
        requestMaintenance: false,
      })
      .pipe(Effect.mapError(error => captureError('caller repository identity', error)));
    if (input.expectedCallerIdentity) yield* requireExpectedCallerIdentity(callerBefore, input.expectedCallerIdentity);
    if (input.expectedProjectScope) yield* requireExpectedProjectScope(callerBefore, input.expectedProjectScope);
  }
  const qualifiedTargets = yield* resolveCodeGraphQualifiedRefTargets(
    config,
    qualifiedRefs,
    input.callerCwd,
    route.project,
  ).pipe(Effect.mapError(error => captureError('qualified code references', error)));
  const qualifiedByRef = new Map(EffectArray.map(qualifiedTargets, target => [target.ref, target]));
  const targets = yield* Effect.forEach(refs, (ref, index) =>
    resolveCaptureTarget(input.callerCwd, ref, index, qualifiedByRef, route.byRef.get(ref) ?? route.project),
  );
  const groups = new Map<string, CaptureTarget[]>();
  for (const target of targets) {
    const key = `${target.cwd}\0${target.project ?? ''}`;
    const group = groups.get(key) ?? [];
    group.push(target);
    groups.set(key, group);
  }
  const groupResults = yield* Effect.forEach(
    [...groups.entries()],
    ([, group]) =>
      captureRepositoryGroup(
        config,
        group[0].cwd,
        group,
        group[0].cwd === input.callerCwd ? input.expectedCallerIdentity : undefined,
        group[0].cwd === input.callerCwd ? input.expectedProjectScope : undefined,
        input.omitUnresolved === true,
        group[0].project,
        input.planOnly === true,
        input.retainedAt,
        input.writerWaitTimeoutMilliseconds,
        input.allowStaleGraph === true,
        group[0].cwd === input.callerCwd ? input.deliveredCommit : undefined,
        group[0].cwd === input.callerCwd ? input.deliveredMergeCommit : undefined,
      ).pipe(Effect.result),
    {concurrency: 4},
  );
  const failures = EffectArray.flatMap(groupResults, result => (Result.isFailure(result) ? [result.failure] : []));
  if (EffectArray.isReadonlyArrayNonEmpty(failures))
    return yield* new Set(route.byRef.values()).size > 1 ? severalProjectsFailure(failures) : failures[0];
  const capturedGroups = EffectArray.flatMap(groupResults, result =>
    Result.isSuccess(result) ? [result.success] : [],
  );
  if (fenceCallerSeparately) {
    const callerAfter = yield* query
      .status(config.agentContextHome, input.callerCwd, {
        project,
        manifestPath: config.manifestPath,
        observeWorktree: true,
        requestMaintenance: false,
      })
      .pipe(Effect.mapError(error => captureError('caller repository identity', error)));
    if (input.expectedCallerIdentity) yield* requireExpectedCallerIdentity(callerAfter, input.expectedCallerIdentity);
    if (input.expectedProjectScope) yield* requireExpectedProjectScope(callerAfter, input.expectedProjectScope);
  }
  const captured = capturedGroups.flat();
  return {citations: orderedCitations(captured), projects: citedGraphProjects(captured)};
});
/** An expected scope already selects one graph, so a fenced capture never selects a project from the refs. */
const routeCaptureRefs = (
  config: RuntimeConfig,
  input: {
    readonly callerCwd: string;
    readonly expectedProjectScope?: MemoryCodeCitationCaptureScopeExpectationV1;
    readonly project?: string;
  },
  refs: readonly string[],
) =>
  input.expectedProjectScope === undefined || config.manifestSource === 'bundled-example'
    ? routeMemoryCodeRefs(config, {...input, refs})
    : resolveMemoryGraphProject(config.manifestPath, input.callerCwd, input.project).pipe(
        Effect.map(({project}): MemoryCodeRefRoute => ({
          ...(project === undefined ? {} : {project}),
          byRef: new Map(),
        })),
      );
function citedGraphProjects(captured: readonly CapturedCitation[]): readonly MemoryCodeCitationGraphProject[] {
  const paths = new Map<string, Set<string>>();
  for (const {citation, project} of captured)
    if (project !== undefined) paths.set(project, (paths.get(project) ?? new Set()).add(citation.path));
  return EffectArray.map([...paths].sort(), ([project, cited]) => ({paths: [...cited].sort(), project}));
}
/**
 * One deferred save has one project, so a failure of refs in several projects has no recovery to store. It names the
 * index command of each project that is not ready; any other failure comes first.
 */
function severalProjectsFailure(
  failures: EffectArray.NonEmptyReadonlyArray<MemoryCodeCitationCaptureError>,
): MemoryCodeCitationCaptureError {
  const commands = EffectArray.flatMap(failures, (failure): readonly string[] => {
    const recovery: MemoryCodeCitationCaptureRecoveryV1 | undefined = failure.recovery;
    if (recovery?.recovery !== 'prepare-current-graph') return [];
    return [EffectArray.join([recovery.preparation.command, ...recovery.preparation.arguments], ' ')];
  });
  if (commands.length === failures.length)
    return MemoryCodeCitationCaptureError.of(
      `The code refs are in several graph projects, and a save for later can have only one. Run these commands from callerCwd, then retry:\n${EffectArray.join([...new Set(commands)].sort(), '\n')}`,
    );
  const other = EffectOption.getOrElse(
    EffectArray.findFirst(failures, ({recovery}) => recovery?.recovery !== 'prepare-current-graph'),
    () => failures[0],
  );
  return MemoryCodeCitationCaptureError.of(other.message, undefined, other.failureCode, other.retryable);
}
function orderedCitations(captured: readonly CapturedCitation[]) {
  const ordered = [...captured].sort((left, right) => left.index - right.index);
  const seen = new Set<string>();
  return EffectArray.flatMap(ordered, item => {
    if (seen.has(item.citation.id)) return [];
    seen.add(item.citation.id);
    return [item.citation];
  });
}
/** Internal prepare-only continuation; no result escapes its live local source fence. */
export function withLocalMemoryCodeCitations<A, E, R>(
  config: RuntimeConfig,
  input: {
    readonly callerCwd: string;
    readonly project?: string;
    readonly refs: readonly string[];
    readonly expectedProjectScope?: MemoryCodeCitationCaptureScopeExpectationV1;
    /** As for `captureMemoryCodeCitations`: cited files must still match their indexed bytes. */
    readonly allowStaleGraph?: boolean;
  },
  use: (citations: readonly MemoryCodeCitationV1[]) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    if (!codeGraphEnabled(config)) return yield* use(yield* captureCitationsFromGit(config, input));
    const refs = yield* Effect.try({
      try: () => normalizeMemoryCodeRefs(input.refs),
      catch: cause => captureError('code references', cause),
    });
    if (!refs.length) return yield* use([]);
    if (EffectArray.some(refs, ref => EffectString.startsWith('cgr_')(ref)))
      return yield* MemoryCodeCitationCaptureError.of('Projection capture requires local code references.');
    const path = yield* Path.Path;
    if (!path.isAbsolute(input.callerCwd))
      return yield* MemoryCodeCitationCaptureError.of('Code citation callerCwd must be absolute.');
    const route = yield* routeCaptureRefs(config, input, refs);
    const projects = [...new Set(route.byRef.values())].sort();
    if (projects.length > 1)
      return yield* MemoryCodeCitationCaptureError.of(
        `Projection capture requires code references of one graph project, but they are in ${EffectArray.join(projects, ', ')}.`,
        undefined,
        'outside-project-graph',
      );
    const project = route.project ?? projects[0];
    const targets = yield* Effect.forEach(refs, (ref, index) =>
      resolveCaptureTarget(input.callerCwd, ref, index, new Map(), project),
    );
    return yield* withCapturedRepositoryGroup(
      config,
      input.callerCwd,
      targets,
      captured => use(orderedCitations(captured)),
      undefined,
      input.expectedProjectScope,
      false,
      project,
      false,
      undefined,
      0,
      true,
      input.allowStaleGraph === true,
    );
  });
}
function resolveCaptureTarget(
  callerCwd: string,
  ref: string,
  index: number,
  qualifiedByRef: ReadonlyMap<string, ResolvedCodeGraphQualifiedRefTargetV1>,
  project?: string,
) {
  return Effect.gen(function* () {
    if (QUALIFIED_SYMBOL_REF.test(ref)) {
      const target = qualifiedByRef.get(ref);
      if (target === undefined) {
        return yield* MemoryCodeCitationCaptureError.of(
          `Qualified code graph reference is unresolved: ${ref}.`,
          undefined,
          'code-reference-unresolved',
        );
      }
      return {
        project: target.project,
        cwd: target.cwd,
        index,
        preparation:
          target.route.kind === 'caller' ? callerGraphPreparation() : worksetGraphPreparation(target.route.name),
        ref,
        target: {kind: 'symbol', nodeId: target.nodeId},
      } satisfies CaptureTarget;
    }
    if (LOCAL_SYMBOL_REF.test(ref)) {
      return {
        project,
        cwd: callerCwd,
        index,
        preparation: callerGraphPreparation(),
        ref,
        target: {kind: 'symbol', nodeId: ref},
      } satisfies CaptureTarget;
    }
    if (EffectString.startsWith('cgs_')(ref)) {
      return yield* MemoryCodeCitationCaptureError.of(`Invalid local code graph reference: ${ref}.`);
    }
    return {
      project,
      cwd: callerCwd,
      index,
      preparation: callerGraphPreparation(),
      ref,
      target: {kind: 'file', path: ref},
    } satisfies CaptureTarget;
  });
}
const captureRepositoryGroup = (
  config: RuntimeConfig,
  cwd: string,
  targets: readonly CaptureTarget[],
  expectedCallerIdentity?: ExpectedMemoryCodeCitationCallerIdentity,
  expectedProjectScope?: MemoryCodeCitationCaptureScopeExpectationV1,
  omitUnresolved = false,
  project?: string,
  planOnly = false,
  retainedAt?: string,
  writerWaitTimeoutMilliseconds?: number,
  allowStaleGraph = false,
  deliveredCommit?: string,
  deliveredMergeCommit?: string,
) =>
  withCapturedRepositoryGroup(
    config,
    cwd,
    targets,
    Effect.succeed,
    expectedCallerIdentity,
    expectedProjectScope,
    omitUnresolved,
    project,
    planOnly,
    retainedAt,
    writerWaitTimeoutMilliseconds,
    false,
    allowStaleGraph,
    deliveredCommit,
    deliveredMergeCommit,
  );
function withCapturedRepositoryGroup<A, E, R>(
  config: RuntimeConfig,
  cwd: string,
  targets: readonly CaptureTarget[],
  use: (captured: readonly CapturedCitation[]) => Effect.Effect<A, E, R>,
  expectedCallerIdentity?: ExpectedMemoryCodeCitationCallerIdentity,
  expectedProjectScope?: MemoryCodeCitationCaptureScopeExpectationV1,
  omitUnresolved = false,
  project?: string,
  planOnly = false,
  retainedAt?: string,
  writerWaitTimeoutMilliseconds?: number,
  enforceLeaseBudget = false,
  allowStaleGraph = false,
  deliveredCommit?: string,
  deliveredMergeCommit?: string,
) {
  // A delivered-commit capture does not depend on the worktree's own graph freshness.
  const allowStale = allowStaleGraph || deliveredCommit !== undefined;
  return Effect.gen(function* () {
    const query = yield* CodeGraphQueryService;
    const store = yield* CodeGraphStore;
    const fs = yield* FileSystem.FileSystem;
    // Ready evidence is read on the caller's SQLite session and must still be followed by a fresh fence.
    const readReadyEvidence = query.withStatusSession ? store.readReadySnapshotCitationEvidence : undefined;
    const captureAtStatus = (before: CodeGraphStatus) =>
      Effect.scoped(
        Effect.gen(function* () {
          if (expectedCallerIdentity) yield* requireExpectedCallerIdentity(before, expectedCallerIdentity);
          if (expectedProjectScope) yield* requireExpectedProjectScope(before, expectedProjectScope);
          const graphProject = observationFromCodeGraphStatus(before)?.projectScope?.project.name;
          const preparation = captureGroupPreparation(targets, graphProject);
          const snapshot =
            deliveredCommit === undefined
              ? yield* Effect.try({
                  try: () => requireExactCurrentSnapshot(before, preparation, allowStaleGraph),
                  catch: cause => captureError(cwd, cause),
                })
              : yield* selectDeliveredCommitSnapshot(
                  before,
                  targets,
                  preparation,
                  deliveredCommit,
                  deliveredMergeCommit,
                );
          // Request adapters bound uninterruptible scoped lease admission/release;
          // internal maintenance retains its existing writer-wait contract. A
          // denied release leaves only the existing bounded, expiring lease.
          const leaseWriterOptions = {waitTimeoutMilliseconds: writerWaitTimeoutMilliseconds};
          const leaseStartedAt = yield* Clock.monotonicTimeNanos;
          if (!readReadyEvidence)
            yield* Effect.acquireRelease(
              store
                .acquireSnapshotLease(before.databasePath, snapshot.id, 60_000, leaseWriterOptions)
                .pipe(
                  Effect.mapError(error =>
                    Schema.is(CodeGraphStoreBusyError)(error)
                      ? MemoryCodeCitationCaptureError.of(
                          'The observed graph is ready, but citation storage is busy. Retry this same capture after the graph writer is available; no indexing was started.',
                          writerBusyRecovery(before),
                          undefined,
                          true,
                        )
                      : captureError(cwd, error),
                  ),
                ),
              token => store.releaseSnapshotLease(before.databasePath, token, leaseWriterOptions).pipe(Effect.ignore),
            );
          const leased = Effect.gen(function* () {
            const repositoryRoot = yield* fs
              .realPath(before.identity.repoRoot)
              .pipe(Effect.mapError(error => captureError(before.identity.repoRoot, error)));
            const fileTargets = EffectArray.filter(
              targets,
              (
                target,
              ): target is CaptureTarget & {
                readonly target: {
                  readonly kind: 'file';
                  readonly path: string;
                };
              } => target.target.kind === 'file',
            );
            const symbolTargets = EffectArray.filter(
              targets,
              (
                target,
              ): target is CaptureTarget & {
                readonly target: {
                  readonly kind: 'symbol';
                  readonly nodeId: string;
                };
              } => target.target.kind === 'symbol',
            );
            const request = {
              paths: EffectArray.map(fileTargets, target => target.target.path),
              symbolIds: EffectArray.map(symbolTargets, target => target.target.nodeId),
            };
            const evidence = yield* (
              readReadyEvidence
                ? readReadyEvidence(before.databasePath, snapshot, request)
                : store.effectiveSnapshotCitationEvidence(before.databasePath, snapshot.id, request)
            ).pipe(Effect.mapError(error => captureError(cwd, error)));
            if (evidence === undefined)
              return yield* MemoryCodeCitationCaptureError.of(
                'The ready graph changed before citation evidence could be copied. Retry with exact current evidence.',
                captureRecovery(before, 'exact-current-evidence-unavailable', preparation),
              );
            const files = evidence.filesByPaths;
            const symbols = evidence.symbolsByIds;
            const fileByPath = new Map(
              EffectArray.flatMap(files, observation =>
                observation.file ? [[observation.path, observation.file]] : [],
              ),
            );
            const symbolById = new Map(EffectArray.map(symbols, symbol => [symbol.id, symbol]));
            const staleElsewhere = deliveredCommit !== undefined || before.stale || before.freshness !== 'current';
            const sourceBytes = yield* readCodeGraphCitationSources({
              ...(deliveredCommit !== undefined
                ? {commitOnly: true}
                : staleElsewhere
                  ? {allowCommitFallback: false}
                  : {}),
              objectFormat: before.identity.objectFormat,
              repositoryRoot,
              sourceCommit: deliveredCommit ?? snapshot.commit,
              sources: [
                ...EffectArray.flatMap(fileTargets, target => {
                  const file = fileByPath.get(target.target.path);
                  return file === undefined
                    ? []
                    : [{expectedContentHash: file.contentHash, repositoryPath: file.path, requireBytes: true}];
                }),
                ...EffectArray.flatMap(symbolTargets, target => {
                  const symbol = symbolById.get(target.target.nodeId);
                  return symbol === undefined
                    ? []
                    : [{expectedContentHash: symbol.contentHash, repositoryPath: symbol.path, requireBytes: true}];
                }),
              ],
            });
            const sourceCache = new Map<
              string,
              {
                readonly bytes: Uint8Array;
                readonly canonicalizer?: ReturnType<typeof createCodeGraphSourceSpanCanonicalizer>;
              }
            >();
            const readSource = (repositoryPath: string, expectedContentHash: string, needsText: boolean) =>
              Effect.gen(function* () {
                const cacheKey = `${repositoryPath}\0${expectedContentHash}`;
                const cached = sourceCache.get(cacheKey);
                if (cached && (!needsText || cached.canonicalizer !== undefined)) return cached;
                const bytes =
                  cached?.bytes ?? sourceBytes.get(codeGraphCitationSourceKey({expectedContentHash, repositoryPath}));
                if (bytes === undefined) {
                  if (staleElsewhere) {
                    return yield* MemoryCodeCitationCaptureError.of(
                      `The cited file ${repositoryPath} changed since the graph was indexed; ${captureRecoveryMessage(preparation)} No indexing was started.`,
                      captureRecovery(before, 'exact-current-evidence-unavailable', preparation),
                    );
                  }
                  return yield* MemoryCodeCitationCaptureError.of(
                    `Code citation source changed during capture: ${repositoryPath}.`,
                  );
                }
                const source = needsText ? decodeUtf8(bytes) : undefined;
                if (needsText && source === undefined) {
                  return yield* MemoryCodeCitationCaptureError.of(
                    `Cited symbol source is not valid UTF-8: ${repositoryPath}.`,
                  );
                }
                const loaded = {
                  ...(source === undefined ? {} : {canonicalizer: createCodeGraphSourceSpanCanonicalizer(source)}),
                  bytes,
                };
                sourceCache.set(cacheKey, loaded);
                return loaded;
              });
            const captureFileCitation = Effect.fn('memoryCodeCitation.captureFile')(function* (
              repositoryPath: string,
              contentHash: string,
              index: number,
            ) {
              yield* readSource(repositoryPath, contentHash, false);
              return {
                citation: yield* createCitation({
                  extractorSet: snapshot.extractorSet,
                  fileContentHash: {algorithm: 'sha256', value: contentHash},
                  path: repositoryPath,
                  repositoryId: before.identity.repositoryId,
                  repositoryIdentityKind: before.identity.remoteIdentity ? 'remote' : 'local',
                  sourceCommit: snapshot.commit,
                  sourceDirty: snapshot.dirty,
                  ...(snapshot.graphContentId === undefined ? {} : {sourceGraphContentId: snapshot.graphContentId}),
                  sourceSnapshotId: snapshot.id,
                  target: {kind: 'file'},
                  version: MEMORY_CODE_CITATION_VERSION,
                }),
                index,
              };
            });
            const results = yield* Effect.forEach(
              targets,
              target =>
                Effect.gen(function* () {
                  if (target.target.kind === 'file') {
                    const file = fileByPath.get(target.target.path);
                    if (!file) {
                      if (
                        !codeGraphScopeAdmitsPath(
                          observationFromCodeGraphStatus(before)?.projectScope?.scope,
                          target.target.path,
                        )
                      ) {
                        return yield* MemoryCodeCitationCaptureError.of(
                          `Code citation path is outside the selected project graph${graphProject === undefined ? '' : ` ${graphProject}`}: ${target.target.path}. Select a project that includes this path or a full-repository graph.`,
                          undefined,
                          'outside-project-graph',
                        );
                      }
                      if (omitUnresolved) return undefined;
                      return yield* MemoryCodeCitationCaptureError.of(
                        codeCitationFileEligibility(target.target.path) === 'unsupported'
                          ? `Code citation path is not a supported graph source: ${target.target.path}. Keep it in ordinary prose or cite an indexed source file.`
                          : `Code citation path is not present in the exact current graph: ${target.target.path}. Use a graph-indexed repository-relative path.`,
                        undefined,
                        'code-reference-unresolved',
                      );
                    }
                    return yield* captureFileCitation(file.path, file.contentHash, target.index);
                  }
                  const symbol = symbolById.get(target.target.nodeId);
                  if (!symbol) {
                    if (omitUnresolved) return undefined;
                    return yield* MemoryCodeCitationCaptureError.of(
                      `Code graph symbol is absent from the exact current graph: ${target.target.nodeId}.`,
                      undefined,
                      'code-reference-unresolved',
                    );
                  }
                  if (isFileRootSymbol(symbol)) {
                    return yield* captureFileCitation(symbol.path, symbol.contentHash, target.index);
                  }
                  return yield* captureSymbolCitation(before, snapshot, symbol, target.index, readSource);
                }).pipe(Effect.mapError(error => captureError(target.ref, error))),
              {concurrency: 4},
            );
            const capturedTargets = EffectArray.filter(
              results,
              (result): result is NonNullable<(typeof results)[number]> => result !== undefined,
            );
            // Complete preservation before releasing the snapshot lease or returning
            // anchors: dirty source has no clean-Git recovery after worktree removal.
            const retainedTargets: CapturedCitation[] = [];
            for (const captured of capturedTargets) {
              const {citation} = captured;
              const bytes = sourceBytes.get(
                codeGraphCitationSourceKey({
                  expectedContentHash: citation.fileContentHash.value,
                  repositoryPath: citation.path,
                }),
              );
              const retained =
                bytes !== undefined &&
                (planOnly ||
                  (yield* retainCodeGraphCitationEvidence({
                    bytes,
                    checkoutId: before.identity.checkoutId,
                    objectFormat: before.identity.objectFormat,
                    referenceId: sha256HexSync(citation.id),
                    source: {
                      extractorSet: citation.extractorSet,
                      fileContentHash: citation.fileContentHash.value,
                      path: citation.path,
                      repositoryId: citation.repositoryId,
                      sourceCommit: citation.sourceCommit,
                      sourceDirty: citation.sourceDirty,
                      sourceSnapshotId: citation.sourceSnapshotId,
                    },
                    threadnoteHome: config.agentContextHome,
                    ...(retainedAt === undefined ? {} : {retainedAt}),
                  })));
              retainedTargets.push({
                ...captured,
                ...(graphProject === undefined ? {} : {project: graphProject}),
                citation: assertMemoryCodeCitation({
                  ...citation,
                  evidenceRetention: retained ? 'capsule-retained' : 'unavailable',
                }),
              });
            }
            // Capture callback failures as values so the outer capture error adapter
            // cannot relabel body, ownership, revision or relation failures.
            const result = yield* Effect.exit(use(retainedTargets));
            if (Exit.isFailure(result)) return result;
            if (enforceLeaseBudget && Number((yield* Clock.monotonicTimeNanos) - leaseStartedAt) / 1_000_000 >= 60_000)
              return yield* MemoryCodeCitationCaptureError.of('Projection citation lease expired.');
            const closingOptions = {
              project,
              manifestPath: config.manifestPath,
              observeWorktree: true,
              requestMaintenance: false,
            };
            const after = yield* (
              readReadyEvidence && query.withStatusSession
                ? query.withStatusSession(config.agentContextHome, cwd, undefined, closingOptions, Effect.succeed)
                : query.status(config.agentContextHome, cwd, closingOptions)
            ).pipe(Effect.mapError(error => captureError(cwd, error)));
            if (!sameExactSnapshot(before, after, allowStale, deliveredCommit !== undefined)) {
              return yield* MemoryCodeCitationCaptureError.of(
                'Repository graph or worktree changed while code citations were captured.',
              );
            }
            if (expectedCallerIdentity) yield* requireExpectedCallerIdentity(after, expectedCallerIdentity);
            if (expectedProjectScope) yield* requireExpectedProjectScope(after, expectedProjectScope);
            if (enforceLeaseBudget && Number((yield* Clock.monotonicTimeNanos) - leaseStartedAt) / 1000000 >= 60000)
              return yield* MemoryCodeCitationCaptureError.of('Projection citation lease expired.');
            return result;
          });
          return yield* enforceLeaseBudget
            ? leased.pipe(
                Effect.timeoutOrElse({
                  duration: Math.max(0, 60000 - Number((yield* Clock.monotonicTimeNanos) - leaseStartedAt) / 1000000),
                  orElse: () => MemoryCodeCitationCaptureError.of('Projection citation lease expired.'),
                }),
              )
            : leased;
        }),
      );
    const options = {project, manifestPath: config.manifestPath, observeWorktree: true, requestMaintenance: false};
    // Retain one repository session through this capture only. The independent
    // closing status above still reobserves identity, scope, worktree and snapshot.
    const result = yield* (
      query.withStatusSession
        ? query.withStatusSession(config.agentContextHome, cwd, undefined, options, captureAtStatus)
        : query.status(config.agentContextHome, cwd, options).pipe(Effect.flatMap(captureAtStatus))
    ).pipe(Effect.mapError(error => captureError(cwd, error)));
    return yield* Exit.isFailure(result) ? Effect.failCause(result.cause) : Effect.succeed(result.value);
  }).pipe(Effect.withSpan('memoryCodeCitation.captureRepositoryGroup'));
}
const requireExpectedCallerIdentity = Effect.fn('memoryCodeCitation.requireExpectedCallerIdentity')(function* (
  status: CodeGraphStatus,
  expected: ExpectedMemoryCodeCitationCallerIdentity,
) {
  if (status.identity.repositoryId !== expected.repositoryId || status.identity.worktreeId !== expected.worktreeId) {
    return yield* MemoryCodeCitationCaptureError.of('Code citation caller repository identity changed during capture.');
  }
});
const requireExpectedProjectScope = Effect.fn('memoryCodeCitation.requireExpectedProjectScope')(function* (
  status: CodeGraphStatus,
  expected: MemoryCodeCitationCaptureScopeExpectationV1,
) {
  if (!memoryCodeCitationProjectScopeMatches(status, expected)) {
    return yield* MemoryCodeCitationCaptureError.of(
      'kind' in expected && expected.kind === 'selected-project'
        ? "The run's bound graph project was not observed during code citation capture. Restore its manifest entry, index that graphProject from callerCwd, then retry the same workflow operation. No memory was written."
        : 'The selected project graph changed since deferred code citation capture; replace the memory with current code references.',
    );
  }
});
function isFileRootSymbol(symbol: CodeGraphSymbol): boolean {
  return ['asset', 'document', 'file', 'module', 'resource'].includes(symbol.kind);
}
const captureSymbolCitation = Effect.fn('memoryCodeCitation.captureSymbol')(function* (
  status: CodeGraphStatus,
  snapshot: NonNullable<CodeGraphStatus['readySnapshot']>,
  symbol: CodeGraphSymbol,
  index: number,
  readSource: (
    path: string,
    expectedContentHash: string,
    needsText: boolean,
  ) => Effect.Effect<
    {
      readonly bytes: Uint8Array;
      readonly canonicalizer?: ReturnType<typeof createCodeGraphSourceSpanCanonicalizer>;
    },
    unknown,
    SystemInfo
  >,
) {
  const loaded = yield* readSource(symbol.path, symbol.contentHash, true);
  const fragment = loaded.canonicalizer!.fragment(symbol.span);
  if (!fragment.ok) {
    return yield* MemoryCodeCitationCaptureError.of(
      `Code graph returned an invalid source span for ${symbol.id}: ${fragment.reason}.`,
    );
  }
  const signatureHash = symbol.signature === undefined ? undefined : yield* sha256Hex(symbol.signature);
  return {
    citation: yield* createCitation({
      extractorSet: snapshot.extractorSet,
      fileContentHash: {algorithm: 'sha256', value: symbol.contentHash},
      path: symbol.path,
      repositoryId: status.identity.repositoryId,
      repositoryIdentityKind: status.identity.remoteIdentity ? 'remote' : 'local',
      sourceCommit: snapshot.commit,
      sourceDirty: snapshot.dirty,
      ...(snapshot.graphContentId === undefined ? {} : {sourceGraphContentId: snapshot.graphContentId}),
      sourceSnapshotId: snapshot.id,
      target: {
        fragmentCanonicalization: CODE_GRAPH_SOURCE_SPAN_CANONICALIZATION_V1,
        fragmentHash: {algorithm: 'sha256', value: fragment.fragment.sha256},
        kind: 'symbol',
        language: symbol.language,
        name: symbol.name,
        nodeId: symbol.id,
        qualifiedName: symbol.qualifiedName,
        ...(signatureHash === undefined ? {} : {signatureHash: {algorithm: 'sha256' as const, value: signatureHash}}),
        span: symbol.span,
        symbolKind: symbol.kind,
      },
      version: MEMORY_CODE_CITATION_VERSION,
    }),
    index,
  };
});
export function normalizeMemoryCodeRefs(refs: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of refs) {
    const ref = EffectString.trim(raw);
    if (!ref) throw MemoryCodeCitationCaptureError.of('Code references must not be empty.');
    if (
      !LOCAL_SYMBOL_REF.test(ref) &&
      !QUALIFIED_SYMBOL_REF.test(ref) &&
      (EffectString.startsWith('/')(ref) ||
        EffectString.includes('\\')(ref) ||
        EffectArray.some(EffectString.split('/')(ref), segment => !segment || segment === '.' || segment === '..'))
    ) {
      throw MemoryCodeCitationCaptureError.of(
        `Code reference must be a safe repository-relative path: ${shownRef(ref)}.`,
      );
    }
    if (!seen.has(ref)) {
      seen.add(ref);
      normalized.push(ref);
    }
  }
  if (normalized.length > MAX_MEMORY_CODE_CITATIONS) {
    throw MemoryCodeCitationCaptureError.of(`A memory may cite at most ${MAX_MEMORY_CODE_CITATIONS} code references.`);
  }
  return normalized;
}
function createCitation(input: Parameters<typeof createMemoryCodeCitation>[0]) {
  return Effect.try({
    try: () => createMemoryCodeCitation(input),
    catch: cause => captureError('canonical citation metadata', cause),
  });
}
function requireExactCurrentSnapshot(
  status: CodeGraphStatus,
  preparation: MemoryCodeCitationGraphPreparationV1,
  allowStaleGraph: boolean,
): NonNullable<CodeGraphStatus['readySnapshot']> {
  if (status.readySnapshot === undefined) {
    throw MemoryCodeCitationCaptureError.of(
      `Code citations require an already-published ready graph; ${captureRecoveryMessage(preparation)} No indexing was started.`,
      captureRecovery(status, 'ready-graph-unavailable', preparation),
    );
  }
  if (!allowStaleGraph && (status.stale || status.freshness !== 'current')) {
    throw MemoryCodeCitationCaptureError.of(
      `Code citations require exact current graph evidence; ${captureRecoveryMessage(preparation)} No indexing was started.`,
      captureRecovery(status, 'exact-current-evidence-unavailable', preparation),
    );
  }
  return status.readySnapshot;
}
const MAXIMUM_DELIVERED_COMMIT_CANDIDATES = 16;
/**
 * The first ready clean snapshot whose cited files have the delivered commit's content: the worktree's own snapshot,
 * a snapshot at that commit, then recent snapshots of the repository, such as the base branch after a merge. The
 * snapshot commit must contain the delivered commit or its merge commit, such as a squash merge, so the citation names
 * a delivery that readers of the snapshot have.
 */
const selectDeliveredCommitSnapshot = Effect.fn('memoryCodeCitation.selectDeliveredCommitSnapshot')(function* (
  before: CodeGraphStatus,
  targets: readonly CaptureTarget[],
  preparation: MemoryCodeCitationGraphPreparationV1,
  deliveredCommit: string,
  mergeCommit?: string,
) {
  const store = yield* CodeGraphStore;
  const fs = yield* FileSystem.FileSystem;
  const {databasePath, identity} = before;
  const scopeKey = observationFromCodeGraphStatus(before)?.projectScope?.scope?.scopeKey;
  const repositoryRoot = yield* fs
    .realPath(identity.repoRoot)
    .pipe(Effect.mapError(error => captureError(identity.repoRoot, error)));
  const atCommit = yield* store
    .readySnapshotForCommit(databasePath, identity.repositoryId, deliveredCommit, undefined, scopeKey)
    .pipe(Effect.mapError(error => captureError(before.identity.repoRoot, error)));
  const atMergeCommit =
    mergeCommit === undefined
      ? undefined
      : yield* store
          .readySnapshotForCommit(databasePath, identity.repositoryId, mergeCommit, undefined, scopeKey)
          .pipe(Effect.mapError(error => captureError(before.identity.repoRoot, error)));
  const recent = yield* store
    .recentReadySnapshotsForRepository(databasePath, identity.repositoryId, scopeKey)
    .pipe(Effect.mapError(error => captureError(before.identity.repoRoot, error)));
  const candidates = EffectArray.dedupeWith(
    EffectArray.filter(
      [before.readySnapshot, atCommit, atMergeCommit, ...recent],
      (snapshot): snapshot is CodeGraphSnapshot =>
        snapshot !== undefined && snapshot.state === 'ready' && !snapshot.dirty,
    ),
    (left: CodeGraphSnapshot, right: CodeGraphSnapshot) => left.id === right.id,
  ).slice(0, MAXIMUM_DELIVERED_COMMIT_CANDIDATES);
  const paths = EffectArray.flatMap(targets, target => (target.target.kind === 'file' ? [target.target.path] : []));
  const symbolIds = EffectArray.flatMap(targets, target =>
    target.target.kind === 'symbol' ? [target.target.nodeId] : [],
  );
  for (const candidate of candidates) {
    if (
      !(yield* graphShareCommitIsAncestor(repositoryRoot, deliveredCommit, candidate.commit)) &&
      (mergeCommit === undefined || !(yield* graphShareCommitIsAncestor(repositoryRoot, mergeCommit, candidate.commit)))
    )
      continue;
    const evidence = yield* store
      .effectiveSnapshotCitationEvidence(databasePath, candidate.id, {paths, symbolIds})
      .pipe(Effect.mapError(error => captureError(identity.repoRoot, error)));
    const sources = [
      ...EffectArray.flatMap(evidence.filesByPaths, observation =>
        observation.file ? [{path: observation.file.path, contentHash: observation.file.contentHash}] : [],
      ),
      ...EffectArray.map(evidence.symbolsByIds, symbol => ({path: symbol.path, contentHash: symbol.contentHash})),
    ];
    if (sources.length < paths.length + symbolIds.length) continue;
    const delivered = yield* readCodeGraphCitationSources({
      commitOnly: true,
      objectFormat: identity.objectFormat,
      repositoryRoot,
      sourceCommit: deliveredCommit,
      sources: EffectArray.map(sources, source => ({
        expectedContentHash: source.contentHash,
        repositoryPath: source.path,
        requireBytes: false,
      })),
    }).pipe(Effect.mapError(error => captureError(identity.repoRoot, error)));
    if (
      EffectArray.every(sources, source =>
        delivered.has(
          codeGraphCitationSourceKey({expectedContentHash: source.contentHash, repositoryPath: source.path}),
        ),
      )
    )
      return candidate;
  }
  return yield* MemoryCodeCitationCaptureError.of(
    `No ready graph snapshot has the cited source of commit ${deliveredCommit}; ${captureRecoveryMessage(preparation)} No indexing was started.`,
    captureRecovery(before, 'exact-current-evidence-unavailable', preparation),
  );
});
function captureRecovery(
  status: CodeGraphStatus,
  code: MemoryCodeCitationCaptureRecoveryCode,
  preparation: MemoryCodeCitationGraphPreparationV1,
): MemoryCodeCitationCaptureRecoveryV1 {
  return {
    code,
    indexingStarted: false,
    observedGraph: {
      freshness: status.freshness,
      readySnapshot: status.readySnapshot === undefined ? 'absent' : 'available',
      stale: status.stale,
    },
    preparation,
    recovery: 'prepare-current-graph',
    retryCondition: 'after-current-graph-ready',
    retryable: true,
    type: 'memory-code-citation-capture-recovery',
    version: 1,
  };
}
function writerBusyRecovery(status: CodeGraphStatus): MemoryCodeCitationCaptureRecoveryV1 {
  return {
    code: 'graph-writer-busy',
    indexingStarted: false,
    observedGraph: {
      freshness: status.freshness,
      readySnapshot: status.readySnapshot === undefined ? 'absent' : 'available',
      stale: status.stale,
    },
    recovery: 'retry-capture',
    retryCondition: 'after-writer-available',
    retryable: true,
    type: 'memory-code-citation-capture-recovery',
    version: 1,
  };
}
function callerGraphPreparation(
  project?: string,
): Extract<MemoryCodeCitationGraphPreparationV1, {readonly target: 'callerCwd'}> {
  return {
    action: 'index-current-graph',
    arguments: [],
    command: graphIndexCommand(project),
    target: 'callerCwd',
  };
}
function worksetGraphPreparation(worksetName: string): MemoryCodeCitationGraphPreparationV1 {
  return {
    action: 'prepare-workset',
    arguments: [worksetName],
    command: MEMORY_CODE_CITATION_WORKSET_PREPARATION_COMMAND,
    target: 'workset',
  };
}
/** The project comes from the graph that was read, so the command prepares that same graph. */
function captureGroupPreparation(
  targets: readonly CaptureTarget[],
  project: string | undefined,
): MemoryCodeCitationGraphPreparationV1 {
  return EffectArray.some(targets, target => target.preparation.target === 'callerCwd')
    ? callerGraphPreparation(project)
    : targets[0].preparation;
}
function captureRecoveryMessage(preparation: MemoryCodeCitationGraphPreparationV1): string {
  return preparation.target === 'callerCwd'
    ? `run \`${preparation.command}\` from callerCwd, then retry.`
    : `prepare the routed Workset ${JSON.stringify(preparation.arguments[0])} with \`${preparation.command} <workset>\`, then retry.`;
}
function sameExactSnapshot(
  before: CodeGraphStatus,
  after: CodeGraphStatus,
  allowStaleGraph: boolean,
  // A delivered-commit capture reads a selected snapshot and commit objects, not the worktree's own snapshot.
  ignoreWorktreeSnapshot = false,
): boolean {
  return (
    (allowStaleGraph || (!after.stale && after.freshness === 'current')) &&
    before.databasePath === after.databasePath &&
    before.identity.repositoryId === after.identity.repositoryId &&
    before.identity.worktreeId === after.identity.worktreeId &&
    (ignoreWorktreeSnapshot || before.readySnapshot?.id === after.readySnapshot?.id)
  );
}
function captureError(target: string, cause: unknown): MemoryCodeCitationCaptureError {
  return Schema.is(MemoryCodeCitationCaptureError)(cause)
    ? cause
    : MemoryCodeCitationCaptureError.of(
        `Could not capture code citation ${target}: ${cause instanceof Error ? cause.message : String(cause)}`,
        undefined,
        undefined,
        isCodeGraphStoreError(cause) && cause.retryable,
      );
}
