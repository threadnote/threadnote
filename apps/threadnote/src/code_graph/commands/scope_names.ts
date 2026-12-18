import {Array as EffectArray, Effect} from 'effect';
import {codeGraphProjectScopeIdentity} from '@threadnote/graph/index_scope';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {readSeedManifest} from '@threadnote/workspace/manifest';

/** Configured graph-scope names by scope id; an unreadable manifest leaves views labeled by id. */
export const configuredScopeNames = (config: RuntimeConfig) =>
  readSeedManifest(config.manifestPath).pipe(
    Effect.map(
      manifest =>
        new Map(
          EffectArray.flatMap(manifest?.projects ?? [], project =>
            project.graph === undefined
              ? []
              : [[codeGraphProjectScopeIdentity(project).scopeKey, project.name] as const],
          ),
        ),
    ),
    Effect.orElseSucceed(() => new Map<string, string>()),
  );
