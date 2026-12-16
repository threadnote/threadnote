import {spawn} from '@threadnote/testing/node-child-process';
import {chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile} from '@threadnote/testing/node-fs-promises';
import {tmpdir} from '@threadnote/testing/node-os';
import {delimiter, join} from '@threadnote/testing/node-path';
import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {expect, it} from 'vitest';
import {HOOK_PREFINISH_COMMAND} from '../../src/constants.js';

const entry = join(process.cwd(), 'apps/threadnote/src/standalone.ts');

const asset = (body: string) =>
  `export const assetUrlRE = /__FIX_ASSET__/g;\nexport function formatBuiltAsset(id: string) {\n  ${body}\n}\n`;
const user = (name: string) =>
  `import {assetUrlRE} from './asset';\nexport const ${name} = (code: string) => code.replace(assetUrlRE, 'x');\n`;

it('speaks once about an unchanged user of a shared literal, with the Claude payload and output', async () => {
  const base = await mkdtemp(join(tmpdir(), 'threadnote-prefinish-hook-'));
  try {
    await mkdir(join(base, 'repo', 'src'), {recursive: true});
    const repo = await realpath(join(base, 'repo'));
    const home = join(base, 'threadnote-home');
    const environment = {
      ...process.env,
      HOME: join(base, 'user-home'),
      USERPROFILE: join(base, 'user-home'),
      THREADNOTE_HOME: home,
      THREADNOTE_AUTO_UPDATE: '0',
      THREADNOTE_MODEL_SETUP: 'off',
      NO_COLOR: '1',
    };
    const exec = (command: string, args: readonly string[], input = '', env: NodeJS.ProcessEnv = environment) =>
      new Promise<{code: number | null; stdout: string; stderr: string}>((resolve, reject) => {
        const child = spawn(command, [...args], {cwd: repo, env, stdio: ['pipe', 'pipe', 'pipe']});
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => (stdout += String(chunk)));
        child.stderr.on('data', chunk => (stderr += String(chunk)));
        child.on('error', reject);
        child.on('close', code => resolve({code, stdout, stderr}));
        child.stdin.end(input);
      });
    const threadnote = (args: readonly string[], input = '') => exec(process.execPath, [entry, ...args], input);
    const git = async (...args: readonly string[]) => {
      const config = ['user.name=Fixture', 'user.email=fixture@example.invalid', 'commit.gpgsign=false'];
      expect(await exec('git', [...EffectArray.flatMap(config, value => ['-c', value]), ...args])).toMatchObject({
        code: 0,
      });
    };
    const write = (file: string, content: string) => writeFile(join(repo, 'src', file), content);
    const start = async (session: string) => {
      const payload = {session_id: session, cwd: repo, hook_event_name: 'SessionStart', source: 'startup'};
      expect(await threadnote(['session-start-hook', '--claude-payload'], JSON.stringify(payload))).toMatchObject({
        code: 0,
      });
    };
    const stopWith = (input: string) => threadnote(['prefinish-hook'], input);
    const stop = (session: string, active = false) =>
      stopWith(JSON.stringify({session_id: session, cwd: repo, hook_event_name: 'Stop', stop_hook_active: active}));
    const sessionFiles = async (name: string) =>
      EffectArray.filter(await readdir(join(home, 'test-runs'), {recursive: true}), file =>
        EffectString.endsWith(`/prefinish-${name}.json`)(file),
      );
    const silent = {code: 0, stdout: '', stderr: ''};

    await git('init', '-q', '--initial-branch=main');
    await write('asset.ts', asset('return `__FIX_ASSET__${id}`;'));
    await write('css.ts', user('css'));
    await write('html.ts', user('html'));
    await git('add', '.');
    await git('commit', '-qm', 'base');

    // The baseline names no path.
    await write('css.ts', `${user('css')}\n`);
    await start('session-dirty');
    const [baseline] = await sessionFiles('baseline');
    expect(await readFile(join(home, 'test-runs', baseline ?? 'missing'), 'utf8')).not.toContain('css');
    await git('checkout', '-q', '--', '.');
    await start('session-a');
    expect(await stop('session-a')).toEqual(silent);

    // Without a graph the state is not stored, so a later turn checks it again.
    await write('asset.ts', asset('return `__FIX_ASSET__${id}__`;'));
    expect(await stop('session-a')).toEqual(silent);
    expect(await sessionFiles('checked')).toEqual([]);

    expect(await threadnote(['graph', 'index', '--no-vectors'])).toMatchObject({code: 0});
    expect(await stop('session-a', true)).toEqual(silent);
    expect(await stop('session-without-baseline')).toEqual(silent);
    expect(await stopWith('{"hook_event_name":"Stop"')).toEqual(silent);
    expect(await sessionFiles('silent')).toEqual([]);

    const spoken = await stop('session-a');
    expect(spoken).toMatchObject({code: 0, stderr: ''});
    const output: unknown = JSON.parse(spoken.stdout);
    expect(output).toEqual({
      hookSpecificOutput: {
        hookEventName: 'Stop',
        additionalContext: expect.stringContaining('- "src/css.ts":2\n- "src/html.ts":2\n'),
      },
    });
    expect(spoken.stdout).not.toContain('code.replace');
    expect(await stop('session-a')).toEqual(silent);

    // The installed command hides the help text that an older binary prints for an unknown command.
    const bin = join(base, 'bin');
    await mkdir(bin);
    await writeFile(join(bin, 'threadnote'), '#!/bin/sh\necho DESCRIPTION\nexit 1\n');
    await chmod(join(bin, 'threadnote'), 0o755);
    const path = `${bin}${delimiter}${process.env.PATH ?? ''}`;
    expect(await exec('sh', ['-c', HOOK_PREFINISH_COMMAND], '', {...environment, PATH: path})).toEqual(silent);
  } finally {
    await rm(base, {recursive: true, force: true});
  }
}, 180_000);
