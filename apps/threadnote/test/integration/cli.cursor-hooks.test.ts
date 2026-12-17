import {loadRecallIndexData} from '@threadnote/recall/index';
import {runEffect} from '../helpers/effect-runtime.js';
import {Array as EffectArray} from 'effect';
import {execFile} from '@threadnote/testing/node-child-process';
import {chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile} from '@threadnote/testing/node-fs-promises';
import {tmpdir} from '@threadnote/testing/node-os';
import {delimiter, join} from '@threadnote/testing/node-path';
import {promisify} from '@threadnote/testing/node-util';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {expect, it} from 'vitest';
import {withCursorHooks} from '../../src/cursor/hooks.js';

const execute = promisify(execFile);
const entry = join(process.cwd(), 'apps/threadnote/src/standalone.ts');

it('runs the actual Cursor CLI protocol from a user-hook cwd, recalls the payload repo, and stores a Cursor snapshot', async () => {
  const root = await mkdtemp(join(tmpdir(), 'threadnote-cursor-cli-'));
  try {
    const home = join(root, 'threadnote-home');
    const userHookCwd = join(root, 'user-home', '.cursor');
    const repo = join(root, 'cursor-hook-workspace');
    await mkdir(userHookCwd, {recursive: true});
    await mkdir(home, {recursive: true});
    await execute('git', ['init', '--initial-branch=cursor-smoke', repo]);
    // Prevent the hook's optional update banner from needing the network.
    await writeFile(
      join(home, '.update-state.json'),
      JSON.stringify({version: 3, channel: 'latest', checkedAt: new Date().toISOString(), latestVersion: '0.0.0'}),
    );
    const memoryRoot = join(home, 'data/local/user/local/memories/handoffs/active/cursor-hook-workspace');
    await mkdir(memoryRoot, {recursive: true});
    await writeFile(
      join(memoryRoot, 'current.md'),
      EffectArray.join(
        [
          'MEMORY',
          'kind: handoff',
          'status: active',
          'project: cursor-hook-workspace',
          'topic: current',
          'source_agent_client: test',
          'timestamp: 2026-09-08T00:00:00.000Z',
          'memory_id: tn_cursor_hook_cli_seed',
          '',
          'Current branch latest handoff for cursor-hook-workspace.',
        ],
        '\n',
      ),
    );
    const payload = {
      conversation_id: 'cursor-conversation',
      workspace_roots: [repo],
      transcript_path: join(root, 'must-not-parse.txt'),
    };
    await writeFile(payload.transcript_path, 'This text is deliberately outside the managed snapshot.');
    const env = {
      ...process.env,
      HOME: join(root, 'user-home'),
      USERPROFILE: join(root, 'user-home'),
      THREADNOTE_HOME: home,
      THREADNOTE_USER: 'local',
      THREADNOTE_CALLER_CWD: userHookCwd,
      THREADNOTE_AUTO_UPDATE: '0',
      NO_COLOR: '1',
    };
    const run = (args: string[]) =>
      new Promise<{stdout: string; stderr: string}>((resolve, reject) => {
        const child = execFile(
          process.execPath,
          [entry, ...args],
          {cwd: userHookCwd, env, timeout: 20_000},
          (error, stdout, stderr) => {
            if (error) reject(error);
            else resolve({stdout, stderr});
          },
        );
        child.stdin!.end(JSON.stringify(payload));
      });
    await writeFile(join(home, 'seed-manifest.yaml'), 'version: 1\nprojects: []\n');
    await runEffect(
      loadRecallIndexData(
        {account: 'local', user: 'local', agentContextHome: home, manifestPath: join(home, 'seed-manifest.yaml')},
        {includeInactive: false},
      ),
    );
    const session = await run(['cursor-hook', 'sessionStart']);
    const response = JSON.parse(session.stdout);
    expect(response.additional_context).toContain('unread context queue for cursor-hook-workspace');
    expect(response.additional_context).toContain(
      'threadnote://user/local/memories/handoffs/active/cursor-hook-workspace/current.md',
    );
    expect(JSON.parse((await run(['cursor-hook', 'preCompact', '--dry-run'])).stdout)).toEqual({});
    expect(await readdir(memoryRoot)).toEqual(['current.md']);
    expect(JSON.parse((await run(['cursor-hook', 'preCompact'])).stdout)).toEqual({});
    const snapshotNames = EffectArray.filter(await readdir(memoryRoot), name => name !== 'current.md');
    expect(snapshotNames).toHaveLength(1);
    const snapshot = await readFile(join(memoryRoot, snapshotNames[0]), 'utf8');
    expect(snapshot).toContain('source_agent_client: cursor');
    expect(snapshot).toContain('session_id: cursor-conversation');
    expect(snapshot).toContain('Auto-snapshot captured at Cursor preCompact');
    expect(snapshot).not.toContain('deliberately outside');
  } finally {
    await rm(root, {recursive: true, force: true});
  }
}, 45_000);

