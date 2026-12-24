import {Array as EffectArray, Effect, Path, Result} from 'effect';
import * as EffectString from 'effect/String';

/** Only this part of a command is read, in UTF-16 code units. */
const COMMAND_MAXIMUM_LENGTH = 64 * 1024;
const PATH_MAXIMUM_LENGTH = 4_096;
/** The hook looks on the disk for each path. */
export const NAMED_PATHS_MAXIMUM = 64;

/**
 * Text without spaces and quotes. A backslash is a part of it only before a character that the shell reads in another
 * way, so the `\n` of a string in a script ends the text. Each expression in this file is linear: at each position only
 * one of its branches can match.
 */
const CHUNK = /(?:\\[ &'"()$;|<>#!*?[\]{}]|[^\s'"`\\])+/gu;
/** The parts of a chunk between shell operators, brackets of a call, and the `=` of an option or a variable. */
const PART = /(?:\\.|[^;|&<>(),=\\])+/gu;
const LEADING_CD = /\s*cd[ \t]+(?:'([^'\n]*)'|"([^"\n]*)"|((?:\\.|[^\s'"`\\;|&<>()])+))[ \t]*(?:&&|;|\n)/uy;
const WITH_LINE = /^([^:]+):\d+(?:[:-]\d+)*$/u;

/** A variable, a pattern or a home directory needs the shell, and an option is not a path. */
const needsShell = (word: string) => /[$`*?{}]|^~/u.test(word);
const isPlain = (word: string) =>
  word !== '' &&
  word.length <= PATH_MAXIMUM_LENGTH &&
  !EffectString.startsWith('-')(word) &&
  !EffectString.includes('\0')(word) &&
  !EffectString.includes('://')(word);
const withoutEscapes = EffectString.replace(/\\(.)/gu, '$1');

/** The word without the end of a sentence and without a line number, as in `src/a.ts:12:5`. */
function readings(word: string): readonly string[] {
  let end = word.length;
  while (end > 0 && EffectString.includes(word[end - 1])('.:!')) end -= 1;
  const text = EffectString.slice(0, end)(word);
  const file = WITH_LINE.exec(text)?.[1];
  return [word, text, ...(file === undefined ? [] : [file])];
}

/** The words of a command that can be paths, in the order of the text. Paths with a slash or a dot come first. */
function pathWords(text: string): readonly string[] {
  const found: {readonly index: number; readonly word: string}[] = [];
  for (const chunk of EffectString.matchAll(CHUNK)(text)) {
    if (EffectString.includes('://')(chunk[0])) continue;
    for (const part of EffectString.matchAll(PART)(chunk[0]))
      if (!needsShell(EffectString.replace(/\\./gu, '')(part[0])))
        found.push({index: (chunk.index ?? 0) + (part.index ?? 0), word: withoutEscapes(part[0])});
  }
  // A quoted path can have spaces and brackets. The next quote mark of the same kind on the line is its end.
  for (const quote of ["'", '"']) {
    const pieces = EffectString.split(quote)(text);
    let index = 0;
    for (const [ordinal, word] of pieces.entries()) {
      // Text before the first mark and after the last one is not quoted.
      const quoted = ordinal > 0 && ordinal < pieces.length - 1 && word.length <= PATH_MAXIMUM_LENGTH;
      if (quoted && !EffectString.includes('\n')(word) && (quote === "'" || !/[$`\\]/u.test(word)))
        found.push({index, word});
      index += word.length + 1;
    }
  }
  found.sort((left, right) => left.index - right.index);
  const words = EffectArray.flatMap(found, ({word}) => (isPlain(word) ? readings(word) : []));
  const [paths, others] = EffectArray.partition([...new Set(words)], word =>
    /[./]/u.test(word) ? Result.succeed(word) : Result.fail(word),
  );
  return [...paths, ...others];
}

/**
 * Whether a look at this path can open a network connection: a Windows path with a host name (`\\\\host\\share`) or a
 * device path. The hook runs before the user permits the call. Paths on the share of the session folder are fine.
 */
const isForeignShare = (path: Path.Path, folder: string, file: string): boolean => {
  const rootOf = (name: string) => EffectString.toLowerCase(path.parse(name).root);
  return EffectString.startsWith('\\\\')(file) && rootOf(file) !== rootOf(path.resolve(folder));
};

/** The absolute paths at which the hook can look, each one time, up to the maximum. */
export const checkedPaths = (path: Path.Path, folder: string, files: readonly string[]): readonly string[] =>
  EffectArray.take(
    EffectArray.filter([...new Set(files)], file => !isForeignShare(path, folder, file)),
    NAMED_PATHS_MAXIMUM,
  );

/**
 * The paths that a shell command names as plain text, absolute, without a look at the disk. The command does not run and
 * nothing in it is expanded. A relative path starts at the folder, or at the folder of a leading `cd`.
 */
export const commandPaths = Effect.fn('contextBrief.commandPaths')(function* (command: string, folder: string) {
  const path = yield* Path.Path;
  const text = EffectString.slice(0, COMMAND_MAXIMUM_LENGTH)(command);
  let directory: string | undefined = folder;
  let start = 0;
  for (;;) {
    LEADING_CD.lastIndex = start;
    const match = LEADING_CD.exec(text);
    if (match === null) break;
    start = LEADING_CD.lastIndex;
    const [, single, double, plain] = match;
    const target = single ?? double ?? withoutEscapes(plain);
    const unknown = single === undefined && (needsShell(double ?? plain) || EffectString.startsWith('-')(target));
    if (unknown) directory = undefined;
    else if (directory !== undefined || path.isAbsolute(target)) directory = path.resolve(directory ?? '/', target);
    // Many `cd` in a row would make each next step slower.
    if (directory !== undefined && directory.length > PATH_MAXIMUM_LENGTH) directory = undefined;
  }
  return EffectArray.flatMap(pathWords(EffectString.slice(start)(text)), word =>
    path.isAbsolute(word) ? [path.normalize(word)] : directory === undefined ? [] : [path.resolve(directory, word)],
  );
});
