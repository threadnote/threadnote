import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect, it} from 'vitest';
import {rankRecallCandidates, type RecallCandidate} from '@threadnote/recall/rank';
import {handoffFitsResumeTask} from '@threadnote/recall/task_words';

const note = (topic: string, text: string, identifiers: readonly string[] = []): RecallCandidate => ({
  fields: {identifiers, project: 'payments', topic},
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
  note('devices', 'The iOS build needs a paid account.', ['iOS']),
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
  note('style-guide', 'Write a unit test for each function and update the code comments in the same file.'),
];
const found = (task: string, unscoredUris: 'all' | ReadonlySet<string> = 'all', notes = NOTES) =>
  EffectArray.map(rankRecallCandidates(task, notes, {minimumScore: 0, unscoredUris}).results, hit => hit.candidate.uri);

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
    expect(found('payments', 'all', [note('currency', 'All payments are in euros.')])).toEqual(['currency']);
  });

  it('leaves out a note that shares words of the work, one name or function words', () => {
    expect(found('Write a unit test and update the code of the parser function')).toEqual([]);
    expect(found("Show the customer's avatar in the menu")).toEqual([]);
    expect(found('Fix the iOS crash on the login screen')).toEqual([]);
    expect(found('Bitte füge eine neue Seite für die Anmeldung hinzu, wenn der Nutzer nicht angemeldet ist')).toEqual(
      [],
    );
  });

  it('finds a note by a word of three letters when the query has no longer word', () => {
    const notes = [
      ...NOTES,
      note('storage', 'The team uses SQL for this part of the shop.'),
      note('login', 'A customer sent a bug report about the login page. Це для них.'),
    ];
    const answer = (query: string, project?: string) => {
      const {confidence, results} = rankRecallCandidates(query, notes, {
        minimumScore: 0.3,
        project,
        unscoredUris: 'all',
      });
      return confidence.level === 'no_answer' ? [] : EffectArray.map(results, hit => hit.candidate.uri);
    };
    for (const query of [
      'sql',
      'how do we use sql',
      'where do we use SQL',
      'where do we use sql',
      'Add sql to the project',
    ])
      expect(answer(query), query).toEqual(['storage']);
    for (const query of ['how do we', 'the for', 'should we', 'fix the bug', 'що це для них'])
      expect(answer(query), query).toEqual([]);
    // The name of the project says nothing.
    expect(answer('how do we use sql', 'sql')).toEqual([]);
    // A longer word says more than a short one, so the short one does not count next to it.
    expect(answer('sql lease')).toEqual([]);
  });

  it('gives a word that most notes have little weight', () => {
    const nightly = EffectArray.makeBy(40, index => note(`job-${index}`, `The nightly job writes report ${index}.`));
    const notes = [...NOTES, ...nightly];
    expect(found('Attach the currency table and customer contract to the nightly report', 'all', notes)).toEqual([
      'release-guide',
    ]);
    expect(found('nightly report', 'all', notes)).toHaveLength(40);
  });

  it('accepts two of eight equally rare words in a store of any size', () => {
    const task = 'maple walnut quartz harbor violet meadow copper lantern';
    for (let size = 1; size <= 24; size += 1) {
      const others = EffectArray.makeBy(size - 1, index => note(`other-${index}`, `Entry ${index} is short.`));
      expect(found(task, 'all', [note('fitting', 'The maple lantern is old.'), ...others])).toEqual(['fitting']);
    }
  });

  it('accepts one word of a title only when it is a large part of the task', () => {
    expect(found('backup schedule')).toEqual(['backup']);
    expect(found('Show the privacy banner above the cookie settings of the account page')).toEqual([]);
  });

  it('accepts each word of the task in a title, and only subject words in the text', () => {
    const notes = [
      note('sso-rule', 'Sign in uses the company account.'),
      note('退款-渠道', 'Use the first payment channel.'),
      note('test-data', 'Names come from a fixed list.'),
      note('accounts', 'The sso session ends after one day. Test it.'),
      note('api-hours', 'It is closed at night.'),
      note('iPhone-layout', 'Columns are fixed.'),
    ];
    expect(found('What is our sso policy?', 'all', notes)).toEqual(['sso-rule']);
    expect(found('Shorten the sso-login timeout', 'all', notes)).toEqual(['sso-rule']);
    expect(found('Fix the iOS crash on login', 'all', notes)).toEqual([]);
    expect(found('sso', 'all', notes)).toEqual(['sso-rule', 'accounts']);
    expect(found('payments 退款 规则', 'all', notes)).toEqual(['退款-渠道']);
    expect(found('Write a test for refunds', 'all', notes)).toEqual(['test-data']);
    // One word is a small part of a long task, and the name of the project says nothing.
    expect(found('Show the API privacy banner above cookie settings account page', 'all', notes)).toEqual([]);
    const app = [{...note('icons', 'Icons are round.'), fields: {project: 'app', topic: 'app-colors'}}];
    expect(found('app login size', 'all', app)).toEqual([]);
  });

  it('finds a note by its complete short topic when the title has other words', () => {
    // A topic without Latin letters has a file name such as unknown-<hash>.md, and a heading in the text is the title.
    // A word counts less in a long text, so the notes are long.
    const titled = (topic: string, title: string): RecallCandidate => ({
      ...note(topic, EffectString.repeat(40)('The workers start at night. ')),
      fields: {project: 'payments', title, topic},
    });
    const notes = [
      titled('構築', 'unknown-69a6e416ef.md'),
      titled('npm', 'Package manager'),
      titled('ci', 'Build rules'),
      titled('npm-ci', 'Install rules'),
      titled('api v2', 'Second version'),
      ...NOTES,
    ];
    const answer = (query: string) => {
      const {confidence, results} = rankRecallCandidates(query, notes, {minimumScore: 0.3, unscoredUris: 'all'});
      return {answered: confidence.level !== 'no_answer', uris: EffectArray.map(results, hit => hit.candidate.uri)};
    };
    for (const topic of ['構築', 'ci']) expect(answer(topic)).toEqual({answered: true, uris: [topic]});
    expect(answer('npm')).toEqual({answered: true, uris: ['npm', 'npm-ci']});
    expect(answer('npm ci').uris).toEqual(['npm-ci', 'npm']);
    // `v1` is too short for a word, so this asks for the notes about the API.
    expect(answer('api v1').uris).toEqual(['exports', 'api v2']);
    expect(answer('UI')).toEqual({answered: false, uris: []});
  });

  it('judges a rewrite of the task alone, and a clause only as a part of the task', () => {
    const task = 'Show the invoice totals in the header and write tests for customers';
    const notes = [note('invoices', 'Customers get one number per order.')];
    const forms = (context: {queryRewrites?: readonly string[]; queryVariants: readonly string[]}) =>
      rankRecallCandidates(task, notes, {...context, minimumScore: 0, unscoredUris: 'all'}).results;
    expect(forms({queryVariants: ['write tests for customers']})).toEqual([]);
    const rewrite = ['order number of customers'];
    expect(forms({queryRewrites: rewrite, queryVariants: rewrite})).toHaveLength(1);
  });

  it('says whether the words of a resume task choose a handoff', () => {
    const filler = EffectString.repeat(8)(
      'The rest of this handoff has many other lines about the tests that passed. ',
    );
    const handoff = note(
      'session-start',
      `task: stop the retry on 404\nblockers: none\n${filler}\nopen: ask the owner about the lamp today`,
    );
    const chosen = (tasks: readonly string[]) =>
      EffectArray.filter(tasks, task => handoffFitsResumeTask(task, handoff));
    const fitting = [
      'Continue the session start work',
      'Continue the retry',
      'Fix the 404',
      'Ask the owner about the lamp',
    ];
    expect(chosen(fitting)).toEqual(fitting);
    expect(
      chosen([
        'continue',
        'Continue the last work',
        'Resume the payments work',
        'pick up where we left off',
        'What is the next step of the open work?',
        'Are there blockers?',
        'What is pending today?',
        'Check the state of this repository and go on',
        'Fix the lamp',
      ]),
    ).toEqual([]);
  });

  it('lets one action word choose a handoff only when it is the whole topic', () => {
    expect(handoffFitsResumeTask('Continue the rename', note('rename', 'task: move the drawers'))).toBe(true);
    expect(handoffFitsResumeTask('Continue the rename', note('rename-drawers', 'task: move the drawers'))).toBe(false);
    expect(handoffFitsResumeTask('Resume the last session', note('session', 'task: move the drawers'))).toBe(false);
  });

  it('keeps the stricter rule for a note that has a meaning score', () => {
    const task = 'Add a refundPayment function in src/refund.ts';
    expect(found(task, new Set(['exports']))).toEqual([]);
    expect(found(task, new Set(['provider-rate-rule']))).toEqual(['provider-rate-rule']);
  });
});
