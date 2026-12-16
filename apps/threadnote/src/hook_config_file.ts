import {SecureRandom} from 'effect/crypto';
import {Effect, FileSystem, Option, Path} from 'effect';

/**
 * The hook file of one host, which the user and the host also write. `current` is the content, or `undefined` without a
 * file. `replace` writes a temporary file and renames it, so the host never reads a part, and it refuses when the content
 * is not `current` any more. A symbolic link and a non-file are refused, because a rename would replace them.
 */
export const openHookConfigFile = Effect.fn('hooks.openConfigFile')(function* <E>(
  host: 'Codex' | 'Cursor',
  configPath: string,
  refuse: (message: string) => Effect.Effect<never, E>,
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
    yield* fs.makeDirectory(directory, {recursive: true, mode: 0o700});
    const temporary = path.join(directory, `.hooks.${yield* crypto.uuidV4()}.tmp`);
    yield* Effect.gen(function* () {
      yield* fs.writeFileString(temporary, content, {flag: 'wx', mode: 0o600});
      if ((yield* read) !== current)
        return yield* refuse(
          `${host} hooks config changed while Threadnote was preparing the update at ${configPath}. No change was applied; retry the command.`,
        );
      yield* fs.rename(temporary, configPath);
    }).pipe(Effect.ensuring(fs.remove(temporary, {force: true}).pipe(Effect.ignore)));
  });
  return {current, replace};
});
