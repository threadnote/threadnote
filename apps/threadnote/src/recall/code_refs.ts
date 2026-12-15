import {Array as EffectArray, Console, Effect, Option} from 'effect';
import {captureMemoryCodeCitations, normalizeMemoryCodeRefs} from '@threadnote/context/citation/capture';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import {isReadCleanupUnconfirmed} from '@threadnote/platform/read_deadline';
import type {RecallCodeLinkAnchor} from '@threadnote/recall/code_links';
import type {RecallEligibilityPolicy} from '@threadnote/recall/eligibility';
import {readRecallCodeLinks} from '@threadnote/recall/index';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {uriSegment} from '@threadnote/workspace/manifest';
import type {RecallOptions} from '../types.js';
import {getInvocationCwd} from '../utils.js';

/**
 * Code references of a recall: repository-relative paths and `cgs_` symbol IDs. They find the memories cited to that
 * code. A path needs no code graph, because agents ask about files that they are editing. A symbol ID needs a ready
 * graph, and a reference that cannot be resolved is a warning, not a failure.
 */

const SYMBOL_REF = /^cgs_/u;

/** Trimmed, unique references in request order. Throws for an unsafe reference or more than eight. */
export function parseRecallCodeRefs(refs: readonly string[]): readonly string[] {
  const normalized = normalizeMemoryCodeRefs(refs);
  const unsupported = EffectArray.findFirst(normalized, ref => /^(?:cgr_|[A-Za-z]:)/u.test(ref));
  if (Option.isSome(unsupported))
    throw new Error(`Code reference must be a repository-relative path or a cgs_ ID: ${unsupported.value}.`);
  return normalized;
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
  const identity = EffectArray.some(input.codeRefs, ref => !SYMBOL_REF.test(ref))
    ? Option.getOrUndefined(yield* resolveRepositoryIdentity(input.callerCwd).pipe(Effect.option))
    : undefined;
  const unresolved: string[] = [];
  const anchors: RecallCodeLinkAnchor[] = [];
  for (const ref of input.codeRefs) {
    if (!SYMBOL_REF.test(ref)) {
      if (identity === undefined) unresolved.push(ref);
      else
        anchors.push({
          id: ref,
          path: ref,
          repositoryId: identity.repositoryId,
          repositoryIdentityKind: identity.remoteIdentity ? 'remote' : 'local',
          target: {kind: 'path'},
        });
      continue;
    }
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
  const warnings =
    unresolved.length === 0
      ? []
      : [
          `Code references not resolved: ${EffectArray.join(unresolved, ', ')}. Paths need a Git checkout at callerCwd; cgs_ IDs need a ready graph.`,
        ];
  if (anchors.length === 0) return {uris: [] as readonly string[], warnings};
  const links = yield* readRecallCodeLinks(config, {
    allowedUriScopes: input.allowedUriScopes?.length
      ? input.allowedUriScopes
      : [`threadnote://user/${uriSegment(config.user)}/memories`],
    anchors,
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
    return {uris: [] as readonly string[], warnings: [...warnings, 'The memories cited to code could not be read.']};
  const uris = [...new Set(EffectArray.map(links.value, link => link.uri))];
  return {
    uris,
    warnings: uris.length > 0 ? warnings : [...warnings, 'No memory is cited to the requested code references.'],
  };
});

/** The cited memories for `threadnote recall --code-ref`. Warnings go to stderr. */
export const readCliRecallCodeRefs = Effect.fn('recall.readCliCodeRefs')(function* (
  config: RuntimeConfig,
  options: RecallOptions & {readonly codeRefs: readonly string[]},
  eligibility: RecallEligibilityPolicy,
) {
  if (options.codeRefs.length === 0 || options.dryRun === true) return undefined;
  const linked = yield* readRecallCodeRefMemories(config, {
    allowedUriScopes: options.uri ? [options.uri] : undefined,
    callerCwd: options.callerCwd ?? (yield* getInvocationCwd()),
    codeRefs: options.codeRefs,
    eligibility,
    includeInactive: options.includeArchived === true,
    project: options.project,
  });
  yield* Effect.forEach(linked.warnings, warning => Console.warn(warning), {discard: true});
  return linked.uris;
});
