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
const user = (name: string) =>
  `import {assetUrlRE} from './asset';\nexport const ${name} = (code: string) => code.replace(assetUrlRE, 'x');\n`;
/** The places in the message of every host. */
const places = '- "src/css.ts":2\n- "src/html.ts":2\n';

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
  const git = async (...args: readonly string[]) => {
    const config = ['user.name=Fixture', 'user.email=fixture@example.invalid', 'commit.gpgsign=false'];
    expect(await exec('git', [...EffectArray.flatMap(config, value => ['-c', value]), ...args])).toMatchObject({
      code: 0,
    });
  };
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

  return {base, environment, exec, git, home, repo, sessionFiles, silent, stopWith, threadnote, write};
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
  'speaks once about an unchanged user of a shared literal, with the Claude payload and output',
  () =>
    withWorkspace(async ({git, home, repo, sessionFiles, silent, stopWith, threadnote, write}) => {
      const start = async (session: string) => {
        const payload = {session_id: session, cwd: repo, hook_event_name: 'SessionStart', source: 'startup'};
        expect(await threadnote(['session-start-hook', '--claude-payload'], JSON.stringify(payload))).toMatchObject({
          code: 0,
        });
      };
      const stop = (session: string, active = false) =>
        stopWith(JSON.stringify({session_id: session, cwd: repo, hook_event_name: 'Stop', stop_hook_active: active}));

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
        hookSpecificOutput: {hookEventName: 'Stop', additionalContext: expect.stringContaining(places)},
      });
      expect(spoken.stdout).not.toContain('code.replace');
      expect(await stop('session-a')).toEqual(silent);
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
        ['codex', await payload('codex-stop', {stop_hook_active: true})],
        ['cursor', await payload('cursor-stop', {loop_count: 1})],
        ['cursor', await payload('cursor-stop', {status: 'aborted'})],
        ['cursor', await payload('cursor-stop', {workspace_roots: []})],
      ] as const)
        expect(await hostStop(host, input)).toEqual(silent);
      // Cursor also runs the Claude entry of the user, with its own payload.
      expect(await stopWith(await payload('cursor-stop'))).toEqual(silent);
      expect(await sessionFiles('silent')).toEqual([]);

      const codex = await hostStop('codex', await payload('codex-stop'));
      expect(JSON.parse(codex.stdout)).toEqual({
        decision: 'block',
        reason: expect.stringContaining(places),
      });
      const cursor = await hostStop('cursor', await payload('cursor-stop'));
      expect(JSON.parse(cursor.stdout)).toEqual({followup_message: expect.stringContaining(places)});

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

/** Each default hook with a payload of its host. The Cursor hooks start outside the repository. */
const runDefaultHooks = async (
  {base, exec, repo, threadnote, write}: Awaited<ReturnType<typeof openWorkspace>>,
  check: (name: string) => Promise<void>,
) => {
  const session = {session_id: 'session-git', cwd: repo};
  const edit = {file_path: join(repo, 'src', 'asset.ts'), old_string: 'return', new_string: 'return  '};
  const runs: readonly (readonly [readonly string[], object])[] = [
    [['session-start-hook', '--claude-payload'], {hook_event_name: 'SessionStart', source: 'startup'}],
    [['code-brief-hook'], {hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: edit}],
    [
      ['test-run-hook'],
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        tool_input: {command: 'bun test src/asset.test.ts'},
        tool_response: {stdout: '1 pass\n0 fail\n', stderr: '', interrupted: false},
      },
    ],
    [['codex-resume-hook'], {hook_event_name: 'UserPromptSubmit', prompt: 'Continue the work on src/asset.ts'}],
    [['prefinish-hook'], {hook_event_name: 'Stop', stop_hook_active: false}],
    // Grok Build runs the Claude Code hooks, and can add a workspace root to a `cwd` in another repository.
    [
      ['session-start-hook', '--claude-payload'],
      {hook_event_name: 'SessionStart', session_id: 'session-root', source: 'startup', workspace_roots: [base]},
    ],
    [
      ['prefinish-hook'],
      {hook_event_name: 'Stop', session_id: 'session-root', stop_hook_active: false, workspace_roots: [base]},
    ],
    [['cursor-hook', 'sessionStart'], {hook_event_name: 'sessionStart', workspace_roots: [repo], cwd: undefined}],
  ];
  for (const [args, payload] of runs) {
    // Git writes the index, and then runs a Git hook, only for a file with a new time and the old content.
    await write('css.ts', user('css'));
    await write('asset.ts', `${asset('return `__FIX_ASSET__${id}__`;')}// ${EffectArray.join(args, ' ')}\n`);
    const input = JSON.stringify({...session, ...payload});
    const outside = ['-c', 'cd "$0" && exec "$@"', base, process.execPath, entry, ...args];
    const result = await ('workspace_roots' in payload ? exec('/bin/sh', outside, input) : threadnote(args, input));
    expect([args, result.code]).toEqual([args, 0]);
    await check(EffectArray.join(args, ' '));
  }
};

