import {Effect, FileSystem, Path} from 'effect';
import * as EffectString from 'effect/String';
import {codeGraphEnabled, type RuntimeConfig} from '@threadnote/workspace/config';

/** The always-loaded instructions of one profile. The code graph part is added only while the graph is on. */
export const agentInstructions = Effect.fn('agentIntegrations.instructions')(function* (
  config: Pick<RuntimeConfig, 'codeGraph'>,
  profileRoot: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const read = (name: string) => fs.readFileString(path.join(profileRoot, name)).pipe(Effect.map(EffectString.trim));
  const base = yield* read('agent-instructions.md');
  const graphPart = 'agent-instructions-code-graph.md';
  return codeGraphEnabled(config) && (yield* fs.exists(path.join(profileRoot, graphPart)))
    ? `${base}\n\n${yield* read(graphPart)}`
    : base;
});
