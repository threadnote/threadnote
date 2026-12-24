import {Array as EffectArray} from 'effect';
import {credentialScrubberBlocker} from '@threadnote/platform/scrubber';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

/** The text with `\n` line ends and without control characters. */
export function normalizeProviderText(value: string): string {
  return EffectArray.join(
    EffectArray.filter([...Effect.pipe(value, EffectString.replace(/\r\n?/g, '\n'))], character => {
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

/**
 * True when the text of a provider holds a credential. A control character can split a credential, and its removal can
 * join a credential to the word before it, so the text before and after the normalization is checked.
 * `providerCredential` finds the keys of the provider itself and must not have the `g` flag.
 */
export function holdsProviderCredential(value: string, providerCredential: RegExp): boolean {
  return EffectArray.some(
    [value, normalizeProviderText(value)],
    text =>
      credentialScrubberBlocker(text) !== undefined ||
      /\b(?:password|api[_-]?key|api[_-]?token|access[_-]?token|client[_-]?secret|authorization)\b\s*[:=]\s*\S/iu.test(
        text,
      ) ||
      /\bbearer\s+\S{8,}/iu.test(text) ||
      providerCredential.test(text),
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
