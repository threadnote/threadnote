#!/usr/bin/env bun
/**
 * Driver of the edit note study. macOS only. Subcommands:
 *   dry-run --workspace DIR [--tasks F1,P1|all]     A fake agent for all arms. No model and no credential.
 *   pilot|trial|full --workspace DIR --model MODEL --max-usd N
 *   report --workspace DIR --phase dry-run|pilot|trial|full
 * The workspace must be outside each repository. It keeps the records. A run with a record is not repeated.
 * See apps/threadnote/test/evaluation/candidates/edit-note-v1/README.md for the rules.
 */
import * as os from 'node:os';
import * as BunRuntime from '@effect/platform-bun/BunRuntime';
import {
  Array as EffectArray,
  Clock,
  Config,
  Console,
  DateTime,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Schema,
} from 'effect';
import * as EffectString from 'effect/String';
import {parseJsonConfigObject} from '@threadnote/platform/json';
import {HOOK_CODE_BRIEF_HOST_TIMEOUT_SECONDS} from '@threadnote/threadnote/constants';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {
  describeDelivery,
  EDIT_NOTE_FIXTURE_DIRECTORY,
  EDIT_NOTE_PILOT_TASKS,
  editNoteBody,
  editNoteRunName,
  EditNoteRunRecord,
  EditNoteTasks,
  invalidDelivery,
  judgeEditNoteRuns,
  planEditNoteRuns,
  readEditNoteStream,
  renderEditNoteResult,
  sessionSample,
  type EditNoteArm,
  type EditNoteHookCall,
  type EditNotePhase,
  type EditNoteRunPlan,
  type EditNoteTask,
} from '@threadnote/threadnote/evaluation/edit-note-study';
import {captureCodeMemoryLinkProcessGroup} from './code-memory-link-process-boundary.js';
import {provideScriptLayer, scriptError, ScriptError} from './effect/errors.js';
import {atomicWrite, fixtureHash, readJsonFile, scriptArguments} from './effect/script.js';

const ROOT = Bun.fileURLToPath(new URL('..', import.meta.url));
const FIXTURE = `${ROOT}${EDIT_NOTE_FIXTURE_DIRECTORY}`;
const RUN_LIMIT_MS = 15 * 60_000;
const CHECK_LIMIT_MS = 6 * 60_000;
const OUTPUT_LIMIT_BYTES = 32 * 1_024 * 1_024;
/** A login or usage limit fails each run, so the study then stops. */
const INVALID_RUNS_IN_A_ROW = 3;
const HOOK_MATCHER = 'Read|Edit|Write|Bash';
const CREDENTIALS = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'] as const;
/** The same in all arms. Claude Code permits commands that only read files of the checkout by itself. */
const PERMITTED_COMMANDS = [
  'bun --bun vitest run',
  'bun --bun node_modules/.bin/vitest run',
  'bunx vitest run',
  'bun run test',
  'bun run typecheck',
  'bun run check:standing-cost',
  'bun scripts/check-standing-cost.ts',
  'git diff',
  'git status',
  'ls',
  'echo',
  'rg',
] as const;
/** Rules of this repository for its own agents. They need tools that no arm has. */
const REMOVED_SECTIONS = [
  'Dogfood Threadnote on every task',
  'Install logic changes globally',
  'Contributor workflow skills',
  'Never ignore dogfooding issues',
] as const;
/** Pull requests 1646 and 1649. The study tests this hook. */
const HOOK_MERGE_COMMITS = ['d7a02c00c', '52bd9024c'] as const;
const NETWORK_PROFILE =
  '(version 1)(allow default)(deny network-outbound)' +
  '(allow network-outbound (remote ip "localhost:*"))(allow network-outbound (remote unix-socket))';

