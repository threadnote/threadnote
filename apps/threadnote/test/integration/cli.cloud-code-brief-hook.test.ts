import {execFile} from '@threadnote/testing/node-child-process';
import {chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from '@threadnote/testing/node-fs-promises';
import {tmpdir} from '@threadnote/testing/node-os';
import {delimiter, join} from '@threadnote/testing/node-path';
import {promisify} from '@threadnote/testing/node-util';
import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {expect, it} from 'vitest';
import {
  HOOK_CODE_BRIEF_COMMAND,
  HOOK_CURSOR_CODE_BRIEF_COMMAND,
  HOOK_PREFINISH_COMMAND,
  HOOK_TEST_RUN_COMMAND,
} from '../../src/constants.js';

const execute = promisify(execFile);
const ENTRY = join(process.cwd(), 'apps', 'threadnote', 'src', 'standalone.ts');
const FIXTURES = join(process.cwd(), 'apps', 'threadnote', 'test', 'fixtures', 'edit-note-hook');
const SLOW_TIME_LIMITS = join(process.cwd(), 'apps', 'threadnote', 'test', 'helpers', 'slow-time-limits.ts');
const ORIGIN = 'https://github.com/example/app.git';

it.skipIf(process.platform === 'win32')(
  'shows the note of a share once from the committed hooks of a repository on a cloud machine',
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'threadnote-cloud-note-')));
    const laptop = join(root, 'laptop');
    const cloud = join(root, 'cloud');
    const share = join(root, 'share.git');
    const bin = join(root, 'bin');
    const environment = (home: string): NodeJS.ProcessEnv => ({
      ...process.env,
      BUN_OPTIONS: `--preload=${SLOW_TIME_LIMITS}`,
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_AUTHOR_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      HOME: join(root, home),
      NO_COLOR: '1',
      PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
      THREADNOTE_AGENT_ID: undefined,
      THREADNOTE_CODE_GRAPH: 'off',
      THREADNOTE_HOME: join(root, home, '.threadnote'),
      THREADNOTE_USER: undefined,
    });
    const git = (cwd: string, ...args: readonly string[]) =>
      execute('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {
        cwd,
        env: environment('laptop-home'),
      });
    const threadnote = async (home: string, cwd: string, ...args: readonly string[]) =>
      (await execute(process.execPath, [ENTRY, ...args], {cwd, env: environment(home)})).stdout;
    /** Runs a hook command as the host does: Claude Code writes to stdin, and Grok Build appends a heredoc. */
    const run = async (home: string, command: string, payload: unknown, path?: string) => {
      const text = JSON.stringify(payload);
      const isGrokBuild = EffectString.includes('conversation_id')(text);
      const script = isGrokBuild ? `${command} <<'CURSOR_HOOK_EOF'\n${text}\nCURSOR_HOOK_EOF` : command;
      const running = execute('/bin/sh', ['-c', script], {
        cwd: cloud,
        env: {...environment(home), ...(path === undefined ? {} : {PATH: path})},
      });
      running.child.stdin?.end(isGrokBuild ? '' : text);
      return (await running).stdout;
    };
    try {
      await Promise.all(
        EffectArray.map([join(laptop, 'src'), bin, join(root, 'laptop-home')], path => mkdir(path, {recursive: true})),
      );
      await writeFile(join(bin, 'threadnote'), `#!/bin/sh\nexec '${process.execPath}' '${ENTRY}' "$@"\n`);
      await chmod(join(bin, 'threadnote'), 0o755);
      await git(root, 'init', '--quiet', '--bare', '--initial-branch=main', share);
      await writeFile(join(laptop, 'src', 'a.ts'), 'export const value = 1;\n');
      await git(laptop, 'init', '--quiet', '--initial-branch=main');
      await git(laptop, 'add', '.');
      await git(laptop, 'commit', '--quiet', '--message', 'Add value');
      await git(root, 'clone', '--quiet', laptop, cloud);
      for (const checkout of [laptop, cloud]) await git(checkout, 'config', 'remote.origin.url', ORIGIN);

      await threadnote('laptop-home', laptop, 'share', 'init', share, '--team', 'team');
      const note = ['--project', 'app', '--topic', 'value', '--code-ref', 'src/a.ts', '--require-current-code-refs'];
      const text = 'Applies to: edits to a.ts\nInvariant: the value is one\nVerify: read the file';
      const stored = await threadnote('laptop-home', laptop, 'remember', '--cwd', laptop, ...note, '--text', text);
      const address = /threadnote:\/\/\S+/u.exec(stored)?.[0] ?? '';
      await threadnote('laptop-home', laptop, 'share', 'publish', address, '--team', 'team');

      const target = ['--target', 'cloud', '--project', cloud, '--apply'];
      for (const agent of ['claude', 'cursor'])
        await threadnote('laptop-home', laptop, 'install-hooks', agent, ...target);
      const claudeFile = JSON.parse(await readFile(join(cloud, '.claude', 'settings.json'), 'utf8'));
      const cursorFile = JSON.parse(await readFile(join(cloud, '.cursor', 'hooks.json'), 'utf8'));
      const claudeCommand: string = claudeFile.hooks.PreToolUse[0].hooks[0].command;
      const cursorCommand: string = cursorFile.hooks.postToolUse[0].command;

      // The commands that prepare the cloud machine. The first one is for Claude Code, the second one for Grok Build.
      for (const home of ['claude-home', 'grok-home']) await mkdir(join(root, home));
      await threadnote('claude-home', cloud, 'share', 'init', share, '--team', 'team', '--read-only');
      const identity = ['--user', 'cursor-cloud', '--agent-id', 'cursor-cloud', '--no-dev-skills'];
      const bootstrap = ['cloud', 'cursor', 'bootstrap', '--remote', share, '--team', 'team', ...identity];
      await threadnote('grok-home', cloud, ...bootstrap);

      const claude = {
        cwd: cloud,
        hook_event_name: 'PreToolUse',
        session_id: 'session',
        tool_input: {file_path: join(cloud, 'src', 'a.ts')},
        tool_name: 'Read',
      };
      const fixture = await readFile(join(FIXTURES, 'grok-post-tool-use-read.json'), 'utf8');
      const grok = JSON.parse(EffectString.replaceAll('/repo', cloud)(fixture));
      const hosts = [
        {
          command: claudeCommand,
          empty: '',
          home: 'claude-home',
          key: 'session_id',
          payload: claude,
          user: HOOK_CODE_BRIEF_COMMAND,
        },
        {
          command: cursorCommand,
          empty: '{}',
          home: 'grok-home',
          key: 'conversation_id',
          payload: grok,
          user: HOOK_CURSOR_CODE_BRIEF_COMMAND,
        },
      ];
      // With another origin address, the file has no link to the note.
      await git(cloud, 'config', 'remote.origin.url', 'http://127.0.0.1:1/git/example/app');
      expect(await run('claude-home', claudeCommand, {...claude, session_id: 'other-origin'})).toBe('');
      await git(cloud, 'config', 'remote.origin.url', ORIGIN);
      // Claude Code shows an error for a hook that ends before it reads its input. `wc` counts the bytes that are left of
      // a payload that does not fit in the pipe, on a machine without Threadnote.
      const large = {
        ...claude,
        tool_input: {...claude.tool_input, content: EffectString.repeat(300_000)('x')},
        tool_name: 'Write',
      };
      for (const command of [claudeCommand, HOOK_TEST_RUN_COMMAND, HOOK_PREFINISH_COMMAND])
        expect(await run('claude-home', `(${command}) && wc -c`, large, '/usr/bin:/bin')).toMatch(/^\s*0\s*$/u);
      for (const {command, empty, home, key, payload, user} of hosts) {
        // Without Threadnote, the command must not fail.
        expect(await run(home, command, payload, '/usr/bin:/bin')).toBe(empty);
        expect(await run(home, command, {...payload, [key]: 'repository-hook'})).toContain(
          '> Invariant: the value is one',
        );
        // The user hook and the repository hook start at the same time.
        const outputs = await Promise.all([run(home, command, payload), run(home, user, payload)]);
        const [text, ...others] = EffectArray.filter(outputs, output => output !== empty);
        expect(others).toEqual([]);
        expect(JSON.stringify(JSON.parse(text))).toContain('> Invariant: the value is one');
        expect(await run(home, command, payload)).toBe(empty);
      }
    } finally {
      await rm(root, {recursive: true, force: true});
    }
  },
  180_000,
);
