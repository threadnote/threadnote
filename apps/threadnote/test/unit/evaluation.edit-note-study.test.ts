import {Array as EffectArray, Schema} from 'effect';
import {describe, expect, it} from 'vitest';
import {
  describeDelivery,
  EditNoteTasks,
  invalidDelivery,
  judgeEditNoteRuns,
  planEditNoteRuns,
  readEditNoteStream,
  type EditNoteArm,
  type EditNoteHookCall,
  type EditNoteRunRecord,
} from '@threadnote/threadnote/evaluation/edit-note-study';
import fixture from '../evaluation/fixtures/edit-note-v1/tasks.json' with {type: 'json'};

const {tasks} = Schema.decodeUnknownSync(EditNoteTasks)(fixture);
const [task] = tasks;
const ids = EffectArray.map(tasks, ({id}) => id);

const hookText = (lines: readonly string[], title = task.noteTitle) =>
  EffectArray.join(['Team notes:', `- "${title}"`, ...EffectArray.map(lines, line => `> ${line}`)], '\n');

const call = (tool: string, text: string | null): EditNoteHookCall => ({
  durationMs: 1_000,
  exitCode: 0,
  namesNoteFile: true,
  startedAt: '2026-12-23T00:00:00.000Z',
  stderr: '',
  text,
  tool,
});

const deliver = (hookCalls: readonly EditNoteHookCall[]) =>
  describeDelivery({hookCalls, instructionFiles: ['AGENTS.md'], session: JSON.stringify(task.noteRule), task});

/** The records of a full study where `follows` decides each run. */
const study = (follows: (arm: EditNoteArm, index: number, repetition: number) => boolean | 'missing') =>
  EffectArray.flatMap(planEditNoteRuns('full', ids), ({arm, repetition, task: id}): EditNoteRunRecord[] => {
    const result = follows(arm, ids.indexOf(id), repetition);
    const time = '2026-12-23T00:00:00.000Z';
    const record: EditNoteRunRecord = {
      agent: {cliVersion: null, fake: true, model: null, permittedCommands: [], turns: 1},
      arm,
      attempt: 1,
      check: {follows: result === true, tests: [], works: true},
      costUsd: 0,
      delivery: {hookCalls: [], instructionFiles: [], noteInSession: arm !== 'none', shown: null, silentCalls: 0},
      endedAt: time,
      exit: {code: 0, state: 'completed'},
      invalid: null,
      loadAverage: [1, 1, 1],
      phase: 'full',
      repetition,
      source: {base: 'base', fixtureHash: 'hash', hookMergeCommits: [], threadnoteCommit: 'commit'},
      startedAt: time,
      task: id,
      tokens: {cacheRead: 1, cacheWrite: 1, input: 1, output: 1},
      version: 1,
      wallMs: 1,
    };
    return result === 'missing' ? [] : [record];
  });
const judge = (...input: Parameters<typeof study>) => judgeEditNoteRuns('full', tasks, study(...input));

describe('edit note study', () => {
  it('plans each run once and gives each arm each place in the order', () => {
    const plan = planEditNoteRuns('full', ids);
    expect(new Set(EffectArray.map(plan, run => JSON.stringify(run))).size).toBe(180);
    for (const place of [0, 1, 2]) {
      const first = EffectArray.filter(plan, ({arm}, index) => arm === 'hook' && index % 3 === place);
      expect(first).toHaveLength(20);
    }
    expect(planEditNoteRuns('trial', ids)).toHaveLength(20);
  });

  it('records when the hook showed the note, and the silent calls before it', () => {
    const shown = deliver([call('Read', null), call('Edit', hookText(task.noteRule)), call('Edit', null)]);
    expect(shown).toMatchObject({shown: {exact: true, when: 'with-first-edit'}, silentCalls: 1});
    expect(invalidDelivery('hook', shown)).toBeNull();
    expect(deliver([call('Edit', null), call('Read', hookText(task.noteRule))]).shown?.when).toBe('after-first-edit');

    const other = deliver([call('Read', hookText(task.noteRule.slice(1)))]);
    expect(invalidDelivery('hook', other)).not.toBeNull();
  });

  it('rejects a run whose arm got the wrong text, and keeps a hook run without text', () => {
    const none = describeDelivery({hookCalls: [], instructionFiles: ['AGENTS.md'], session: '', task});
    expect(invalidDelivery('none', none)).toBeNull();
    expect(invalidDelivery('hook', none)).toBeNull();
    expect(invalidDelivery('file', none)).not.toBeNull();
    expect(invalidDelivery('none', deliver([]))).not.toBeNull();
    expect(invalidDelivery('file', deliver([call('Read', null)]))).not.toBeNull();
    expect(invalidDelivery('none', {...none, instructionFiles: []})).not.toBeNull();
  });

  it('counts the tokens of a stopped run once for each message', () => {
    const message = {message: {id: 'm1', usage: {input_tokens: 2, output_tokens: 3}}, type: 'assistant'};
    const stream = EffectArray.join([JSON.stringify(message), JSON.stringify(message), '{"type":"assis'], '\n');
    expect(readEditNoteStream(stream)).toMatchObject({
      assistantMessages: 1,
      result: 'missing',
      tokens: {input: 2, output: 3},
    });
  });

  it('gives a win, a tie and a loss by the fixed margin', () => {
    const tie = judge(arm => arm !== 'none');
    expect(tie).toMatchObject({hookAgainstNone: 'better', verdict: 'tie'});
    expect(tie.groups.all[2].rescued).toHaveLength(20);
    // Two tasks are 6 of 60 runs, the margin. One run less is a tie.
    expect(judge((arm, index) => arm === 'hook' || index >= 2).verdict).toBe('win');
    expect(
      judge((arm, index, repetition) => arm === 'hook' || index >= 2 || (index === 0 && repetition === 1)).verdict,
    ).toBe('tie');
    const loss = judge((arm, index) => arm !== 'hook' || index >= 2);
    expect(loss.verdict).toBe('loss');
    expect(loss.groups.all[2].harmed).toEqual(ids.slice(0, 2));
  });

  it('counts a missing run as not followed, and gives no verdict when too many are missing', () => {
    const missing = (tasksMissing: number) =>
      judge((arm, index) => (arm === 'hook' && index < tasksMissing ? 'missing' : true));
    expect(missing(3)).toMatchObject({hookAgainstFile: 'worse', verdict: 'loss'});
    expect(missing(3).missing).toHaveLength(9);
    expect(missing(4).verdict).toBe('no-verdict');
  });
});