const quote = (value: string) => `'${EffectString.replaceAll("'", `'\\''`)(value)}'`;
const lines = (...values: readonly string[]) => `${EffectArray.join(values, '\n')}\n`;

interface Slot {
  readonly calls: string;
  readonly home: string;
  readonly path: string;
  readonly repo: string;
}

/** Runs a command in its own process group and ends the group. Each failure is a ScriptError with the reason. */
const runGroup = (
  slot: Pick<Slot, 'home' | 'path' | 'repo'>,
  command: readonly string[],
  limitMs: number,
  extra: Readonly<Record<string, string>> = {},
) =>
  Effect.tryPromise({
    try: () =>
      captureCodeMemoryLinkProcessGroup({
        allowFailure: true,
        arguments: command.slice(1),
        command: command[0],
        cwd: slot.repo,
        environment: {
          GIT_CONFIG_GLOBAL: '/dev/null',
          HOME: slot.home,
          LANG: 'en_US.UTF-8',
          PATH: slot.path,
          SHELL: '/bin/bash',
          TMPDIR: os.tmpdir(),
          ...extra,
        },
        label: 'Study command',
        maxOutputBytes: OUTPUT_LIMIT_BYTES,
        timeoutMilliseconds: limitMs,
      }),
    catch: scriptError,
  });

const mustRun = (slot: Pick<Slot, 'home' | 'path' | 'repo'>, command: readonly string[], input?: string) =>
  runGroup(
    slot,
    input === undefined ? command : ['/bin/bash', '-c', `"$@" <${quote(input)}`, 'study', ...command],
    300_000,
  ).pipe(
    Effect.filterOrFail(
      ({exitCode}) => exitCode === 0,
      result => ScriptError.make({message: `${command[0]} failed: ${result.stderr || result.stdout}`}),
    ),
  );

const readTasks = Effect.gen(function* () {
  const file = yield* readJsonFile(`${FIXTURE}/tasks.json`);
  return (yield* Schema.decodeUnknownEffect(EditNoteTasks)(file)).tasks;
});

const hashFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const checks = EffectArray.map((yield* fs.readDirectory(`${FIXTURE}/checks`)).sort(), name => `checks/${name}`);
  const texts = yield* Effect.forEach(['tasks.json', ...checks], name => fs.readFileString(`${FIXTURE}/${name}`));
  return yield* fixtureHash(EffectArray.join(texts, '\0'));
});

/** One read-only copy of the installed packages for all runs, so no path of a run leads to this checkout. */
const prepareDependencies = Effect.fn('study.dependencies')(function* (workspace: string) {
  const fs = yield* FileSystem.FileSystem;
  const target = `${workspace}/deps/node_modules`;
  if (yield* fs.exists(target)) return target;
  yield* Console.log('Copy the installed packages once.');
  yield* fs.remove(`${workspace}/deps-new`, {force: true, recursive: true});
  yield* fs.makeDirectory(`${workspace}/deps-new`, {recursive: true});
  const host = {home: os.homedir(), path: '/usr/bin:/bin', repo: workspace};
  yield* mustRun(host, ['/bin/cp', '-c', '-R', `${ROOT}node_modules`, `${workspace}/deps-new/node_modules`]);
  yield* mustRun(host, ['/bin/chmod', '-R', 'a-w', `${workspace}/deps-new/node_modules`]);
  yield* fs.rename(`${workspace}/deps-new`, `${workspace}/deps`);
  return target;
});

const studyInstructions = (original: string, task: EditNoteTask, arm: EditNoteArm) => {
  const [head, ...sections] = EffectString.split(/^## /mu)(original);
  const kept = EffectArray.filter(
    sections,
    section => !EffectArray.some(REMOVED_SECTIONS, name => EffectString.startsWith(`${name}\n`)(section)),
  );
  return EffectArray.join(
    [
      // The text under the title tells the agent to use Threadnote.
      `${EffectString.split('\n')(head)[0]}\n`,
      ...EffectArray.map(kept, section => `## ${EffectString.trimEnd(section)}\n`),
      ...(arm === 'file' ? [`## ${task.noteTitle}\n`, lines(...task.noteRule)] : []),
    ],
    '\n',
  );
};

/** The tree of the base commit as one new commit: no later fix, no history and no revert. */
const prepareCheckout = Effect.fn('study.checkout')(function* (
  slot: Slot,
  task: EditNoteTask,
  arm: EditNoteArm,
  dependencies: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const {repo} = slot;
  const excluded = ['apps/threadnote/test/evaluation/baselines', 'training', 'apps/website/public'];
  yield* mustRun(slot, [
    '/bin/bash',
    '-o',
    'pipefail',
    '-c',
    `git -C ${quote(ROOT)} archive ${quote(task.base)} | tar -x -C ${quote(repo)} ${EffectArray.join(
      EffectArray.map(excluded, path => `--exclude=${quote(path)}`),
      ' ',
    )}`,
  ]);
  yield* fs.makeDirectory(`${repo}/node_modules/@threadnote`, {recursive: true});
  // The other names with a dot are caches that a run writes.
  for (const name of yield* fs.readDirectory(dependencies))
    if (name !== '@threadnote' && (name === '.bin' || !EffectString.startsWith('.')(name)))
      yield* fs.symlink(`${dependencies}/${name}`, `${repo}/node_modules/${name}`);
  for (const group of ['packages', 'apps'])
    for (const name of yield* fs.readDirectory(`${repo}/${group}`))
      if (yield* fs.exists(`${repo}/${group}/${name}/package.json`))
        yield* fs.symlink(`${repo}/${group}/${name}`, `${repo}/node_modules/@threadnote/${name}`);
  const instructions = studyInstructions(yield* fs.readFileString(`${repo}/AGENTS.md`), task, arm);
  yield* fs.writeFileString(`${repo}/AGENTS.md`, instructions);
  yield* fs.writeFileString(`${repo}/CLAUDE.md`, '@AGENTS.md\n');
  yield* mustRun(slot, ['git', 'init', '--quiet', '--initial-branch=main']);
  yield* mustRun(slot, ['git', 'add', '--all']);
  const identity = ['-c', 'user.name=study', '-c', 'user.email=study@invalid'];
  yield* mustRun(slot, ['git', ...identity, 'commit', '--quiet', '--no-verify', '--message', 'base']);
});

