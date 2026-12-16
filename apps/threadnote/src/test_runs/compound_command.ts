import {Array as EffectArray, Option} from 'effect';
import * as EffectString from 'effect/String';
import {
  ASSIGNMENT,
  isPythonCommand,
  isTestInvocation,
  normalizeAbsolute,
  stripPrefix,
  tokenize,
  type Operator,
  type Word,
} from './recognizer.js';

/**
 * Reads a test run out of a command that `recognizeTestRun` refuses: pipes, `||`, heredocs, directory changes and other
 * commands around the runner. The exit status of such a command is not the status of the runner, so this module only
 * says which run was started, where, and whether the output of the command can be read as the runner's own.
 *
 * It fails closed. One command name or assignment that is not known refuses the whole command.
 */

export interface CompoundTestRun {
  readonly words: readonly Word[];
  /** Each directory that must exist for the runner to start in the last one. Empty: the directory of the host. */
  readonly directories: readonly string[];
  /** The exit status and the command prove that the shell started the runner. */
  readonly started: boolean;
  /**
   * What a runner summary in the output can show. `none`: another command can print such a line or change a file after
   * the run. `failed`: a filter can hide a line that reports a failure, so the summary never shows a pass.
   */
  readonly summary: 'any' | 'failed' | 'none';
}

interface Stage {
  readonly words: Word[];
  readonly redirections: string[];
}

/** One pipeline and the operator before it. */
interface Pipeline {
  readonly join: '&&' | '||' | ';';
  readonly stages: Stage[];
}

/**
 * Ordinary programs, and the builtins `cd`, `echo`, `export`, `pwd` and `true`. No other builtin, keyword or function is
 * here, because it can stop the shell, define a name or change the directory. A name that is not here gives no record.
 */
const KNOWN_COMMANDS: ReadonlySet<string> = new Set(
  EffectString.split(' ')(
    'cd echo export pwd true ' +
      'awk cat chmod cp curl cut date diff egrep find grep head jq ln ls mkdir mv rg rm sed sleep sort tail tee touch tr ' +
      'uniq wc xargs env nice nohup timeout ' +
      'bun bunx deno node npm npx pnpm pnpx yarn uv poetry pipenv cargo go make gh git ' +
      'biome eslint oxfmt oxlint prettier tsc bazel bazelisk jest py.test pytest vitest',
  ),
);

/**
 * Assignments that only a program reads. zsh and bash give a meaning to names such as `status`, `path` and `UID`, and an
 * assignment to one can stop the command or hide the runner.
 */
const PLAIN_ASSIGNMENT = /^(?:(?!BASH_|ZSH_|TRY_)[A-Z][A-Z0-9]*_[A-Z0-9_]*|CI|DEBUG|TZ)=/u;

/** With `=`, the word can be an assignment such as `path[1]=/bin`. */
const PROGRAM_PATH = /^[^=]*\/[^=]*$/u;

/** Commands that change no file and whose output has no line like a runner summary, as words joined by a space. */
const ALLOWED_AFTER =
  /^git (?:diff --stat|status (?:--short|-s|--porcelain))(?: (?:--|--cached|--staged|--branch|-b|[^-\s]\S*))*$/u;
/** Commands whose output has no line like a runner summary. */
const ALLOWED_BEFORE = [
  ALLOWED_AFTER,
  /^cd /u,
  /^export /u,
  /^git add(?: (?:-A|--all|-u|--|[^-\s]\S*))*$/u,
  /^sed (?:-i|--in-place)/u,
  /^(?:tsc|oxfmt)(?: |$)/u,
  // Without one of these options, Prettier prints the file.
  /^prettier (?:.* )?(?:--write|-w|--check|-c|--list-different|-l)(?: |$)/su,
];
/** Filters that can only cut the start of the runner output. */
const TAIL_FILTER = /^(?:cat|tail(?: -n ?\d+| -\d+)?)$/u;
const HEAD_FILTER = /^head(?: -n ?\d+| -\d+)?$/u;
const GREP_OPTION = /^-(?:[EFGPahinvwxy]+|[ABC]\d+)$/u;
/** A reporter that may not print the summary, so a summary in the output can come from a test. */
const OTHER_REPORTER = / --(?:reporters|reporter[= ](?!(?:default|verbose|dot)(?: |$)))/iu;
/** Redirections that neither fail nor take the output to or from a file. */
const isSafeRedirection = (text: string) => /^(?:2>&1|[12&]?>\/dev\/null|<\/dev\/null)$/u.test(text);

/** A host status of 128 or more is a signal, such as a timeout, so a later command may not have started. */
const SIGNAL_STATUS = 128;

