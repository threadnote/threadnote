import * as EffectString from 'effect/String';
import * as Effect from 'effect';
export function uriSegment(value: string): string {
  const normalized = withoutUnsafeRuns(value, /[^a-z0-9._-]+/g);
  return normalized.length > 0 ? normalized : 'unknown';
}

/**
 * The form in which two spellings of a project or topic name are the same name. For a name in Latin letters and digits
 * it is the path segment. It keeps the letters and digits of every other script, which a path segment loses.
 */
export function nameKey(value: string): string {
  const normalized = withoutUnsafeRuns(EffectString.normalize('NFC')(value), /[^\p{L}\p{M}\p{N}._-]+/gu);
  return normalized.length > 0 ? normalized : value;
}

function withoutUnsafeRuns(value: string, unsafe: RegExp): string {
  const replaced = Effect.pipe(value, EffectString.toLowerCase, EffectString.replace(unsafe, '-'));
  let start = 0;
  while (replaced[start] === '-') start += 1;

  let end = replaced.length;
  while (end > start && replaced[end - 1] === '-') end -= 1;

  return Effect.pipe(replaced, EffectString.slice(start, end));
}