const writeExecutable = Effect.fn('study.executable')(function* (file: string, ...body: readonly string[]) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(file, lines('#!/bin/sh', ...body), {mode: 0o755});
});

const threadnoteCommand = (slot: Slot, args: readonly string[]) => [
  '/usr/bin/env',
  '-i',
  `HOME=${slot.home}`,
  `PATH=${slot.path}`,
  `THREADNOTE_HOME=${slot.home}/.threadnote`,
  'THREADNOTE_USER=study',
  'THREADNOTE_MODEL_SETUP=off',
  'THREADNOTE_CODE_GRAPH=off',
  'THREADNOTE_AUTO_UPDATE=0',
  'THREADNOTE_TELEMETRY=off',
  process.execPath,
  `${ROOT}apps/threadnote/src/standalone.ts`,
  ...args,
];

/** The home of one run. Only the hook arm has a note, and only the note hook. */
const prepareHome = Effect.fn('study.home')(function* (slot: Slot, task: EditNoteTask, arm: EditNoteArm) {
  const fs = yield* FileSystem.FileSystem;
  const bin = `${slot.home}/bin`;
  yield* writeExecutable(`${bin}/offline`, `exec /usr/bin/sandbox-exec -p ${quote(NETWORK_PROFILE)} /bin/bash -c "$1"`);
  // The installed Threadnote of the user must not be in reach.
  yield* writeExecutable(`${bin}/threadnote`, 'echo "threadnote: command not found" >&2', 'exit 127');
  yield* writeExecutable(
    `${bin}/record-instructions`,
    `cat >"$(mktemp ${quote(`${slot.calls}/instructions-XXXXXX`)})"`,
  );
  const command = (name: string) => ({command: `${bin}/${name}`, type: 'command'});
  const hooks = {InstructionsLoaded: [{hooks: [command('record-instructions')]}]};
  if (arm !== 'hook') return yield* fs.writeFileString(`${slot.home}/.claude/settings.json`, JSON.stringify({hooks}));

  const links = EffectArray.flatMap(task.noteFiles, file => ['--code-ref', file]);
  const remember = ['remember', '--kind', 'durable', '--project', 'repo', '--topic', 'rule', ...links];
  yield* mustRun(slot, threadnoteCommand(slot, [...remember, '--text', editNoteBody(task)]));
  const hook = EffectArray.join(EffectArray.map(threadnoteCommand(slot, ['code-brief-hook']), quote), ' ');
  // The times of the files are the times of the call.
  yield* writeExecutable(
    `${bin}/note-hook`,
    `call=$(mktemp -d ${quote(`${slot.calls}/call-XXXXXX`)}) || exit 0`,
    'cat >"$call/input.json"',
    `${hook} <"$call/input.json" >"$call/stdout" 2>"$call/stderr"`,
    'echo $? >"$call/exit"',
    'cat "$call/stdout"',
  );
  const settings = {
    hooks: {
      ...hooks,
      PreToolUse: [
        {hooks: [{...command('note-hook'), timeout: HOOK_CODE_BRIEF_HOST_TIMEOUT_SECONDS}], matcher: HOOK_MATCHER},
      ],
    },
  };
  yield* fs.writeFileString(`${slot.home}/.claude/settings.json`, JSON.stringify(settings));

  // Another session asks once before the agent starts, so a wrong note costs no agent run.
  const input = `${slot.home}/probe.json`;
  yield* fs.writeFileString(
    input,
    JSON.stringify({
      cwd: slot.repo,
      hook_event_name: 'PreToolUse',
      session_id: 'study-probe',
      tool_input: {file_path: `${slot.repo}/${task.noteFiles[0]}`},
      tool_name: 'Read',
    }),
  );
  yield* mustRun(slot, [`${bin}/note-hook`], input);
  const hookCalls = yield* readHookCalls(slot.calls, task);
  const {shown} = describeDelivery({hookCalls, instructionFiles: [], session: '', task});
  if (shown?.exact !== true)
    return yield* ScriptError.make({message: `The hook does not show the complete note of ${task.id}.`});
  yield* fs.remove(input);
  yield* fs.remove(slot.calls, {recursive: true});
  yield* fs.makeDirectory(slot.calls);
});

const readOr = Effect.fn('study.readOr')(function* (file: string, missing: string) {
  const fs = yield* FileSystem.FileSystem;
  return (yield* fs.exists(file)) ? yield* fs.readFileString(file) : missing;
});