export function readCompoundTestRun(command: string, hostStatus: number): CompoundTestRun | undefined {
  const pipelines = splitPipelines(command);
  if (pipelines === undefined || EffectArray.some(pipelines, pipeline => !isReadable(pipeline))) return undefined;
  const at = Option.getOrUndefined(
    EffectArray.findLastIndex(pipelines, ({stages}) => isTestInvocation(stages[0].words)),
  );
  if (at === undefined) return undefined;
  let listStart = at;
  while (pipelines[listStart].join !== ';') listStart -= 1;
  if (EffectArray.some(pipelines.slice(listStart, at + 1), ({join}) => join === '||')) return undefined;
  const directories = directoriesBefore(pipelines, listStart, at);
  if (directories === undefined) return undefined;
  return {
    words: pipelines[at].stages[0].words,
    directories,
    started: runnerStarted(pipelines, listStart, at, hostStatus),
    summary: summaryOf(pipelines, at),
  };
}

function runnerStarted(pipelines: readonly Pipeline[], listStart: number, at: number, hostStatus: number): boolean {
  if (hostStatus >= SIGNAL_STATUS) return false;
  const {stages} = pipelines[at];
  const endsWithRunner = hostStatus === 0 && at === pipelines.length - 1;
  // A failed redirection or an unmatched pattern stops the runner, and only its own status shows that.
  if (canExpand(stages[0]) || !EffectArray.every(stages[0].redirections, isSafeRedirection))
    return endsWithRunner && stages.length === 1;
  // `A && runner`
  if (EffectArray.some(pipelines.slice(listStart, at), pipeline => !isDirectoryChange(pipeline))) return endsWithRunner;
  // An expansion error can end the whole command, and an unbalanced brace anywhere can refuse it.
  return hostStatus === 0 || !EffectArray.some(pipelines, pipeline => EffectArray.some(pipeline.stages, canExpand));
}

