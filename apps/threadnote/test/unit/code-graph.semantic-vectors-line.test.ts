import {expect, it} from 'vitest';
import {formatSemanticVectors} from '@threadnote/threadnote/code_graph/commands';

it('explains a waiting background build with the refusal reason, the estimate and the progress floor', () => {
  const line = formatSemanticVectors({
    state: 'embedding',
    completedSymbols: 100,
    totalSymbols: 400,
    startedAt: Date.parse('2026-01-01T00:00:00.000Z'),
    lastProgressAt: Date.parse('2026-01-01T00:10:00.000Z'),
    turns: {
      refusals: 12,
      refusedSince: Date.parse('2026-01-01T00:11:00.000Z'),
      reason: 'cpu-busy',
      lastGrantedAt: Date.parse('2026-01-01T00:10:00.000Z'),
      lastGrantFloor: true,
    },
  });
  expect(line).toContain('100/400 symbols');
  expect(line).toContain('about 30m left');
  expect(line).toContain('CPU busy since 2026-01-01T00:11:00.000Z (12 refused)');
  expect(line).toContain('progress floor at 2026-01-01T00:10:00.000Z');
  expect(formatSemanticVectors({state: 'ready', completedSymbols: 5, turns: {refusals: 3, reason: 'cpu-busy'}})).toBe(
    'Semantic vectors: ready',
  );
});

it('states that symbol vectors are absent and how to build them when they were skipped', () => {
  const line = formatSemanticVectors({state: 'not-requested', reason: 'vectors-declined'});
  expect(line).toContain('Symbol vectors absent');
  expect(line).toContain('threadnote graph index --wait-vectors');
  expect(formatSemanticVectors({state: 'not-requested'})).toBe('Semantic vectors: not-requested');
});
