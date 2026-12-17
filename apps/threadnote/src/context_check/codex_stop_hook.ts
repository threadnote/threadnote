import {Effect} from 'effect';
import {isJsonObject} from '@threadnote/platform/json';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {writeFinalCliOutput} from '../effect/cli/output.js';
import {readSessionStopMessage} from './stop_check.js';

/** `threadnote prefinish-hook --host codex`: the managed Codex Stop hook. Silent on every failure, exit 0. */
export const runCodexStopHook = <E, R>(config: RuntimeConfig, readPayload: Effect.Effect<unknown, E, R>) =>
  Effect.gen(function* () {
    const payload = yield* readPayload;
    if (!isJsonObject(payload) || payload.hook_event_name !== 'Stop' || payload.stop_hook_active !== false) return;
    const message = yield* readSessionStopMessage(config, {cwd: payload.cwd, sessionId: payload.session_id});
    // Codex ignores `additionalContext` on Stop; a block decision continues the turn with the reason.
    if (message !== undefined) yield* writeFinalCliOutput(JSON.stringify({decision: 'block', reason: message}));
  }).pipe(Effect.ignoreCause);
