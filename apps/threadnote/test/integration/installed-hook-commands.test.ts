import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {execFile} from '@threadnote/testing/node-child-process';
import {chmod, mkdtemp, rm, writeFile} from '@threadnote/testing/node-fs-promises';
import {tmpdir} from '@threadnote/testing/node-os';
import {delimiter, join} from '@threadnote/testing/node-path';
import {promisify} from '@threadnote/testing/node-util';
import {expect, it} from 'vitest';
import {withCodexHooks} from '../../src/codex/hooks.js';
import {withCursorHooks} from '../../src/cursor/hooks.js';
import {withClaudeCloudHook, withThreadnoteHooks} from '../../src/hooks.js';

const execute = promisify(execFile);

/** Each different command of a hook file. */
const commandsOf = (settings: object): string[] => {
  const commands: string[] = [];
  JSON.stringify(settings, (key, value: unknown) => {
    if (key === 'command' && typeof value === 'string') commands.push(value);
    return value;
  });
  return EffectArray.dedupe(commands);
};

it.skipIf(process.platform === 'win32')(
  'installs only commands that read the whole input and stay silent when Threadnote is missing or fails',
  async () => {
    const bin = await mkdtemp(join(tmpdir(), 'threadnote-installed-hooks-'));
    try {
      const claude = commandsOf(withThreadnoteHooks({}));
      const codex = commandsOf(withCodexHooks({}));
      const cursor = commandsOf(withCursorHooks({}, 'desktop'));
      expect([claude.length, codex.length, cursor.length]).toEqual([4, 3, 5]);
      expect(claude).toEqual(expect.arrayContaining(commandsOf(withClaudeCloudHook({}))));
      expect(cursor).toEqual(expect.arrayContaining(commandsOf(withCursorHooks({}, 'cloud'))));

      const run = async (command: string) => {
        const running = execute('/bin/sh', ['-c', `${command}\nstatus=$?; wc -c >&2; exit "$status"`], {
          env: {HOME: bin, PATH: `${bin}${delimiter}/usr/bin:/bin`},
        });
        // More than the size of a pipe. `wc` counts the bytes that the command did not read.
        running.child.stdin?.end(EffectString.repeat(300_000)('x'));
        const {stderr, stdout} = await running;
        return {stderr: EffectString.trim(stderr), stdout};
      };
      const threadnote = join(bin, 'threadnote');
      const install = async (script: string) => {
        await writeFile(threadnote, `#!/bin/sh\n${script}\n`);
        await chmod(threadnote, 0o755);
      };
      const isSilent = EffectString.includes('>/dev/null 2>&1');
      for (const command of [...claude, ...codex, ...cursor]) {
        // Cursor expects JSON from the two hooks that add context.
        const empty = EffectString.includes('out="{}"')(command) ? '{}' : '';
        await rm(threadnote, {force: true});
        expect(await run(command), command).toEqual({stderr: '0', stdout: empty});
        // An older version prints its help for an unknown command and does not read the input.
        await install('echo DESCRIPTION; echo unknown >&2; exit 1');
        expect(await run(command), command).toEqual({stderr: '0', stdout: empty});
        await install('cat >/dev/null');
        expect(await run(command), command).toEqual({stderr: '0', stdout: empty});
        await install(`cat >/dev/null; printf '%s\\n' '{"text":"it is $HOME \\n"}'`);
        expect(await run(command), command).toEqual({
          stderr: '0',
          stdout: isSilent(command) ? '' : '{"text":"it is $HOME \\n"}',
        });
      }
    } finally {
      await rm(bin, {recursive: true, force: true});
    }
  },
  60_000,
);
