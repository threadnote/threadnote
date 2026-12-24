import {Array as EffectArray, Schema} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect, it} from 'vitest';
import {
  describeDelivery,
  EditNoteTasks,
  invalidDelivery,
  judgeEditNoteRuns,
  planEditNoteRuns,
  readEditNoteLogin,
  readEditNoteStream,
  renderEditNoteResult,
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

/** The records of a main test where `follows` decides each run. */
const study = (
  follows: (arm: EditNoteArm, index: number, repetition: number) => boolean | 'missing',
  repetitions = 1,
) =>
  EffectArray.flatMap(planEditNoteRuns(ids, repetitions), ({arm, repetition, task: id}): EditNoteRunRecord[] => {
    const result = follows(arm, ids.indexOf(id), repetition);
    const time = '2026-12-23T00:00:00.000Z';
    const record: EditNoteRunRecord = {
      agent: {model: null, turns: 1},
      arm,
      attempt: 1,
      check: {follows: result === true, tests: [], works: true},
      costUsd: 0,
      delivery: {hookCalls: [], instructionFiles: [], noteInSession: arm !== 'none', shown: null, silentCalls: 0},
      endedAt: time,
      exit: {code: 0, reason: null, state: 'completed'},
      invalid: null,
      loadAverage: [1, 1, 1],
      phase: 'main',
      repetition,
      source: {
        base: 'base',
        cliVersion: '1',
        fixtureHash: 'hash',
        hookMergeCommits: [],
        model: 'model',
        threadnoteCommit: 'commit',
      },
      startedAt: time,
      task: id,
      tokens: {cacheRead: 1, cacheWrite: 1, input: 1, output: 1},
      version: 1,
      wallMs: 1,
    };
    return result === 'missing' ? [] : [record];
  });
const judge = (...input: Parameters<typeof study>) => judgeEditNoteRuns('main', ids, study(...input));

describe('edit note study', () => {
  it('plans each run once and gives each arm each place in the order', () => {
    expect(planEditNoteRuns(ids)).toHaveLength(60);
    const plan = planEditNoteRuns(ids, 3);
    // The first repetition does not change when more are added later.
    expect(plan.slice(0, 60)).toEqual(planEditNoteRuns(ids));
    expect(new Set(EffectArray.map(plan, run => JSON.stringify(run))).size).toBe(180);
    for (const place of [0, 1, 2]) {
      const first = EffectArray.filter(plan, ({arm}, index) => arm === 'hook' && index % 3 === place);
      expect(first).toHaveLength(20);
    }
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
    const parent = {...none, instructionFiles: ['/work/CLAUDE.md', 'AGENTS.md', 'CLAUDE.md']};
    expect(invalidDelivery('none', parent)).toContain('/work/CLAUDE.md');
  });

  it('counts the tokens of a stopped run once for each message', () => {
    const message = {message: {id: 'm1', usage: {input_tokens: 2, output_tokens: 3}}, type: 'assistant'};
    const stream = EffectArray.join([JSON.stringify(message), JSON.stringify(message), '{"type":"assis'], '\n');
    expect(readEditNoteStream(stream)).toMatchObject({
      assistantMessages: 1,
      result: 'missing',
      tokens: {input: 2, output: 3},
    });
    const retry = `${JSON.stringify(message)}\n{"type":"system","subtype":"api_retry"}`;
    expect(readEditNoteStream(retry).result).toBe('provider-error');
    const login = '{"type":"result","subtype":"success","is_error":true,"result":"Invalid API key"}';
    expect(readEditNoteStream(login)).toMatchObject({error: 'Invalid API key', result: 'provider-error'});
  });

  it('reads the login of an env file, also with export and quotes', () => {
    const token = {descriptor: 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', value: 'invented-1'};
    for (const line of ['X=invented-1', 'export X=invented-1\r', "X='invented-1'", ' export X="invented-1" '])
      expect(
        readEditNoteLogin(`# login\n${EffectString.replace('X', 'CLAUDE_CODE_OAUTH_TOKEN')(line)}\nOTHER=1\n`),
      ).toEqual(token);
    expect(readEditNoteLogin('ANTHROPIC_API_KEY=invented-2')?.descriptor).toBe('CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR');
    for (const text of ['', 'invented-1', 'ANTHROPIC_API_KEY=', 'ANTHROPIC_API_KEY=""', 'MY_ANTHROPIC_API_KEY=x'])
      expect(readEditNoteLogin(text)).toBeUndefined();
  });

  it('gives both verdicts by the net number of tasks', () => {
    const net = (ahead: number, behind = 0) =>
      judge((arm, index) =>
        arm === 'none' ? index >= ahead : arm === 'hook' ? index < 20 - behind : index >= 20 - behind,
      ).hookAgainstNone;
    expect(net(6)).toMatchObject({net: 6, onlyHook: ids.slice(0, 6), onlyOther: [], verdict: 'better'});
    expect(net(7, 2)).toMatchObject({net: 5, onlyOther: ids.slice(18), verdict: 'unclear'});
    expect(net(3).verdict).toBe('unclear');
    expect(net(2).verdict).toBe('no-difference');
    expect(net(0, 2).verdict).toBe('no-difference');
    expect(net(0, 3).verdict).toBe('unclear');
    expect(net(0, 6).verdict).toBe('worse');

    // A gain against no note does not hide a loss against the plain file.
    const both = judge((arm, index) => arm === 'file' || (arm === 'hook' && index < 6));
    expect(both).toMatchObject({hookAgainstFile: {verdict: 'worse'}, hookAgainstNone: {verdict: 'better'}});
    expect(both.arms[2]).toMatchObject({arm: 'hook', harmed: [], rescued: ids.slice(0, 6), runsFollowed: 6});
    expect(both.hookWithoutText).toHaveLength(20);
    expect(renderEditNoteResult(both)).toContain(ids[0]);
  });

  it('counts a task as followed when more than half of its runs follow', () => {
    const hookFollows = (runs: number, repetitions: number) =>
      judge((arm, _index, repetition) => arm === 'hook' && repetition <= runs, repetitions).hookAgainstNone.net;
    expect(hookFollows(1, 2)).toBe(0);
    expect(hookFollows(2, 2)).toBe(20);
    expect(hookFollows(1, 3)).toBe(0);
    expect(hookFollows(2, 3)).toBe(20);
  });

  it('gives a verdict only when few runs are missing and they cannot change it', () => {
    const missingHook = (count: number, others: boolean) =>
      judge((arm, index) => (arm === 'hook' && index < count ? 'missing' : arm === 'hook' || others));
    // As not followed, 3 missing runs are a net of -3. As followed, there is no difference.
    expect(missingHook(3, true).hookAgainstFile).toMatchObject({net: -3, verdict: 'no-verdict'});
    expect(missingHook(2, true).hookAgainstFile.verdict).toBe('no-difference');
    expect(missingHook(3, false).hookAgainstFile.verdict).toBe('better');
    expect(missingHook(4, false).hookAgainstFile.verdict).toBe('no-verdict');
    expect(missingHook(4, false).missing).toHaveLength(4);
    // The hook has 6 or 7 tasks, but only 5 more if the missing run without a note followed and its own did not.
    const mixed = judge((arm, index) =>
      (arm === 'hook' && index === 0) || (arm === 'none' && index === 1) ? 'missing' : arm === 'hook' && index < 7,
    );
    expect(mixed.hookAgainstNone).toMatchObject({net: 6, verdict: 'no-verdict'});
  });
});