/** A program that writes its name to the log. */
const logProgram = async (file: string, log: string) => {
  await writeFile(file, `#!/bin/sh\necho "$0" >> '${log}'\n`);
  await chmod(file, 0o755);
  return file;
};

it(
  'starts no program that the repository configuration names, in any default hook',
  () =>
    withWorkspace(async workspace => {
      const {base, exec, git, threadnote} = workspace;
      const log = join(base, 'started.log');
      const hooks = join(base, 'git-hooks');
      await mkdir(hooks);
      await logProgram(join(hooks, 'post-index-change'), log);
      expect(await threadnote(['graph', 'index', '--no-vectors'])).toMatchObject({code: 0});
      await git('config', 'core.fsmonitor', await logProgram(join(base, 'fsmonitor'), log));
      await git('config', 'core.hooksPath', hooks);
      await writeFile(log, '');
      await runDefaultHooks(workspace, async name => expect([name, await readFile(log, 'utf8')]).toEqual([name, '']));

      // The same configuration is live for other Git commands.
      expect(await exec('git', ['status', '--short'])).toMatchObject({code: 0});
      expect(await readFile(log, 'utf8')).toContain('fsmonitor');
    }),
  240_000,
);

// `hook.` is the section `[hook ""]` and `hook` is the section `[hook]`. Git gives both the empty name.
for (const sections of [['hook.my.dotted hook', 'hook.'], ['hook']])
  it(
    `starts no Git hook from the repository configuration, in any default hook: ${EffectArray.join(sections, ', ')}`,
    context =>
      withWorkspace(async workspace => {
        const {base, exec, git, threadnote, write} = workspace;
        const log = join(base, 'started.log');
        expect(await threadnote(['graph', 'index', '--no-vectors'])).toMatchObject({code: 0});
        for (const [index, section] of sections.entries()) {
          await git('config', `${section}.command`, await logProgram(join(base, `configured-${index}`), log));
          await git('config', `${section}.event`, 'post-index-change');
        }
        await writeFile(log, '');
        await write('asset.ts', asset('return `__FIX_ASSET__${id}`;'));
        expect(await exec('git', ['status', '--short'])).toMatchObject({code: 0});
        // Git has these hooks since version 2.54.
        const started = await readFile(log, 'utf8');
        if (started === '') return context.skip();
        for (const index of sections.keys()) expect(started).toContain(`configured-${index}\n`);
        await writeFile(log, '');
        await runDefaultHooks(workspace, async name => expect([name, await readFile(log, 'utf8')]).toEqual([name, '']));
      }),
    240_000,
  );

it(
  'fetches no missing object of a partial clone, in any default hook',
  () =>
    withWorkspace(async workspace => {
      const {base, exec, git, repo, threadnote, write} = workspace;
      const log = join(base, 'fetched.log');
      expect(await threadnote(['graph', 'index', '--no-vectors'])).toMatchObject({code: 0});
      // Git reads the content of a deleted file to find out if a new file is its new name.
      await git('rm', '-q', '--cached', 'src/html.ts');
      await write('page.ts', `${user('html')}// renamed\n`);
      await git('add', 'src/page.ts');
      for (const file of ['asset', 'css', 'html']) {
        const blob = EffectString.trim((await exec('git', ['rev-parse', `HEAD:src/${file}.ts`])).stdout);
        await rm(join(repo, '.git', 'objects', EffectString.slice(0, 2)(blob), EffectString.slice(2)(blob)));
      }
      await git('config', 'remote.origin.url', `ext::${await logProgram(join(base, 'transport'), log)}`);
      await git('config', 'remote.origin.promisor', 'true');
      await git('config', 'protocol.ext.allow', 'always');
      await writeFile(log, '');
      await runDefaultHooks(workspace, async name => expect([name, await readFile(log, 'utf8')]).toEqual([name, '']));
      // A handoff has no protected environment, so its Git commands have their own protection, also from a submodule.
      await git('init', '-q', 'lib');
      await git('-C', 'lib', 'commit', '-q', '--allow-empty', '-m', 'lib');
      await git('add', 'lib');
      await git('-C', 'lib', 'config', 'core.fsmonitor', await logProgram(join(base, 'lib-monitor'), log));
      await writeFile(log, '');
      expect(
        await threadnote(['handoff', '--topic', 'partial-clone', '--task', 'Check a partial clone']),
      ).toMatchObject({code: 0});
      expect(await readFile(log, 'utf8')).toBe('');

      await exec('git', ['diff', '--stat', 'HEAD']);
      expect(await readFile(log, 'utf8')).toContain('transport');
      await exec('git', ['status', '--short']);
      expect(await readFile(log, 'utf8')).toContain('lib-monitor');
    }),
  240_000,
);
