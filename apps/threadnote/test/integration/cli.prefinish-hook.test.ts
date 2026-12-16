import {spawn} from '@threadnote/testing/node-child-process';
import {chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile} from '@threadnote/testing/node-fs-promises';
import {tmpdir} from '@threadnote/testing/node-os';
import {delimiter, join} from '@threadnote/testing/node-path';
import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {expect, it} from 'vitest';
import {
  HOOK_CODEX_PREFINISH_COMMAND,
  HOOK_CURSOR_PREFINISH_COMMAND,
  HOOK_PREFINISH_COMMAND,
} from '../../src/constants.js';

const entry = join(process.cwd(), 'apps/threadnote/src/standalone.ts');
const fixtures = join(process.cwd(), 'apps/threadnote/test/fixtures/prefinish-hook');

const asset = (body: string) =>
  `export const assetUrlRE = /__FIX_ASSET__/g;\nexport function formatBuiltAsset(id: string) {\n  ${body}\n}\n`;
const user = (name: string, comment = '') =>
  `import {assetUrlRE} from './asset';\n${comment}export const ${name} = (code: string) => code.replace(assetUrlRE, 'x');\n`;

/** A repository with a shared literal and two users of it, and a runner for the real CLI in a temporary home. */
const openWorkspace = async (base: string) => {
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
  const gitAt = async (commitDate: string, ...args: readonly string[]) => {
    const config = ['user.name=Fixture', 'user.email=fixture@example.invalid', 'commit.gpgsign=false'];
    const result = await exec('git', [...EffectArray.flatMap(config, value => ['-c', value]), ...args], '', {
      ...environment,
      GIT_COMMITTER_DATE: commitDate,
    });
    expect(result).toMatchObject({code: 0});
  };
  const git = (...args: readonly string[]) => gitAt('2020-01-01T00:00:00Z', ...args);
  const write = (file: string, content: string) => writeFile(join(repo, 'src', file), content);
  const stopWith = (input: string) => threadnote(['prefinish-hook'], input);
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

  return {base, environment, exec, git, gitAt, home, repo, sessionFiles, silent, stopWith, threadnote, write};
};

const withWorkspace = async (body: (workspace: Awaited<ReturnType<typeof openWorkspace>>) => Promise<void>) => {
  const base = await mkdtemp(join(tmpdir(), 'threadnote-prefinish-hook-'));
  try {
    await body(await openWorkspace(base));
  } finally {
    await rm(base, {recursive: true, force: true});
  }
};

it(
  'speaks once about an unchanged user of a shared literal, and is silent in every other case',
  () =>
    withWorkspace(async ({git, gitAt, home, repo, sessionFiles, silent, stopWith, threadnote, write}) => {
      const start = async (session: string) => {
        const payload = {session_id: session, cwd: repo, hook_event_name: 'SessionStart', source: 'startup'};
        expect(await threadnote(['session-start-hook', '--claude-payload'], JSON.stringify(payload))).toMatchObject({
          code: 0,
        });
      };
      const stop = (session: string, active = false) =>
        stopWith(JSON.stringify({session_id: session, cwd: repo, hook_event_name: 'Stop', stop_hook_active: active}));

      await start('session-a');
      const [baseline] = await sessionFiles('baseline');
      expect(baseline).toBeDefined();
      expect(await stop('session-a')).toEqual(silent);

      // Without a graph the state is not stored, so a later turn checks it again.
      await write('asset.ts', asset('return `__FIX_ASSET__${id}__`;'));
      expect(await stop('session-a')).toEqual(silent);
      expect(await sessionFiles('checked')).toEqual([]);

      expect(await threadnote(['graph', 'index', '--no-vectors'])).toMatchObject({code: 0});
      expect(await stop('session-a', true)).toEqual(silent);
      expect(await stop('session-without-baseline')).toEqual(silent);
      expect(await stopWith('{"hook_event_name":"Stop"')).toEqual(silent);
      expect(await sessionFiles('spoken')).toEqual([]);

      const spoken = await stop('session-a');
      expect(spoken).toMatchObject({code: 0, stderr: ''});
      const output: unknown = JSON.parse(spoken.stdout);
      expect(output).toEqual({
        hookSpecificOutput: {hookEventName: 'Stop', additionalContext: expect.stringContaining('- src/css.ts:2')},
      });
      expect(spoken.stdout).toContain('- src/html.ts:2');
      expect(spoken.stdout).not.toContain('code.replace');
      expect(await stop('session-a')).toEqual(silent);

      // A user that was dirty at the start is not called unchanged, and the store names no path.
      await git('checkout', '-q', '--', '.');
      await write('css.ts', user('css', '// adapted\n'));
      await start('session-b');
      for (const file of await sessionFiles('baseline'))
        expect(await readFile(join(home, 'test-runs', file), 'utf8')).not.toContain('css');
      await write('asset.ts', asset('return `__FIX_ASSET__${id}__`;'));
      const partial = await stop('session-b');
      expect(partial.stdout).toContain('- src/html.ts:2');
      expect(partial.stdout).not.toContain('src/css.ts');

      // A source that was dirty at the start is not work of the session.
      await start('session-c');
      await write('asset.ts', asset('return `__FIX_ASSET__${id}___`;'));
      expect(await stop('session-c')).toEqual(silent);

      // A commit on a checked-out branch from before the start is not work of the session; a new commit is.
      await git('checkout', '-q', '--', '.');
      await git('checkout', '-q', '-b', 'older');
      await write('asset.ts', asset('return `__FIX_ASSET__${id}__`;'));
      await git('commit', '-qam', 'older');
      await git('checkout', '-q', 'main');
      await start('session-d');
      await git('checkout', '-q', 'older');
      expect(await stop('session-d')).toEqual(silent);
      await git('checkout', '-q', '-b', 'own', 'main');
      await write('asset.ts', asset('return `__FIX_ASSET__${id}____`;'));
      await gitAt(`${Math.ceil(Date.now() / 1_000)} +0000`, 'commit', '-qam', 'own');
      expect((await stop('session-d')).stdout).toContain('- src/css.ts:2');
    }),
  180_000,
);