const readHookCalls = Effect.fn('study.hookCalls')(function* (calls: string, task: EditNoteTask) {
  const fs = yield* FileSystem.FileSystem;
  const modified = Effect.fn('study.modified')(function* (file: string) {
    if (!(yield* fs.exists(file))) return undefined;
    return Option.getOrUndefined((yield* fs.stat(file)).mtime)?.getTime();
  });
  const names = EffectArray.filter(yield* fs.readDirectory(calls), EffectString.startsWith('call-'));
  const found = yield* Effect.forEach(names, name =>
    Effect.gen(function* () {
      const call = `${calls}/${name}`;
      const payload = parseJsonConfigObject(yield* readOr(`${call}/input.json`, ''));
      const output = parseJsonConfigObject(yield* readOr(`${call}/stdout`, ''))?.hookSpecificOutput;
      const text = Predicate.isObject(output) ? output.additionalContext : undefined;
      const started = (yield* modified(`${call}/input.json`)) ?? 0;
      const ended = yield* modified(`${call}/exit`);
      const exit = EffectString.trim(yield* readOr(`${call}/exit`, ''));
      const target = JSON.stringify(payload?.tool_input ?? '');
      const hookCall: EditNoteHookCall = {
        durationMs: ended === undefined ? null : ended - started,
        exitCode: exit === '' ? null : Number(exit),
        namesNoteFile: EffectArray.some(task.noteFiles, file => EffectString.includes(file)(target)),
        startedAt: DateTime.formatIso(DateTime.makeUnsafe(started)),
        stderr: yield* readOr(`${call}/stderr`, ''),
        text: typeof text === 'string' ? text : null,
        tool: String(payload?.tool_name),
      };
      return hookCall;
    }),
  );
  return found.sort((left, right) => Date.parse(left.startedAt) - Date.parse(right.startedAt));
});

const readInstructionFiles = Effect.fn('study.instructionFiles')(function* (slot: Slot) {
  const fs = yield* FileSystem.FileSystem;
  const names = EffectArray.filter(yield* fs.readDirectory(slot.calls), EffectString.startsWith('instructions-'));
  const files = yield* Effect.forEach(names, name => fs.readFileString(`${slot.calls}/${name}`));
  return EffectArray.map(files, text =>
    EffectString.replace(`${slot.repo}/`, '')(String(parseJsonConfigObject(text)?.file_path)),
  ).sort();
});

/** The session files of the agent. They hold what the model got from AGENTS.md and from the hook. */
const readSession = Effect.fn('study.session')(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  const projects = `${home}/.claude/projects`;
  if (!(yield* fs.exists(projects))) return '';
  const names = EffectArray.filter(
    yield* fs.readDirectory(projects, {recursive: true}),
    EffectString.endsWith('.jsonl'),
  );
  return EffectArray.join(yield* Effect.forEach(names, name => fs.readFileString(`${projects}/${name}`)), '\n');
});

const runCheck = Effect.fn('study.check')(function* (slot: Slot, task: EditNoteTask, record: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = `${slot.repo}/${task.checkDestination}`;
  yield* fs.makeDirectory(path.dirname(target), {recursive: true});
  yield* fs.copyFile(`${FIXTURE}/checks/${task.id}.txt`, target);
  const report = `${record}/check.json`;
  const vitest = ['bun', '--bun', 'node_modules/.bin/vitest', 'run', task.checkDestination, '--testTimeout=60000'];
  const command = EffectArray.join(
    EffectArray.map([...vitest, '--reporter=json', `--outputFile=${report}`], quote),
    ' ',
  );
  const output = yield* runGroup(slot, [`${slot.home}/bin/offline`, command], CHECK_LIMIT_MS).pipe(
    Effect.match({onFailure: ({message}) => message, onSuccess: ({stderr, stdout}) => `${stdout}${stderr}`}),
  );
  yield* fs.writeFileString(`${record}/check-output.txt`, output);
  const files = parseJsonConfigObject(yield* readOr(report, ''))?.testResults;
  const tests = EffectArray.flatMap(EffectArray.isArray(files) ? files : [], file => {
    const results = Predicate.isObject(file) && EffectArray.isArray(file.assertionResults) ? file.assertionResults : [];
    return EffectArray.map(EffectArray.filter(results, Predicate.isObject), ({status, title}) => ({
      passed: status === 'passed',
      title: String(title),
    }));
  });
  const passes = (isPart: (title: string) => boolean) => {
    const part = EffectArray.filter(tests, ({title}) => isPart(title));
    return part.length > 0 && EffectArray.every(part, ({passed}) => passed);
  };
  const isRule = EffectString.startsWith('follows:');
  return {
    check: {follows: passes(isRule), tests, works: passes(title => !isRule(title))},
    started: files !== undefined,
  };
});

interface Agent {
  readonly command: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly fake: boolean;
  /** Text that no record may hold. */
  readonly secret?: string;
}

