import {spawn} from '@threadnote/testing/node-child-process';
import {mkdir, mkdtemp, readdir, rm, writeFile} from '@threadnote/testing/node-fs-promises';
import {tmpdir} from '@threadnote/testing/node-os';
import {delimiter, join} from '@threadnote/testing/node-path';
import {expect, it} from 'vitest';

const entry = join(process.cwd(), 'apps/threadnote/src/standalone.ts');

it.skipIf(process.platform === 'win32').each([
  [['pre-compact-hook'], ''],
  [['pre-compact-hook', '--dry-run'], ''],
  [['pre-compact-hook', '--source-agent-client', 'omp'], ''],
  [['cursor-hook', 'preCompact'], '{}\n'],
  [['cursor-hook', 'preCompact', '--dry-run'], '{}\n'],
])(
  'accepts %j from earlier settings and does nothing',
  async (args, stdout) => {
    const root = await mkdtemp(join(tmpdir(), 'threadnote-pre-compact-'));
    try {
      const bin = join(root, 'bin');
      const home = join(root, 'home');
      const threadnoteHome = join(root, 'threadnote-home');
      await Promise.all([mkdir(bin), mkdir(home)]);
      await writeFile(join(bin, 'git'), `#!/bin/sh\n: > '${join(root, 'git-started')}'\nexit 1\n`, {mode: 0o755});
      const child = spawn(process.execPath, [entry, ...args], {
        cwd: root,
        env: {
          ...process.env,
          HOME: home,
          PATH: `${bin}${delimiter}/usr/bin${delimiter}/bin`,
          THREADNOTE_AUTO_UPDATE: '0',
          THREADNOTE_HOME: threadnoteHome,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 20_000,
      });
      const output = {stdout: '', stderr: ''};
      child.stdout.on('data', chunk => (output.stdout += String(chunk)));
      child.stderr.on('data', chunk => (output.stderr += String(chunk)));
      // The host keeps stdin open, so the command must not wait for its end.
      child.stdin.write('{"hook_event_name":"PreCompact"}');
      const code = await new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('close', resolve);
      });
      expect({code, ...output}).toEqual({code: 0, stdout, stderr: ''});
      expect(await readdir(root)).not.toContain('git-started');
      // Each CLI process writes its own locks; memories are in `data`.
      expect(await readdir(threadnoteHome)).not.toContain('data');
    } finally {
      await rm(root, {recursive: true, force: true});
    }
  },
  45_000,
);
