import {describe, expect, it} from 'vitest';
import {querySeedStrength} from '../../src/query/seed_selection.js';

describe('query seed strength', () => {
  it('counts a symbol named by one whole query word as an exact simple-name match', () => {
    expect(querySeedStrength([{name: 'greeting', score: 0.05}], 'greeting contract')).toBe(0.96);
    expect(querySeedStrength([{name: 'Greeting', score: 0.05}], '`greeting()` contract.')).toBe(0.96);
  });

  it('keeps the score of names that only contain or share part of a query word', () => {
    expect(querySeedStrength([{name: 'greetingText', score: 0.05}], 'greeting contract')).toBe(0.05);
    expect(querySeedStrength([{name: 'greet', score: 0.04}], 'greeting contract')).toBe(0.04);
    expect(querySeedStrength([], 'greeting contract')).toBe(0);
  });

  it('keeps the score of short or stop-word names and of empty words', () => {
    expect(querySeedStrength([{name: 'run', score: 0.05}], 'run the greeting contract')).toBe(0.05);
    expect(querySeedStrength([{name: 'with', score: 0.05}], 'greeting with contract')).toBe(0.05);
    expect(querySeedStrength([{name: '', score: 0.05}], ' ... greeting')).toBe(0.05);
  });
});
