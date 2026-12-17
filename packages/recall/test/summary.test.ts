import {describe, expect, it} from 'vitest';
import {rankRecallCandidates, type RecallCandidate} from '@threadnote/recall/rank';
import {buildRecallSections} from '@threadnote/recall/results';
import {recallQueryTerms} from '@threadnote/recall/tokenize';

const memory = (topic: string, text: string, timestamp?: string): RecallCandidate => ({
  fields: {project: 'demo', topic},
  kind: 'durable',
  text,
  timestamp,
  uri: `threadnote://user/me/memories/durable/projects/demo/${topic}.md`,
});
const now = new Date('2026-06-30T00:00:00.000Z');
const recall = (query: string, indexedCandidates: readonly RecallCandidate[]) =>
  buildRecallSections([], [], 5, {indexedCandidates, minimumScore: 0.3, now, project: 'demo', query});

describe('recall for a person who asks a question', () => {
  it('drops the filler words of a question, but keeps a question of filler words only', () => {
    expect(recallQueryTerms('What should I do when the build does not use the cache?')).toEqual(['build', 'cache']);
    expect(recallQueryTerms('what about them')).toEqual(['what', 'about', 'them']);
  });

  it('gives the title, the age, the line that answers and the reason', () => {
    const {ranked, semanticSection} = recall('Which login provider did we pick?', [
      memory(
        'hosted-login-provider',
        '# Decision\n\nWe compared three services.\n- The login provider is Acme, in one region.',
        '2026-06-18T00:00:00.000Z',
      ),
    ]);

    expect(ranked[0]?.summary).toEqual({
      age: '12 days old',
      line: 'The login provider is Acme, in one region.',
      title: 'hosted login provider',
      why: 'title has: login, provider',
    });
    expect(semanticSection).toContain('1. hosted login provider · 12 days old · threadnote://');
  });

  it('finds nothing when the memories share only common or single weak words with the question', () => {
    const {confidence, ranked, semanticSection} = recall('What is the difference between let and const?', [
      memory('release-steps', 'Let the build finish. There is no difference between the two release lanes for users.'),
    ]);

    expect(ranked).toEqual([]);
    expect(confidence?.level).toBe('no_answer');
    expect(semanticSection).toContain('Nothing relevant was found');
  });

  it('keeps only results that are close to the best one when the caller sets a minimum', () => {
    const candidates = [
      memory('backup-restore-drill', 'Restore the backup each month. The drill proves the backup.'),
      memory('backup-cost', 'The backup is cheap. Nobody planned a restore of old invoices yet, or a monthly report.'),
    ];
    const query = 'backup restore drill';

    expect(rankRecallCandidates(query, candidates, {now}).results).toHaveLength(2);
    expect(rankRecallCandidates(query, candidates, {minimumScore: 0.3, now}).results).toMatchObject([
      {candidate: {uri: candidates[0]?.uri}},
    ]);
  });
});
