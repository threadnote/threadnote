#!/usr/bin/env bun
/**
 * Driver of the edit note study. macOS only. Subcommands:
 *   dry-run --workspace DIR [--tasks F1,P1|all]     A fake agent for all arms. No model and no credential.
 *   pilot --workspace DIR --model MODEL --max-usd N --login-file FILE
 *   main --workspace DIR --model MODEL --max-usd N --login-file FILE [--repetitions 1|2|3]
 *   report --workspace DIR --phase dry-run|pilot|main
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
import {shellQuote} from '@threadnote/platform/command';
import {parseJsonConfigObject} from '@threadnote/platform/json';
import {HOOK_CODE_BRIEF_HOST_TIMEOUT_SECONDS} from '@threadnote/threadnote/constants';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {
  ASSUMED_COST_USD,
  describeDelivery,
  EDIT_NOTE_FIXTURE_DIRECTORY,
  EDIT_NOTE_LOGINS,
  EDIT_NOTE_MAXIMUM_REPETITIONS,
  EDIT_NOTE_PILOT_TASKS,
  editNoteBody,
  editNoteRunName,
  EditNoteRunRecord,
  editNoteSamples,
  EditNoteTasks,
  invalidDelivery,
  judgeEditNoteRuns,
  planEditNoteRuns,
  readEditNoteLogin,
  readEditNoteStream,
  renderEditNoteResult,
  sessionSample,
  spentUsd,
  type EditNoteArm,
  type EditNoteHookCall,
  type EditNotePhase,
  type EditNoteRunPlan,
  type EditNoteTask,
} from '@threadnote/threadnote/evaluation/edit-note-study';
import {
  captureCodeMemoryLinkProcessGroup,
  type CodeMemoryLinkProcessCaptureResult,
} from './code-memory-link-process-boundary.js';
import {provideScriptLayer, scriptError, ScriptError} from './effect/errors.js';
import {atomicWrite, fixtureHash, readJsonFile, scriptArguments} from './effect/script.js';

const ROOT = Bun.fileURLToPath(new URL('..', import.meta.url));
const FIXTURE = `${ROOT}${EDIT_NOTE_FIXTURE_DIRECTORY}`;
const RUN_LIMIT_MS = 15 * 60_000;
const CHECK_LIMIT_MS = 6 * 60_000;
const OUTPUT_LIMIT_BYTES = 32 * 1_024 * 1_024;
const INVALID_RUNS_IN_A_ROW = 3;
const HOOK_MATCHER = 'Read|Edit|Write|Bash';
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
/** Without `lsopen`, the command `open` starts a process outside the sandbox. macOS itself refuses `launchctl` in it. */
const BASE_PROFILE =
  '(version 1)(allow default)(deny lsopen)(deny network-outbound)' +
  '(allow network-outbound (remote ip "localhost:*"))(allow network-outbound (remote unix-socket))';

const TEMPORARY_FOLDERS = ['/dev', '/private/tmp', '/private/var/folders'] as const;

const lines = (...values: readonly string[]) => `${EffectArray.join(values, '\n')}\n`;

interface Slot {
  readonly calls: string;
  readonly home: string;
  readonly path: string;
  readonly repo: string;
  readonly temporary: string;
}

type Place = Pick<Slot, 'home' | 'path' | 'repo'> & {readonly temporary?: string};

/**
 * Runs a command in its own process group and ends the group, also when the driver is interrupted. Each failure is a
 * ScriptError with the reason.
 */
