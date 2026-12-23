import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect, it} from '@effect/vitest';
import {redactableTail, redactCredentialText, redactSensitiveText} from '@threadnote/platform/scrubber';

const header = (label: string) => `-----BEGIN ${label}-----`;
const end = (label: string) => `-----END ${label}-----`;
const lines = (...values: readonly string[]) => EffectArray.join(values, '\n');
const key = (label = 'PRIVATE KEY') => lines(header(label), 'made-up', 'made-up=', end(label));
const PUBLIC_PGP = lines(header('PGP PUBLIC KEY BLOCK'), 'visible', end('PGP PUBLIC KEY BLOCK'));

const cases: readonly (readonly [name: string, text: string, expected: string])[] = [
  ...EffectArray.map(
    [
      'PRIVATE KEY',
      'RSA PRIVATE KEY',
      'EC PRIVATE KEY',
      'DSA PRIVATE KEY',
      'OPENSSH PRIVATE KEY',
      'ENCRYPTED PRIVATE KEY',
      'PGP PRIVATE KEY BLOCK',
    ],
    label => [label, `before\n${key(label)}\nafter`, 'before\n<secret>\nafter'] as const,
  ),
  ['no END', lines('before', header('PRIVATE KEY'), 'made-up', '', 'made-up'), 'before\n<secret>'],
  ['an END without a header', lines('made-up', 'made-up', end('PRIVATE KEY'), 'after'), '<secret>\nafter'],
  ['an END after a key', lines(key(), 'made-up', end('PRIVATE KEY'), 'after'), '<secret><secret>\nafter'],
  [
    'an END with another label',
    lines(header('RSA PRIVATE KEY'), 'made-up', end('PRIVATE KEY'), 'after'),
    '<secret>\nafter',
  ],
  ['two keys', lines(key(), 'between', key('EC PRIVATE KEY'), 'after'), '<secret>\nbetween\n<secret>\nafter'],
  [
    'two keys with shared dashes',
    `${header('PRIVATE KEY')}made-up-----END PRIVATE ${'KEY'}${key()} after`,
    '<secret><secret> after',
  ],
  [
    'indented',
    EffectString.replace(/^/gmu, '    ')(lines('before', key(), 'after')),
    '    before\n    <secret>\n    after',
  ],
  ['quoted', EffectString.replace(/^/gmu, '> ')(lines('before', key(), 'after')), '> before\n> <secret>\n> after'],
  ['JSON', JSON.stringify({text: `before\n${key()}\nafter`}), String.raw`{"text":"before\n<secret>\nafter"}`],
  ['CRLF', EffectString.replace(/\n/gu, '\r\n')(`before\n${key()}\nafter`), 'before\r\n<secret>\r\nafter'],
  ['one line', EffectString.replace(/\n/gu, ' ')(`before\n${key()}\nafter`), 'before <secret> after'],
  ['password=', `password=${key()}\nafter`, 'password=[REDACTED]\nafter'],
  ['password= without END', `password=${header('PRIVATE KEY')}\nmade-up`, 'password=[REDACTED]'],
  ['Authorization:', `Authorization: ${key()}\nafter`, 'Authorization: [REDACTED]\nafter'],
  ['a public PGP key', PUBLIC_PGP, PUBLIC_PGP],
];

describe('private key redaction', () => {
  it.each(cases)('removes the whole key: %s', (_name, text, expected) => {
    expect(redactSensitiveText(text)).toBe(expected);
    expect(redactCredentialText(text)).toBe(expected);
    expect(redactSensitiveText(expected)).toBe(expected);
  });

  it('keeps a cut text redactable at each cut and chunk border', () => {
    const text = `${EffectString.repeat(40)('visible ')}\n${key()}\n${EffectString.repeat(30)('after ')}${key()}\nlast`;
    for (const size of [1, 7, 40, 250, text.length])
      for (let limit = 128; limit < text.length; limit += 1) {
        let tail = '';
        for (let start = 0; start < text.length; start += size)
          tail = redactableTail(tail + EffectString.slice(start, start + size)(text), limit);
        const redacted = redactCredentialText(tail);
        expect(redacted).not.toContain('made-up');
        expect(redacted).toMatch(/<secret>\nlast$/u);
        expect(tail.length).toBeLessThanOrEqual(limit + 128);
      }
  });

  it('reads long text once', () => {
    // The size makes a quadratic scan exceed the test timeout.
    const long = (text: string) => EffectString.repeat(Math.ceil(1_000_000 / text.length))(text);
    expect(redactCredentialText(long(`${header('PRIVATE KEY')}\n`))).toBe('<secret>');
    for (const text of [
      long('-----END '),
      `-----BEGIN ${long('A')}`,
      `-----END ${long('PRIVATE KEY ')}`,
      long('-----BEGIN PRIVATE '),
    ])
      expect(redactCredentialText(text)).toBe(text);
  });
});
