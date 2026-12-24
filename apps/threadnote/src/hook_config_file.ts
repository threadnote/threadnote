import {getInvocationCwd} from '@threadnote/platform/paths';
import {SecureRandom} from 'effect/crypto';
import {Console, Effect, FileSystem, Option, Path} from 'effect';
import * as EffectString from 'effect/String';

/**
 * The path of a hook file in the folder of a project. A repository of another person can contain a link in place of the
 * settings folder, so a link that goes out of the project is refused.
 */
export const projectHookFilePath = Effect.fn('hooks.projectFilePath')(function* <E>(
  project: string,
  file: '.claude/settings.json' | '.cursor/hooks.json',
  refuse: (message: string) => Effect.Effect<never, E>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve(yield* getInvocationCwd(), project);
  const info = yield* fs.stat(root).pipe(Effect.option);
  if (Option.isNone(info)) return yield* refuse(`The project folder ${root} does not exist.`);
  if (info.value.type !== 'Directory') return yield* refuse(`The project ${root} is not a folder.`);
  const configPath = path.join(root, file);
  const folder = path.dirname(configPath);
  if (Option.isSome(yield* fs.readLink(folder).pipe(Effect.option))) {
    const target = yield* fs.realPath(folder).pipe(Effect.option);
    if (Option.isNone(target) || !EffectString.startsWith((yield* fs.realPath(root)) + path.sep)(target.value))
      return yield* refuse(`Refusing to write through the link ${folder}, because its target is not in the project.`);
  }
  if (!(yield* fs.exists(path.join(root, '.git'))))
    yield* Console.warn(`WARN ${root} is not the root of a Git repository.`);
  return configPath;
});

/** The caller of an explicit dry run, for example uninstall, can have no `--apply`, so it gets no hint. */
export const printApplyHint = (dryRun: boolean | undefined) =>
  dryRun === true ? Effect.void : Console.log('\nRe-run with --apply to actually modify the file.');

/**
 * The hook file of one host, which the user and the host also write. `current` is the content, or `undefined` without a
 * file. `replace` writes a temporary file and renames it, so the host never reads a part, and it refuses when the content
 * is not `current` any more. A symbolic link and a non-file are refused, because a rename would replace them. An
 * existing file keeps its mode, and a file that its owner cannot write is refused. A new user file is private; a new
 * project file has the default mode, because other accounts can use the checkout.
 */
export const openHookConfigFile = Effect.fn('hooks.openConfigFile')(function* <E>(
  host: 'Claude' | 'Codex' | 'Cursor' | 'omp',
  configPath: string,
  refuse: (message: string) => Effect.Effect<never, E>,
  isProject = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* SecureRandom.SecureRandom;
  const read = Effect.gen(function* () {
    if (Option.isSome(yield* fs.readLink(configPath).pipe(Effect.option)))
      return yield* refuse(`Refusing to modify ${host} hooks config through a symbolic link at ${configPath}.`);
    if (!(yield* fs.exists(configPath))) return undefined;
    if ((yield* fs.stat(configPath)).type !== 'File')
      return yield* refuse(`Refusing to modify non-file ${host} hooks config at ${configPath}.`);
    return yield* fs.readFileString(configPath);
  });
  const current = yield* read;
  const replace = Effect.fn('hooks.replaceConfigFile')(function* (content: string) {
    const directory = path.dirname(configPath);
    yield* fs.makeDirectory(directory, {recursive: true, mode: isProject ? 0o777 : 0o700});
    const temporary = path.join(directory, `.hooks.${yield* crypto.uuidV4()}.tmp`);
    yield* Effect.gen(function* () {
      const mode = isProject && current === undefined ? 0o666 : 0o600;
      yield* fs.writeFileString(temporary, content, {flag: 'wx', mode});
      if ((yield* read) !== current)
        return yield* refuse(
          `${host} hooks config changed while Threadnote was preparing the update at ${configPath}. No change was applied; retry the command.`,
        );
      if (current !== undefined) {
        const existing = (yield* fs.stat(configPath)).mode & 0o777;
        if ((existing & 0o200) === 0)
          return yield* refuse(
            `Refusing to modify ${host} hooks config without owner write permission at ${configPath}. No change was applied.`,
          );
        yield* fs.chmod(temporary, existing);
      }
      yield* fs.rename(temporary, configPath);
    }).pipe(Effect.ensuring(fs.remove(temporary, {force: true}).pipe(Effect.ignore)));
  });
  return {current, replace};
});
