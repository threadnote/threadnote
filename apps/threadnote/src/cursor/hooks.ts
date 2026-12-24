import {Array as EffectArray} from 'effect';
import {Console, Effect, FileSystem, Path, Schema} from 'effect';
import {
  CURSOR_HOOKS_PATH,
  HOOK_CODE_BRIEF_HOST_TIMEOUT_SECONDS,
  HOOK_CURSOR_BASELINE_COMMAND,
  HOOK_CURSOR_CODE_BRIEF_COMMAND,
  HOOK_CURSOR_PREFINISH_COMMAND,
  HOOK_CURSOR_TEST_RUN_COMMAND,
  HOOK_PREFINISH_HOST_TIMEOUT_SECONDS,
  THREADNOTE_HOOK_MARKER,
  THREADNOTE_HOOK_MARKER_VALUE,
} from '../constants.js';
import {openHookConfigFile} from '../hook_config_file.js';
import {expandPath, getInvocationCwd} from '@threadnote/platform/paths';
import {isJsonObject, parseJsonConfigObject} from '../utils.js';
import type {HooksInstallOptions} from '../types.js';
import type {JsonObject} from '@threadnote/platform/json';
import * as EffectRecord from 'effect/Record';

export type CursorHookTarget = 'desktop' | 'cloud';

class CursorHooksConfigError extends Schema.TaggedError<CursorHooksConfigError, {readonly brand: unique symbol}>()(
  'CursorHooksConfigError',
  {
    message: Schema.String,
  },
) {}

// Cursor uses flat command entries, unlike Claude's nested matcher/hook groups.
// https://cursor.com/docs/hooks (verified 2026-09-08).
const testRunCaptureEvents = ['postToolUse', 'postToolUseFailure'] as const;
/** Earlier versions installed an entry for this event. */
const RETIRED_EVENT = 'preCompact';
/** These events have an entry that needs the code graph. */
const GRAPH_EVENTS = [...testRunCaptureEvents, 'beforeSubmitPrompt', 'stop'];

function isManaged(value: unknown): boolean {
  return isJsonObject(value) && value[THREADNOTE_HOOK_MARKER] === THREADNOTE_HOOK_MARKER_VALUE;
}

/** Preserve unrelated entries and config fields, including empty user event arrays. */
export function withCursorHooks(
  input: JsonObject,
  target: CursorHookTarget,
  remove = false,
  codeGraph = true,
): JsonObject {
  const hooks = isJsonObject(input.hooks) ? {...input.hooks} : {};
  const showsNotes = !remove && target !== 'cloud';
  const unused = [
    RETIRED_EVENT,
    ...(codeGraph ? [] : EffectArray.filter(GRAPH_EVENTS, event => !showsNotes || event !== 'postToolUse')),
  ];
  for (const [event, entries] of EffectRecord.toEntries(hooks)) {
    if (!EffectArray.isArray(entries) || !EffectArray.some(entries, isManaged)) continue;
    const remaining = EffectArray.filter(entries, entry => !isManaged(entry));
    if (remaining.length === 0 && EffectArray.contains(unused, event)) delete hooks[event];
    else hooks[event] = remaining;
  }
  if (!remove) {
    const append = (event: string, entry: JsonObject) => {
      const entries = EffectArray.isArray(hooks[event]) ? hooks[event] : [];
      hooks[event] = [...entries, {[THREADNOTE_HOOK_MARKER]: THREADNOTE_HOOK_MARKER_VALUE, ...entry}];
    };
    if (target !== 'cloud')
      append('sessionStart', {type: 'command', command: 'threadnote cursor-hook sessionStart', timeout: 15});
    if (showsNotes)
      append('postToolUse', {
        type: 'command',
        command: HOOK_CURSOR_CODE_BRIEF_COMMAND,
        matcher: 'Shell|Read|Write',
        timeout: HOOK_CODE_BRIEF_HOST_TIMEOUT_SECONDS,
      });
    // Cursor gives no session ID to the MCP server, so only the pre-finish check reads its test runs.
    if (codeGraph) {
      for (const event of testRunCaptureEvents) {
        append(event, {type: 'command', command: HOOK_CURSOR_TEST_RUN_COMMAND, matcher: 'Shell', timeout: 5});
      }
      append('beforeSubmitPrompt', {type: 'command', command: HOOK_CURSOR_BASELINE_COMMAND, timeout: 5});
      append('stop', {
        type: 'command',
        command: HOOK_CURSOR_PREFINISH_COMMAND,
        loop_limit: 1,
        timeout: HOOK_PREFINISH_HOST_TIMEOUT_SECONDS,
      });
    }
  }
  const next = {...input};
  if (EffectRecord.keys(hooks).length || isJsonObject(input.hooks)) next.hooks = hooks;
  if (!remove) {
    next.version = input.version ?? 1;
    next.hooks = hooks;
  }
  return next;
}

export function cursorHooksAreCurrent(input: JsonObject, target: CursorHookTarget, codeGraph = true): boolean {
  return JSON.stringify(input) === JSON.stringify(withCursorHooks(input, target, false, codeGraph));
}

