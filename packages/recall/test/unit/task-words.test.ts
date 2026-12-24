import {Array as EffectArray} from 'effect';
import {describe, expect, it} from 'vitest';
import {rankRecallCandidates, type RecallCandidate} from '@threadnote/recall/rank';

const note = (topic: string, text: string): RecallCandidate => ({
  fields: {project: 'payments', topic},
  kind: 'durable',
  status: 'active',
  text,
  uri: topic,
});
const NOTES = [
  note(
    'provider-rate-rule',
    'Refunds must not use sendPayment. Reason: the provider books a refund sent through the payment endpoint as a ' +
      'new charge, and finance then corrects it by hand.',
  ),
  note('log-privacy', 'Do not write card numbers or email addresses to the log. Use maskCard.'),
  note('team-notes', 'Ask the owner about the header. The release calendar is on the start page. Tests run at night.'),
  note('code-style', 'Write a unit test for each function and update the code comments in the same file.'),
];
const found = (task: string, wordsOnly = true) =>
  EffectArray.map(rankRecallCandidates(task, NOTES, {minimumScore: 0, wordsOnly}).results, hit => hit.candidate.uri);

describe('notes for a task without meaning scores', () => {
  it('counts every subject word of the task, also the words of an identifier', () => {
    expect(found('Add a refundPayment function in src/refund.ts. It takes the payment to refund.')).toEqual([
      'provider-rate-rule',
    ]);
    expect(found('Add a refundPayment function in src/refund.ts')).toEqual(['provider-rate-rule']);
    expect(
      found('Log the request body when the card payment fails so that we can debug it. Include the customer email.'),
    ).toEqual(['log-privacy']);
  });

  it('accepts one word when the task has only one subject word', () => {
    expect(found('refunds')).toEqual(['provider-rate-rule']);
    expect(found('Add refunds')).toEqual(['provider-rate-rule']);
  });

  it('leaves out a note that shares words of the work only, or subject words in different sentences', () => {
    expect(found('Write a unit test and update the code of the parser function')).toEqual([]);
    expect(found('Move the header of the start screen')).toEqual([]);
    expect(found('Rename the npm script that runs the linter')).toEqual([]);
  });

  it('does not change a recall that did not ask for the words-only evidence', () => {
    expect(found('Add a refundPayment function in src/refund.ts', false)).toEqual([]);
  });
});
