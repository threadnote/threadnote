import {Array as EffectArray, Effect, FileSystem, Path, PlatformError, Predicate, String as EffectString} from 'effect';
import * as ChildProcess from 'effect/process/ChildProcess';
import {ChildProcessSpawner, make} from 'effect/process/ChildProcessSpawner';
import {SystemInfo} from './system.js';

const APPLE_TOOLS: readonly string[] = ['git', 'python3'];
const APPLE_TOOL_FOLDER = '/usr/bin';
/** Where the tools are most of the time: a default folder, or the folder that the user selected. */
const DEVELOPER_FOLDERS = [
  '/Library/Developer/CommandLineTools',
  '/var/select/developer_dir',
  '/var/db/xcode_select_link',
  '/Applications/Xcode.app/Contents/Developer',
];

/**
 * macOS always has /usr/bin/git and /usr/bin/python3. Without the developer tools these files only open an installation
 * dialog. This spawner does not start them then: the command fails as if the program is not installed. A tool in one of
 * the usual folders needs only a file check, and only until it is found, because hooks and recall start Git often. No
 * other answer is kept: the user can install the tools while a server runs.
 */
export const makeAppleToolSpawner = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner;
  if ((yield* SystemInfo).platform !== 'darwin') return spawner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isProgram = (file: string) =>
    fs.stat(file).pipe(
      Effect.map(info => info.type === 'File' && (info.mode & 0o111) !== 0),
      Effect.orElseSucceed(() => false),
    );

  const installed = new Set<string>();

  /** The file that the system starts for this command, without symbolic links. */
  const startedFile = Effect.fn('appleTools.startedFile')(function* (command: string, searchPath: string | undefined) {
    if (EffectString.includes('/')(command)) return yield* fs.realPath(command);
    for (const folder of EffectString.split(':')(searchPath ?? '/usr/bin:/bin')) {
      const file = path.join(folder, command);
      if (folder !== '' && (yield* isProgram(file))) return yield* fs.realPath(file);
    }
    return command;
  });

  const isMissing = Effect.fn('appleTools.isMissing')(function* ({command, options}: ChildProcess.StandardCommand) {
    const tool = path.basename(command);
    if (!EffectArray.contains(APPLE_TOOLS, tool)) return false;
    const {DEVELOPER_DIR: selected, PATH: searchPath} = options.env ?? {};
    const key = `${tool}\0${selected}`;
    if (installed.has(key)) return false;
    const isInstalledIn = (folder: string) =>
      isProgram(path.join(folder, 'usr', 'bin', tool)).pipe(
        Effect.tap(found => Effect.sync(() => found && installed.add(key))),
      );
    for (const folder of Predicate.isString(selected) && selected !== '' ? [selected] : DEVELOPER_FOLDERS)
      if (yield* isInstalledIn(folder)) return false;
    const started = yield* startedFile(command, Predicate.isString(searchPath) ? searchPath : undefined).pipe(
      Effect.orElseSucceed(() => command),
    );
    if (started !== path.join(APPLE_TOOL_FOLDER, tool)) return false;
    // Any other place, such as an Xcode.app in DEVELOPER_DIR. xcode-select knows it and opens no dialog. The limit is
    // below the 5 seconds of callers that look for a program, so the refused file never looks like a slow program.
    const folder = yield* spawner
      .string(
        ChildProcess.make('/usr/bin/xcode-select', ['-p'], {env: options.env, stdin: 'ignore', forceKillAfter: 500}),
      )
      .pipe(
        Effect.timeout(2000),
        Effect.map(EffectString.trim),
        Effect.orElseSucceed(() => ''),
      );
    return folder === '' || !(yield* isInstalledIn(folder));
  });

  return make(command =>
    Effect.gen(function* () {
      if (command._tag === 'StandardCommand' && (yield* isMissing(command)))
        return yield* PlatformError.systemError({
          _tag: 'NotFound',
          module: 'ChildProcess',
          method: 'spawn',
          pathOrDescriptor: command.command,
          description: 'The macOS developer tools are not installed. Run: xcode-select --install',
        });
      return yield* spawner.spawn(command);
    }),
  );
});
