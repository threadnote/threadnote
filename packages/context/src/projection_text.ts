import * as Effect from 'effect';
import * as EffectString from 'effect/String';
import type {ContextBriefV1} from './types.js';

export function compactContextBriefTask(task: string): ContextBriefV1['task'] {
  const summary = jsonStringPrefix(task, 162);
  return {summary, truncated: summary !== task};
}

/** Bound the serialized JSON string, including quotes and escape expansion. */
export function jsonStringPrefix(value: string, maximumBytes: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(JSON.stringify(value)).byteLength <= maximumBytes) return value;
  let prefix = '';
  for (const character of value) {
    if (encoder.encode(JSON.stringify(`${prefix}${character}…`)).byteLength > maximumBytes) break;
    prefix += character;
  }
  return `${prefix}…`;
}

/**
 * A projected path is cut only when it is longer than an ordinary repository path. A cut path cannot be opened,
 * so the earlier 32 to 96 byte caps made most evidence locations unusable.
 */
export const CONTEXT_BRIEF_PATH_BYTES = 256;

/** The longest excerpt of a memory that cites the requested code. */
export const CONTEXT_BRIEF_CODE_EXCERPT_BYTES = 96;

/** The longest whole-code-point prefix of value within maximumBytes, without an ellipsis. */
export function utf8Head(value: string, maximumBytes: number): string {
  const encoder = new TextEncoder();
  let head = '';
  for (const character of value) {
    if (encoder.encode(`${head}${character}`).byteLength > maximumBytes) break;
    head += character;
  }
  return head;
}

export function utf8Prefix(value: string, maximumBytes: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(value).byteLength <= maximumBytes) return value;
  let prefix = '';
  for (const character of value) {
    if (encoder.encode(`${prefix}${character}…`).byteLength > maximumBytes) break;
    prefix += character;
  }
  return `${prefix}…`;
}

/** Stands at the end of a handoff field that has a code block. The brief shows the address of the handoff next to it. */
export const CONTINUATION_CODE_MARK = '[code omitted; read handoff]';

/** Cuts a text of a handoff. A code mark at its end stays: only the text before it is cut. */
export function cutHandoffText(value: string, maximumBytes: number, cut = utf8Prefix): string {
  const text = cut(value, maximumBytes);
  const mark = ` ${CONTINUATION_CODE_MARK}`;
  return text === value || !Effect.pipe(value, EffectString.endsWith(mark))
    ? text
    : `${cut(Effect.pipe(value, EffectString.slice(0, -mark.length)), maximumBytes - mark.length)}${mark}`;
}
