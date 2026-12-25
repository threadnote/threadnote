import {Array as EffectArray, Effect, pipe as EffectArrayPipe} from 'effect';
import {
  activePersonalMemoryUrisFromText,
  existingReferencedUris,
  formatReferencedContextPointers,
  recallHygieneNudges,
  referencedUrisFromRecords,
} from '@threadnote/memory/hygiene';
import {resourceIdIsWithin} from '@threadnote/store/resource-id';
import type {RuntimeConfig} from '../common.js';
import {readMemoryRecordsByUri} from '../memory.js';

export const recallHygieneHintsSection = Effect.fn('mcpServer.recallHygieneHints')(function* (
  config: RuntimeConfig,
  recallText: string,
) {
  const uris = activePersonalMemoryUrisFromText(recallText, config.user);
  if (uris.length === 0) {
    return undefined;
  }
  const records = yield* readMemoryRecordsByUri(config, uris);
  const nudges = recallHygieneNudges(recallText, {records, user: config.user});
  return nudges.length > 0
    ? EffectArray.join(['Memory hygiene hints:', ...EffectArray.map(nudges, nudge => `- ${nudge}`)], '\n')
    : undefined;
});

const MAX_REFERENCED_CONTEXT = 5;
/**
 * Resolves the one-way `references:` pointers carried by the personal memories
 * recall just surfaced and appends bounded URI-only pointers. The caller can
 * explicitly read a relevant pointer without recall inlining unrelated text.
 */
export const referencedContextSection = Effect.fn('mcpServer.referencedContext')(function* (
  config: RuntimeConfig,
  recallText: string,
  allowedUriScopes?: readonly string[],
) {
  const withinAllowedScope = (uri: string) =>
    allowedUriScopes === undefined ||
    EffectArray.some(allowedUriScopes, (scope): boolean => resourceIdIsWithin(uri, scope));
  const surfacedUris = EffectArrayPipe(activePersonalMemoryUrisFromText(recallText, config.user), __effectArrayValues =>
    EffectArray.filter(
      __effectArrayValues,
      (__effectArrayValue, __effectArrayIndex2) =>
        __effectArrayIndex2 in __effectArrayValues && withinAllowedScope(__effectArrayValue),
    ),
  );
  if (surfacedUris.length === 0) {
    return undefined;
  }
  const surfaced = yield* readMemoryRecordsByUri(config, surfacedUris);
  const referenced = EffectArrayPipe(referencedUrisFromRecords(surfaced, recallText), __effectArrayValues =>
    EffectArray.filter(
      __effectArrayValues,
      (__effectArrayValue, __effectArrayIndex2) =>
        __effectArrayIndex2 in __effectArrayValues && withinAllowedScope(__effectArrayValue),
    ),
  );
  if (referenced.length === 0) return undefined;
  const candidates = referenced.slice(0, MAX_REFERENCED_CONTEXT);
  const existingRecords = yield* readMemoryRecordsByUri(config, candidates);
  return formatReferencedContextPointers(existingReferencedUris(candidates, existingRecords), MAX_REFERENCED_CONTEXT);
});
