import {Array as EffectArray, Effect, Option, String as EffectString} from 'effect';
import {captureMemoryCodeCitations, normalizeMemoryCodeRefs} from '@threadnote/context/citation/capture';
import {codeRefPaths, codeRefTextPaths, uniqueCodeRefPaths} from '@threadnote/context/citation/declaration';
import {remoteRepositoryIdentity, resolveRepositoryIdentity} from '@threadnote/graph/repository';
import type {RepositoryIdentity} from '@threadnote/graph/types';
import {readLocalMemoryRecordsByUri} from '@threadnote/memory/local-path';
import {isReadCleanupUnconfirmed} from '@threadnote/platform/read_deadline';
import {MAX_RECALL_CODE_LINK_ANCHORS, type RecallCodeLinkAnchor} from '@threadnote/recall/code_links';
import type {RecallEligibilityPolicy} from '@threadnote/recall/eligibility';
import {readRecallCodeLinks} from '@threadnote/recall/index';
import type {RecallHit, RecallUncheckedCodeLink} from '@threadnote/recall/results';
import {codeGraphEnabled, type RuntimeConfig} from '@threadnote/workspace/config';
import {uriSegment} from '@threadnote/workspace/manifest';

/**
 * Code references of a recall: repository-relative paths and `cgs_` symbol IDs. They find the memories cited to that
 * code. A path needs no code graph, because agents ask about files that they are editing. A symbol ID needs a ready
 * graph, and a reference that cannot be resolved is a warning, not a failure. `path#name` finds the memories of the file.
 */

const SYMBOL_REF = /^cgs_/u;
const REPOSITORY_ADDRESS_MAXIMUM_CHARACTERS = 2_048;

/** Finds the memories cited to a path. The file does not have to exist. */
export const recallCodePathAnchor = (
  identity: Pick<RepositoryIdentity, 'remoteIdentity' | 'repositoryId'>,
  path: string,
): RecallCodeLinkAnchor => ({
  id: path,
  path,
  repositoryId: identity.repositoryId,
  repositoryIdentityKind: identity.remoteIdentity ? 'remote' : 'local',
  target: {kind: 'path'},
});

/** Trimmed, unique references in request order. Throws for an unsafe reference or more than eight. */
export function parseRecallCodeRefs(refs: readonly string[]): readonly string[] {
  const normalized = normalizeMemoryCodeRefs(refs);
  const unsupported = EffectArray.findFirst(normalized, ref => /^(?:cgr_|[A-Za-z]:)/u.test(ref));
  if (Option.isSome(unsupported))
    throw new Error(`Code reference must be a repository-relative path or a cgs_ ID: ${unsupported.value}.`);
  return normalized;
}

/** The code references of one recall. With `remoteCode`, `codeRefs` is empty, so nothing reads a checkout. */
export interface RecallCodeInput {
  readonly codeRefs: readonly string[];
  readonly remoteCode?: RemoteCodeRefs;
}

/** The code references of a caller with a checkout. Throws for a reference that is not usable. */
export function parseLocalCodeInput(refs: readonly string[], absoluteCwd: boolean): RecallCodeInput {
  if (refs.length > 0 && !absoluteCwd) throw new Error('requires absolute callerCwd when codeRefs are provided.');
  return {codeRefs: parseRecallCodeRefs(refs)};
}

/** The code references of a caller of a server. Throws for a reference or an address that is not usable. */
export function parseRemoteCodeInput(refs: readonly string[], repository: unknown): RecallCodeInput {
  if (refs.length === 0 && repository === undefined) return {codeRefs: []};
  if (refs.length === 0 || typeof repository !== 'string') throw new Error('needs codeRefs and repository together.');
  return {codeRefs: [], remoteCode: parseRemoteCodeRefs(refs, repository)};
}

/** The files that a caller names on a server without its checkout: a repository identity and paths of it. */
interface RemoteCodeRefs {
  readonly paths: readonly string[];
  readonly remoteIdentity: string;
  readonly repositoryId: string;
}

/**
 * The files of a caller whose checkout is on another computer. Throws for anything that is not a repository path or a
 * Git remote address. A message never repeats the input, because an address can hold a credential.
 */
