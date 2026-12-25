import {Effect} from 'effect';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {isLegacyHomeMigrationPending} from './migration/home.js';
import {ensureUserManifestRuntimeConfig} from './runtime.js';

/**
 * The recall index records the path of the repository list, and the path of the bundled example has the version of the
 * program. A program with one path rejects an index that was made with the other, and its first recall finds nothing.
 * So each program that saves notes or builds the index first makes the list of its home when there is none.
 */
export const ensureHomeManifest = Effect.fn('homeManifest.ensure')(function* (config: RuntimeConfig) {
  if (config.manifestSource !== 'bundled-example') return config;
  return yield* Effect.gen(function* () {
    // The migration of an old home brings its own list and refuses a different one.
    if (yield* isLegacyHomeMigrationPending({targetHome: config.agentContextHome})) return config;
    return yield* ensureUserManifestRuntimeConfig(config);
  }).pipe(Effect.orElseSucceed(() => config));
});
