import {SecureRandom} from 'effect/crypto';
import {Array as EffectArray} from 'effect';
import {Console, Effect, FileSystem, Option, Path, PlatformError, Schema} from 'effect';
import {
  CODEX_HOOKS_PATH,
  HOOK_CODEX_PREFINISH_COMMAND,
  HOOK_CODEX_RESUME_COMMAND,
  HOOK_PREFINISH_HOST_TIMEOUT_SECONDS,
} from '../constants.js';
import {expandPath} from '@threadnote/platform/paths';
import {isJsonObject, parseJsonConfigObject} from '../utils.js';
import type {HooksInstallOptions} from '../types.js';
import type {JsonObject} from '@threadnote/platform/json';
import * as EffectRecord from 'effect/Record';

export const CODEX_RESUME_ADDITIONAL_CONTEXT_LIMIT = 800 as const;

class CodexHooksConfigError extends Schema.TaggedError<CodexHooksConfigError, {readonly brand: unique symbol}>()(
  'CodexHooksConfigError',
  {
    message: Schema.String,
  },
) {}

// Codex trusts a hook by its content, so a changed entry stops until the user reviews it again.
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
  },
] as const;

const isCommand = (value: unknown, command: string): boolean =>
  isJsonObject(value) && value.type === 'command' && value.command === command;

function withoutCommandGroups(entries: readonly unknown[], command: string): unknown[] {
  return EffectArray.flatMap(entries, entry => {
    if (!isJsonObject(entry) || !EffectArray.isArray(entry.hooks)) return [entry];
    const hooks = EffectArray.filter(entry.hooks, hook => !isCommand(hook, command));
    if (hooks.length === entry.hooks.length) return [entry];
    return hooks.length === 0 ? [] : [{...entry, hooks}];
  });
}

/** Preserve every unrelated Codex hook and identify Threadnote ownership by its exact command. */
export function withCodexHooks(input: JsonObject, remove = false): JsonObject {
  const hooks = isJsonObject(input.hooks) ? {...input.hooks} : {};
  for (const {event, entry} of MANAGED_CODEX_HOOKS) {
    const existing = EffectArray.isArray(hooks[event]) ? hooks[event] : [];
    const retained = withoutCommandGroups(existing, entry.command);
    if (!remove) retained.push({hooks: [entry]});
    if (retained.length > 0) hooks[event] = retained;
    else delete hooks[event];
  }

  const next: Record<string, unknown> = {...input};
  if (EffectRecord.keys(hooks).length > 0 || isJsonObject(input.hooks)) next.hooks = hooks;
  else delete next.hooks;
  return next;
}

export function codexHooksAreCurrent(input: JsonObject): boolean {
  return JSON.stringify(input) === JSON.stringify(withCodexHooks(input));
}

export const runCodexHooksInstall = Effect.fn('hooks.installCodex')(function* (options: HooksInstallOptions) {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const configPath = yield* expandPath(CODEX_HOOKS_PATH);
  const current = yield* readCodexHooksConfigFile(fs, configPath);
  const parsed = parseJsonConfigObject(current ?? '{}');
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
  const next = withCodexHooks(parsed, remove);
  if (JSON.stringify(parsed) === JSON.stringify(next)) {
    yield* Console.log(`Codex hooks already ${remove ? 'absent' : 'managed'} in ${configPath}.`);
    return;
  }
  yield* Console.log(`${apply ? 'Updating' : 'Would update'} ${configPath}:`);
  for (const {description, entry, event} of MANAGED_CODEX_HOOKS) {
    yield* Console.log(remove ? `  - ${event}: ${entry.command}` : `  + ${event}: ${entry.command} (${description})`);
  }
  if (!remove) {
    yield* Console.log(
      'Codex skips a new or changed hook until you review it: use /hooks in the Codex CLI, or Settings > Hooks in the app.',
    );
  }
  if (!apply) {
    yield* Console.log('\nRe-run with --apply to actually modify the file.');
    return;
  }

  yield* fs.makeDirectory(pathService.dirname(configPath), {recursive: true, mode: 0o700});
  const crypto = yield* SecureRandom.SecureRandom;
  const temporary = pathService.join(pathService.dirname(configPath), `.hooks.${yield* crypto.uuidV4()}.tmp`);
  yield* fs.writeFileString(temporary, `${JSON.stringify(next, undefined, 2)}\n`, {flag: 'wx', mode: 0o600});
  yield* Effect.gen(function* () {
    if ((yield* readCodexHooksConfigFile(fs, configPath)) !== current) {
      return yield* CodexHooksConfigError.make({
        message: `Codex hooks config changed while Threadnote was preparing the update at ${configPath}. No change was applied; retry the command.`,
      });
    }
    yield* fs.rename(temporary, configPath);
  }).pipe(Effect.ensuring(fs.remove(temporary, {force: true}).pipe(Effect.ignore)));
  yield* Console.log(`${remove ? 'Removed' : 'Installed'} threadnote-managed Codex hooks.`);
});

export const hasManagedCodexHooks = Effect.fn('hooks.hasManagedCodexHooks')(function* () {
  const fs = yield* FileSystem.FileSystem;
  const configPath = yield* expandPath(CODEX_HOOKS_PATH);
  if (!(yield* fs.exists(configPath))) return false;
  const parsed = parseJsonConfigObject(yield* fs.readFileString(configPath));
  const hooks = parsed?.hooks;
  if (!isJsonObject(hooks)) return false;
  return EffectArray.some(MANAGED_CODEX_HOOKS, ({entry: {command}, event}) => {
    const entries = hooks[event];
    return (
      EffectArray.isArray(entries) &&
      EffectArray.some(
        entries,
        group =>
          isJsonObject(group) &&
          EffectArray.isArray(group.hooks) &&
          EffectArray.some(group.hooks, hook => isCommand(hook, command)),
      )
    );
  });
});

export const hasCurrentCodexHooks = Effect.fn('hooks.hasCurrentCodexHooks')(function* () {
  const fs = yield* FileSystem.FileSystem;
  const configPath = yield* expandPath(CODEX_HOOKS_PATH);
  if (!(yield* fs.exists(configPath))) return false;
  const parsed = parseJsonConfigObject(yield* fs.readFileString(configPath));
  return parsed !== undefined && codexHooksAreCurrent(parsed);
});

function readCodexHooksConfigFile(
  fs: FileSystem.FileSystem,
  configPath: string,
): Effect.Effect<string | undefined, CodexHooksConfigError | PlatformError.PlatformError> {
  return Effect.gen(function* () {
    if (!(yield* fs.exists(configPath))) return undefined;
    if (Option.isSome(yield* fs.readLink(configPath).pipe(Effect.option))) {
      return yield* CodexHooksConfigError.make({
        message: `Refusing to modify Codex hooks config through a symbolic link at ${configPath}.`,
      });
    }
    const info = yield* fs.stat(configPath);
    if (info.type !== 'File') {
      return yield* CodexHooksConfigError.make({
        message: `Refusing to modify non-file Codex hooks config at ${configPath}.`,
      });
    }
    return yield* fs.readFileString(configPath);
  });
}
