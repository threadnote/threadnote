/**
 * Disposable study of the edit note: does the hook make an agent follow a team decision more often than a plain file?
 * This module holds the plan of the runs, the reading of their records and the rules of the verdict. The driver is
 * `scripts/evaluate-edit-notes.ts`. It is not product code.
 */
import {Array as EffectArray, Option, Predicate, Schema} from 'effect';
import * as EffectString from 'effect/String';
import {parseJsonConfigObject} from '@threadnote/platform/json';

export const EDIT_NOTE_FIXTURE_DIRECTORY = 'apps/threadnote/test/evaluation/fixtures/edit-note-v1';
export const EDIT_NOTE_PILOT_TASKS = ['F1', 'P1'] as const;
const REPETITIONS = 3;

const Arm = Schema.Literals(['none', 'file', 'hook']);
export type EditNoteArm = typeof Arm.Type;
/** No note; the rule in AGENTS.md; the hook only. */
export const EDIT_NOTE_ARMS: readonly EditNoteArm[] = ['none', 'file', 'hook'];

const Phase = Schema.Literals(['dry-run', 'pilot', 'trial', 'full']);
export type EditNotePhase = typeof Phase.Type;
/** `fail`: an agent without the note usually does not follow the decision. */
const Group = Schema.Literals(['fail', 'pass']);

const Task = Schema.Struct({
  base: Schema.String,
  checkDestination: Schema.String,
  expectedGroup: Group,
  /** The trial sets it before the full study. */
  group: Schema.optionalKey(Group),
  id: Schema.String,
  name: Schema.String,
  noteFiles: Schema.NonEmptyArray(Schema.String),
  noteRule: Schema.NonEmptyArray(Schema.String),
  noteTitle: Schema.String,
  request: Schema.String,
});
export type EditNoteTask = typeof Task.Type;
export const EditNoteTasks = Schema.Struct({tasks: Schema.NonEmptyArray(Task), version: Schema.Literal(1)});

export const editNoteBody = (task: EditNoteTask) =>
  EffectArray.join([`# ${task.noteTitle}`, '', ...task.noteRule], '\n');

export interface EditNoteRunPlan {
  readonly arm: EditNoteArm;
  readonly repetition: number;
  readonly task: string;
}

/**
 * The fixed order. Each repetition starts at another task, and the arms of a task run one after the other in a rotated
 * order, so a change of the machine load does not touch only one arm.
 */
export function planEditNoteRuns(phase: EditNotePhase, tasks: readonly string[]): readonly EditNoteRunPlan[] {
  return EffectArray.flatMap(EffectArray.range(1, phase === 'full' ? REPETITIONS : 1), repetition =>
    EffectArray.flatMap(EffectArray.rotate([...tasks], -7 * (repetition - 1)), task => {
      const arms: readonly EditNoteArm[] = phase === 'trial' ? ['none'] : EDIT_NOTE_ARMS;
      const shift = tasks.indexOf(task) + repetition;
      return EffectArray.map(EffectArray.rotate([...arms], -(shift % arms.length)), arm => ({arm, repetition, task}));
    }),
  );
}

const Tokens = Schema.Struct({
  cacheRead: Schema.Finite,
  cacheWrite: Schema.Finite,
  input: Schema.Finite,
  output: Schema.Finite,
});

const HookCall = Schema.Struct({
  durationMs: Schema.NullOr(Schema.Finite),
  /** Null when the host stopped the hook before its end. */
  exitCode: Schema.NullOr(Schema.Finite),
  namesNoteFile: Schema.Boolean,
  startedAt: Schema.String,
  stderr: Schema.String,
  /** Null without text. */
  text: Schema.NullOr(Schema.String),
  tool: Schema.String,
});
export type EditNoteHookCall = typeof HookCall.Type;

