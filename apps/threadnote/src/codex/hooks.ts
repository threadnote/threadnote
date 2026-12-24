import {Array as EffectArray} from 'effect';
import {Console, Effect, FileSystem, Schema} from 'effect';
import {
  CODEX_HOOKS_PATH,
  HOOK_CODE_BRIEF_COMMAND,
  HOOK_CODE_BRIEF_HOST_TIMEOUT_SECONDS,
  HOOK_CODEX_PREFINISH_COMMAND,
  HOOK_CODEX_RESUME_COMMAND,
  HOOK_PREFINISH_HOST_TIMEOUT_SECONDS,
} from '../constants.js';
import {openHookConfigFile} from '../hook_config_file.js';
import {expandPath} from '@threadnote/platform/paths';
import {isJsonObject, parseJsonConfigObject} from '../utils.js';
import type {HooksInstallOptions} from '../types.js';
import type {JsonObject} from '@threadnote/platform/json';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';

export const CODEX_RESUME_ADDITIONAL_CONTEXT_LIMIT = 800 as const;

class CodexHooksConfigError extends Schema.TaggedError<CodexHooksConfigError, {readonly brand: unique symbol}>()(
  'CodexHooksConfigError',
  {
    message: Schema.String,
  },
) {}

// Codex stores the trust of a hook by its position (event, group, hook) and its content. A changed or moved hook stops
// until the user reviews it again, so an install must not move any hook.
const MANAGED_CODEX_HOOKS = [
  {
    event: 'UserPromptSubmit',
    description: 'once per session and evidence generation',
    entry: {
      type: 'command',
      command: HOOK_CODEX_RESUME_COMMAND,
      timeout: 15,
      statusMessage: 'Loading Threadnote continuation context',
    },
  },
  {
    event: 'Stop',
    description: 'names unchanged code that the changes of the session can affect, at most once per session',
    entry: {type: 'command', command: HOOK_CODEX_PREFINISH_COMMAND, timeout: HOOK_PREFINISH_HOST_TIMEOUT_SECONDS},
    /** Only the code graph gives this hook something to report, so it is not installed while the graph is off. */
    codeGraph: true,
  },
  {
    event: 'PreToolUse',
    description: 'shows the memory of a linked file when a call first names the file',
    /** The names of the shell tool and the patch tool in the payload of a hook. */
    matcher: 'Bash|apply_patch',
    entry: {type: 'command', command: HOOK_CODE_BRIEF_COMMAND, timeout: HOOK_CODE_BRIEF_HOST_TIMEOUT_SECONDS},
  },
] as const;

type ManagedCodexHook = (typeof MANAGED_CODEX_HOOKS)[number];
type ManagedCodexEntry = ManagedCodexHook['entry'];

const isWanted = (hook: ManagedCodexHook, codeGraph: boolean) => codeGraph || !('codeGraph' in hook);

const isInstalled = (hooks: unknown, {entry: {command}, event}: ManagedCodexHook): boolean => {
  const groups = isJsonObject(hooks) ? hooks[event] : undefined;
  return (
    EffectArray.isArray(groups) &&
    EffectArray.some(
      groups,
      group =>
        isJsonObject(group) &&
        EffectArray.isArray(group.hooks) &&
        EffectArray.some(group.hooks, hook => isCommand(hook, command)),
    )
  );
};

const isCommand = (value: unknown, command: string): boolean =>
  isJsonObject(value) && value.type === 'command' && value.command === command;

const isCurrentEntry = (hook: unknown, entry: ManagedCodexEntry): boolean => {
  const expected = EffectRecord.toEntries<string, unknown>({...entry});
  return (
    isJsonObject(hook) &&
    EffectRecord.keys(hook).length === expected.length &&
    EffectArray.every(expected, ([key, value]) => hook[key] === value)
  );
};

/**
 * An install changes old content in place and appends only a missing entry. It leaves duplicates: they do no harm. The
 * matcher of a group with a user hook also stays, because it selects the calls of that hook.
 */
function withManagedEntry(groups: readonly unknown[], managed: ManagedCodexHook, remove: boolean): unknown[] {
  const {entry} = managed;
  const matcher = 'matcher' in managed ? {matcher: managed.matcher} : {};
  let found = false;
  const next = EffectArray.flatMap(groups, group => {
    if (!isJsonObject(group) || !EffectArray.isArray(group.hooks)) return [group];
    if (!EffectArray.some(group.hooks, hook => isCommand(hook, entry.command))) return [group];
    found = true;
    const hooks = EffectArray.flatMap(group.hooks, hook => {
      if (!isCommand(hook, entry.command)) return [hook];
      if (remove) return [];
      return [isCurrentEntry(hook, entry) ? hook : entry];
    });
    const isShared = EffectArray.some(group.hooks, hook => !isCommand(hook, entry.command));
    return hooks.length === 0 ? [] : [{...group, ...(isShared ? {} : matcher), hooks}];
  });
  return found || remove ? next : [...next, {...matcher, hooks: [entry]}];
}

/** A plain list of tool names in a group of the user can leave out patches. Codex also matches a patch as Edit or Write. */
const leavesOutPatches = (group: JsonObject): boolean =>
  typeof group.matcher === 'string' &&
  /^[\w|]+$/u.test(group.matcher) &&
  !EffectArray.some(EffectString.split('|')(group.matcher), name =>
    EffectArray.contains(['apply_patch', 'Edit', 'Write'], name),
  );

