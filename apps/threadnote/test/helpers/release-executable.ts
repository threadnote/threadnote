import {Effect, FileSystem, Path} from 'effect';

export const writeReleaseExecutable = Effect.fn('test.writeReleaseExecutable')(function* (
  releaseRoot: string,
  platform: NodeJS.Platform,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const executable = path.join(releaseRoot, platform === 'win32' ? 'threadnote.exe' : 'threadnote');
  yield* fs.writeFileString(executable, 'fixture');
  return executable;
});
