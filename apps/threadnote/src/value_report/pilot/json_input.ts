import {Effect, FileSystem, Option, Schema} from 'effect';

const MAX_JSON_BYTES = 4 * 1024 * 1024;

export class PilotJsonInputError extends Schema.TaggedError<PilotJsonInputError, {readonly brand: unique symbol}>()(
  'PilotJsonInputError',
  {message: Schema.String},
) {}

/** Reads one JSON file. It refuses a symbolic link, a file above 4 MiB, and a file that changes during the read. */
export const readBoundedJson = Effect.fn('valueReport.pilot.readBoundedJson')(function* (file: string) {
  const content = yield* readRegularFileWithoutSymlink(file);
  return yield* Effect.try({
    try: (): unknown => JSON.parse(content),
    catch: cause => inputError(cause instanceof Error ? cause.message : 'Invalid JSON input.'),
  });
});

const readRegularFileWithoutSymlink = Effect.fn('valueReport.pilot.readRegularFile')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  if (yield* isSymbolicLink(file)) return yield* inputError('JSON input does not follow symbolic links.');
  const actual = yield* fs.realPath(file);
  const info = yield* fs.stat(file);
  if (info.type !== 'File') return yield* inputError('JSON input is not a regular file.');
  if (Number(info.size) > MAX_JSON_BYTES) return yield* inputError('JSON input is not a bounded file.');
  const content = yield* fs.readFileString(file);
  if (new TextEncoder().encode(content).byteLength > MAX_JSON_BYTES) {
    return yield* inputError('JSON input is not a bounded file.');
  }
  if ((yield* isSymbolicLink(file)) || (yield* fs.realPath(file)) !== actual) {
    return yield* inputError('JSON input changed identity while it was read.');
  }
  return content;
});

const isSymbolicLink = Effect.fn('valueReport.pilot.isSymbolicLink')((path: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap(fs => fs.readLink(path)),
    Effect.option,
    Effect.map(Option.isSome),
  ),
);

function inputError(message: string): PilotJsonInputError {
  return PilotJsonInputError.make({message});
}