it.skipIf(process.platform === 'win32')(
  'gives each managed command the payload that Cursor appends to its text',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'threadnote-cursor-heredoc-'));
    try {
      const received = join(root, 'received');
      const bin = join(root, 'threadnote');
      await writeFile(bin, '#!/bin/sh\ncat > "$RECEIVED"\nexit "$STATUS"\n');
      await chmod(bin, 0o755);
      const {hooks} = withCursorHooks({}, 'desktop');
      const commands = EffectArray.flatMap(EffectRecord.values(hooks ?? {}), (entries: readonly {command: string}[]) =>
        EffectArray.map(entries, entry => entry.command),
      );
      expect(commands).toHaveLength(6);
      const payload = '{"prompt":"it\'s $HOME `x`"}';
      for (const command of commands) {
        // Cursor writes nothing to stdin.
        const run = (status: string) => {
          const running = execute('sh', ['-c', `${command} <<'CURSOR_HOOK_EOF'\n${payload}\nCURSOR_HOOK_EOF`], {
            env: {
              ...process.env,
              PATH: `${root}${delimiter}${process.env.PATH ?? ''}`,
              RECEIVED: received,
              STATUS: status,
            },
          });
          running.child.stdin?.end();
          return running;
        };
        await rm(received, {force: true});
        await run('0');
        expect(await readFile(received, 'utf8'), command).toBe(`${payload}\n`);
        // The recall and snapshot entries show an error to the user; the others fail open.
        if (!EffectString.startsWith('threadnote cursor-hook ')(command)) await run('1');
      }
    } finally {
      await rm(root, {recursive: true, force: true});
    }
  },
);

it.skipIf(process.platform === 'win32')(
  'adds the hooks of an installed agent, and not for a preview, a project or an opt-out',
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'threadnote-cursor-default-hooks-')));
    try {
      const user = join(root, 'user');
      const bin = join(root, 'bin');
      const project = join(root, 'project');
      const hooks = join(user, '.cursor', 'hooks.json');
      await Promise.all([mkdir(user), mkdir(bin), mkdir(project)]);
      const launcher = join(bin, 'threadnote-mcp-server');
      await writeFile(launcher, '#!/bin/sh\necho "Threadnote MCP stdio server"\n');
      await chmod(launcher, 0o755);
      const env = {
        ...process.env,
        HOME: user,
        NO_COLOR: '1',
        THREADNOTE_AUTO_UPDATE: '0',
        THREADNOTE_BIN_DIR: bin,
        THREADNOTE_HOME: join(user, '.threadnote'),
        THREADNOTE_INSTALL_ROOT: join(root, 'install'),
      };
      const install = async (...args: string[]) =>
        (
          await execute(process.execPath, [entry, 'mcp-install', 'cursor', ...args], {
            cwd: project,
            env,
            timeout: 20_000,
          })
        ).stdout;
      expect(await install()).toContain('Would add Threadnote hooks for cursor');
      await install('--project', project, '--apply');
      expect(await install('--no-hooks', '--apply')).toContain('threadnote install-hooks cursor --apply');
      await expect(readFile(hooks)).rejects.toMatchObject({code: 'ENOENT'});
      await rm(join(user, '.threadnote', 'integrations', 'hooks.json'));
      await install('--apply');
      expect(JSON.parse(await readFile(hooks, 'utf8'))).toEqual(withCursorHooks({}, 'desktop'));
      const status = await execute(process.execPath, [entry, 'update', '--status'], {env, timeout: 20_000});
      expect(status.stdout).toContain('threadnote install-hooks cursor --remove --apply');
    } finally {
      await rm(root, {recursive: true, force: true});
    }
  },
  90_000,
);
