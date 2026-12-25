import {Effect, FileSystem, Path} from 'effect';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {EXAMPLE_MANIFEST_NAME, USER_MANIFEST_NAME} from './constants.js';
import {isLegacyHomeMigrationPending} from './migration/home.js';
import {ensureUserManifestRuntimeConfig} from './runtime.js';

/**
 * The recall index records the path of the repository list, and the path of the bundled example has the version of the
 * program. A program with one path rejects an index that was made with the other, and its first recall finds nothing.
 * So each program that saves notes or builds the index first makes the list of its home when there is none.
 */
export const ensureHomeManifest = Effect.fn('homeManifest.ensure')(
  function* (config: RuntimeConfig) {
    if (config.manifestSource !== 'bundled-example') return config;
    // The migration of an old home brings its own list and refuses a different one.
    if (yield* isLegacyHomeMigrationPending({targetHome: config.agentContextHome})) return config;
    return yield* ensureUserManifestRuntimeConfig(config);
  },
  (effect, config) => effect.pipe(Effect.orElseSucceed(() => config)),
);

/**
 * True for queued index work from before the home had its list. That work would bring back an index that all programs
 * with the list reject, and these programs queue their own work.
 */
export const isWorkBeforeHomeManifest = Effect.fn('homeManifest.isWorkBefore')(function* (
  home: string,
  manifestPath: string | undefined,
) {
  const path = yield* Path.Path;
  if (manifestPath === undefined || path.basename(manifestPath) !== EXAMPLE_MANIFEST_NAME) return false;
  return yield* (yield* FileSystem.FileSystem).exists(path.join(home, USER_MANIFEST_NAME));
});
