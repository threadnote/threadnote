import {Effect, FileSystem, Path} from 'effect';
import {SystemInfo} from '@threadnote/platform/system';
import {EXAMPLE_MANIFEST_NAME} from './constants.js';

export const toolRoot = Effect.fn('utils.toolRoot')(function* () {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  if (typeof THREADNOTE_STANDALONE !== 'undefined' && THREADNOTE_STANDALONE) {
    const system = yield* SystemInfo;
    return pathService.dirname(system.executablePath);
  }
  const modulePath = yield* pathService.fromFileUrl(new URL(import.meta.url));
  const moduleDirectory = pathService.dirname(modulePath);
  return (yield* fs.exists(pathService.join(moduleDirectory, 'package.json')))
    ? moduleDirectory
    : pathService.resolve(moduleDirectory, '..', '..', '..');
});

export const packagedExampleManifestPath = Effect.fn('utils.packagedExampleManifestPath')(function* () {
  const path = yield* Path.Path;
  return path.join(yield* toolRoot(), 'config', EXAMPLE_MANIFEST_NAME);
});

/** Whether a path is the packaged example itself, also through a link. A user file with the same name is not. */
export const isPackagedExampleManifest = Effect.fn('utils.isPackagedExampleManifest')(function* (manifestPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const real = (file: string) => fs.realPath(file).pipe(Effect.orElseSucceed(() => file));
  return (yield* real(manifestPath)) === (yield* real(yield* packagedExampleManifestPath()));
});
