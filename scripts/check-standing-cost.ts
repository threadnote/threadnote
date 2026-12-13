import * as BunRuntime from '@effect/platform-bun/BunRuntime';
import * as BunServices from '@effect/platform-bun/BunServices';
import {Array as EffectArray, Console, Effect, Path} from 'effect';
import {
  formatStandingCostLine,
  gatherStandingCostPieces,
  measureStandingCost,
} from '@threadnote/threadnote/agent_integration/standing_cost';
import {provideScriptLayer, ScriptError} from './effect/errors.js';

/** Prints every standing piece per host against its budget and fails naming each piece over budget. */
const checkStandingCost = Effect.gen(function* () {
  const path = yield* Path.Path;
  const root = path.resolve(import.meta.dirname, '..');
  const lines = measureStandingCost(yield* gatherStandingCostPieces(root));
  yield* Console.log(
    'Standing cost per host (default coding toolset; the core toolset that --dev-skills selects is not covered):',
  );
  for (const entry of lines) yield* Console.log(formatStandingCostLine(entry));
  const failures = EffectArray.filter(lines, entry => !entry.ok);
  if (failures.length > 0) {
    return yield* ScriptError.make({
      message: `Standing cost over budget: ${EffectArray.join(
        EffectArray.map(failures, entry => entry.piece),
        ', ',
      )}`,
    });
  }
});

BunRuntime.runMain(provideScriptLayer(checkStandingCost, BunServices.layer));