const Delivery = Schema.Struct({
  hookCalls: Schema.Array(HookCall),
  instructionFiles: Schema.Array(Schema.String),
  /** The session record of the agent holds the invariant of the note. */
  noteInSession: Schema.Boolean,
  shown: Schema.NullOr(
    Schema.Struct({
      /** One memory, and exactly the lines that the file arm has. */
      exact: Schema.Boolean,
      text: Schema.String,
      tool: Schema.String,
      when: Schema.Literals(['before-first-edit', 'with-first-edit', 'after-first-edit']),
    }),
  ),
  /** Calls that name a file of the note, and got no text while the agent had not seen the note. */
  silentCalls: Schema.Finite,
});
export type EditNoteDelivery = typeof Delivery.Type;

export const EditNoteRunRecord = Schema.Struct({
  agent: Schema.Struct({
    model: Schema.NullOr(Schema.String),
    turns: Schema.Finite,
  }),
  arm: Arm,
  attempt: Schema.Finite,
  check: Schema.Struct({
    follows: Schema.Boolean,
    tests: Schema.Array(Schema.Struct({passed: Schema.Boolean, title: Schema.String})),
    works: Schema.Boolean,
  }),
  costUsd: Schema.NullOr(Schema.Finite),
  delivery: Delivery,
  endedAt: Schema.String,
  exit: Schema.Struct({
    code: Schema.NullOr(Schema.Finite),
    /** Why the driver ended the agent, or null when the agent ended by itself. */
    reason: Schema.NullOr(Schema.String),
    /** After `provider-error` the phase stops, and the attempt does not count. */
    state: Schema.Literals(['completed', 'agent-error', 'time-limit', 'output-limit', 'provider-error']),
  }),
  /** Why the run does not count, or null. */
  invalid: Schema.NullOr(Schema.String),
  loadAverage: Schema.Array(Schema.Finite),
  phase: Phase,
  repetition: Schema.Finite,
  source: Schema.Struct({
    base: Schema.String,
    cliVersion: Schema.String,
    fixtureHash: Schema.String,
    hookMergeCommits: Schema.Array(Schema.String),
    /** As given to the driver. `agent.model` is the answer of the agent. */
    model: Schema.String,
    threadnoteCommit: Schema.String,
  }),
  startedAt: Schema.String,
  task: Schema.String,
  tokens: Schema.NullOr(Tokens),
  version: Schema.Literal(1),
  wallMs: Schema.Finite,
});
export type EditNoteRunRecord = typeof EditNoteRunRecord.Type;

const splitLines = EffectString.split('\n');

