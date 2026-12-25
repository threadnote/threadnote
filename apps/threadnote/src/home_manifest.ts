import {Effect} from 'effect';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {isLegacyHomeMigrationPending} from './migration/home.js';
import {ensureUserManifestRuntimeConfig} from './runtime.js';

/**
 * The recall index records the path of the repository list, and the path of the bundled example has the version of the
 * program. A program with one path rejects an index that was made with the other, and its first recall finds nothing.
 * So the servers, `repair` and the commands that bring notes or build the index make the list of the home when there
 * is none.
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
