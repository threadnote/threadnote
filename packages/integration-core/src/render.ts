import {Array as EffectArray} from 'effect';
import {applyScrubber, credentialScrubberBlocker} from '@threadnote/platform/scrubber';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

/**
 * The text of a provider without local paths, carriage returns and control characters, or undefined when it holds a
 * credential. `providerCredential` finds the keys of the provider itself and must not have the `g` flag.
 */
export function scrubProviderText(value: string, providerCredential: RegExp): string | undefined {
  if (
    credentialScrubberBlocker(value) ||
    /\b(?:password|api[_-]?key|api[_-]?token|access[_-]?token|client[_-]?secret|authorization)\b\s*[:=]\s*\S/iu.test(
      value,
    ) ||
    /\bbearer\s+\S{8,}/iu.test(value) ||
    providerCredential.test(value)
  )
    return undefined;
  const result = applyScrubber(value, {redact: true});
  if (result.blocker) return undefined;
  return EffectArray.join(
    EffectArray.filter([...Effect.pipe(result.cleaned, EffectString.replace(/\r\n?/g, '\n'))], character => {
      const code = Effect.pipe(
        character,
        EffectString.charCodeAt(0),
        Effect.Option.getOrElse(() => NaN),
      );
      return (code >= 32 || code === 10 || code === 9) && (code < 127 || code > 159);
    }),
    '',
  );
}
export function splitUtf8(value: string, maxBytes: number): readonly string[] {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 4) throw new RangeError('Invalid chunk byte limit.');
  const chunks: string[] = [];
  let chunk = '';
  let size = 0;
  for (const character of value) {
    const width = Buffer.byteLength(character);
    if (size + width > maxBytes && chunk !== '') {
      chunks.push(chunk);
      chunk = '';
      size = 0;
    }
    chunk += character;
    size += width;
  }
  if (chunk !== '') chunks.push(chunk);
  return chunks;
}
