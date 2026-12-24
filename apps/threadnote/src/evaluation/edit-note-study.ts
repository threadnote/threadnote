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
export const EDIT_NOTE_MAXIMUM_REPETITIONS = 3;
/** For a run without a cost, such as one that reached the time limit. More than a run of 15 minutes should cost. */
export const ASSUMED_COST_USD = 10;

const Arm = Schema.Literals(['none', 'file', 'hook']);
export type EditNoteArm = typeof Arm.Type;
/** No note; the rule in AGENTS.md; the hook only. */
export const EDIT_NOTE_ARMS: readonly EditNoteArm[] = ['none', 'file', 'hook'];

const Phase = Schema.Literals(['dry-run', 'pilot', 'main']);
export type EditNotePhase = typeof Phase.Type;

const Task = Schema.Struct({
  base: Schema.String,
  checkDestination: Schema.String,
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
export function planEditNoteRuns(tasks: readonly string[], repetitions = 1): readonly EditNoteRunPlan[] {
  return EffectArray.flatMap(EffectArray.range(1, repetitions), repetition =>
    EffectArray.flatMap(EffectArray.rotate([...tasks], -7 * (repetition - 1)), task => {
      const shift = tasks.indexOf(task) + repetition;
      return EffectArray.map(EffectArray.rotate([...EDIT_NOTE_ARMS], -(shift % EDIT_NOTE_ARMS.length)), arm => ({
        arm,
        repetition,
        task,
      }));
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
    /** Why the driver ended the agent, or the error of the provider. Null when the agent ended by itself. */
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

/** The variable of each login, and the one that names a file descriptor with its value. */
export const EDIT_NOTE_LOGINS = [
  {descriptor: 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', name: 'CLAUDE_CODE_OAUTH_TOKEN'},
  {descriptor: 'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR', name: 'ANTHROPIC_API_KEY'},
] as const;

/** Reads the first known login of an env file: `NAME=value`, also with `export` and with quotes. */
export function readEditNoteLogin(text: string): {readonly descriptor: string; readonly value: string} | undefined {
  for (const {descriptor, name} of EDIT_NOTE_LOGINS) {
    const line = new RegExp(`^\\s*(?:export\\s+)?${name}=(["']?)([^\\s"']+)\\1\\s*$`, 'mu').exec(text);
    if (line !== null) return {descriptor, value: line[2]};
  }
  return undefined;
}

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
  /** The text of Claude Code for a provider error, such as a login that does not work. */
  readonly error: string | null;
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
    error: null,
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
      const providerFailed = failed && event.subtype === 'success';
      read = {
        ...read,
        costUsd: typeof event.total_cost_usd === 'number' ? event.total_cost_usd : null,
        error: providerFailed ? textOf(event.result) : null,
        result: providerFailed ? 'provider-error' : failed ? 'error' : 'success',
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

/** The net number of tasks, of 20, that shows a difference. */
const CLEAR_NET = 6;
/** A net number up to this one is no difference that the test can see. Between the two, the result is unclear. */
const UNSEEN_NET = 2;
const MAXIMUM_MISSING_RUNS = 3;

const VERDICTS = {
  better: 'better',
  'no-difference': 'no difference that this test can see',
  'no-verdict': 'no verdict',
  unclear: 'unclear; the user decides if more repetitions run',
  worse: 'worse',
} as const;
export type EditNoteVerdict = keyof typeof VERDICTS;

export interface EditNoteComparison {
  readonly net: number;
  readonly onlyHook: readonly string[];
  readonly onlyOther: readonly string[];
  readonly verdict: EditNoteVerdict;
}

interface ArmCounts {
  readonly arm: EditNoteArm;
  readonly costUsd: number;
  readonly harmed: readonly string[];
  readonly meanSeconds: number | null;
  readonly meanTokens: number | null;
  readonly rescued: readonly string[];
  readonly runs: number;
  readonly runsFollowed: number;
  readonly runsWithNote: number;
  readonly runsWithNoteFollowed: number;
  /** Tasks where more than half of the planned runs followed the decision. */
  readonly tasksFollowed: number;
}

export interface EditNoteResult {
  readonly arms: readonly ArmCounts[];
  readonly failed: readonly string[];
  readonly hookAgainstFile: EditNoteComparison;
  readonly hookAgainstNone: EditNoteComparison;
  readonly hookWithoutText: readonly string[];
  readonly missing: readonly string[];
}

export const editNoteRunName = ({arm, repetition, task}: EditNoteRunPlan) => `${task}-${arm}-${repetition}`;

export const spentUsd = (records: readonly EditNoteRunRecord[]) =>
  EffectArray.reduce(records, 0, (sum, {costUsd}) => sum + (costUsd ?? ASSUMED_COST_USD));

/**
 * The rules of the verdict. A run follows the decision only when the request is done too. The check decides this also
 * for a run that stopped at a limit. The numbers count a missing or invalid run as not followed. A comparison has a
 * verdict only when it is the same at the lowest and at the highest net number that the missing runs permit.
 */
export function judgeEditNoteRuns(
  phase: EditNotePhase,
  tasks: readonly string[],
  records: readonly EditNoteRunRecord[],
): EditNoteResult {
  const valid = EffectArray.filter(records, record => record.phase === phase && record.invalid === null);
  // Each started repetition is planned in full.
  const repetitions = EffectArray.reduce(records, 1, (most, {repetition}) => Math.max(most, repetition));
  const planned = EffectArray.map(planEditNoteRuns(tasks, repetitions), run => ({
    record: Option.getOrUndefined(
      EffectArray.findFirst(valid, record => editNoteRunName(record) === editNoteRunName(run)),
    ),
    run,
  }));
  const followed = ({check}: EditNoteRunRecord) => check.works && check.follows;
  const of = (arm: EditNoteArm, id: string) =>
    EffectArray.filter(planned, ({run}) => run.arm === arm && run.task === id);
  const decided = (arm: EditNoteArm, id: string, missingFollows = false) => {
    const runs = of(arm, id);
    const following = EffectArray.filter(runs, ({record}) =>
      record === undefined ? missingFollows : followed(record),
    );
    return 2 * following.length > runs.length;
  };
  const onlyIn = (one: EditNoteArm, other: EditNoteArm, missingOfOne = false, missingOfOther = false) =>
    EffectArray.filter(tasks, id => decided(one, id, missingOfOne) && !decided(other, id, missingOfOther));
  const missing = EffectArray.flatMap(planned, ({record, run}) => (record === undefined ? [editNoteRunName(run)] : []));
  const compare = (other: EditNoteArm): EditNoteComparison => {
    const net = (missingOfHook: boolean, missingOfOther: boolean) =>
      onlyIn('hook', other, missingOfHook, missingOfOther).length -
      onlyIn(other, 'hook', missingOfOther, missingOfHook).length;
    const verdict = verdictOf(net(false, true));
    const isClear =
      phase === 'main' && missing.length <= MAXIMUM_MISSING_RUNS && verdict === verdictOf(net(true, false));
    return {
      net: net(false, false),
      onlyHook: onlyIn('hook', other),
      onlyOther: onlyIn(other, 'hook'),
      verdict: isClear ? verdict : 'no-verdict',
    };
  };
  const arms = EffectArray.map(EDIT_NOTE_ARMS, (arm): ArmCounts => {
    const runs = EffectArray.flatMap(planned, ({record, run}) =>
      record === undefined || run.arm !== arm ? [] : [record],
    );
    const withNote = EffectArray.filter(runs, ({delivery}) => delivery.noteInSession);
    return {
      arm,
      costUsd: spentUsd(runs),
      harmed: onlyIn('none', arm),
      meanSeconds: meanOf(EffectArray.map(runs, ({wallMs}) => wallMs / 1_000)),
      meanTokens: meanOf(
        EffectArray.flatMap(runs, ({tokens}) =>
          tokens === null ? [] : [tokens.cacheRead + tokens.cacheWrite + tokens.input + tokens.output],
        ),
      ),
      rescued: onlyIn(arm, 'none'),
      runs: runs.length,
      runsFollowed: EffectArray.filter(runs, followed).length,
      runsWithNote: withNote.length,
      runsWithNoteFollowed: EffectArray.filter(withNote, followed).length,
      tasksFollowed: EffectArray.filter(tasks, id => decided(arm, id)).length,
    };
  });
  return {
    arms,
    failed: EffectArray.flatMap(planned, ({record, run}) =>
      record === undefined || record.exit.state === 'completed'
        ? []
        : [`${editNoteRunName(run)} (${record.exit.state})`],
    ),
    hookAgainstFile: compare('file'),
    hookAgainstNone: compare('none'),
    hookWithoutText: EffectArray.flatMap(planned, ({record, run}) =>
      run.arm === 'hook' && record !== undefined && record.delivery.shown === null ? [editNoteRunName(run)] : [],
    ),
    missing,
  };
}

function verdictOf(net: number): EditNoteVerdict {
  if (Math.abs(net) <= UNSEEN_NET) return 'no-difference';
  if (Math.abs(net) < CLEAR_NET) return 'unclear';
  return net > 0 ? 'better' : 'worse';
}

function meanOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return Math.round(EffectArray.reduce(values, 0, (sum, value) => sum + value) / values.length);
}

export function renderEditNoteResult(result: EditNoteResult): string {
  const names = (values: readonly string[]) => (values.length === 0 ? '0' : EffectArray.join(values, ', '));
  const row = (cells: readonly string[]) => `| ${EffectArray.join(cells, ' | ')} |`;
  const rows = EffectArray.map(result.arms, counts =>
    row([
      counts.arm,
      String(counts.runs),
      String(counts.runsFollowed),
      `${counts.runsWithNoteFollowed} of ${counts.runsWithNote}`,
      String(counts.tasksFollowed),
      counts.arm === 'none' ? '-' : names(counts.rescued),
      counts.arm === 'none' ? '-' : names(counts.harmed),
      String(counts.meanTokens ?? '-'),
      counts.meanSeconds === null ? '-' : `${counts.meanSeconds} s`,
      `${counts.costUsd.toFixed(2)} USD`,
    ]),
  );
  const head = ['Arm', 'Runs', 'Followed runs', 'Followed with the note', 'Followed tasks', 'Rescued', 'Harmed'];
  const against = (other: string, {net, onlyHook, onlyOther, verdict}: EditNoteComparison) =>
    `Hook against ${other}: ${VERDICTS[verdict]}. Net ${net}. Only the hook: ${names(onlyHook)}. Only ${other}: ${names(onlyOther)}.`;
  return EffectArray.join(
    [
      row([...head, 'Mean tokens', 'Mean time', 'Cost']),
      row(EffectArray.makeBy(head.length + 3, () => '---')),
      ...rows,
      '',
      `Hook runs without text: ${names(result.hookWithoutText)}`,
      `Failed runs: ${names(result.failed)}`,
      `Missing runs: ${names(result.missing)}`,
      against('no note', result.hookAgainstNone),
      against('the plain file', result.hookAgainstFile),
    ],
    '\n',
  );
}