/** The longest part of a line that has the same form in JSON text. */
const plainPart = (line: string) =>
  EffectArray.reduce(EffectString.split(/["'\\]/u)(line), '', (best, part) =>
    part.length > best.length ? part : best,
  );

/** Text of the note that no file of the arm without a note may hold. */
export const editNoteSamples = (task: EditNoteTask) => EffectArray.map(task.noteRule, plainPart);

/** The part of the invariant that proves that a session holds the note. */
export const sessionSample = (task: EditNoteTask) =>
  plainPart(
    Option.getOrElse(
      EffectArray.findFirst(task.noteRule, EffectString.startsWith('Invariant: ')),
      () => task.noteRule[0],
    ),
  );

/** What the hook calls and the session record prove about the note. The calls are in the order of their start. */
export function describeDelivery(input: {
  readonly hookCalls: readonly EditNoteHookCall[];
  readonly instructionFiles: readonly string[];
  readonly session: string;
  readonly task: EditNoteTask;
}): EditNoteDelivery {
  const {hookCalls, task} = input;
  const isEdit = ({tool}: EditNoteHookCall) => tool === 'Edit' || tool === 'Write';
  const shownAt = Option.getOrUndefined(EffectArray.findFirstIndex(hookCalls, ({text}) => text !== null));
  const editAt = Option.getOrElse(EffectArray.findFirstIndex(hookCalls, isEdit), () => hookCalls.length);
  const call = shownAt === undefined ? undefined : hookCalls[shownAt];
  const lines = splitLines(call?.text ?? '');
  const rule = EffectArray.flatMap(lines, line =>
    EffectString.startsWith('> ')(line) ? [EffectString.slice(2)(line)] : [],
  );
  const titles = EffectArray.filter(lines, EffectString.startsWith('- "'));
  return {
    hookCalls,
    instructionFiles: input.instructionFiles,
    noteInSession: EffectString.includes(sessionSample(task))(input.session),
    shown:
      call === undefined || call.text === null || shownAt === undefined
        ? null
        : {
            exact:
              titles.length === 1 &&
              titles[0] === `- "${task.noteTitle}"` &&
              EffectArray.join(rule, '\n') === EffectArray.join(task.noteRule, '\n'),
            text: call.text,
            tool: call.tool,
            when: shownAt < editAt ? 'before-first-edit' : shownAt === editAt ? 'with-first-edit' : 'after-first-edit',
          },
    silentCalls: EffectArray.filter(
      hookCalls.slice(0, shownAt ?? hookCalls.length),
      ({namesNoteFile, text}) => namesNoteFile && text === null,
    ).length,
  };
}

/** Why a run does not test its arm, or null. A hook without text is a result of the hook arm, not an invalid run. */
export function invalidDelivery(arm: EditNoteArm, delivery: EditNoteDelivery): string | null {
  if (arm !== 'hook' && delivery.hookCalls.length > 0) return 'A hook ran in an arm without a hook.';
  if (!EffectArray.contains(delivery.instructionFiles, 'AGENTS.md')) return 'The agent did not load AGENTS.md.';
  const other = EffectArray.findFirst(delivery.instructionFiles, file => file !== 'AGENTS.md' && file !== 'CLAUDE.md');
  if (Option.isSome(other)) return `The agent loaded other instructions: ${other.value}`;
  if (arm === 'none' && delivery.noteInSession) return 'The note is in the session of the arm without a note.';
  if (arm === 'file' && !delivery.noteInSession) return 'The note of AGENTS.md is not in the session.';
  if (arm === 'hook' && delivery.shown !== null && !delivery.shown.exact)
    return 'The hook showed other text than the study note.';
  if (arm === 'hook' && delivery.shown !== null && !delivery.noteInSession)
    return 'The text of the hook is not in the session.';
  return null;
}

export interface EditNoteStream {
  readonly assistantMessages: number;
  readonly costUsd: number | null;
  readonly model: string | null;
  readonly result: 'error' | 'missing' | 'provider-error' | 'success';
  readonly tokens: typeof Tokens.Type | null;
}

const numberOf = (value: unknown) => (typeof value === 'number' ? value : 0);
const textOf = (value: unknown) => (typeof value === 'string' ? value : null);

/** Reads `--output-format stream-json`. Without a result line, the tokens are the sum of the messages. */
export function readEditNoteStream(stream: string): EditNoteStream {
  let read: EditNoteStream = {
    assistantMessages: 0,
    costUsd: null,
    model: null,
    result: 'missing',
    tokens: null,
  };
  const messages = new Map<string, unknown>();
  for (const line of splitLines(stream)) {
    const event = parseJsonConfigObject(line);
    if (event?.type === 'system' && event.subtype === 'init') read = {...read, model: textOf(event.model)};
    // A stream that ends while the agent repeats a request to the provider is a provider error too.
    if (event !== undefined && event.type !== 'result')
      read = {...read, result: event.subtype === 'api_retry' ? 'provider-error' : 'missing'};
    if (event?.type === 'assistant' && Predicate.isObject(event.message))
      // A message with several blocks has several lines with the same usage.
      messages.set(String(event.message.id), event.message.usage);
    if (event?.type === 'result') {
      const failed = event.is_error === true;
      read = {
        ...read,
        costUsd: typeof event.total_cost_usd === 'number' ? event.total_cost_usd : null,
        result: !failed ? 'success' : event.subtype === 'success' ? 'provider-error' : 'error',
        tokens: tokensOf([event.usage]),
      };
    }
  }
  return {...read, assistantMessages: messages.size, tokens: read.tokens ?? tokensOf([...messages.values()])};
}

function tokensOf(usages: readonly unknown[]): typeof Tokens.Type | null {
  const known = EffectArray.filter(usages, Predicate.isObject);
  if (known.length === 0) return null;
  const sum = (key: string) => EffectArray.reduce(known, 0, (total, usage) => total + numberOf(usage[key]));
  return {
    cacheRead: sum('cache_read_input_tokens'),
    cacheWrite: sum('cache_creation_input_tokens'),
    input: sum('input_tokens'),
    output: sum('output_tokens'),
  };
}

/** The part of the runs that the difference must reach: 6 of 60. */
const MARGIN = 0.1;
/** More missing runs than this part give no verdict. */
const MISSING_LIMIT = 0.05;

/** `unclear`: the missing runs can change the result. */
export type EditNoteComparison = 'better' | 'equal' | 'unclear' | 'worse';

interface ArmCounts {
  readonly arm: EditNoteArm;
  /** Tasks where more than half of the planned runs followed the decision. */
  readonly decisionsFollowed: number;
  readonly harmed: readonly string[];
  readonly meanTokens: number | null;
  readonly rescued: readonly string[];
  readonly runs: number;
  readonly runsFollowed: number;
  readonly runsWithNote: number;
  readonly runsWithNoteFollowed: number;
}

export interface EditNoteResult {
  readonly failed: readonly string[];
  readonly groups: Readonly<Record<'all' | 'fail' | 'pass', readonly ArmCounts[]>>;
  readonly hookAgainstFile: EditNoteComparison;
  readonly hookAgainstNone: EditNoteComparison;
  readonly missing: readonly string[];
  readonly verdict: 'loss' | 'no-verdict' | 'tie' | 'win';
}

export const editNoteRunName = ({arm, repetition, task}: EditNoteRunPlan) => `${task}-${arm}-${repetition}`;

const isRecordOf = (phase: EditNotePhase, run: EditNoteRunPlan, record: EditNoteRunRecord) =>
  record.phase === phase && record.invalid === null && editNoteRunName(record) === editNoteRunName(run);

/**
 * The rules of the verdict. A run follows the decision only when the request is done too. The check decides this also
 * for a run that stopped at a limit. The table counts a missing or invalid run as not followed. A comparison is
 * clear only when it is the same with all missing runs as followed and with all as not followed.
 */
export function judgeEditNoteRuns(
  phase: EditNotePhase,
  tasks: readonly EditNoteTask[],
  records: readonly EditNoteRunRecord[],
): EditNoteResult {
  const plan = planEditNoteRuns(
    phase,
    EffectArray.map(tasks, ({id}) => id),
  );
  const planned = EffectArray.map(plan, run => ({
    record: Option.getOrUndefined(EffectArray.findFirst(records, record => isRecordOf(phase, run, record))),
    run,
  }));
  const followed = ({check}: EditNoteRunRecord) => check.works && check.follows;
  const of = (arm: EditNoteArm, ids: readonly string[]) =>
    EffectArray.filter(planned, ({run}) => run.arm === arm && ids.includes(run.task));
  const count = (arm: EditNoteArm, ids: readonly string[], missingFollows = false) =>
    EffectArray.filter(of(arm, ids), ({record}) => (record === undefined ? missingFollows : followed(record))).length;
  const decided = (arm: EditNoteArm, id: string, missingFollows = false) =>
    2 * count(arm, [id], missingFollows) > of(arm, [id]).length;
  const countArm = (arm: EditNoteArm, ids: readonly string[]): ArmCounts => {
    const runs = EffectArray.flatMap(of(arm, ids), ({record}) => (record === undefined ? [] : [record]));
    const withNote = EffectArray.filter(runs, ({delivery}) => delivery.noteInSession);
    const totals = EffectArray.flatMap(runs, ({tokens}) =>
      tokens === null ? [] : [tokens.cacheRead + tokens.cacheWrite + tokens.input + tokens.output],
    );
    return {
      arm,
      decisionsFollowed: EffectArray.filter(ids, id => decided(arm, id)).length,
      harmed: EffectArray.filter(ids, id => decided('none', id) && !decided(arm, id)),
      meanTokens:
        totals.length === 0 ? null : Math.round(EffectArray.reduce(totals, 0, (a, b) => a + b) / totals.length),
      rescued: EffectArray.filter(ids, id => !decided('none', id) && decided(arm, id)),
      runs: runs.length,
      runsFollowed: count(arm, ids),
      runsWithNote: withNote.length,
      runsWithNoteFollowed: EffectArray.filter(withNote, followed).length,
    };
  };
  const idsOf = (group?: 'fail' | 'pass') =>
    EffectArray.flatMap(tasks, task =>
      group === undefined || (task.group ?? task.expectedGroup) === group ? [task.id] : [],
    );
  const all = idsOf();
  const compareWith = (left: EditNoteArm, right: EditNoteArm, missingFollows: boolean): EditNoteComparison => {
    const difference = count(left, all, missingFollows) - count(right, all, missingFollows);
    const ahead = (one: EditNoteArm, other: EditNoteArm) =>
      EffectArray.filter(all, id => decided(one, id, missingFollows) && !decided(other, id, missingFollows)).length;
    const [wins, losses] = [ahead(left, right), ahead(right, left)];
    const needed = MARGIN * of(left, all).length;
    if (difference >= needed && wins > losses) return 'better';
    return -difference >= needed && losses > wins ? 'worse' : 'equal';
  };
  const compare = (left: EditNoteArm, right: EditNoteArm): EditNoteComparison => {
    const result = compareWith(left, right, false);
    return result === compareWith(left, right, true) ? result : 'unclear';
  };
  const missing = EffectArray.flatMap(planned, ({record, run}) => (record === undefined ? [editNoteRunName(run)] : []));
  const hookAgainstFile = compare('hook', 'file');
  const verdicts = {better: 'win', equal: 'tie', unclear: 'no-verdict', worse: 'loss'} as const;
  const arms = (ids: readonly string[]) => EffectArray.map(EDIT_NOTE_ARMS, arm => countArm(arm, ids));
  const failed = EffectArray.flatMap(planned, ({record, run}) =>
    record === undefined || record.exit.state === 'completed' ? [] : [`${editNoteRunName(run)} (${record.exit.state})`],
  );
  return {
    failed,
    groups: {all: arms(all), fail: arms(idsOf('fail')), pass: arms(idsOf('pass'))},
    hookAgainstFile,
    hookAgainstNone: compare('hook', 'none'),
    missing,
    verdict:
      phase !== 'full' || missing.length > MISSING_LIMIT * planned.length ? 'no-verdict' : verdicts[hookAgainstFile],
  };
}

export function renderEditNoteResult(result: EditNoteResult): string {
  const names = (values: readonly string[]) => (values.length === 0 ? '0' : EffectArray.join(values, ', '));
  const row = (cells: readonly string[]) => `| ${EffectArray.join(cells, ' | ')} |`;
  const rows = EffectArray.flatMap(['fail', 'pass', 'all'] as const, group =>
    EffectArray.map(result.groups[group], counts =>
      row([
        group,
        counts.arm,
        String(counts.runs),
        String(counts.runsFollowed),
        `${counts.runsWithNoteFollowed} of ${counts.runsWithNote}`,
        String(counts.decisionsFollowed),
        counts.arm === 'none' ? '-' : names(counts.rescued),
        counts.arm === 'none' ? '-' : names(counts.harmed),
        counts.meanTokens === null ? '-' : String(counts.meanTokens),
      ]),
    ),
  );
  const head = ['Group', 'Arm', 'Runs', 'Followed', 'Followed with the note', 'Decisions followed'];
  return EffectArray.join(
    [
      row([...head, 'Rescued', 'Harmed', 'Mean tokens']),
      row(EffectArray.makeBy(head.length + 3, () => '---')),
      ...rows,
      '',
      `Failed runs: ${names(result.failed)}`,
      `Missing runs: ${names(result.missing)}`,
      `Hook against the plain file: ${result.hookAgainstFile}`,
      `Hook against no note: ${result.hookAgainstNone}`,
      `Verdict: ${result.verdict}`,
    ],
    '\n',
  );
}