function installNotes(target: CursorHookTarget, codeGraph: boolean, remove: boolean, project: boolean): string[] {
  const cloud = target === 'cloud';
  if (!codeGraph)
    return [
      cloud
        ? 'Threadnote has no hooks for Cursor hosted Cloud. Session recall there is instruction-driven.'
        : 'Cursor desktop: managed sessionStart command hook and the memory of a linked file (postToolUse). Local user hooks do not carry into Cloud VMs.',
    ];
  const checkNote = cloud
    ? 'The pre-finish check works only with the code graph on: run `threadnote graph enable`, then `threadnote graph index --no-vectors` in the cloud environment before the agent edits. Without it the check is silent.'
    : project
      ? 'If the user hook file also has these entries, Cursor runs both, and each test run is stored twice.'
      : "Cursor runs these user hooks beside the hooks in a project's .cursor/hooks.json, so that file needs no change on desktop.";
  return [
    cloud
      ? 'Cursor hosted Cloud: managed project hooks for Shell test-run capture (postToolUse, postToolUseFailure) and the pre-finish check (beforeSubmitPrompt, stop). sessionStart, sessionEnd, and workspaceOpen are unavailable; hooks begin only in a writable environment.'
      : 'Cursor desktop: managed sessionStart command hook, the memory of a linked file (postToolUse), Shell test-run capture (postToolUse, postToolUseFailure), and the pre-finish check (beforeSubmitPrompt, stop). workspaceOpen is supported by Cursor but is not used by Threadnote.',
    ...(remove ? [] : [checkNote]),
    'Local user hooks do not carry into Cloud VMs. For hosted Cloud use --target cloud --project <repository>; commit .cursor/hooks.json and provision threadnote on the VM PATH. Cloud session recall remains instruction-driven.',
  ];
}

export const runCursorHooksInstall = Effect.fn('hooks.installCursor')(function* (
  options: HooksInstallOptions,
  codeGraph: boolean,
) {
  const path = yield* Path.Path;
  const target = options.target ?? 'desktop';
  if (target === 'cloud' && !options.project) {
    return yield* CursorHooksConfigError.make({
      message:
        'Cursor Cloud hooks require --project <repository>; local ~/.cursor/hooks.json is unavailable in hosted Cloud VMs.',
    });
  }
  const configPath = options.project
    ? path.resolve(yield* getInvocationCwd(), options.project, '.cursor/hooks.json')
    : yield* expandPath(CURSOR_HOOKS_PATH);
  const file = yield* openHookConfigFile(
    'Cursor',
    configPath,
    message => CursorHooksConfigError.make({message}),
    !!options.project,
  );
  const parsed = parseJsonConfigObject(file.current ?? '{}');
  if (
    !parsed ||
    (parsed.version !== undefined && parsed.version !== 1) ||
    (parsed.hooks !== undefined && !isJsonObject(parsed.hooks)) ||
    (isJsonObject(parsed.hooks) &&
      EffectArray.some(EffectRecord.values(parsed.hooks), entries => !EffectArray.isArray(entries)))
  ) {
    return yield* CursorHooksConfigError.make({
      message: `Refusing to modify invalid or unsupported Cursor hooks config at ${configPath}. Expected version 1 with event arrays.`,
    });
  }
  // A hosted Cloud agent has only hooks of the code graph, so an installation without it removes them.
  const remove = options.remove === true || (target === 'cloud' && !codeGraph);
  const apply = options.apply === true && options.dryRun !== true;
  const next = withCursorHooks(parsed, target, remove, codeGraph);
  yield* Effect.forEach(installNotes(target, codeGraph, remove, options.project !== undefined), note =>
    Console.log(note),
  );
  if (JSON.stringify(parsed) === JSON.stringify(next)) {
    yield* Console.log(`Cursor hooks already ${remove ? 'absent' : 'managed'} in ${configPath}.`);
    return;
  }
  yield* Console.log(`${apply ? 'Updating' : 'Would update'} ${configPath}:`);
  yield* Console.log(remove ? '  - threadnote-managed Cursor hooks' : JSON.stringify(next, undefined, 2));
  if (!apply) {
    yield* Console.log('\nRe-run with --apply to actually modify the file.');
    return;
  }
  yield* file.replace(`${JSON.stringify(next, undefined, 2)}\n`);
  yield* Console.log(`${remove ? 'Removed' : 'Installed'} threadnote-managed Cursor hooks.`);
});

export const hasManagedCursorHooks = Effect.fn('hooks.hasManagedCursorHooks')(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* expandPath(CURSOR_HOOKS_PATH);
  if (!(yield* fs.exists(path))) return false;
  const parsed = parseJsonConfigObject(yield* fs.readFileString(path));
  return (
    !!parsed &&
    isJsonObject(parsed.hooks) &&
    EffectArray.some(
      EffectRecord.values(parsed.hooks),
      entries => EffectArray.isArray(entries) && EffectArray.some(entries, isManaged),
    )
  );
});

export const hasCurrentCursorHooks = Effect.fn('hooks.hasCurrentCursorHooks')(function* (codeGraph: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* expandPath(CURSOR_HOOKS_PATH);
  if (!(yield* fs.exists(path))) return false;
  const parsed = parseJsonConfigObject(yield* fs.readFileString(path));
  return parsed !== undefined && cursorHooksAreCurrent(parsed, 'desktop', codeGraph);
});