/** The pipelines of a command, or `undefined` when the shell refuses its grammar or this module does. */
function splitPipelines(command: string): readonly Pipeline[] | undefined {
  const pieces = tokenize(command);
  if (pieces === undefined) return undefined;
  const pipelines: Pipeline[] = [];
  let stage: Stage = {words: [], redirections: []};
  let pipeline: Pipeline = {join: ';', stages: [stage]};
  let previous: Operator = ';';
  for (const piece of pieces) {
    if (piece.kind === 'word') stage.words.push(piece.word);
    else if (piece.kind === 'redirection') {
      // zsh can end the command for a pattern in a file name, and reads `<1-9>` as a pattern.
      if (/[*?[~^#{}]|[<>]=|<\d*-\d*$/u.test(piece.text)) return undefined;
      stage.redirections.push(piece.text);
    } else if (isEmpty(stage)) {
      // A newline continues the command after an operator, and is a blank line otherwise.
      if (piece.operator !== '\n') return undefined;
    } else {
      previous = piece.operator;
      stage = {words: [], redirections: []};
      if (previous === '|') pipeline.stages.push(stage);
      else {
        pipelines.push(pipeline);
        pipeline = {join: previous === '\n' ? ';' : previous, stages: [stage]};
      }
    }
  }
  if (!isEmpty(stage)) pipelines.push(pipeline);
  else if (previous !== ';' && previous !== '\n') return undefined;
  return pipelines;
}

const isEmpty = (stage: Stage) => stage.words.length === 0 && stage.redirections.length === 0;

const canExpand = (stage: Stage) => EffectArray.some(stage.words, word => word.expands || word.dynamic);

/** Whether the shell runs an ordinary command in every stage, and changes the directory only in a way that is read here. */
function isReadable(pipeline: Pipeline): boolean {
  return EffectArray.every(pipeline.stages, stage => {
    const timed = stage.words[0]?.value === 'time' && !stage.words[0].quoted;
    const words = timed ? stage.words.slice(1) : stage.words;
    const command = EffectArray.dropWhile(words, isAssignment);
    // After the assignments of `env`, or the command itself.
    const program = command[0]?.value === 'env' ? EffectArray.dropWhile(command.slice(1), isAssignment) : command;
    const prefix = words.slice(0, words.length - program.length);
    if (EffectArray.some(prefix, word => isAssignment(word) && word.quoted)) return false;
    const assigned = [...prefix, ...(command[0]?.value === 'export' ? command.slice(1) : [])];
    if (!EffectArray.every(EffectArray.filter(assigned, isAssignment), ({value}) => PLAIN_ASSIGNMENT.test(value)))
      return false;
    // Any other launcher, such as `timeout`, runs an assignment as a program.
    const launcher = words.slice(0, words.length - stripPrefix(words).length);
    if (EffectArray.some(launcher.slice(prefix.length), isAssignment)) return false;
    // An option of `env` can hide the runner.
    if (EffectArray.some(launcher, ({value}, index) => value === 'env' && hasOption(words.slice(index + 1))))
      return false;
    if (command.length === 0) return !timed;
    const [{dynamic, value: name}, path] = command;
    if (name === 'export') return EffectArray.every(command.slice(1), isAssignment);
    if (name !== 'cd')
      return !dynamic && (KNOWN_COMMANDS.has(name) || isPythonCommand(name) || PROGRAM_PATH.test(name));
    return (
      pipeline.stages.length === 1 &&
      stage.words.length === 2 &&
      stage.redirections.length === 0 &&
      path !== undefined &&
      !canExpand(stage) &&
      // `cd -` and `cd +1` use the directory stack. The shell checks `missing` in `missing/..`, or follows it as a link.
      /^[^-+\n][^\n]*$/u.test(path.value) &&
      !/(?:^|\/)(?!\.{0,2}\/)[^/]+\/(?:.*\/)?\.\.(?:\/|$)/u.test(path.value)
    );
  });
}

const isAssignment = ({value}: Word) => ASSIGNMENT.test(value);

/** Whether an option comes first, or directly after assignments. */
const hasOption = (words: readonly Word[]) =>
  EffectString.startsWith('-')(EffectArray.dropWhile(words, isAssignment)[0]?.value ?? '');

const isDirectoryChange = (pipeline: Pipeline) => pipeline.stages[0].words[0]?.value === 'cd';

/** The directories that lead to the runner at `at`, or `undefined` when they are not certain. */
function directoriesBefore(
  pipelines: readonly Pipeline[],
  listStart: number,
  at: number,
): readonly string[] | undefined {
  let directories: string[] = [];
  let unknown = false;
  for (const [index, pipeline] of pipelines.slice(0, at).entries()) {
    if (!isDirectoryChange(pipeline)) continue;
    // Only in the list of the runner does a failed command also skip the runner.
    if (pipeline.join !== ';' && index < listStart) return undefined;
    const path = pipeline.stages[0].words[1].value;
    const base = directories.at(-1);
    if (EffectString.startsWith('/')(path)) {
      directories = pipeline.join === ';' ? [path] : [...directories, path];
      unknown = false;
    } else if (base !== undefined && /^\.{1,2}(?:\/|$)/u.test(path)) {
      directories.push(normalizeAbsolute(`${base}/${path}`) ?? base);
    } else if (base === undefined && index < listStart) unknown = true;
    else return undefined;
  }
  if (unknown) return undefined;
  // Claude reports the directory after the command, so a later `cd` hides where the runner started.
  if (directories.length === 0 && EffectArray.some(pipelines.slice(at + 1), isDirectoryChange)) return undefined;
  return directories;
}

function summaryOf(pipelines: readonly Pipeline[], at: number): CompoundTestRun['summary'] {
  const runner = ` ${stageText(pipelines[at].stages[0].words)}`;
  const attributed =
    !OTHER_REPORTER.test(runner) &&
    EffectArray.every(
      pipelines,
      ({stages}, index) =>
        EffectArray.every(stages, stage => EffectArray.every(stage.redirections, isSafeRedirection)) &&
        EffectArray.every(stages.slice(1), stage => isFilter(stage)) &&
        (index === at ||
          EffectArray.some(index < at ? ALLOWED_BEFORE : [ALLOWED_AFTER], pattern =>
            pattern.test(commandText(stages[0])),
          )),
    );
  if (!attributed) return 'none';
  return EffectArray.every(pipelines[at].stages.slice(1), stage => TAIL_FILTER.test(stageText(stage.words)))
    ? 'any'
    : 'failed';
}

function isFilter(stage: Stage): boolean {
  const text = stageText(stage.words);
  if (TAIL_FILTER.test(text) || HEAD_FILTER.test(text)) return true;
  // One operand is the pattern; a second one is a file.
  const operands = EffectArray.filter(stage.words, ({value}) => !GREP_OPTION.test(value));
  return operands.length === 2 && operands[0].value === 'grep' && !EffectString.startsWith('-')(operands[1].value);
}

/** The command without its launcher, so `npx tsc` and `node_modules/.bin/tsc` are both `tsc`. */
const commandText = (stage: Stage) =>
  EffectString.replace(/^(?:\S*\/)?node_modules\/\.bin\//u, '')(stageText(stripPrefix(stage.words)));

const stageText = (words: readonly Word[]) =>
  EffectArray.join(
    EffectArray.map(words, word => word.value),
    ' ',
  );
