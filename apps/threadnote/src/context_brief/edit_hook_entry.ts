import * as BunFileSystem from '@effect/platform-bun/BunFileSystem';
import * as BunPath from '@effect/platform-bun/BunPath';
import * as BunStdio from '@effect/platform-bun/BunStdio';
import {cryptoLayer} from '@threadnote/platform/crypto';
import {parseJsonConfigObject} from '@threadnote/platform/json';
import {threadnoteHomePath} from '@threadnote/platform/paths';
import {SystemInfo} from '@threadnote/platform/system';
import {Effect, Exit, Layer, Runtime} from 'effect';
import {runtimeEntrypointLayer} from '../effect/runtime-entrypoint.js';
import {boundedHookId, hookPayloadFields, keepHookStdin, readHookStdin, type HookPayload} from '../hook_payload.js';
import {telemetryChildEnvironmentPolicyLayer} from '../telemetry/session.js';
import {findNamedFiles, openFiles, type FileCall} from './named_files.js';
import {patchFiles} from './patch_paths.js';

/**
 * The host runs the hook before each read, edit and shell call, so this check must end in a few milliseconds. Only a
 * volume that does not answer takes longer. The full command cannot read it either, so the hook then ends without text.
 */
const LIGHT_CHECK_TIMEOUT = '1 second';

/**
 * The call in a hook payload, or undefined for a tool without files. Claude Code and Codex send the same fields and take
 * the same output. Only Codex has `apply_patch`, with the patch as its command. Grok Build also runs the Claude Code
 * hooks, but it gives the model only the text of a `postToolUse` hook, so each other event shows and marks nothing.
 */
export function hookFileCall(payload: HookPayload): FileCall | undefined {
  const {agentId, command, filePath, isGrokBuild, toolName} = payload;
  if (isGrokBuild && payload.hookEventName !== 'postToolUse') return undefined;
  const cwd = isGrokBuild ? payload.workspaceRoots?.[0] : payload.cwd;
  const sessionId = isGrokBuild ? payload.conversationId : boundedHookId(payload.sessionId);
  const reader = sessionId === undefined ? undefined : {sessionId, ...(agentId === undefined ? {} : {agentId})};
  const file = filePath === undefined || filePath === '' ? undefined : {files: [filePath]};
  switch (toolName) {
    case 'Shell':
      return {
        commandFolder: payload.commandFolder,
        cwd,
        reader,
        target: command === undefined ? undefined : {command},
        tool: 'read',
      };
    case 'Bash':
      return {cwd, reader, target: command === undefined ? undefined : {command}, tool: 'read'};
    case 'Read':
      return {cwd, reader, target: file, tool: 'read'};
    case 'Edit':
    case 'Write':
      return {cwd, reader, target: file, tool: 'edit'};
    case 'apply_patch':
      return {cwd, reader, target: command === undefined ? undefined : {files: patchFiles(command)}, tool: 'edit'};
    default:
      return undefined;
  }
}

const needsFullCommand = Effect.fn('contextBrief.editHookNeedsFullCommand')(
  function* (input: string) {
    const payload = parseJsonConfigObject(input);
    const call = payload === undefined ? undefined : hookFileCall(hookPayloadFields(payload));
    if (call === undefined) return false;
    const {files} = yield* findNamedFiles(call);
    return files.length > 0 && (yield* openFiles(yield* threadnoteHomePath(), call, files)).length > 0;
  },
  Effect.timeoutOrElse({duration: LIGHT_CHECK_TIMEOUT, orElse: () => Effect.succeed(false)}),
);

const checkInput = Effect.gen(function* () {
  if ((yield* SystemInfo).stdinIsTTY) return true;
  const input = yield* readHookStdin();
  // The full command cannot read it a second time.
  keepHookStdin(input);
  return yield* needsFullCommand(input);
});

/**
 * Checks the call and starts the full command only when it can have something to show. The check ends the process when
 * the call names no file of the repository, when each named file is done for this agent, or at the time limit. An unclear
 * case and an error start the full command, and the input is kept.
 */
export function runEditHookEntry(startFullCommand: () => void): void {
  Runtime.makeRunMain(({fiber}) => {
    fiber.addObserver(exit => {
      if (Exit.isFailure(exit) || exit.value !== false) startFullCommand();
      // A file system call that never returns would keep the process alive.
      else process.exit(0);
    });
  })(
    checkInput.pipe(
      Effect.provide(
        Layer.mergeAll(BunFileSystem.layer, BunPath.layer, BunStdio.layer, cryptoLayer, SystemInfo.layer).pipe(
          Layer.provideMerge(Layer.merge(telemetryChildEnvironmentPolicyLayer, runtimeEntrypointLayer)),
        ),
      ),
    ),
    {disableErrorReporting: true},
  );
}
