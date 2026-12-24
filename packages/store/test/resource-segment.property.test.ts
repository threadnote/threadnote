import {Array as EffectArray} from 'effect';
import {fcProp} from '@threadnote/testing/fast-check-property';
import {describe, expect, it} from '@effect/vitest';
import * as FC from 'fast-check';
import {isNoteFileName, nameKey, noteFileName, uriSegment} from '@threadnote/store/resource-segment';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

const mixedInputArbitrary = FC.array(
  FC.oneof(FC.string({maxLength: 8}), FC.constantFrom('-', '_', '.', ' ', '/', '+', 'é', '中', 'क', '😀', 'İ')),
  {maxLength: 32},
).map(parts => EffectArray.join(parts, ''));

describe('uriSegment', () => {
  it('handles a long boundary run without a polynomial regular expression', () => {
    expect(uriSegment(Effect.pipe('-', EffectString.repeat(100_000)))).toBe('unknown');
  });

  it('preserves the established normalization behavior', () => {
    expect(uriSegment('  Project / Notes  ')).toBe('project-notes');
    expect(uriSegment('___Already.Safe___')).toBe('___already.safe___');
    expect(uriSegment('é中😀')).toBe('unknown');
  });

  fcProp(
    it,
    'matches the character-by-character model and is idempotent',
    {value: mixedInputArbitrary},
    ({value}) => {
      const normalized = uriSegment(value);

      expect(normalized).toBe(referenceUriSegment(value));
      expect(uriSegment(normalized)).toBe(normalized);
      expect(normalized).toMatch(/^[a-z0-9._-]+$/);
      expect(Effect.pipe(normalized, EffectString.startsWith('-'))).toBe(false);
      expect(Effect.pipe(normalized, EffectString.endsWith('-'))).toBe(false);
    },
    {fastCheck: {numRuns: 250}},
  );
});

describe('noteFileName', () => {
  it('keeps the name of a topic in Latin letters and separates the others', () => {
    expect(noteFileName({project: 'My App', topic: 'Lease / Recovery'})).toBe('lease-recovery.md');
    expect(noteFileName({project: 'demo', topic: '請求'})).toMatch(/^unknown-[0-9a-f]{10}\.md$/u);
    // One spelling in two Unicode forms is one name.
    expect(noteFileName({topic: 'cafe\u0301'})).toBe(noteFileName({topic: 'Caf\u00e9'}));
    // The hash has the project only when the folder does not tell the project from the others.
    expect(noteFileName({project: '日本語', topic: 'testing'})).not.toBe(
      noteFileName({project: '😀', topic: 'testing'}),
    );
    expect(noteFileName({project: 'demo', topic: '請求'})).toBe(noteFileName({topic: '請求'}));
    expect(noteFileName({kind: 'preference', project: '日本語', topic: 'testing'})).toBe('testing.md');
    // A file name has at most 255 bytes, and the plain name of a long topic does not change.
    const long = EffectString.repeat(200)('a');
    expect(noteFileName({topic: `${long}請求`}).length).toBeLessThan(100);
    expect(noteFileName({topic: long})).toBe(`${long}.md`);
  });

  fcProp(
    it,
    'gives two topics one file only when they are one name',
    {left: mixedInputArbitrary, project: mixedInputArbitrary, right: mixedInputArbitrary},
    ({left, project, right}) => {
      const [first, second] = [noteFileName({project, topic: left}), noteFileName({project, topic: right})];
      expect(first).toMatch(/^[a-z0-9._-]+\.md$/);
      expect(isNoteFileName(first, {project, topic: left})).toBe(true);
      expect(first === second).toBe(nameKey(left) === nameKey(right));
    },
    {fastCheck: {numRuns: 250}},
  );
});

function referenceUriSegment(value: string): string {
  let normalized = '';
  let replacingUnsafeRun = false;

  for (const character of Effect.pipe(value, EffectString.toLowerCase)) {
    if (isAllowed(character)) {
      normalized += character;
      replacingUnsafeRun = false;
    } else if (!replacingUnsafeRun) {
      normalized += '-';
      replacingUnsafeRun = true;
    }
  }

  const characters = [...normalized];
  while (characters[0] === '-') characters.shift();
  while (characters.at(-1) === '-') characters.pop();
  return characters.length > 0 ? EffectArray.join(characters, '') : 'unknown';
}

function isAllowed(character: string): boolean {
  return (
    (character >= 'a' && character <= 'z') ||
    (character >= '0' && character <= '9') ||
    character === '.' ||
    character === '_' ||
    character === '-'
  );
}
