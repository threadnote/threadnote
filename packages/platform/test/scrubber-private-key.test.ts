import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect, it} from '@effect/vitest';
import {
  redactableTail,
  redactCredentialText,
  redactSensitiveText,
  scrubberBlocker,
} from '@threadnote/platform/scrubber';

const header = (label: string) => `-----BEGIN ${label}-----`;
const end = (label: string) => `-----END ${label}-----`;
const lines = (...values: readonly string[]) => EffectArray.join(values, '\n');
const key = (label = 'PRIVATE KEY') => lines(header(label), 'made-up', 'made-up=', end(label));
const SSH2 = {
  header: '---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----',
  end: '---- END SSH2 ENCRYPTED PRIVATE KEY ----',
};
const PUTTY = {
  header: 'PuTTY-User-Key-File-3: ssh-ed25519',
  end: `Private-MAC: ${EffectString.repeat(64)('0')}`,
};
const block = (label: string) => lines(header(label), 'visible', end(label));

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
      'PGP SECRET KEY BLOCK',
      'SM2 PRIVATE KEY',
      'TSS2 PRIVATE KEY',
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
    `${header('PRIVATE KEY')}made-up-----END PRIVATE ${'KEY'}${header('PRIVATE KEY')}\nmade-up`,
    '<secret><secret>',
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
  ...EffectArray.flatMap(
    [
      ['SSH2', SSH2, PUTTY.end],
      ['PuTTY', PUTTY, end('PRIVATE KEY')],
    ] as const,
    ([name, own, otherEnd]) =>
      [
        [name, lines('before', own.header, 'made-up', own.end, 'after'), 'before\n<secret>\nafter'],
        [`${name} without END`, lines('before', own.header, 'made-up'), 'before\n<secret>'],
        [`${name} END without a header`, lines('made-up', own.end, 'after'), '<secret>\nafter'],
        [
          `${name} with another END`,
          lines(own.header, 'made-up', otherEnd, 'made-up', own.end, 'after'),
          '<secret>\nafter',
        ],
      ] as const,
  ),
  [
    'PEM with other END lines',
    lines(header('PRIVATE KEY'), 'made-up', SSH2.end, PUTTY.end, 'made-up', end('PRIVATE KEY'), 'after'),
    '<secret>\nafter',
  ],
];

const visible = [
  block('PGP PUBLIC KEY BLOCK'),
  block('PGP MESSAGE'),
  block('PGP SIGNATURE'),
  block('CERTIFICATE'),
  block('PUBLIC KEY'),
  lines('---- BEGIN SSH2 PUBLIC KEY ----', 'Comment: "visible"', 'visible', '---- END SSH2 PUBLIC KEY ----'),
  lines('---', 'title: PRIVATE KEY', '---', '', '----', '', '-----', '', '| a | b |', '| ---- | ----- |', '| 1 | 2 |'),
  'PuTTY keys start with `PuTTY-User-Key-File-3:`, and older ones with PuTTY-User-Key-File-2. The Private-MAC: line is last.',
  'PuTTY-User-Key-File-2: the older format of PuTTY keys.',
  lines('PuTTY-User-Key-File-3:', '', 'Private-MAC:', '', 'Private-MAC: added in version 2'),
];

describe('private key redaction', () => {
  it.each(cases)('removes the whole key: %s', (_name, text, expected) => {
    expect(redactSensitiveText(text)).toBe(expected);
    expect(redactCredentialText(text)).toBe(expected);
    expect(redactSensitiveText(expected)).toBe(expected);
  });

  it.each([
    lines(header('RSA PRIVATE KEY'), 'made-up'),
    lines(header('PGP SECRET KEY BLOCK'), 'made-up'),
    lines(header('SM2 PRIVATE KEY'), 'made-up'),
    lines(SSH2.header, 'made-up'),
    lines(PUTTY.header, 'made-up'),
    lines('made-up', end('RSA PRIVATE KEY')),
    lines('made-up', SSH2.end),
    lines('made-up', PUTTY.end),
  ])('blocks a text with a header or an end mark: %s', text => {
    expect(scrubberBlocker(text)).toBe('private key');
  });

  it.each(visible)('keeps text without a private key: %s', text => {
    expect(redactSensitiveText(text)).toBe(text);
    expect(scrubberBlocker(text)).toBeUndefined();
  });

  it.each([
    ['PEM', key()],
    ['SSH2', lines(SSH2.header, 'made-up', 'made-up=', SSH2.end)],
    ['PuTTY', lines(PUTTY.header, ...EffectArray.makeBy(12, () => 'made-up'), PUTTY.end)],
  ])('keeps a cut %s text redactable at each cut and chunk border', (_name, cutKey) => {
    const text = `${EffectString.repeat(40)('visible ')}\n${cutKey}\n${EffectString.repeat(30)('after ')}${cutKey}\nlast`;
    for (const size of [1, 7, 40, 250, text.length])
      for (let limit = 128; limit < text.length; limit += 1) {
        let tail = '';
        for (let start = 0; start < text.length; start += size)
          tail = redactableTail(tail + EffectString.slice(start, start + size)(text), limit);
        const redacted = redactCredentialText(tail);
        expect(redacted).not.toMatch(/made-up|0000/u);
        expect(redacted).toMatch(/(?:^|<secret>)\nlast$/u);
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
      `---- BEGIN SSH2 ${long('PRIVATE KEY ')}`,
      long('---- END SSH2 '),
      long('PuTTY-User-Key-File-1: -'),
      `PuTTY-User-Key-File-${long('1')}`,
      long('Private-MAC: '),
      `Private-MAC:${long(' ')}`,
    ])
      expect(redactCredentialText(text)).toBe(text);
  });
});