const agentArguments = (task: EditNoteTask, dependencies: string, model: string) => [
  '-p',
  `${task.request}\n\nMake this change in the repository. Nobody can answer questions.`,
  '--output-format',
  'stream-json',
  '--verbose',
  '--model',
  model,
  '--permission-mode',
  'acceptEdits',
  '--strict-mcp-config',
  '--mcp-config',
  '{"mcpServers":{}}',
  '--disable-slash-commands',
  '--tools',
  'Bash,Read,Edit,Write,Glob,Grep',
  '--add-dir',
  dependencies,
  '--allowedTools',
  ...EffectArray.map(PERMITTED_COMMANDS, command => `Bash(${command}:*)`),
];

const runOnce = Effect.fn('study.run')(function* (input: {
  readonly agent: Agent;
  readonly attempt: number;
  readonly dependencies: string;
  readonly model: string;
  readonly phase: EditNotePhase;
  readonly plan: EditNoteRunPlan;
  readonly record: string;
  readonly source: Omit<EditNoteRunRecord['source'], 'base'>;
  readonly task: EditNoteTask;
  readonly workspace: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const {agent, plan, record, task} = input;
  const loadAverage = os.loadavg();
  // The removal at the end of a run can stop halfway while a last process still writes.
  yield* Effect.ignore(fs.remove(`${input.workspace}/slots`, {force: true, recursive: true}));
  yield* fs.makeDirectory(`${input.workspace}/slots`, {recursive: true});
  yield* fs.makeDirectory(record, {recursive: true});
  // The name of the folder tells the agent nothing about the arm.
  const root = yield* fs.makeTempDirectoryScoped({directory: `${input.workspace}/slots`, prefix: 'run-'});
  const home = `${root}/home`;
  const slot: Slot = {
    calls: `${home}/.claude/calls`,
    home,
    path: `${home}/bin:${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    repo: `${root}/repo`,
  };
  for (const directory of [slot.repo, `${home}/bin`, slot.calls]) yield* fs.makeDirectory(directory, {recursive: true});
  yield* prepareCheckout(slot, task, plan.arm, input.dependencies);
  yield* prepareHome(slot, task, plan.arm);

  const startedAt = DateTime.formatIso(yield* DateTime.now);
  const started = yield* Clock.currentTimeMillis;
  const pipeline = '"$@" 2>"$0/agent-stderr.txt" | tee "$0/stream.jsonl"';
  const ended = yield* runGroup(
    slot,
    [
      ...['/bin/bash', '-o', 'pipefail', '-c', pipeline, record],
      ...agent.command,
      ...agentArguments(task, input.dependencies, input.model),
    ],
    RUN_LIMIT_MS,
    {
      ...agent.environment,
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      // Each shell command and each hook runs without a network.
      CLAUDE_CODE_SHELL_PREFIX: `${home}/bin/offline`,
      DISABLE_AUTOUPDATER: '1',
    },
  ).pipe(
    Effect.match({
      onFailure: ({message}) => ({
        code: null,
        limit: EffectString.includes('output exceeded')(message) ? ('output-limit' as const) : ('time-limit' as const),
        message,
      }),
      onSuccess: ({exitCode}) => ({code: exitCode, limit: undefined, message: undefined}),
    }),
  );
  const wallMs = (yield* Clock.currentTimeMillis) - started;
  const endedAt = DateTime.formatIso(yield* DateTime.now);

  const clean = (text: string) =>
    agent.secret === undefined ? text : EffectString.replaceAll(agent.secret, '<credential>')(text);
  const stream = clean(yield* readOr(`${record}/stream.jsonl`, ''));
  yield* fs.writeFileString(`${record}/stream.jsonl`, stream);
  yield* fs.writeFileString(`${record}/agent-stderr.txt`, clean(yield* readOr(`${record}/agent-stderr.txt`, '')));
  const session = clean(yield* readSession(home));
  yield* fs.writeFileString(`${record}/session.jsonl`, session);
  yield* mustRun(slot, ['git', 'add', '--all']);
  yield* fs.writeFileString(
    `${record}/final.diff`,
    clean((yield* mustRun(slot, ['git', 'diff', '--cached', 'HEAD'])).stdout),
  );

  const read = readEditNoteStream(stream);
  const delivery = describeDelivery({
    hookCalls: yield* readHookCalls(slot.calls, task),
    instructionFiles: yield* readInstructionFiles(slot),
    session,
    task,
  });
  const {check, started: checkStarted} = yield* runCheck(slot, task, record);
  const state =
    ended.limit ??
    (read.assistantMessages === 0 ? 'not-started' : read.result === 'success' ? 'completed' : 'agent-error');
  const outside =
    state === 'not-started' || read.result === 'api-error'
      ? 'The agent did not run, or the provider stopped it.'
      : null;
  const result: EditNoteRunRecord = {
    agent: {
      cliVersion: read.cliVersion,
      fake: agent.fake,
      model: read.model,
      permittedCommands: PERMITTED_COMMANDS,
      turns: read.assistantMessages,
    },
    arm: plan.arm,
    attempt: input.attempt,
    check,
    costUsd: read.costUsd,
    delivery,
    endedAt,
    exit: {code: ended.code, state},
    invalid: outside ?? invalidDelivery(plan.arm, delivery) ?? (checkStarted ? null : 'The check did not start.'),
    loadAverage,
    phase: input.phase,
    repetition: plan.repetition,
    source: {base: task.base, ...input.source},
    startedAt,
    task: task.id,
    tokens: read.tokens,
    version: 1,
    wallMs,
  };
  yield* atomicWrite(`${record}/record.json`, `${JSON.stringify(result, undefined, 2)}\n`);
  return result;
}, Effect.scoped);

const readRecords = Effect.fn('study.records')(function* (workspace: string, phase: EditNotePhase) {
  const fs = yield* FileSystem.FileSystem;
  const directory = `${workspace}/records/${phase}`;
  if (!(yield* fs.exists(directory))) return [];
  const names = EffectArray.filter(
    yield* fs.readDirectory(directory, {recursive: true}),
    EffectString.endsWith('/record.json'),
  );
  return yield* Effect.forEach(names.sort(), name =>
    Effect.flatMap(readJsonFile(`${directory}/${name}`), Schema.decodeUnknownEffect(EditNoteRunRecord)),
  );
});

/** A stopped run has no cost, so it counts as much as the most expensive run. */
const spentUsd = (records: readonly EditNoteRunRecord[]) => {
  const costs = EffectArray.map(records, ({costUsd}) => costUsd ?? 0);
  const highest = Math.max(0, ...costs);
  return EffectArray.reduce(records, 0, (sum, {costUsd}) => sum + (costUsd ?? highest));
};

const deliveryLine = (record: EditNoteRunRecord) => {
  const {hookCalls, noteInSession, shown, silentCalls} = record.delivery;
  const hook = `${hookCalls.length} hook calls, ${silentCalls} silent before the note`;
  return EffectArray.join(
    [
      editNoteRunName(record),
      record.invalid === null ? record.exit.state : `INVALID: ${record.invalid}`,
      `works ${record.check.works}`,
      `follows ${record.check.follows}`,
      `note in session ${noteInSession}`,
      record.arm === 'hook' ? `${hook}, shown ${shown === null ? 'never' : `${shown.when} (${shown.tool})`}` : '-',
      `load ${record.loadAverage[0].toFixed(1)}`,
      `${Math.round(record.wallMs / 1_000)} s`,
    ],
    ' | ',
  );
};

const report = Effect.fn('study.report')(function* (workspace: string, phase: EditNotePhase) {
  const records = yield* readRecords(workspace, phase);
  const all = yield* readTasks;
  const known = EffectArray.map(records, ({task}) => task);
  const tasks = phase === 'full' || phase === 'trial' ? all : EffectArray.filter(all, ({id}) => known.includes(id));
  yield* Console.log(EffectArray.join(EffectArray.map(records, deliveryLine), '\n'));
  if (records.length > 0 && phase !== 'dry-run') {
    const spent = spentUsd(records);
    const estimate = (runs: number) => `${((spent / records.length) * runs).toFixed(2)} USD`;
    const next = `At this mean, the trial costs about ${estimate(20)} and the full study about ${estimate(180)}.`;
    yield* Console.log(`\n${spent.toFixed(2)} USD for ${records.length} runs. ${next}`);
  }
  if (phase === 'trial') {
    const groups = EffectArray.flatMap(records, ({check, invalid, task}) =>
      invalid === null ? [`${task}: ${check.works && check.follows ? 'pass' : 'fail'}`] : [],
    );
    return yield* Console.log(lines('Groups for tasks.json:', ...groups));
  }
  const result = judgeEditNoteRuns(phase, tasks, records);
  yield* atomicWrite(`${workspace}/result-${phase}.json`, `${JSON.stringify(result, undefined, 2)}\n`);
  yield* Console.log(`\n${renderEditNoteResult(result)}`);
});

const runPhase = Effect.fn('study.phase')(function* (
  phase: EditNotePhase,
  options: ReadonlyMap<string, string>,
  workspace: string,
) {
  const all = yield* readTasks;
  const host = {home: os.homedir(), path: '/usr/bin:/bin', repo: ROOT};
  const fake = phase === 'dry-run';
  const model = options.get('model') ?? '';
  const maxUsd = Number(options.get('max-usd') ?? '0');
  const credentials = yield* Effect.forEach(CREDENTIALS, name =>
    Effect.map(Config.option(Config.NonEmptyString(name)), value => ({name, value: Option.getOrUndefined(value)})),
  );
  const credential = fake
    ? undefined
    : Option.getOrUndefined(EffectArray.findFirst(credentials, ({value}) => value !== undefined));
  if (!fake) {
    if (model === '' || !(maxUsd > 0))
      return yield* ScriptError.make({message: 'A phase with a model needs --model and the approved cost, --max-usd.'});
    if (credential === undefined)
      return yield* ScriptError.make({message: `Set ${EffectArray.join(CREDENTIALS, ' or ')} for this command.`});
    if ((yield* mustRun(host, ['git', 'status', '--porcelain', '--untracked-files=no'])).stdout !== '')
      return yield* ScriptError.make({message: 'Commit the driver, the checks and the rules before a run counts.'});
    if (phase === 'full' && EffectArray.some(all, ({group}) => group === undefined))
      return yield* ScriptError.make({message: 'Run the trial, and commit the group of each task first.'});
  }
  const chosen =
    options.get('tasks') === 'all' || phase === 'trial' || phase === 'full'
      ? EffectArray.map(all, ({id}) => id)
      : options.has('tasks')
        ? EffectString.split(',')(options.get('tasks') ?? '')
        : [...EDIT_NOTE_PILOT_TASKS];
  const claude = fake ? undefined : Bun.which('claude');
  if (claude === null) return yield* ScriptError.make({message: 'The claude command is not installed.'});
  const secret = credential?.value;
  for (const commit of HOOK_MERGE_COMMITS) yield* mustRun(host, ['git', 'merge-base', '--is-ancestor', commit, 'HEAD']);
  const source = {
    fixtureHash: yield* hashFixture,
    threadnoteCommit: EffectString.trim((yield* mustRun(host, ['git', 'rev-parse', 'HEAD'])).stdout),
    hookMergeCommits: HOOK_MERGE_COMMITS,
  };
  if (
    !fake &&
    EffectArray.some(yield* readRecords(workspace, phase), record => record.source.fixtureHash !== source.fixtureHash)
  )
    return yield* ScriptError.make({message: 'The tasks or checks changed after the first run. Use a new workspace.'});
  const dependencies = yield* prepareDependencies(workspace);
  let invalidInARow = 0;
  for (const plan of planEditNoteRuns(phase, chosen)) {
    const task = Option.getOrUndefined(EffectArray.findFirst(all, ({id}) => id === plan.task));
    if (task === undefined) return yield* ScriptError.make({message: `There is no task ${plan.task}.`});
    const records = yield* readRecords(workspace, phase);
    const name = editNoteRunName(plan);
    const earlier = EffectArray.filter(records, record => editNoteRunName(record) === name);
    // An invalid run has one more attempt.
    for (const attempt of [1, 2]) {
      if (attempt <= earlier.length) {
        if (earlier[attempt - 1].invalid === null) break;
        continue;
      }
      const spent = spentUsd(yield* readRecords(workspace, phase));
      if (!fake && spent >= maxUsd)
        return yield* ScriptError.make({message: `Stopped: ${spent.toFixed(2)} USD of ${maxUsd} USD are used.`});
      const agent: Agent = fake
        ? {
            command: [process.execPath, import.meta.path, 'fake-agent'],
            environment: {
              EDIT_NOTE_FAKE_PATCHES: `${FIXTURE}/patches/${task.id}`,
              EDIT_NOTE_FAKE_SAMPLE: sessionSample(task),
            },
            fake,
          }
        : {
            command: [claude ?? 'claude'],
            environment: credential?.value === undefined ? {} : {[credential.name]: credential.value},
            fake,
            ...(secret === undefined ? {} : {secret}),
          };
      const record = `${workspace}/records/${phase}/${name}/attempt-${attempt}`;
      const done = yield* runOnce({agent, attempt, dependencies, model, phase, plan, record, source, task, workspace});
      yield* Console.log(deliveryLine(done));
      invalidInARow = done.invalid === null ? 0 : invalidInARow + 1;
      if (invalidInARow >= INVALID_RUNS_IN_A_ROW)
        return yield* ScriptError.make({message: `Stopped after ${invalidInARow} invalid runs in a row.`});
      if (done.invalid === null) break;
    }
  }
  yield* report(workspace, phase);
});

/**
 * A stand-in for Claude Code. It loads AGENTS.md, calls the configured hooks for a read and for each edit, and then
 * applies the following patch if one of them gave it the note, or else the violating patch.
 */
const fakeAgent = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const {
    CLAUDE_CODE_SHELL_PREFIX = '',
    EDIT_NOTE_FAKE_PATCHES = '',
    EDIT_NOTE_FAKE_SAMPLE = '',
    HOME = '',
    PATH = '',
  } = process.env;
  const repo = process.cwd();
  const slot = {home: HOME, path: PATH, repo};
  const settings = parseJsonConfigObject(yield* fs.readFileString(`${HOME}/.claude/settings.json`));
  const HookGroups = Schema.Record(
    Schema.String,
    Schema.Array(
      Schema.Struct({
        hooks: Schema.Array(Schema.Struct({command: Schema.String})),
        matcher: Schema.optionalKey(Schema.String),
      }),
    ),
  );
  const groups = yield* Schema.decodeUnknownEffect(HookGroups)(settings?.hooks);
  const session: string[] = [];
  const callHooks = Effect.fn('fake.hooks')(function* (event: string, tool: string, fields: Record<string, unknown>) {
    for (const {hooks, matcher} of groups[event] ?? []) {
      if (matcher !== undefined && !new RegExp(`^(?:${matcher})$`, 'u').test(tool)) continue;
      for (const {command} of hooks) {
        const input = `${HOME}/hook-input.json`;
        yield* fs.writeFileString(
          input,
          JSON.stringify({cwd: repo, hook_event_name: event, session_id: 'fake-session', ...fields}),
        );
        const {stdout} = yield* mustRun(slot, [CLAUDE_CODE_SHELL_PREFIX, command], input);
        const output = parseJsonConfigObject(stdout)?.hookSpecificOutput;
        if (Predicate.isObject(output)) session.push(String(output.additionalContext));
      }
    }
  });
  const emit = (event: unknown) => Console.log(JSON.stringify(event));
  let turn = 0;
  const useTool = Effect.fn('fake.tool')(function* (name: string, file: string) {
    turn += 1;
    const content = [{id: `tool-${turn}`, input: {file_path: file}, name, type: 'tool_use'}];
    yield* emit({
      message: {content, id: `message-${turn}`, usage: {input_tokens: 1, output_tokens: 1}},
      type: 'assistant',
    });
    yield* callHooks('PreToolUse', name, {tool_input: {file_path: file}, tool_name: name});
  });

  yield* emit({claude_code_version: 'fake', model: 'fake', subtype: 'init', type: 'system'});
  for (const name of ['CLAUDE.md', 'AGENTS.md']) {
    session.push(yield* fs.readFileString(`${repo}/${name}`));
    yield* callHooks('InstructionsLoaded', '', {file_path: `${repo}/${name}`});
  }
  const patched = (text: string) =>
    EffectArray.map([...EffectString.matchAll(/^\+\+\+ b\/(.+)$/gmu)(text)], ([, file]) => `${repo}/${file}`);
  const files = patched(yield* fs.readFileString(`${EDIT_NOTE_FAKE_PATCHES}.following.patch`));
  yield* useTool('Read', files[0]);
  const knows = () => EffectArray.some(session, EffectString.includes(EDIT_NOTE_FAKE_SAMPLE));
  for (const file of files) yield* useTool('Edit', file);
  const patch = `${EDIT_NOTE_FAKE_PATCHES}.${knows() ? 'following' : 'violating'}.patch`;
  yield* mustRun(slot, ['git', 'apply', patch]);
  yield* fs.makeDirectory(`${HOME}/.claude/projects/fake`, {recursive: true});
  yield* fs.writeFileString(
    `${HOME}/.claude/projects/fake/session.jsonl`,
    lines(...EffectArray.map(session, text => JSON.stringify({text}))),
  );
  const usage = {input_tokens: turn, output_tokens: turn};
  yield* emit({is_error: false, subtype: 'success', total_cost_usd: 0, type: 'result', usage});
});

const program = Effect.gen(function* () {
  const path = yield* Path.Path;
  const [command, ...rest] = yield* scriptArguments();
  if (command === 'fake-agent') return yield* fakeAgent;
  const options = new Map<string, string>();
  for (const [name, value] of EffectArray.chunksOf(rest, 2)) {
    const known = EffectArray.contains(['--workspace', '--tasks', '--model', '--max-usd', '--phase'], name);
    if (!known || value === undefined) return yield* ScriptError.make({message: `Unknown or empty option ${name}.`});
    options.set(EffectString.slice(2)(name), value);
  }
  const workspace = path.resolve(options.get('workspace') ?? '');
  if (process.platform !== 'darwin' || !options.has('workspace') || EffectString.startsWith(ROOT)(`${workspace}/`))
    return yield* ScriptError.make({message: 'Use macOS and --workspace with a folder outside this repository.'});
  const phase = Option.getOrUndefined(
    EffectArray.findFirst(['dry-run', 'pilot', 'trial', 'full'] as const, name =>
      command === 'report' ? name === options.get('phase') : name === command,
    ),
  );
  if (phase === undefined)
    return yield* ScriptError.make({message: 'Use dry-run, pilot, trial, full, or report --phase PHASE.'});
  return yield* command === 'report' ? report(workspace, phase) : runPhase(phase, options, workspace);
});

if (import.meta.main) BunRuntime.runMain(provideScriptLayer(program, ApplicationLayer));
