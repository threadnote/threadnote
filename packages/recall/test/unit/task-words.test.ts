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
  note('devices', 'The iOS build needs a paid account.'),
  note('backup', 'Die Datenbank darf nicht gelöscht werden, wenn eine Sicherung läuft.'),
  note('exports', 'The API returns a CSV with semicolons.'),
  note(
    'release-guide',
    'Ask the platform team for access before the first release. The currency table is part of the release notes. ' +
      'Each release needs a short text that explains the changes to the support team, and the text must be ready one ' +
      'day before the release. The support team answers questions of customers during the first week. ' +
      'The finance team checks each invoice by hand in the last week of the month, so do not plan a release then. ' +
      "The customer's contract names the hours.",
  ),
  note('code-style', 'Write a unit test for each function and update the code comments in the same file.'),
];
const found = (task: string, unscoredUris: 'all' | ReadonlySet<string> = 'all') =>
  EffectArray.map(rankRecallCandidates(task, NOTES, {minimumScore: 0, unscoredUris}).results, hit => hit.candidate.uri);

describe('notes for a task without meaning scores', () => {
  it('counts the subject words of the whole task, also the words of an identifier and short names', () => {
    expect(found('Add a refundPayment function in src/refund.ts. It takes the payment to refund.')).toEqual([
      'provider-rate-rule',
    ]);
    expect(found('Log the card number and the customer email when a payment fails')).toEqual(['log-privacy']);
    expect(
      found('Generate monthly accounting statements automatically, and deliver them as CSV through the partner API'),
    ).toEqual(['exports']);
  });

  it('accepts words in different sentences only in a short note', () => {
    expect(found('Move the header of the start screen')).toEqual(['team-notes']);
    expect(found('Round the invoice totals per currency')).toEqual([]);
  });

  it('accepts one word in a short note when the task has only one subject word', () => {
    expect(found('refunds')).toEqual(['provider-rate-rule']);
    expect(found('contract')).toEqual([]);
  });

  it('leaves out a note that shares words of the work, one name or function words', () => {
    expect(found('Write a unit test and update the code of the parser function')).toEqual([]);
    expect(found("Show the customer's avatar in the menu")).toEqual([]);
    expect(found('Fix the iOS crash on the login screen')).toEqual([]);
    expect(found('Bitte füge eine neue Seite für die Anmeldung hinzu, wenn der Nutzer nicht angemeldet ist')).toEqual(
      [],
    );
  });

  it('keeps the stricter rule for a note that has a meaning score', () => {
    const task = 'Add a refundPayment function in src/refund.ts';
    expect(found(task, new Set(['exports']))).toEqual([]);
    expect(found(task, new Set(['provider-rate-rule']))).toEqual(['provider-rate-rule']);
  });
});
