import {spawn} from '@threadnote/testing/node-child-process';
import {mkdir, mkdtemp, readdir, rm, writeFile} from '@threadnote/testing/node-fs-promises';
import {tmpdir} from '@threadnote/testing/node-os';
import {delimiter, join} from '@threadnote/testing/node-path';
import * as EffectString from 'effect/String';
import {expect, it} from 'vitest';

const entry = join(process.cwd(), 'apps/threadnote/src/standalone.ts');

const PAYLOAD = JSON.stringify({hook_event_name: 'PreCompact', text: EffectString.repeat(300_000)('x')});

/** Runs a hook as a host that keeps stdin open after a payload that does not fit in the pipe. */
const runHook = async (args: readonly string[]) => {
  const root = await mkdtemp(join(tmpdir(), 'threadnote-pre-compact-'));
  try {
    const bin = join(root, 'bin');
    const home = join(root, 'home');
    const threadnoteHome = join(root, 'threadnote-home');
    await Promise.all([mkdir(bin), mkdir(home)]);
    await writeFile(join(bin, 'git'), `#!/bin/sh\n: > '${join(root, 'git-started')}'\nexit 1\n`, {mode: 0o755});
    const payload = join(root, 'payload.json');
    await writeFile(payload, PAYLOAD);
    // A host can show an error for a hook that ends before it reads its input. `wc` counts the bytes that are left.
    // `cat` sends the payload at once, and then keeps the input open until the test ends stdin.
    const script = 'cat "$0" - | { "$@"; code=$?; echo ended >&2; wc -c >&2; exit $code; }';
    const child = spawn('/bin/sh', ['-c', script, payload, process.execPath, entry, ...args], {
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
    child.stderr.on('data', chunk => {
      output.stderr += String(chunk);
      // Only `wc` gets the end of the input.
      if (EffectString.includes('ended')(output.stderr)) child.stdin.end();
    });
    const code = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', resolve);
    });
    const [stderr, left = 'unknown'] = EffectString.split('ended')(output.stderr);
    return {
      result: {code, left: EffectString.trim(left), stderr, stdout: output.stdout},
      startedGit: (await readdir(root)).includes('git-started'),
      // Each CLI process writes its own locks; memories are in `data`.
      wroteMemories: (await readdir(threadnoteHome)).includes('data'),
    };
  } finally {
    await rm(root, {recursive: true, force: true});
  }
};

it.skipIf(process.platform === 'win32').each([
  [['pre-compact-hook'], ''],
  [['pre-compact-hook', '--dry-run'], ''],
  [['pre-compact-hook', '--source-agent-client', 'omp'], ''],
  [['cursor-hook', 'preCompact'], '{}\n'],
  [['cursor-hook', 'preCompact', '--dry-run'], '{}\n'],
])(
  'accepts %j from earlier settings and only reads its input',
  async (args, stdout) => {
    expect(await runHook(args)).toEqual({
      result: {code: 0, left: '0', stderr: '', stdout},
      startedGit: false,
      wroteMemories: false,
    });
  },
  45_000,
);

// A dry run of the session start starts no worker that writes after the test.
it
  .skipIf(process.platform === 'win32')
  .each([[['session-start-hook', '--dry-run']], [['codex-resume-hook']], [['test-run-hook']], [['prefinish-hook']]])(
  'reads the input of %j and does not wait for its end',
  async args => {
    expect((await runHook(args)).result).toMatchObject({code: 0, left: '0', stderr: ''});
  },
  45_000,
);