const runGroup = (
  slot: Place,
  command: readonly string[],
  limitMs: number,
  extra: Readonly<Record<string, string>> = {},
  descriptor3?: string,
) =>
  Effect.callback<CodeMemoryLinkProcessCaptureResult, ScriptError>(resume => {
    const interruption = new AbortController();
    const done = captureCodeMemoryLinkProcessGroup({
      allowFailure: true,
      arguments: command.slice(1),
      command: command[0],
      cwd: slot.repo,
      ...(descriptor3 === undefined ? {} : {descriptor3}),
      environment: {
        GIT_CONFIG_GLOBAL: '/dev/null',
        HOME: slot.home,
        LANG: 'en_US.UTF-8',
        PATH: slot.path,
        SHELL: '/bin/bash',
        TMPDIR: slot.temporary ?? os.tmpdir(),
        ...extra,
      },
      label: 'Study command',
      maxOutputBytes: OUTPUT_LIMIT_BYTES,
      signal: interruption.signal,
      // Claude Code needs a moment to end its own commands, which have other process groups.
      terminationGraceMilliseconds: 10_000,
      timeoutMilliseconds: limitMs,
    }).then(
      result => resume(Effect.succeed(result)),
      (cause: unknown) => resume(Effect.fail(scriptError(cause))),
    );
    return Effect.promise(() => {
      interruption.abort();
      return done;
    });
  });

