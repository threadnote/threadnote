import {Array as EffectArray, Option as EffectOption, Schema} from 'effect';
import * as Effect from 'effect';
import * as EffectString from 'effect/String';

import {isMemoryId, memoryIdentityAlias} from '@threadnote/memory/identity-alias';
import type {ContextBriefLogicalResultV1, ContextBriefMemoryTitleV1, ContextBriefV1} from './types.js';

const CONTEXT_BRIEF_MEMORY_TITLES = 5;
const MEMORY_TITLE_CHARACTERS = 100;

export const ContextBriefMemoryTitlesSchema: Schema.Schema<readonly ContextBriefMemoryTitleV1[]> = Schema.Array(
  Schema.Struct({title: Schema.String, uri: Schema.String}),
);

/**
 * Name the best decisions that the brief found but does not show, so an agent can read one by its URI. They stay in
 * the omission count, because the brief gives no evidence from them.
 */
export function withContextBriefMemoryTitles(
  brief: ContextBriefV1,
  logical: ContextBriefLogicalResultV1,
  fits: (brief: ContextBriefV1) => boolean,
): ContextBriefV1 {
  if (brief.mode === 'resume' || brief.durableDecisions.length === 0) return brief;
  const shown = new Set(EffectArray.map(brief.durableDecisions, memory => memory.uri));
  const titles = EffectArray.map(
    EffectArray.filter(
      logical.durableDecisions,
      memory => !shown.has(memory.uri) && !shown.has(memoryAlias(memory.memoryId) ?? memory.uri),
    ).slice(0, CONTEXT_BRIEF_MEMORY_TITLES),
    memory => ({title: memoryTitle(memory.excerpt), uri: memory.uri}),
  );
  for (let count = titles.length; count > 0; count -= 1) {
    const candidate = {...brief, moreDecisions: titles.slice(0, count)};
    if (fits(candidate)) return candidate;
  }
  return brief;
}

/** The brief can show a memory by this alias in place of its URI. */
function memoryAlias(memoryId: string | undefined): string | undefined {
  return memoryId !== undefined && isMemoryId(memoryId) ? memoryIdentityAlias(memoryId) : undefined;
}

/** The first line with text, without its heading or list mark. */
function memoryTitle(excerpt: string): string {
  const line = Effect.pipe(
    excerpt,
    EffectString.split(/\r?\n/gu),
    EffectArray.map(text => Effect.pipe(text, EffectString.replace(/^\s*(?:#{1,6}|[-*+])\s+/u, ''), EffectString.trim)),
    EffectArray.findFirst(text => text.length > 0),
    EffectOption.getOrElse(() => ''),
  );
  const characters = [...line];
  return characters.length <= MEMORY_TITLE_CHARACTERS
    ? line
    : `${EffectArray.join(characters.slice(0, MEMORY_TITLE_CHARACTERS - 1), '')}…`;
}
