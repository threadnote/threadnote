import {Effect} from 'effect';
import {isJsonObject} from '@threadnote/platform/json';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {writeFinalCliOutput} from '../effect/cli/output.js';
import {readSessionStopMessage} from './stop_check.js';

/** The Claude Code result that continues the turn with feedback, without an error. */
const renderClaudeStopOutput = (message: string) =>
  JSON.stringify({hookSpecificOutput: {hookEventName: 'Stop', additionalContext: message}});

/** `threadnote prefinish-hook`: the managed Claude Code Stop hook. Silent on every failure, exit 0. */
export const runClaudeStopHook = <E, R>(config: RuntimeConfig, readPayload: Effect.Effect<unknown, E, R>) =>
  Effect.gen(function* () {
    const payload = yield* readPayload;
    // A true `stop_hook_active` means that a Stop hook, of any tool, already continued this turn.
    if (!isJsonObject(payload) || payload.hook_event_name !== 'Stop' || payload.stop_hook_active !== false) return;
    const message = yield* readSessionStopMessage(config, {cwd: payload.cwd, sessionId: payload.session_id});
    if (message !== undefined) yield* writeFinalCliOutput(renderClaudeStopOutput(message));
  }).pipe(Effect.ignoreCause);
