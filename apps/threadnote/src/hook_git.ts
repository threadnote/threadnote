import {Array as EffectArray, Effect, Option, Schema} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';
import {SystemInfo} from '@threadnote/platform/system';
import {CommandExecutor, runCommandEffect} from '@threadnote/platform/command';
import {getInvocationCwd} from '@threadnote/platform/paths';
import {gitValue} from './utils.js';

/** With this count each Git command fails, so it starts no program of the repository. It stays for the whole process. */
const NO_GIT = 'invalid';

/**
 * A partial clone must not fetch a missing object, because the repository chooses the transport. An older Git ignores
 * `GIT_NO_LAZY_FETCH`, and then the fetch fails because no protocol is allowed.
 */
export const NO_GIT_TRANSPORT = {GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1'} as const;

/** The values of the user for the variables below, as JSON. The background processes of a hook inherit it. */
const USER_GIT_ENVIRONMENT = 'THREADNOTE_HOOK_USER_GIT_ENVIRONMENT';
const CHANGED_GIT_VARIABLES: readonly string[] = [...EffectRecord.keys(NO_GIT_TRANSPORT), 'GIT_CONFIG_COUNT'];
const decodeUserGitEnvironment = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

/** Settings for each Git command of this process and of its children. They win over the repository configuration. */
const addGitConfiguration = Effect.fn('hookGit.addConfiguration')(function* (
  settings: readonly (readonly [key: string, value: string])[],
) {
  const system = yield* SystemInfo;
  const count = system.environment().GIT_CONFIG_COUNT;
  if (count === NO_GIT) return;
  const first = Number(count ?? 0) || 0;
  for (const [offset, [key, value]] of settings.entries()) {
    system.setEnvironmentVariable(`GIT_CONFIG_KEY_${first + offset}`, key);
    system.setEnvironmentVariable(`GIT_CONFIG_VALUE_${first + offset}`, value);
  }
  system.setEnvironmentVariable('GIT_CONFIG_COUNT', String(first + settings.length));
});

/**
 * Git 2.54 also runs hooks from the configuration (`hook.<name>.command`), and `core.hooksPath` does not stop them. Each
 * name must be turned off. When the names cannot be read, Git gets an invalid count: then it fails before it runs a hook.
 */
export const turnOffConfiguredGitHooks = Effect.fn('hookGit.turnOffConfiguredHooks')(function* (cwd: string) {
  const system = yield* SystemInfo;
  const listed = yield* runCommandEffect('git', ['config', '-z', '--name-only', '--get-regexp', '^hook\\.'], {
    allowFailure: true,
    cwd,
    maxOutputBytes: 1024 * 1024,
    timeoutMs: 2_000,
  }).pipe(Effect.orElseSucceed(() => undefined));
  // Exit code 1 means that no name matches.
  if (listed === undefined || listed.exitCode > 1) return system.setEnvironmentVariable('GIT_CONFIG_COUNT', NO_GIT);
  const names = new Set<string>();
  for (const key of EffectArray.filter(EffectString.split(listed.stdout, '\0'), EffectString.isNonEmpty)) {
    // A name can contain dots, so only the last part of the key is the variable. For Git, a key without a name has the
    // empty name. U+FFFD replaces bytes that are not UTF-8, and then the real name is not known.
    const parsed = /^hook\.(?:([^\uFFFD]*)\.)?[^.\uFFFD]+$/su.exec(key);
    if (parsed === null) return system.setEnvironmentVariable('GIT_CONFIG_COUNT', NO_GIT);
    names.add(parsed[1] ?? '');
  }
  yield* addGitConfiguration(EffectArray.map([...names], name => [`hook.${name}.enabled`, 'false']));
});

/** Agents start hooks without a user request, so a repository must not choose a program for them. */
export const protectHookGit = Effect.gen(function* () {
  const system = yield* SystemInfo;
  const environment = system.environment();
  if (environment[USER_GIT_ENVIRONMENT] === undefined) {
    const user = EffectRecord.filter(environment, (_, name) => EffectArray.contains(CHANGED_GIT_VARIABLES, name));
    system.setEnvironmentVariable(USER_GIT_ENVIRONMENT, JSON.stringify(user));
  }
  for (const [name, value] of EffectRecord.toEntries(NO_GIT_TRANSPORT)) system.setEnvironmentVariable(name, value);
  yield* addGitConfiguration([
    ['core.fsmonitor', 'false'],
    ['core.hooksPath', '/dev/null'],
  ]);
  yield* turnOffConfiguredGitHooks(yield* getInvocationCwd());
});

/**
 * Runs Git for the repositories that the user shares, with the Git variables of the user. The background processes of a
 * hook keep its protection for all other repositories. Outside a hook this changes nothing.
 */
export const withUserGitEnvironment = Effect.fn('hookGit.withUserEnvironment')(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
) {
  const system = yield* SystemInfo;
  const command = yield* CommandExecutor;
  const user = decodeUserGitEnvironment(system.environment()[USER_GIT_ENVIRONMENT]);
  if (Option.isNone(user)) return yield* effect;
  const changed = [...CHANGED_GIT_VARIABLES, USER_GIT_ENVIRONMENT];
  const restore = (environment: NodeJS.ProcessEnv) => ({
    ...EffectRecord.filter(environment, (_, name) => !EffectArray.contains(changed, name)),
    ...EffectRecord.filter(user.value, (_, name) => EffectArray.contains(CHANGED_GIT_VARIABLES, name)),
  });
  const executor = CommandExecutor.of({
    ...command,
    execute: (executable, args, options) =>
      command.execute(executable, args, {...options, env: restore(options?.env ?? system.environment())}),
  });
  return yield* effect.pipe(Effect.provideService(CommandExecutor, executor));
});

/** A submodule counts by its commit, so Git does not run in it under its own configuration. */
export const HANDOFF_SUBMODULES = ['--ignore-submodules=dirty'] as const;

/** Git for `threadnote handoff`. That command has no protected environment, so each call allows no transport. */
export const handoffGit = Effect.fn('hookGit.handoff')(function* (args: readonly string[], cwd: string) {
  const environment = (yield* SystemInfo).environment();
  return yield* gitValue(args, cwd, {...environment, ...NO_GIT_TRANSPORT});
});

/** The changed and untracked files, for a handoff. */
export const gitTouchedFiles = Effect.fn('hookGit.touchedFiles')(function* (cwd: string) {
  const changedFiles = yield* handoffGit(['diff', '--name-only', ...HANDOFF_SUBMODULES, 'HEAD'], cwd);
  const untrackedFiles = yield* handoffGit(['ls-files', '--others', '--exclude-standard'], cwd);
  const files = new Set<string>();
  for (const value of [changedFiles, untrackedFiles]) {
    for (const line of Effect2.pipe(value ?? '', EffectString.split('\n'))) {
      const trimmed = Effect2.pipe(line, EffectString.trim);
      if (trimmed) {
        files.add(trimmed);
      }
    }
  }
  return EffectArray.join([...files].sort(), '\n');
});
