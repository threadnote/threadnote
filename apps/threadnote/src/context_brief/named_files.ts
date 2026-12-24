import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';
import {openShownNotes, type ShownNotesReader, type ShownTool} from '../test_runs/store.js';
import {checkedPaths, commandPaths} from './command_paths.js';
import {resolveEditWorktree} from './edit_worktree.js';

/** This module loads in the light start of the edit hook, so it imports little and starts no process. */

/** One call of an agent, without the words of its host. A shell call gives the text of its command. */
export interface FileCall {
  /** The folder of the session. */
  readonly cwd: string | undefined;
  /** Where a relative path of the command starts, when it is not the folder of the session. */
  readonly commandFolder?: string | undefined;
  readonly reader: ShownNotesReader | undefined;
  readonly target: {readonly command: string} | {readonly files: readonly string[]} | undefined;
  readonly tool: ShownTool;
}

export interface NamedFile {
  /** The canonical path. */
  readonly path: string;
  readonly worktree: NonNullable<Effect.Success<ReturnType<typeof resolveEditWorktree>>>;
}

/** The existing files that a call names, and why there is none. A link and its target are one file. */
export const findNamedFiles = Effect.fn('contextBrief.findNamedFiles')(function* ({
  commandFolder,
  cwd,
  target,
}: FileCall) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!cwd || !path.isAbsolute(cwd) || target === undefined)
    return {files: [] satisfies readonly NamedFile[], reason: 'invalid-path' as const};
  const named =
    'command' in target
      ? yield* commandPaths(target.command, path.resolve(cwd, commandFolder ?? ''))
      : EffectArray.map(target.files, file => path.resolve(cwd, file));
  const existing = yield* Effect.forEach(
    checkedPaths(path, cwd, named),
    Effect.fnUntraced(
      function* (file) {
        if ((yield* fs.stat(file)).type !== 'File') return undefined;
        return yield* fs.realPath(file);
      },
      Effect.orElseSucceed(() => undefined),
    ),
    {concurrency: 8},
  );
  const paths = EffectArray.dedupe(EffectArray.filter(existing, file => file !== undefined));
  const worktrees = new Map<string, Effect.Success<ReturnType<typeof resolveEditWorktree>>>();
  const files: NamedFile[] = [];
  for (const file of paths) {
    const directory = path.dirname(file);
    if (!worktrees.has(directory))
      worktrees.set(directory, yield* resolveEditWorktree(cwd, file).pipe(Effect.orElseSucceed(() => undefined)));
    const worktree = worktrees.get(directory);
    if (worktree !== undefined) files.push({path: file, worktree});
  }
  return {files, reason: paths.length === 0 ? ('invalid-path' as const) : ('outside-repository' as const)};
});

/** The files that can still show text to this agent. Without a usable record, all of them. */
export const openFiles = Effect.fn('contextBrief.openFiles')(function* (
  home: string,
  {reader, tool}: FileCall,
  files: readonly NamedFile[],
) {
  if (reader === undefined || files.length === 0) return files;
  return yield* openShownNotes(home, reader, 'read').pipe(
    Effect.flatMap(shown =>
      Effect.filter(files, file => Effect.map(shown.isDone(tool, file.path), done => !done), {concurrency: 8}),
    ),
    Effect.orElseSucceed(() => files),
  );
});