it(
  'speaks to Codex and Cursor in their own formats, from a baseline at the first prompt',
  () =>
    withWorkspace(async ({base, environment, exec, repo, sessionFiles, silent, stopWith, threadnote, write}) => {
      expect(await threadnote(['graph', 'index', '--no-vectors'])).toMatchObject({code: 0});
      // Codex and Cursor store the baseline at the first prompt. The fixtures are sanitized copies of real payloads.
      const payload = async (name: string, changes: Readonly<Record<string, unknown>> = {}) => {
        const recorded: Record<string, unknown> = JSON.parse(await readFile(join(fixtures, `${name}.json`), 'utf8'));
        const directory = EffectString.startsWith('codex')(name) ? {cwd: repo} : {workspace_roots: [repo]};
        return JSON.stringify({...recorded, ...directory, ...changes});
      };
      const hostStop = (host: string, input: string) => threadnote(['prefinish-hook', '--host', host], input);
      const prompt = async (changes: Readonly<Record<string, unknown>>, env: NodeJS.ProcessEnv = {}) =>
        exec(process.execPath, [entry, 'codex-resume-hook'], await payload('codex-user-prompt-submit', changes), {
          ...environment,
          ...env,
        });
      expect(await prompt({prompt: EffectString.repeat(5_000)('a')})).toEqual(silent);
      expect(await prompt({session_id: 'codex-session-2'}, {THREADNOTE_CODEX_RESUME_PRELOAD: 'off'})).toEqual(silent);
      expect(await hostStop('cursor', await payload('cursor-before-submit-prompt'))).toEqual(silent);
      expect(await sessionFiles('baseline')).toHaveLength(3);

      await write('asset.ts', asset('return `__FIX_ASSET__${id}_____`;'));
      for (const [host, input] of [
        ['codex', await payload('codex-stop-continued')],
        ['codex', await payload('cursor-stop')],
        ['codex', '{"hook_event_name":"Stop"'],
        ['cursor', await payload('cursor-stop-continued')],
        ['cursor', await payload('cursor-stop', {status: 'aborted'})],
        ['cursor', await payload('codex-stop')],
        ['cursor', await payload('cursor-stop', {workspace_roots: []})],
      ] as const)
        expect(await hostStop(host, input)).toEqual(silent);
      // Cursor also runs the Claude entry of the user, with its own payload.
      expect(await stopWith(await payload('cursor-stop'))).toEqual(silent);
      expect(await sessionFiles('spoken')).toEqual([]);

      const codex = await hostStop('codex', await payload('codex-stop'));
      expect(JSON.parse(codex.stdout)).toEqual({
        decision: 'block',
        reason: expect.stringContaining('- src/css.ts:2'),
      });
      const disabledPreload = await hostStop('codex', await payload('codex-stop', {session_id: 'codex-session-2'}));
      expect(disabledPreload.stdout).toContain('- src/css.ts:2');
      const cursor = await hostStop('cursor', await payload('cursor-stop'));
      expect(JSON.parse(cursor.stdout)).toEqual({followup_message: expect.stringContaining('- src/css.ts:2')});
      expect(await hostStop('codex', await payload('codex-stop'))).toEqual(silent);

      // A baseline is not a capture marker, so the run status stays unknown.
      for (const session of ['codex-session-1', 'cursor-session-1']) {
        const check = await threadnote(['context', 'prefinish', '--session', session, '--json']);
        expect(JSON.parse(check.stdout)).toMatchObject({capture: {state: 'inactive'}});
      }

      // The installed command hides the help text that an older binary prints for an unknown command.
      const bin = join(base, 'bin');
      await mkdir(bin);
      await writeFile(join(bin, 'threadnote'), '#!/bin/sh\necho DESCRIPTION\nexit 1\n');
      await chmod(join(bin, 'threadnote'), 0o755);
      const path = `${bin}${delimiter}${process.env.PATH ?? ''}`;
      for (const command of [HOOK_PREFINISH_COMMAND, HOOK_CODEX_PREFINISH_COMMAND, HOOK_CURSOR_PREFINISH_COMMAND])
        expect(await exec('sh', ['-c', command], '', {...environment, PATH: path})).toEqual(silent);
      // A supported binary gets the host and its output reaches the host unchanged.
      await writeFile(join(bin, 'threadnote'), '#!/bin/sh\nprintf \'{"args":"%s"}\\n\' "$*"\n');
      expect(await exec('sh', ['-c', HOOK_CODEX_PREFINISH_COMMAND], '', {...environment, PATH: path})).toMatchObject({
        stdout: '{"args":"prefinish-hook --host codex"}',
      });
    }),
  180_000,
);
