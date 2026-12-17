import {describe, expect, it} from 'vitest';
import type {RecallCandidate} from '@threadnote/recall/rank';
import {buildRecallSections} from '@threadnote/recall/results';
import {recallQueryTerms, recallResultSummary} from '@threadnote/recall/summary';

const memory = (topic: string, text: string, timestamp?: string): RecallCandidate => ({
  fields: {project: 'demo', topic},
  kind: 'durable',
  text,
  timestamp,
  uri: `threadnote://user/me/memories/durable/projects/demo/${topic}.md`,
});
const now = new Date('2026-06-30T00:00:00.000Z');
const recall = (query: string, indexedCandidates: readonly RecallCandidate[]) =>
  buildRecallSections([], [], 5, {
    indexedCandidates,
    minimumScore: 0.3,
    now,
    project: 'demo',
    query,
  });

describe('recall for a person who asks a question', () => {
  it('drops the filler words of a question, but keeps a question of filler words only', () => {
    expect(recallQueryTerms('What should I do when the build does not use the cache?')).toEqual(['build', 'cache']);
    expect(recallQueryTerms('what about them')).toEqual(['what', 'about', 'them']);
  });

  it('gives the title, the age, the line that answers and the reason', () => {
    const candidate = memory(
      'hosted-login-provider',
      '# Decision\n\nHosted login provider\n\nWe compared three services.\n- The login provider is Acme, in one region.',
      '2026-06-18T00:00:00.000Z',
    );

    expect(recallResultSummary('Which login provider did we pick?', candidate, {graph: 0, semantic: 0}, now)).toEqual({
      age: '12 days old',
      line: 'The login provider is Acme, in one region.',
      title: 'hosted login provider',
      why: 'title has: login, provider',
    });
    const {semanticSection} = recall('hosted login provider', [candidate]);
    expect(semanticSection).toContain('1. hosted login provider · 12 days old · threadnote://');
  });

  it('removes control characters from the content line', () => {
    const candidate = memory('invoice-export', 'The invoice\u001b[2J export runs.');

    expect(recallResultSummary('invoice export', candidate, {graph: 0, semantic: 0}, now).line).toBe(
      'The invoice [2J export runs.',
    );
  });
});
