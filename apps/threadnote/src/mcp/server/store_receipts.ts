import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {codeRefWithoutLine, isCodeGraphSymbolRef, shownRef} from '@threadnote/context/citation/capture';

interface UncitedCodeRef {
  readonly reason: string;
  readonly ref: string;
}

/**
 * The requested references that the save did not cite. A symbol handle carries no requested path, so it does not count
 * while the graph can resolve it.
 */
export function uncitedCodeRefs(
  refs: readonly string[],
  citations: readonly {readonly path: string}[],
  codeGraph: boolean,
): readonly UncitedCodeRef[] {
  const cited = new Set(EffectArray.map(citations, citation => citation.path));
  // The citation of `path#name` and of `path:line` has the path of the file.
  const isCited = (ref: string) =>
    cited.has(ref) ||
    (!codeGraph && cited.has(codeRefWithoutLine(ref) ?? ref)) ||
    EffectArray.some([...cited], path => EffectString.startsWith(`${path}#`)(ref));
  return EffectArray.flatMap(EffectArray.dedupe(EffectArray.map(refs, EffectString.trim)), ref => {
    const isSymbol = isCodeGraphSymbolRef(ref);
    if ((codeGraph && isSymbol) || isCited(ref)) return [];
    const reason = codeGraph
      ? 'no current source evidence'
      : isSymbol
        ? 'symbol IDs are not available in this setup'
        : 'no regular file in this checkout';
    return [{reason, ref: shownRef(ref)}];
  });
}

/** Names each reference that the save dropped, so that the next save can give the correct path. */
export function withUncitedCodeRefReceipt(result: CallToolResult, uncited: readonly UncitedCodeRef[]): CallToolResult {
  if (result.isError === true || uncited.length === 0) return result;
  const names = EffectArray.join(
    EffectArray.map(uncited, ({reason, ref}) => `${ref} (${reason})`),
    ', ',
  );
  return {
    ...result,
    content: [...result.content, {type: 'text', text: `Not cited: ${names}.`}],
    structuredContent: {
      ...(result.structuredContent ?? {}),
      uncitedCodePaths: uncited.length,
      uncitedCodeRefs: EffectArray.map(uncited, ({ref}) => ref),
    },
  };
}

/** Names the older note without a project that has the topic of the saved note. */
export function withOlderNoteReceipt(
  result: CallToolResult,
  older: {readonly text: string; readonly uri: string} | undefined,
): CallToolResult {
  if (result.isError === true || older === undefined) return result;
  return {
    ...result,
    content: [...result.content, {type: 'text', text: older.text}],
    structuredContent: {...(result.structuredContent ?? {}), noteWithoutProject: older.uri},
  };
}

/** Names the other project that has notes of this repository. */
export const withEarlierProjectReceipt = (result: CallToolResult, text: string | undefined): CallToolResult =>
  result.isError === true || text === undefined
    ? result
    : {
        ...result,
        content: [...result.content, {type: 'text', text}],
        structuredContent: {...(result.structuredContent ?? {}), earlierProject: text},
      };
