import {Effect} from 'effect';
import {isLegacyHomeMigrationPending} from '../../migration/home.js';
import {ensureUserManifestRuntimeConfig, getRuntimeConfig, type RuntimeOptions} from '../../runtime.js';

/**
 * The recall index records the path of the repository list, and the path of the bundled example has the version of the
 * program. A server that kept this path and a server that started after setup or an update would each reject the index
 * of the other. So a server makes the list of its home when there is none.
 */
export const getSessionRuntimeConfig = Effect.fn('mcpServer.getSessionRuntimeConfig')(function* (
  options: RuntimeOptions = {},
) {
  const config = yield* getRuntimeConfig(options);
  if (config.manifestSource !== 'bundled-example') return config;
  return yield* Effect.gen(function* () {
    // The migration of an old home brings its own list and refuses a different one.
    if (yield* isLegacyHomeMigrationPending({targetHome: config.agentContextHome})) return config;
    return yield* ensureUserManifestRuntimeConfig(config);
  }).pipe(Effect.orElseSucceed(() => config));
});