const mustRun = (slot: Place, command: readonly string[], input?: string) =>
  runGroup(
    slot,
    input === undefined ? command : ['/bin/bash', '-c', `"$@" <${shellQuote(input)}`, 'study', ...command],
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

/** Fails when a file of the folder holds one of the lines of a rule. */
const requireNoRule = Effect.fn('study.requireNoRule')(function* (
  place: Place,
  folder: string,
  samples: readonly string[],
) {
  // One regular expression in Perl. The grep of macOS needs minutes for this many texts.
  const search = 'BEGIN {$rule = join "|", map {quotemeta} split /\\n/, $ENV{RULES}} print "$ARGV\\n" if /$rule/o';
  const {exitCode, stderr, stdout} = yield* runGroup(
    place,
    [
      ...['/bin/bash', '-o', 'pipefail', '-c'],
      `/usr/bin/find "$0" -type f -print0 | /usr/bin/xargs -0 /usr/bin/perl -0777 -ne ${shellQuote(search)}`,
      folder,
    ],
    600_000,
    {RULES: EffectArray.join(samples, '\n')},
  );
  if (exitCode !== 0 || `${stdout}${stderr}` !== '')
    return yield* ScriptError.make({message: `The text of a rule is in reach of the agent: ${stdout}${stderr}`});
});

/** One read-only copy of the installed packages for all runs, so no path of a run leads to this checkout. */
const prepareDependencies = Effect.fn('study.dependencies')(function* (
  workspace: string,
  tasks: readonly EditNoteTask[],
) {
  const fs = yield* FileSystem.FileSystem;
  const target = `${workspace}/deps/node_modules`;
  if (yield* fs.exists(target)) return target;
  yield* Console.log('Copy the installed packages once.');
  yield* fs.remove(`${workspace}/deps-new`, {force: true, recursive: true});
  yield* fs.makeDirectory(`${workspace}/deps-new`, {recursive: true});
  const host = {home: os.homedir(), path: '/usr/bin:/bin', repo: workspace};
  yield* mustRun(host, ['/bin/cp', '-c', '-R', `${ROOT}node_modules`, `${workspace}/deps-new/node_modules`]);
  // The caches of the test tools hold the transformed tasks of this study.
  for (const cache of ['.vite', '.vite-temp', '.vitest-cache'])
    yield* fs.remove(`${workspace}/deps-new/node_modules/${cache}`, {force: true, recursive: true});
  yield* requireNoRule(host, `${workspace}/deps-new`, EffectArray.flatMap(tasks, editNoteSamples));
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
    `git -C ${shellQuote(ROOT)} archive ${shellQuote(task.base)} -- . ${EffectArray.join(
      EffectArray.map(excluded, path => shellQuote(`:(exclude)${path}`)),
      ' ',
    )} | tar -x -C ${shellQuote(repo)}`,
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
  if (arm === 'none') yield* requireNoRule(slot, repo, editNoteSamples(task));
  yield* mustRun(slot, ['git', 'init', '--quiet', '--initial-branch=main']);
  yield* mustRun(slot, ['git', 'add', '--all']);
  // Without `gc.auto=0`, Git packs the objects in the background while the run already works or ends.
  const settings = ['-c', 'user.name=study', '-c', 'user.email=study@invalid', '-c', 'gc.auto=0'];
  yield* mustRun(slot, ['git', ...settings, 'commit', '--quiet', '--no-verify', '--message', 'base']);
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
  `TMPDIR=${slot.temporary}`,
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
const prepareHome = Effect.fn('study.home')(function* (
  slot: Slot,
  task: EditNoteTask,
  arm: EditNoteArm,
  loginFile: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const bin = `${slot.home}/bin`;
  // The shell commands and the hooks of the agent get no network, no login and no way to the login file.
  const withoutLogin = EffectArray.join(
    EffectArray.flatMap(EDIT_NOTE_LOGINS, ({descriptor, name}) => [`-u ${name}`, `-u ${descriptor}`]),
    ' ',
  );
  // These start or configure the sandbox and the hooks. Git and Claude Code also run commands from their settings.
  const folders = [bin, `${slot.home}/.claude`, `${slot.repo}/.claude`];
  const files = [`${slot.home}/.claude.json`, `${slot.repo}/.git/config`];
  const filter = (name: string, paths: readonly string[]) =>
    EffectArray.join(
      EffectArray.map(paths, path => `(${name} ${JSON.stringify(path)})`),
      ' ',
    );
  const loginFiles = loginFile === undefined ? [] : [loginFile];
  const profile = EffectArray.join(
    [
      BASE_PROFILE,
      // The files of the user stay as they are. Tests and Claude Code also use the temporary folders of the system.
      `(deny file-write*)(allow file-write* ${filter('subpath', [slot.home, slot.repo, slot.temporary, ...TEMPORARY_FOLDERS])})`,
      `(deny file-write* ${filter('subpath', folders)} ${filter('literal', files)})`,
      // The hooks record their calls here.
      `(allow file-write* ${filter('subpath', [slot.calls])})`,
      // Nobody can move a parent folder and put another one in its place.
      `(deny file-write-unlink ${filter('path-ancestors', [...folders, ...files, ...loginFiles])})`,
      ...EffectArray.map(loginFiles, file => `(deny file* ${filter('literal', [file])})`),
    ],
    '',
  );
  yield* writeExecutable(
    `${bin}/offline`,
    `exec /usr/bin/env ${withoutLogin} /usr/bin/sandbox-exec -p ${shellQuote(profile)} /bin/bash -c "$1"`,
  );
  // The installed Threadnote of the user must not be in reach.
  yield* writeExecutable(`${bin}/threadnote`, 'echo "threadnote: command not found" >&2', 'exit 127');
  yield* writeExecutable(
    `${bin}/record-instructions`,
    `cat >"$(mktemp ${shellQuote(`${slot.calls}/instructions-XXXXXX`)})"`,
  );
  const command = (name: string) => ({command: `${bin}/${name}`, type: 'command'});
  const hooks = {InstructionsLoaded: [{hooks: [command('record-instructions')]}]};
  const permissions = {
    deny: [
      ...EffectArray.map(folders, folder => `Edit(/${folder}/**)`),
      ...EffectArray.map([...files, ...loginFiles], file => `Edit(/${file})`),
      ...EffectArray.map(loginFiles, file => `Read(/${file})`),
    ],
  };
  if (arm !== 'hook')
    return yield* fs.writeFileString(`${slot.home}/.claude/settings.json`, JSON.stringify({hooks, permissions}));

  const links = EffectArray.flatMap(task.noteFiles, file => ['--code-ref', file]);
  const remember = ['remember', '--kind', 'durable', '--project', 'repo', '--topic', 'rule', ...links];
  yield* mustRun(slot, threadnoteCommand(slot, [...remember, '--text', editNoteBody(task)]));
  const hook = EffectArray.join(EffectArray.map(threadnoteCommand(slot, ['code-brief-hook']), shellQuote), ' ');
  // The times of the files are the times of the call.
  yield* writeExecutable(
    `${bin}/note-hook`,
    `call=$(mktemp -d ${shellQuote(`${slot.calls}/call-XXXXXX`)}) || exit 0`,
    'cat >"$call/input.json"',
    `${hook} <"$call/input.json" >"$call/stdout" 2>"$call/stderr"`,
    'echo $? >"$call/exit"',
    'cat "$call/stdout"',
  );
  const settings = {
    permissions,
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
  const report = `${slot.temporary}/check.json`;
  yield* fs.remove(report, {force: true});
  const vitest = ['bun', '--bun', 'node_modules/.bin/vitest', 'run', task.checkDestination, '--testTimeout=60000'];
  const command = EffectArray.join(
    EffectArray.map([...vitest, '--reporter=json', `--outputFile=${report}`], shellQuote),
    ' ',
  );
  const output = yield* runGroup(slot, [`${slot.home}/bin/offline`, command], CHECK_LIMIT_MS).pipe(
    Effect.match({onFailure: ({message}) => message, onSuccess: ({stderr, stdout}) => `${stdout}${stderr}`}),
  );
  yield* fs.writeFileString(`${record}/check-output.txt`, output);
  const written = yield* readOr(report, '');
  yield* fs.writeFileString(`${record}/check.json`, written);
  const files = parseJsonConfigObject(written)?.testResults;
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
  readonly login?: {readonly file: string; readonly value: string};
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
  // An interrupted run can leave its folder.
  yield* Effect.ignore(fs.remove(`${input.workspace}/slots`, {force: true, recursive: true}));
  yield* fs.makeDirectory(`${input.workspace}/slots`, {recursive: true});
  // An interrupted attempt has no record.json, only parts.
  yield* fs.remove(record, {force: true, recursive: true});
  yield* fs.makeDirectory(record, {recursive: true});
  // The name of the folder tells the agent nothing about the arm.
  const root = yield* fs.makeTempDirectoryScoped({directory: `${input.workspace}/slots`, prefix: 'run-'});
  const home = `${root}/home`;
  const slot: Slot = {
    calls: `${home}/.claude/calls`,
    home,
    path: `${home}/bin:${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    repo: `${root}/repo`,
    temporary: `${root}/tmp`,
  };
  for (const directory of [slot.repo, `${home}/bin`, slot.calls, slot.temporary])
    yield* fs.makeDirectory(directory, {recursive: true});
  yield* prepareCheckout(slot, task, plan.arm, input.dependencies);
  yield* prepareHome(slot, task, plan.arm, agent.login?.file);

  const startedAt = DateTime.formatIso(yield* DateTime.now);
  const started = yield* Clock.currentTimeMillis;
  const pipeline = '"$@" 2>"$0/agent-stderr.txt" | tee "$0/stream.jsonl" 3<&-';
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
      CLAUDE_CODE_SHELL_PREFIX: `${home}/bin/offline`,
      CLAUDE_CODE_TMPDIR: slot.temporary,
      DISABLE_AUTOUPDATER: '1',
    },
    agent.login?.value,
  ).pipe(
    Effect.match({
      onFailure: ({message}) => ({
        code: null,
        limit: EffectString.includes('output exceeded')(message)
          ? ('output-limit' as const)
          : EffectString.includes(`exceeded ${RUN_LIMIT_MS} ms`)(message)
            ? ('time-limit' as const)
            : ('agent-error' as const),
        reason: message,
      }),
      onSuccess: ({exitCode}) => ({code: exitCode, limit: undefined, reason: null}),
    }),
  );
  const wallMs = (yield* Clock.currentTimeMillis) - started;
  const endedAt = DateTime.formatIso(yield* DateTime.now);

  const clean = (text: string) =>
    agent.login === undefined ? text : EffectString.replaceAll(agent.login.value, '<credential>')(text);
  const stream = clean(yield* readOr(`${record}/stream.jsonl`, ''));
  yield* fs.writeFileString(`${record}/stream.jsonl`, stream);
  const read = readEditNoteStream(stream);
  const state =
    read.assistantMessages === 0 || read.result === 'provider-error'
      ? 'provider-error'
      : (ended.limit ?? (read.result === 'success' ? 'completed' : 'agent-error'));
  const unfinished: EditNoteRunRecord = {
    agent: {model: read.model, turns: read.assistantMessages},
    arm: plan.arm,
    attempt: input.attempt,
    check: {follows: false, tests: [], works: false},
    costUsd: read.costUsd,
    delivery: describeDelivery({hookCalls: [], instructionFiles: [], session: '', task}),
    endedAt,
    exit: {code: ended.code, reason: ended.reason ?? read.error, state},
    invalid: 'A step after the end of the agent did not finish.',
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
  const save = (result: EditNoteRunRecord) =>
    atomicWrite(`${record}/record.json`, `${JSON.stringify(result, undefined, 2)}\n`);
  // The cost counts also when one of the next steps fails.
  yield* save(unfinished);

  yield* fs.writeFileString(`${record}/agent-stderr.txt`, clean(yield* readOr(`${record}/agent-stderr.txt`, '')));
  const session = clean(yield* readSession(home));
  yield* fs.writeFileString(`${record}/session.jsonl`, session);
  // The agent can write a Git hook, so these commands also run in the sandbox.
  yield* mustRun(slot, [`${home}/bin/offline`, 'git add --all']);
  yield* fs.writeFileString(
    `${record}/final.diff`,
    clean((yield* mustRun(slot, [`${home}/bin/offline`, 'git diff --cached HEAD'])).stdout),
  );

  const delivery = describeDelivery({
    hookCalls: yield* readHookCalls(slot.calls, task),
    instructionFiles: yield* readInstructionFiles(slot),
    session,
    task,
  });
  const {check, started: checkStarted} = yield* runCheck(slot, task, record);
  const invalid =
    state === 'provider-error'
      ? 'The agent did not run, or the provider stopped it.'
      : (invalidDelivery(plan.arm, delivery) ?? (checkStarted ? null : 'The check did not start.'));
  const result = {...unfinished, check, delivery, invalid};
  yield* save(result);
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
      record.costUsd === null ? `assumed cost ${ASSUMED_COST_USD} USD` : `cost ${record.costUsd.toFixed(2)} USD`,
      `load ${record.loadAverage[0].toFixed(1)}`,
      `${Math.round(record.wallMs / 1_000)} s`,
    ],
    ' | ',
  );
};

const report = Effect.fn('study.report')(function* (workspace: string, phase: EditNotePhase) {
  const records = yield* readRecords(workspace, phase);
  const all = EffectArray.map(yield* readTasks, ({id}) => id);
  const known = EffectArray.map(records, ({task}) => task);
  const tasks = phase === 'main' ? all : EffectArray.filter(all, id => known.includes(id));
  yield* Console.log(EffectArray.join(EffectArray.map(records, deliveryLine), '\n'));
  if (records.length > 0 && phase !== 'dry-run') {
    const spent = spentUsd(records);
    const estimate = ((spent / records.length) * planEditNoteRuns(all).length).toFixed(2);
    const next = phase === 'pilot' ? ` At this mean, the main test costs about ${estimate} USD.` : '';
    const assumed = EffectArray.filter(records, ({costUsd}) => costUsd === null).length;
    const note = assumed === 0 ? '' : ` ${assumed} of them have no cost and count ${ASSUMED_COST_USD} USD each.`;
    yield* Console.log(`\n${spent.toFixed(2)} USD for ${records.length} runs.${note}${next}`);
  }
  const result = judgeEditNoteRuns(phase, tasks, records);
  yield* atomicWrite(`${workspace}/result-${phase}.json`, `${JSON.stringify(result, undefined, 2)}\n`);
  yield* Console.log(`\n${renderEditNoteResult(result)}`);
});

/** The value stays in this process and in the pipe to Claude Code. No message may hold the text of the file. */
const readLoginFile = Effect.fn('study.login')(function* (given: string | undefined) {
  const fs = yield* FileSystem.FileSystem;
  if (given === undefined) return yield* ScriptError.make({message: 'A phase with a model needs --login-file.'});
  const file = yield* fs.realPath(given);
  const login = readEditNoteLogin(yield* fs.readFileString(file));
  if (login === undefined) {
    const names = EffectArray.map(EDIT_NOTE_LOGINS, ({name}) => `${name}=value`);
    return yield* ScriptError.make({message: `The login file has no line ${EffectArray.join(names, ' or ')}.`});
  }
  return {...login, file};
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
  // A command of the agent can read the environment of each process of the user, thus also the one of this driver.
  for (const {name} of EDIT_NOTE_LOGINS)
    if (Option.isSome(yield* Config.option(Config.String(name))))
      return yield* ScriptError.make({message: `Unset ${name}, and give the login only with --login-file.`});
  const login = fake ? undefined : yield* readLoginFile(options.get('login-file'));
  if (!fake) {
    if (model === '' || !(maxUsd > 0))
      return yield* ScriptError.make({message: 'A phase with a model needs --model and the approved cost, --max-usd.'});
    if ((yield* mustRun(host, ['git', 'status', '--porcelain', '--untracked-files=no'])).stdout !== '')
      return yield* ScriptError.make({message: 'Commit the driver, the checks and the rules before a run counts.'});
  }
  const repetitions = Number(options.get('repetitions') ?? '1');
  if (!EffectArray.contains(EffectArray.range(1, phase === 'main' ? EDIT_NOTE_MAXIMUM_REPETITIONS : 1), repetitions))
    return yield* ScriptError.make({message: 'Only main can have --repetitions, from 1 to 3.'});
  const selection = fake ? options.get('tasks') : undefined;
  const chosen =
    selection === 'all' || phase === 'main'
      ? EffectArray.map(all, ({id}) => id)
      : selection === undefined
        ? [...EDIT_NOTE_PILOT_TASKS]
        : EffectString.split(',')(selection);
  const claude = fake ? '' : Bun.which('claude');
  if (claude === null) return yield* ScriptError.make({message: 'The claude command is not installed.'});
  for (const commit of HOOK_MERGE_COMMITS) yield* mustRun(host, ['git', 'merge-base', '--is-ancestor', commit, 'HEAD']);
  const source = {
    cliVersion: fake
      ? 'fake'
      : EffectString.trim((yield* mustRun({...host, home: workspace}, [claude, '--version'])).stdout),
    fixtureHash: yield* hashFixture,
    threadnoteCommit: EffectString.trim((yield* mustRun(host, ['git', 'rev-parse', 'HEAD'])).stdout),
    hookMergeCommits: HOOK_MERGE_COMMITS,
    model: fake ? 'fake' : model,
  };
  const records = [...(yield* readRecords(workspace, phase))];
  for (const key of ['cliVersion', 'fixtureHash', 'model', 'threadnoteCommit'] as const)
    if (!fake && EffectArray.some(records, record => record.source[key] !== source[key]))
      return yield* ScriptError.make({message: `The ${key} differs from the earlier runs. Use a new workspace.`});
  const dependencies = yield* prepareDependencies(workspace, all);
  let invalidInARow = 0;
  for (const plan of planEditNoteRuns(chosen, repetitions)) {
    const task = Option.getOrUndefined(EffectArray.findFirst(all, ({id}) => id === plan.task));
    if (task === undefined) return yield* ScriptError.make({message: `There is no task ${plan.task}.`});
    const name = editNoteRunName(plan);
    while (true) {
      const earlier = EffectArray.filter(records, record => editNoteRunName(record) === name);
      const counted = EffectArray.filter(earlier, ({exit}) => exit.state !== 'provider-error');
      // An invalid run has one more attempt.
      if (counted.length >= 2 || EffectArray.some(counted, ({invalid}) => invalid === null)) break;
      const attempt = earlier.length + 1;
      const spent = spentUsd(records);
      if (!fake && spent >= maxUsd)
        return yield* ScriptError.make({message: `Stopped: ${spent.toFixed(2)} USD of ${maxUsd} USD are used.`});
      const agent: Agent = fake
        ? {
            command: [process.execPath, import.meta.path, 'fake-agent'],
            environment: {
              EDIT_NOTE_FAKE_PATCHES: `${FIXTURE}/patches/${task.id}`,
              EDIT_NOTE_FAKE_SAMPLE: sessionSample(task),
            },
          }
        : {
            command: [claude],
            environment: login === undefined ? {} : {[login.descriptor]: '3'},
            ...(login === undefined ? {} : {login}),
          };
      const record = `${workspace}/records/${phase}/${name}/attempt-${attempt}`;
      const done = yield* runOnce({agent, attempt, dependencies, model, phase, plan, record, source, task, workspace});
      records.push(done);
      yield* Console.log(deliveryLine(done));
      if (done.exit.state === 'provider-error')
        return yield* ScriptError.make({
          message: `Stopped: the login does not work, or the provider gave an error: ${done.exit.reason ?? 'no answer'}. The attempt does not count. See ${record}.`,
        });
      invalidInARow = done.invalid === null ? 0 : invalidInARow + 1;
      if (invalidInARow >= INVALID_RUNS_IN_A_ROW)
        return yield* ScriptError.make({message: `Stopped after ${invalidInARow} invalid runs in a row.`});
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
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const [command, ...rest] = yield* scriptArguments();
  if (command === 'fake-agent') return yield* fakeAgent;
  const options = new Map<string, string>();
  for (const [name, value] of EffectArray.chunksOf(rest, 2)) {
    const known = EffectArray.contains(
      ['--workspace', '--tasks', '--model', '--max-usd', '--phase', '--repetitions', '--login-file'],
      name,
    );
    if (!known || value === undefined) return yield* ScriptError.make({message: `Unknown or empty option ${name}.`});
    options.set(EffectString.slice(2)(name), value);
  }
  if (process.platform !== 'darwin' || !options.has('workspace'))
    return yield* ScriptError.make({message: 'Use macOS and --workspace.'});
  yield* fs.makeDirectory(path.resolve(options.get('workspace') ?? ''), {recursive: true});
  const workspace = yield* fs.realPath(path.resolve(options.get('workspace') ?? ''));
  // Claude Code loads instructions from each parent folder. The home of the user has such a folder.
  for (let folder = workspace; ; folder = path.dirname(folder)) {
    for (const name of ['.claude', 'AGENTS.md', 'CLAUDE.md', 'CLAUDE.local.md'])
      if (yield* fs.exists(path.join(folder, name)))
        return yield* ScriptError.make({
          message: `Use another workspace. The agent can load ${path.join(folder, name)}.`,
        });
    if (folder === path.dirname(folder)) break;
  }
  const phase = Option.getOrUndefined(
    EffectArray.findFirst(['dry-run', 'pilot', 'main'] as const, name =>
      command === 'report' ? name === options.get('phase') : name === command,
    ),
  );
  if (phase === undefined)
    return yield* ScriptError.make({message: 'Use dry-run, pilot, main, or report --phase PHASE.'});
  return yield* command === 'report' ? report(workspace, phase) : runPhase(phase, options, workspace);
});

// A closed terminal must end the agent too. The runtime handles only SIGINT and SIGTERM.
if (import.meta.main) process.on('SIGHUP', () => process.emit('SIGINT'));
if (import.meta.main) BunRuntime.runMain(provideScriptLayer(program, ApplicationLayer));
