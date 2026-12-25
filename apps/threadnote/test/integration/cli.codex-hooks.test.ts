import {Array as EffectArray, Predicate} from 'effect';
import {execFile} from '@threadnote/testing/node-child-process';
import {mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile} from '@threadnote/testing/node-fs-promises';
import {tmpdir} from '@threadnote/testing/node-os';
import {join} from '@threadnote/testing/node-path';
import {promisify} from '@threadnote/testing/node-util';
import {expect, it} from 'vitest';
import {
  HOOK_CODE_BRIEF_COMMAND,
  HOOK_CODEX_PREFINISH_COMMAND,
  HOOK_CODEX_RESUME_COMMAND,
  userHookCommand,
} from '../../src/constants.js';

const execute = promisify(execFile);
const windows = process.platform === 'win32';
const entry = join(process.cwd(), 'apps/threadnote/src/standalone.ts');

it('installs, refreshes, and removes only the managed Codex hooks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'threadnote-codex-hooks-cli-'));
  const userHome = join(root, 'user-home');
  const hooksPath = join(userHome, '.codex', 'hooks.json');
  const original = {
    owner: 'caller',
    hooks: {
      PreToolUse: [{matcher: 'Bash', hooks: [{type: 'command', command: 'caller-check'}]}],
      Stop: [{hooks: [{type: 'command', command: 'caller-stop', timeout: 9}]}],
    },
  };
  const environment = {
    ...process.env,
    HOME: userHome,
    USERPROFILE: userHome,
    THREADNOTE_HOME: join(root, 'threadnote-home'),
    THREADNOTE_AUTO_UPDATE: '0',
    NO_COLOR: '1',
  };
  try {
    await mkdir(join(userHome, '.codex'), {recursive: true});
    await writeFile(hooksPath, `${JSON.stringify(original, undefined, 2)}\n`, {mode: 0o600});
    const run = (args: readonly string[]) =>
      execute(process.execPath, [entry, ...args], {cwd: root, env: environment, timeout: 20_000});

    expect((await run(['install-hooks', 'codex', '--apply'])).stdout).toContain('/hooks');
    const parsedInstalled: unknown = JSON.parse(await readFile(hooksPath, 'utf8'));
    if (!Predicate.isObject(parsedInstalled) || !Predicate.isObject(parsedInstalled.hooks))
      throw new Error('Installed Codex hooks configuration must contain a hooks object.');
    const installedHooks = parsedInstalled.hooks;
    const userPromptSubmit = installedHooks.UserPromptSubmit;
    if (!EffectArray.isArray(userPromptSubmit)) throw new Error('Installed UserPromptSubmit hooks must be an array.');
    expect(parsedInstalled.owner).toBe('caller');
    expect(installedHooks.Stop).toEqual([
      original.hooks.Stop[0],
      {hooks: [{type: 'command', command: HOOK_CODEX_PREFINISH_COMMAND, timeout: 12}]},
    ]);
    expect(installedHooks.PreToolUse).toEqual([
      original.hooks.PreToolUse[0],
      {
        matcher: 'Bash|apply_patch',
        hooks: [{type: 'command', command: userHookCommand(HOOK_CODE_BRIEF_COMMAND, windows), timeout: 12}],
      },
    ]);
    expect(userPromptSubmit).toEqual([
      {
        hooks: [
          {
            type: 'command',
            command: userHookCommand(HOOK_CODEX_RESUME_COMMAND, windows),
            timeout: 15,
            statusMessage: 'Loading Threadnote continuation context',
          },
        ],
      },
    ]);
    expect((await stat(hooksPath)).mode & 0o777).toBe(0o600);
    expect(await readdir(join(userHome, '.codex'))).toEqual(['hooks.json']);

    const once = await readFile(hooksPath, 'utf8');
    await run(['install-hooks', 'codex', '--apply']);
    expect(await readFile(hooksPath, 'utf8')).toBe(once);

    const removal = await run(['install-hooks', 'codex', '--remove', '--apply']);
    expect(removal.stdout).toContain('new review');
    expect(JSON.parse(await readFile(hooksPath, 'utf8'))).toEqual(original);
    const optOuts = async () =>
      JSON.parse(await readFile(join(root, 'user-home', '.threadnote', 'integrations', 'hooks.json'), 'utf8')).optOut;
    expect(await optOuts()).toEqual(['codex']);
    await run(['install-hooks', 'codex', '--apply']);
    expect(await optOuts()).toEqual([]);
    await expect(run(['install', '--with-hooks', '--no-hooks', '--no-model-setup'])).rejects.toMatchObject({
      stderr: expect.stringContaining('--no-hooks'),
    });
    expect(await readdir(join(root, 'threadnote-home'))).not.toContain('layout.json');
  } finally {
    await rm(root, {recursive: true, force: true});
  }
}, 45_000);

it.skipIf(process.platform === 'win32')(
  'refuses to replace a symbolic-link Codex hooks config',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'threadnote-codex-hooks-symlink-'));
    const userHome = join(root, 'user-home');
    const codexHome = join(userHome, '.codex');
    const hooksPath = join(codexHome, 'hooks.json');
    const target = join(root, 'caller-owned.json');
    const original = '{"owner":"caller"}\n';
    const environment = {
      ...process.env,
      HOME: userHome,
      USERPROFILE: userHome,
      THREADNOTE_HOME: join(root, 'threadnote-home'),
      THREADNOTE_AUTO_UPDATE: '0',
      NO_COLOR: '1',
    };
    try {
      await mkdir(codexHome, {recursive: true});
      await writeFile(target, original, {mode: 0o600});
      await symlink(target, hooksPath);

      await expect(
        execute(process.execPath, [entry, 'install-hooks', 'codex', '--apply'], {
          cwd: root,
          env: environment,
          timeout: 20_000,
        }),
      ).rejects.toMatchObject({stderr: expect.stringContaining('symbolic link')});
      expect(await readFile(target, 'utf8')).toBe(original);
    } finally {
      await rm(root, {recursive: true, force: true});
    }
  },
  45_000,
);
