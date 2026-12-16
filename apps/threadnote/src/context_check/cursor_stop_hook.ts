import {Array as EffectArray, Effect} from 'effect';
import {isJsonObject} from '@threadnote/platform/json';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {writeFinalCliOutput} from '../effect/cli/output.js';
import {markSessionBaseline} from './session_baseline.js';
import {readSessionStopMessage} from './stop_check.js';

const text = (value: unknown) => (typeof value === 'string' ? value : undefined);

/**
 * `threadnote prefinish-hook --host cursor`: the managed Cursor `beforeSubmitPrompt` and `stop` hooks. The first prompt
 * stores the session baseline, because `sessionStart` does not fire for the first chat of a newly opened desktop folder.
 * Silent on every failure, exit 0.
 */
export const runCursorStopHook = <E, R>(config: RuntimeConfig, readPayload: Effect.Effect<unknown, E, R>) =>
  Effect.gen(function* () {
    const payload = yield* readPayload;
    if (!isJsonObject(payload)) return;
    const roots = payload.workspace_roots;
    const session = {cwd: EffectArray.isArray(roots) ? text(roots[0]) : undefined, sessionId: text(payload.session_id)};
    if (payload.hook_event_name === 'beforeSubmitPrompt')
      return yield* markSessionBaseline(config.agentContextHome, session);
    // A `loop_count` above zero means that a follow-up message already continued this turn.
    if (payload.hook_event_name !== 'stop' || payload.status !== 'completed' || payload.loop_count !== 0) return;
    const message = yield* readSessionStopMessage(config, session);
    if (message !== undefined) yield* writeFinalCliOutput(JSON.stringify({followup_message: message}));
  }).pipe(Effect.ignoreCause);
