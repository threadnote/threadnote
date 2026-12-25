import {Array as EffectArray, Effect, Option, Stdio, Stream} from 'effect';
import * as EffectString from 'effect/String';
import {isJsonObject, type JsonObject} from '@threadnote/platform/json';

/** This module loads in the light start of the edit hook, so it imports little. */

const HOOK_STDIN_TIMEOUT = '1500 millis';
const HOOK_STDIN_MAXIMUM_LENGTH = 512 * 1024;
const MAXIMUM_HOOK_ID_LENGTH = 512;

let keptInput: string | undefined;

/** Hands the input that the light start already read to the full command in the same process. */
export function keepHookStdin(input: string): void {
  keptInput = input;
}

/** The text on stdin inside the hook read bounds, or an empty text. */
export const readHookStdin = Effect.fn('hooks.readStdin')(function* () {
  if (keptInput !== undefined) return keptInput;
  const stdio = yield* Stdio.Stdio;
  return yield* stdio.stdin.pipe(
    Stream.decodeText,
    Stream.runFold(
      () => '',
      (output, chunk) => EffectString.slice(0, HOOK_STDIN_MAXIMUM_LENGTH)(`${output}${chunk}`),
    ),
    Effect.timeoutOrElse({duration: HOOK_STDIN_TIMEOUT, orElse: () => Effect.succeed('')}),
    Effect.orElseSucceed(() => ''),
  );
});

/** For a hook that does not use its input: the host can show an error for a hook that ends before it reads the input. */
export const discardHookStdin = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;
  if (!(yield* stdio.stdinIsTerminal)) yield* readHookStdin();
});

/** A session or agent id, or another short name of a hook payload. */
export const boundedHookId = (value: unknown) => boundedHookText(value, MAXIMUM_HOOK_ID_LENGTH);

export function boundedHookText(value: unknown, maximum: number): string | undefined {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maximum &&
    !EffectString.includes('\u0000')(value)
    ? value
    : undefined;
}

export type HookPayload = ReturnType<typeof hookPayloadFields>;

/** Grok Build sends its version with each hook. No other host has this field. */
export const isGrokBuild = (parsed: JsonObject): boolean => typeof parsed.cursor_version === 'string';

/** The fields of a payload that the hooks use. */
export function hookPayloadFields(parsed: JsonObject) {
  const toolInput = isJsonObject(parsed.tool_input) ? parsed.tool_input : {};
  return {
    isGrokBuild: isGrokBuild(parsed),
    /** The session of Grok Build. A child agent has its own. */
    conversationId: boundedHookId(parsed.conversation_id),
    /** The folder that the agent of Grok Build selected for a shell call. The field is empty without a selection. */
    commandFolder: EffectArray.findFirst(
      [toolInput.cwd, toolInput.working_directory, parsed.cwd],
      (folder): folder is string => typeof folder === 'string' && folder !== '',
    ).pipe(Option.getOrUndefined),
    /** Only a subagent has one. */
    agentId: boundedHookId(parsed.agent_id),
    cwd: typeof parsed.cwd === 'string' ? parsed.cwd : undefined,
    hookEventName: typeof parsed.hook_event_name === 'string' ? parsed.hook_event_name : undefined,
    /** The command of a shell call, or the patch of a Codex `apply_patch` call. */
    command: typeof toolInput.command === 'string' ? toolInput.command : undefined,
    filePath: typeof toolInput.file_path === 'string' ? toolInput.file_path : undefined,
    toolName: typeof parsed.tool_name === 'string' ? parsed.tool_name : undefined,
    sessionId:
      typeof parsed.session_id === 'string'
        ? parsed.session_id
        : typeof parsed.conversation_id === 'string'
          ? parsed.conversation_id
          : undefined,
    /** What started or restarted the session. */
    source: boundedHookId(parsed.source),
    prompt: typeof parsed.prompt === 'string' ? parsed.prompt : undefined,
    turnId: typeof parsed.turn_id === 'string' ? parsed.turn_id : undefined,
    workspaceRoots:
      EffectArray.isArray(parsed.workspace_roots) &&
      EffectArray.every(parsed.workspace_roots, root => typeof root === 'string')
        ? parsed.workspace_roots
        : undefined,
  };
}