function parseRemoteCodeRefs(refs: readonly string[], repository: string): RemoteCodeRefs {
  const identity = remoteAddressIdentity(repository);
  if (identity === undefined)
    throw new Error(
      'repository must be the Git remote address of the codeRefs, such as https://github.com/org/repo.git or git@github.com:org/repo.git. A password, an https user name, a query, a fragment and a local path are refused.',
    );
  const paths = remoteCodeRefPaths(refs);
  if (paths === undefined)
    throw new Error(
      `codeRefs must be 1 to ${MAX_RECALL_CODE_LINK_ANCHORS} safe paths relative to the repository root. Symbol IDs are refused.`,
    );
  return {...identity, paths};
}

/** Only ssh has a user name that is no credential. The short ssh form has no place for a password. */
function remoteAddressIdentity(repository: string) {
  if (repository.length > REPOSITORY_ADDRESS_MAXIMUM_CHARACTERS) return undefined;
  const address = EffectString.trim(repository);
  if (/[?#]/u.test(address)) return undefined;
  if (EffectString.includes('://')(address)) {
    const url = URL.parse(address);
    if (url === null || url.password !== '' || (url.username !== '' && url.protocol !== 'ssh:')) return undefined;
  } else if (!/^(?:[^@/:]+@)?[^@/:]+:[^@]+$/u.test(address)) return undefined;
  return remoteRepositoryIdentity(address);
}

function remoteCodeRefPaths(refs: readonly string[]): readonly string[] | undefined {
  try {
    const parsed = parseRecallCodeRefs(refs);
    const readings = EffectArray.map(parsed, ref => parseRecallCodeRefs(codeRefTextPaths(ref)));
    return EffectArray.some(parsed, ref => SYMBOL_REF.test(ref)) ? undefined : uniqueCodeRefPaths(readings);
  } catch {
    return undefined;
  }
}

/**
 * The authorized memories cited to the references, outcomes first, and short warnings. The read applies the URI scope,
 * eligibility and inactive filter of the recall, so a code reference never widens access.
 */
export const readRecallCodeRefMemories = Effect.fn('recall.readCodeRefMemories')(function* (
  config: RuntimeConfig,
  input: {
    readonly allowedUriScopes?: readonly string[];
    readonly callerCwd: string;
    readonly codeRefs: readonly string[];
    readonly eligibility: RecallEligibilityPolicy;
    readonly includeInactive: boolean;
    readonly project?: string;
  },
) {
  const symbols = EffectArray.filter(input.codeRefs, ref => SYMBOL_REF.test(ref));
  const paths = EffectArray.difference(input.codeRefs, symbols);
  const identity =
    paths.length > 0
      ? Option.getOrUndefined(yield* resolveRepositoryIdentity(input.callerCwd).pipe(Effect.option))
      : undefined;
  const unresolved: string[] = identity === undefined ? [...paths] : [];
  const anchors: RecallCodeLinkAnchor[] =
    identity === undefined
      ? []
      : EffectArray.map(uniqueCodeRefPaths(yield* codeRefPaths(input.callerCwd, paths)), path =>
          recallCodePathAnchor(identity, path),
        );
  for (const ref of symbols) {
    const captured = yield* captureMemoryCodeCitations(config, {
      callerCwd: input.callerCwd,
      project: input.project,
      refs: [ref],
      planOnly: true,
      writerWaitTimeoutMilliseconds: 0,
    }).pipe(Effect.option);
    const [citation] = Option.getOrElse(captured, () => []);
    if (citation === undefined) unresolved.push(ref);
    else anchors.push(citation);
  }
  const symbolNeed = codeGraphEnabled(config)
    ? '; cgs_ IDs need a ready graph'
    : EffectArray.some(unresolved, ref => SYMBOL_REF.test(ref))
      ? '; cgs_ IDs are not available in this setup'
      : '';
  const warnings =
    unresolved.length === 0
      ? []
      : [
          `Code references not resolved: ${EffectArray.join(unresolved, ', ')}. Paths need a Git checkout at callerCwd${symbolNeed}.`,
        ];
  if (anchors.length === 0) return {uris: [] as readonly string[], warnings};
  const linked = yield* readAnchorMemories(config, {
    ...input,
    allowedUriScopes: input.allowedUriScopes?.length
      ? input.allowedUriScopes
      : [`threadnote://user/${uriSegment(config.user)}/memories`],
    anchors,
  });
  return {...linked, warnings: [...warnings, ...linked.warnings]};
});

/**
 * The memories that cite the files of a remote caller, and what each one stores about these files. The scopes limit the
 * search in the index, so a memory outside them gives the same answer as no memory.
 */
const readRemoteCodeRefMemories = Effect.fn('recall.readRemoteCodeRefMemories')(function* (
  config: RuntimeConfig,
  input: {
    readonly allowedUriScopes: readonly string[];
    readonly code: RemoteCodeRefs;
    readonly eligibility: RecallEligibilityPolicy;
    readonly includeInactive: boolean;
  },
) {
  const {code} = input;
  const linked = yield* readAnchorMemories(config, {
    ...input,
    anchors: EffectArray.map(code.paths, path => recallCodePathAnchor(code, path)),
  });
  const records = yield* readLocalMemoryRecordsByUri(config, linked.uris);
  const codeLinks = new Map(
    EffectArray.map(records, ({metadata, uri}): readonly [string, readonly RecallUncheckedCodeLink[]] => [
      uri,
      EffectArray.dedupeWith(
        EffectArray.flatMap(metadata.codeCitations ?? [], citation =>
          citation.repositoryId === code.repositoryId && EffectArray.contains(code.paths, citation.path)
            ? [
                {
                  commit: citation.sourceCommit,
                  fileHash: citation.fileContentHash.value,
                  path: citation.path,
                  status: 'not-checked' as const,
                },
              ]
            : [],
        ),
        (left, right) => left.path === right.path && left.commit === right.commit && left.fileHash === right.fileHash,
      ),
    ]),
  );
  return {...linked, codeLinks};
});

/** An empty scope list reads nothing: the index would take it as no limit. */
const readAnchorMemories = Effect.fn('recall.readAnchorMemories')(function* (
  config: RuntimeConfig,
  input: {
    readonly allowedUriScopes: readonly string[];
    readonly anchors: readonly RecallCodeLinkAnchor[];
    readonly eligibility: RecallEligibilityPolicy;
    readonly includeInactive: boolean;
  },
) {
  const links =
    input.allowedUriScopes.length === 0
      ? Option.some([])
      : yield* readRecallCodeLinks(config, {
          allowedUriScopes: input.allowedUriScopes,
          anchors: input.anchors,
          eligibility: input.eligibility,
          includeInactive: input.includeInactive,
        }).pipe(
          Effect.asSome,
          Effect.catchIf(
            error => !isReadCleanupUnconfirmed(error),
            () => Effect.succeedNone,
          ),
        );
  if (Option.isNone(links))
    return {uris: [] as readonly string[], warnings: ['The memories cited to code could not be read.']};
  const uris = [...new Set(EffectArray.map(links.value, link => link.uri))];
  return {uris, warnings: uris.length > 0 ? [] : ['No memory is cited to the requested code references.']};
});

interface RequestedCodeMemories {
  readonly codeLinks?: ReadonlyMap<string, readonly RecallUncheckedCodeLink[]>;
  readonly uris: readonly string[];
  readonly warnings: readonly string[];
}

/** The memories cited to the code references of a recall, or `undefined` for a recall without them. */
export const readRequestedCodeMemories = Effect.fn('recall.readRequestedCodeMemories')(function* (
  config: RuntimeConfig,
  params: RecallCodeInput & {
    readonly allowedUriScopes: readonly string[] | undefined;
    readonly callerCwd: string | undefined;
    readonly includeArchived: boolean;
    readonly pinnedUri: string | undefined;
    readonly project: string | undefined;
  },
  eligibility: RecallEligibilityPolicy,
) {
  const {callerCwd, codeRefs, includeArchived: includeInactive, project, remoteCode} = params;
  const allowedUriScopes = params.allowedUriScopes ?? (params.pinnedUri ? [params.pinnedUri] : undefined);
  const memories: RequestedCodeMemories | undefined =
    remoteCode !== undefined
      ? yield* readRemoteCodeRefMemories(config, {
          allowedUriScopes: allowedUriScopes ?? [],
          code: remoteCode,
          eligibility,
          includeInactive,
        })
      : codeRefs.length === 0 || callerCwd === undefined
        ? undefined
        : yield* readRecallCodeRefMemories(config, {
            allowedUriScopes,
            callerCwd,
            codeRefs,
            eligibility,
            includeInactive,
            project,
          });
  return memories;
});

/** Adds to each result what its memory stores about the requested files. */
export const withCodeLinks = (hits: readonly RecallHit[], codeLinks: RequestedCodeMemories['codeLinks']) =>
  EffectArray.map(hits, hit => {
    const links = codeLinks?.get(hit.uri);
    return links === undefined ? hit : {...hit, codeLinks: links};
  });