/** True when the edit hook is installed, but only in groups that never see a patch. */
export function codexEditHookMissesPatches({hooks}: JsonObject): boolean {
  const groups = isJsonObject(hooks) && EffectArray.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
  const own = EffectArray.filter(
    EffectArray.filter(groups, isJsonObject),
    group =>
      EffectArray.isArray(group.hooks) &&
      EffectArray.some(group.hooks, hook => isCommand(hook, HOOK_CODE_BRIEF_COMMAND)),
  );
  return own.length > 0 && EffectArray.every(own, leavesOutPatches);
}

/** Preserve every unrelated Codex hook and identify Threadnote ownership by its exact command. */
export function withCodexHooks(input: JsonObject, remove = false, codeGraph = true): JsonObject {
  const hooks = isJsonObject(input.hooks) ? {...input.hooks} : {};
  for (const hook of MANAGED_CODEX_HOOKS) {
    const {event} = hook;
    const unwanted = !isWanted(hook, codeGraph);
    if (unwanted && !remove && !isInstalled(hooks, hook)) continue;
    const existing = EffectArray.isArray(hooks[event]) ? hooks[event] : [];
    const next = withManagedEntry(existing, hook, remove || unwanted);
    if (next.length > 0) hooks[event] = next;
    else delete hooks[event];
  }

  const next: Record<string, unknown> = {...input};
  if (EffectRecord.keys(hooks).length > 0 || isJsonObject(input.hooks)) next.hooks = hooks;
  else delete next.hooks;
  return next;
}

export function codexHooksAreCurrent(input: JsonObject, codeGraph = true): boolean {
  return JSON.stringify(input) === JSON.stringify(withCodexHooks(input, false, codeGraph));
}

export const runCodexHooksInstall = Effect.fn('hooks.installCodex')(function* (
  options: HooksInstallOptions,
  codeGraph: boolean,
) {
  const configPath = yield* expandPath(CODEX_HOOKS_PATH);
  const file = yield* openHookConfigFile('Codex', configPath, message => CodexHooksConfigError.make({message}));
  const parsed = parseJsonConfigObject(file.current ?? '{}');
  if (
    !parsed ||
    (parsed.hooks !== undefined && !isJsonObject(parsed.hooks)) ||
    (isJsonObject(parsed.hooks) &&
      EffectArray.some(EffectRecord.values(parsed.hooks), entries => !EffectArray.isArray(entries)))
  ) {
    return yield* CodexHooksConfigError.make({
      message: `Refusing to modify invalid Codex hooks config at ${configPath}. Expected an object of hook event arrays.`,
    });
  }

  const remove = options.remove === true;
  const apply = options.apply === true && options.dryRun !== true;
  const next = withCodexHooks(parsed, remove, codeGraph);
  if (!remove && codexEditHookMissesPatches(next))
    yield* Console.log(
      'The PreToolUse group with your own hook does not cover apply_patch, so a patch shows no memory.',
    );
  if (JSON.stringify(parsed) === JSON.stringify(next)) {
    yield* Console.log(`Codex hooks already ${remove ? 'absent' : 'managed'} in ${configPath}.`);
    return;
  }
  yield* Console.log(`${apply ? 'Updating' : 'Would update'} ${configPath}:`);
  for (const hook of MANAGED_CODEX_HOOKS) {
    const {description, entry, event} = hook;
    if (!remove && isWanted(hook, codeGraph)) yield* Console.log(`  + ${event}: ${entry.command} (${description})`);
    else if (remove || isInstalled(parsed.hooks, hook)) yield* Console.log(`  - ${event}: ${entry.command}`);
  }
  yield* Console.log(
    remove
      ? 'Codex can ask for a new review of your hooks that come after the removed ones.'
      : 'Codex skips a new or changed hook until you review it: use /hooks in the Codex CLI, or Settings > Hooks in the app.',
  );
  if (!apply) {
    yield* Console.log('\nRe-run with --apply to actually modify the file.');
    return;
  }

  yield* file.replace(`${JSON.stringify(next, undefined, 2)}\n`);
  yield* Console.log(`${remove ? 'Removed' : 'Installed'} threadnote-managed Codex hooks.`);
});

export const hasManagedCodexHooks = Effect.fn('hooks.hasManagedCodexHooks')(function* () {
  const fs = yield* FileSystem.FileSystem;
  const configPath = yield* expandPath(CODEX_HOOKS_PATH);
  if (!(yield* fs.exists(configPath))) return false;
  const parsed = parseJsonConfigObject(yield* fs.readFileString(configPath));
  return EffectArray.some(MANAGED_CODEX_HOOKS, hook => isInstalled(parsed?.hooks, hook));
});

export const hasCurrentCodexHooks = Effect.fn('hooks.hasCurrentCodexHooks')(function* (codeGraph: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const configPath = yield* expandPath(CODEX_HOOKS_PATH);
  if (!(yield* fs.exists(configPath))) return false;
  const parsed = parseJsonConfigObject(yield* fs.readFileString(configPath));
  return parsed !== undefined && codexHooksAreCurrent(parsed, codeGraph);
});
