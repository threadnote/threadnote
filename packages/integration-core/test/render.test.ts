import fc from 'fast-check';
import {describe, expect, it} from 'vitest';
import {scrubProviderText, splitUtf8} from '../src/render.js';
import {Array as EffectArray} from 'effect';

describe('bounded UTF-8 chunks', () => {
  it('reconstructs Unicode text within the byte budget without splitting code points', () => {
    const text = fc
      .array(
        fc.integer({min: 0, max: 0x10ffff}).filter(value => value < 0xd800 || value > 0xdfff),
        {maxLength: 200},
      )
      .map(values => String.fromCodePoint(...values));
    fc.assert(
      fc.property(text, fc.integer({min: 4, max: 128}), (value, budget) => {
        const chunks = splitUtf8(value, budget);
        expect(EffectArray.join(chunks, '')).toBe(value);
        for (const chunk of chunks) {
          expect(Buffer.byteLength(chunk)).toBeLessThanOrEqual(budget);
          expect(new TextDecoder('utf-8', {fatal: true}).decode(new TextEncoder().encode(chunk))).toBe(chunk);
        }
      }),
      {numRuns: 100},
    );
  });

  it('rejects byte limits that cannot hold a Unicode scalar value', () => {
    for (const limit of [0, 3, 4.5, Infinity]) expect(() => splitUtf8('value', limit)).toThrow(RangeError);
  });
});

describe('provider text credential check', () => {
  const providerToken = /\bmade_up_[a-z]{8,}/u;
  it.each([
    'password: made-up',
    'API-Key = made-up',
    'Authorization:made-up',
    'bearer made-up-value',
    'made-up\n-----END PRIVATE KEY-----',
    'https://user:made-up@example.com/',
    'made_up_provider',
    'ghp_madeup\u0000madeupmadeup',
    'pass\u0085word: made-up',
    'made_up\u0000_provider',
  ])('gives no text for %j', text => {
    expect(scrubProviderText(text, providerToken)).toBeUndefined();
  });
  it.each([
    ['The password and the API key are in the vault.\tDone.', 'The password and the API key are in the vault.\tDone.'],
    ['one\r\ntwo\rthree', 'one\ntwo\nthree'],
    ['a\u0000b\u0085c — é 😀', 'abc — é 😀'],
    ['https://x.com/home/abc /Users/made-up/file', 'https://x.com/home/abc /Users/made-up/file'],
    ['', ''],
  ])('cleans %j', (text, cleaned) => {
    expect(scrubProviderText(text, providerToken)).toBe(cleaned);
  });
});
