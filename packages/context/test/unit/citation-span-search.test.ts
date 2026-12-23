import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, Exit, Fiber} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect} from 'vitest';
import {createCodeGraphSourceSpanCanonicalizer} from '@threadnote/graph/citation/primitives';
import type {MemoryCodeCitationSymbolTargetV1} from '@threadnote/memory/code/citation';
import {
  CITED_SPAN_BRIEF_BYTES,
  CITED_SPAN_LINK_BYTES,
  citedSpanSource,
  citedTextSearch,
  findCitedSpan,
} from '../../src/citation/declaration.js';

type Span = MemoryCodeCitationSymbolTargetV1['span'];

const target = (hash: string, span: Span): MemoryCodeCitationSymbolTargetV1 => ({
  fragmentCanonicalization: 'utf8-source-span-v1',
  fragmentHash: {algorithm: 'sha256', value: hash},
  kind: 'symbol',
  language: 'typescript',
  name: 'subject',
  nodeId: `cgs_${EffectString.repeat(32)('a')}`,
  qualifiedName: 'subject',
  span,
  symbolKind: 'function',
});
const cite = (text: string, span: Span) => {
  const result = createCodeGraphSourceSpanCanonicalizer(text).fragment(span);
  if (!result.ok) throw new Error(result.reason);
  return target(result.fragment.sha256, span);
};
const source = (text: string) => citedSpanSource(new TextEncoder().encode(text))!;
const lines = (count: number, width = 40) =>
  EffectArray.makeBy(count, index => EffectString.padEnd(width)(`line ${index + 1};`));
const text = (value: readonly string[]) => EffectArray.join(value, '\n');

describe('search for the text of a function link', () => {
  effectIt.effect('gives the answer of the citation hash for each line ending and character', () =>
    Effect.gen(function* () {
      // Only closing characters follow each end, so the end of the text is always clear.
      const content = 'a\u00e9;;;;\r\nb\u{1f600};;;\rcc;;;;\u2028a\u00e9;;;;\nb\u{1f600};;;\n\ncc;;;;\u2029';
      const canonical = createCodeGraphSourceSpanCanonicalizer(content);
      const missing = target(EffectString.repeat(64)('0'), {column: 1, endColumn: 1, endLine: 1, line: 1});
      let found = 0;
      for (const height of [0, 1, 2])
        for (const column of [1, 2, 3])
          for (const endColumn of [3, 4, 6]) {
            const spans = EffectArray.makeBy(8, index => ({
              column,
              endColumn,
              endLine: index + 1 + height,
              line: index + 1,
            }));
            const hashes = EffectArray.map(spans, span => {
              const result = canonical.fragment(span);
              return result.ok ? result.fragment.sha256 : undefined;
            });
            for (const [index, hash] of hashes.entries()) {
              if (hash === undefined) continue;
              found += 1;
              // The stored line is past the end, so the search starts at the first line.
              const stored = {column, endColumn, endLine: 100 + height, line: 100};
              expect(yield* findCitedSpan(source(content), target(hash, stored))).toEqual(spans[hashes.indexOf(hash)]);
              expect(yield* findCitedSpan(source(content), target(hash, spans[index]))).toEqual(spans[index]);
            }
            expect(
              yield* findCitedSpan(source(content), {
                ...missing,
                span: {column, endColumn, endLine: 1 + height, line: 1},
              }),
            ).toBe('changed');
          }
      expect(found).toBeGreaterThan(50);
    }),
  );

  effectIt.effect('proves that a long function in a long file changed', () =>
    Effect.gen(function* () {
      const before = lines(2_000);
      const span = {column: 1, endColumn: 41, endLine: 1_149, line: 800};
      const link = cite(text(before), span);
      const after = EffectArray.map(before, (line, index) => (index === 1_000 ? `${line}!` : line));
      const budget = {bytes: CITED_SPAN_BRIEF_BYTES};
      expect(yield* findCitedSpan(source(text(after)), link, budget)).toBe('changed');
      expect(CITED_SPAN_BRIEF_BYTES - budget.bytes).toBeLessThan(CITED_SPAN_LINK_BYTES);
      expect(yield* findCitedSpan(source(text(['new', ...before])), link)).toEqual({
        ...span,
        endLine: 1_150,
        line: 801,
      });
    }),
  );

  effectIt.effect('stops at the limit of one link and at the total of all links', () =>
    Effect.gen(function* () {
      const before = lines(3_000, 1_000);
      const span = {column: 1, endColumn: 1_001, endLine: 1_500, line: 501};
      const link = cite(text(before), span);
      const after = source(text(EffectArray.map(before, line => EffectString.replace(';', '!')(line))));
      const budget = {bytes: CITED_SPAN_BRIEF_BYTES};
      expect(yield* findCitedSpan(after, link, budget)).toBe('limit');
      expect(CITED_SPAN_BRIEF_BYTES - budget.bytes).toBeLessThanOrEqual(CITED_SPAN_LINK_BYTES);
      // The stored lines come first, so an unchanged function costs one hash.
      expect(yield* findCitedSpan(source(text(before)), link, budget)).toEqual(span);

      const small = cite(text(before), {column: 1, endColumn: 1_001, endLine: 2_999, line: 2_999});
      const total = {bytes: 2_500_000};
      expect(yield* findCitedSpan(after, small, total)).toBe('limit');
      expect(yield* findCitedSpan(after, small, {bytes: 4_000_000})).toBe('changed');
      expect(total.bytes).toBeGreaterThanOrEqual(0);
      // Lines that cannot hold the function also use the limit.
      const empty = source(EffectString.repeat(2_000_000)('\n'));
      expect(yield* findCitedSpan(empty, small)).toBe('limit');
      // Text that goes on after each match also uses the limit.
      const repeated = cite('  a = 1;', {column: 3, endColumn: 8, endLine: 1, line: 1});
      const longer = source(EffectString.repeat(5_000)('  a = 1 + 1;\n'));
      expect(yield* findCitedSpan(longer, repeated)).toBe('limit');
      expect(yield* citedTextSearch(new Uint8Array([0xff]))(small)).toBe('unreadable');
    }),
  );

  effectIt.effect('lets other work run and stops when it is interrupted', () =>
    Effect.gen(function* () {
      const before = lines(3_000, 1_000);
      const link = target(EffectString.repeat(64)('0'), {column: 1, endColumn: 1_001, endLine: 500, line: 1});
      const search = yield* Effect.forkChild(findCitedSpan(source(text(before)), link));
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(search);
      expect(Exit.hasInterrupts(yield* Fiber.await(search))).toBe(true);
    }),
  );
});
