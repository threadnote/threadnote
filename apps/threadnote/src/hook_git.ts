import {Array as EffectArray, Effect} from 'effect';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';
import {SystemInfo} from '@threadnote/platform/system';
import {runCommandEffect} from '@threadnote/platform/command';
import {getInvocationCwd} from '@threadnote/platform/paths';
import {gitValue} from './utils.js';

/** With this count each Git command fails, so it starts no program of the repository. It stays for the whole process. */
const NO_GIT = 'invalid';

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
  // A name can contain dots, so only the last part of the key is the variable.
  const names = EffectArray.flatMap(
    EffectString.split(listed.stdout, '\0'),
    key => /^hook\.(.+)\.[^.]+$/su.exec(key)?.slice(1) ?? [],
  );
  yield* addGitConfiguration(EffectArray.map(EffectArray.dedupe(names), name => [`hook.${name}.enabled`, 'false']));
});

/** Agents start hooks without a user request, so a repository must not choose a program for them. */
export const protectHookGit = Effect.gen(function* () {
  yield* addGitConfiguration([
    ['core.fsmonitor', 'false'],
    ['core.hooksPath', '/dev/null'],
  ]);
  yield* turnOffConfiguredGitHooks(yield* getInvocationCwd());
});

/** A submodule counts by its commit, so Git does not run in it under its own configuration. */
export const SNAPSHOT_SUBMODULES = ['--ignore-submodules=dirty'] as const;

/** A partial clone must not fetch a missing object for a snapshot: the repository chooses that transport. */
export const snapshotGit = Effect.fn('hookGit.snapshot')(function* (args: readonly string[], cwd: string) {
  const environment = (yield* SystemInfo).environment();
  return yield* gitValue(args, cwd, {...environment, GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1'});
});

/** The changed and untracked files, for a snapshot. */
export const gitTouchedFiles = Effect.fn('hookGit.touchedFiles')(function* (cwd: string) {
  const changedFiles = yield* snapshotGit(['diff', '--name-only', ...SNAPSHOT_SUBMODULES, 'HEAD'], cwd);
  const untrackedFiles = yield* snapshotGit(['ls-files', '--others', '--exclude-standard'], cwd);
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
