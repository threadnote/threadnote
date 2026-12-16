import {Array as EffectArray, Option} from 'effect';
import * as EffectString from 'effect/String';
import {
  ASSIGNMENT,
  isTestInvocation,
  MAXIMUM_COMMAND_LENGTH,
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
 * It fails closed. A word that changes how the shell reads or runs the rest of the command refuses all of it.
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

/** First words that change the shell, its control flow or the meaning of a later word. Only literal text is compared. */
const REFUSED_COMMANDS: ReadonlySet<string> = new Set(
  EffectString.split(' ')(
    'if then elif else fi for while until do done case esac in select function repeat foreach end coproc { } [[ ]] ! ' +
      'exit return break continue exec eval source . set setopt unsetopt shopt trap alias unalias builtin command ' +
      'enable disable emulate autoload unfunction hash kill suspend logout bye noglob nocorrect - ' +
      'chdir pushd popd',
  ),
);

/** Commands whose output has no line like a runner summary, as their words joined by a space. */
const READ_ONLY_COMMANDS = [
  /^git (?:diff --stat|status (?:--short|-s|--porcelain))(?: (?:--|--cached|--staged|--branch|-b|[^-\s]\S*))*$/u,
];
const QUIET_COMMANDS = [
  ...READ_ONLY_COMMANDS,
  /^cd /u,
  /^git add /u,
  /^export /u,
  /^sed (?:-i|--in-place)/u,
  /^(?:tsc|oxfmt)(?: |$)/u,
  // Without one of these options, Prettier prints the file.
  /^prettier (?:.* )?(?:--write|-w|--check|-c|--list-different|-l)(?: |$)/su,
];
/** Filters that can only cut the start of the runner output. */
const TAIL_FILTER = /^(?:cat|tail(?: -n ?\d+| -\d+)?)$/u;
const HEAD_FILTER = /^head(?: -n ?\d+| -\d+)?$/u;
const GREP_OPTION = /^-(?:[EFGPahinvwxy]+|[ABC]\d+)$/u;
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

  const {stages} = pipelines[at];
  const hostPassed = hostStatus === 0;
  const last = at === pipelines.length - 1;
  const conditional = EffectArray.some(pipelines.slice(listStart, at), pipeline => !isDirectoryChange(pipeline));
  const started =
    !EffectArray.every(stages[0].redirections, isSafeRedirection) || canExpand(stages[0])
      ? // A failed redirection or an unmatched pattern stops the command, and only its own status shows that.
        hostPassed && last && stages.length === 1
      : conditional
        ? hostPassed && last
        : // An expansion error in an earlier command can end the whole command.
          hostPassed ||
          !EffectArray.some(
            pipelines.slice(0, at),
            pipeline => !isDirectoryChange(pipeline) && EffectArray.some(pipeline.stages, canExpand),
          );
  return {
    words: stages[0].words,
    directories,
    started: started && hostStatus < SIGNAL_STATUS,
    summary: summaryOf(pipelines, at),
  };
}

/** The pipelines of a command, or `undefined` when the shell refuses its grammar or this module does. */
function splitPipelines(command: string): readonly Pipeline[] | undefined {
  const pieces = command.length > MAXIMUM_COMMAND_LENGTH ? undefined : tokenize(command, true);
  if (pieces === undefined) return undefined;
  const pipelines: Pipeline[] = [];
  let stage: Stage = {words: [], redirections: []};
  let pipeline: Pipeline = {join: ';', stages: [stage]};
  let previous: Operator = ';';
  for (const piece of pieces) {
    if (piece.kind === 'word') stage.words.push(piece.word);
    else if (piece.kind === 'redirection') stage.redirections.push(piece.text);
    else if (isEmpty(stage)) {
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

/** The first word that the shell runs, after assignments and `time`. */
function commandWord(stage: Stage): Word | undefined {
  const isPrefix = ({value}: Word) => ASSIGNMENT.test(value) || value === 'time' || value === '-p' || value === '--';
  return EffectArray.dropWhile(stage.words, isPrefix)[0];
}

/** Whether every stage is an ordinary command, and a directory change is `cd` with one literal path and nothing else. */
function isReadable(pipeline: Pipeline): boolean {
  return EffectArray.every(pipeline.stages, stage => {
    const word = commandWord(stage);
    if (word === undefined) return true;
    // zsh ends the whole command for an invalid name.
    if (word.value === 'export') return EffectArray.every(stage.words.slice(1), ({value}) => ASSIGNMENT.test(value));
    if (word.value !== 'cd') return !word.dynamic && !REFUSED_COMMANDS.has(word.value);
    const [head, path] = stage.words;
    return (
      pipeline.stages.length === 1 &&
      stage.words.length === 2 &&
      stage.redirections.length === 0 &&
      head === word &&
      !canExpand(stage) &&
      // `cd -` and `cd +1` use the directory stack; `..` in an absolute path can cross a symbolic link.
      /^(?![-+]|\/(?:.*\/)?\.\.(?:\/|$))[^\n]+$/u.test(path.value)
    );
  });
}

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
  const attributed = EffectArray.every(
    pipelines,
    ({stages}, index) =>
      EffectArray.every(stages, stage => EffectArray.every(stage.redirections, isSafeRedirection)) &&
      EffectArray.every(stages.slice(1), stage => isFilter(stage)) &&
      (index === at ||
        EffectArray.some(index < at ? QUIET_COMMANDS : READ_ONLY_COMMANDS, pattern =>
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
