import {spawn} from '@threadnote/testing/node-child-process';
import {mkdir, mkdtemp, readFile, readdir, realpath, rm} from '@threadnote/testing/node-fs-promises';
import {tmpdir} from '@threadnote/testing/node-os';
import {dirname, join} from '@threadnote/testing/node-path';
import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {isJsonObject} from '@threadnote/platform/json';
import {expect, it} from 'vitest';

const entry = join(process.cwd(), 'apps/threadnote/src/standalone.ts');
const fixtures = join(process.cwd(), 'apps/threadnote/test/fixtures/test-run-hook');

function run(args: readonly string[], input: string, environment: NodeJS.ProcessEnv, cwd: string) {
  return new Promise<{code: number | null; stdout: string; stderr: string}>((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], {cwd, env: environment, stdio: ['pipe', 'pipe', 'pipe']});
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => (stdout += String(chunk)));
    child.stderr.on('data', chunk => (stderr += String(chunk)));
    child.on('error', reject);
    child.on('close', code => resolve({code, stdout, stderr}));
    child.stdin.end(input);
  });
}

async function listFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry_ of await readdir(directory, {withFileTypes: true})) {
    const child = join(directory, entry_.name);
    if (entry_.isDirectory()) files.push(...(await listFiles(child)));
    else files.push(child);
  }
  return files;
}

it('marks the Claude session at SessionStart without changing its output, then captures a run silently', async () => {
  const base = await mkdtemp(join(tmpdir(), 'threadnote-test-run-cli-'));
  try {
    const repo = join(base, 'repo');
    await mkdir(join(repo, '.git'), {recursive: true});
    const canonicalRepo = await realpath(repo);
    const home = join(base, 'threadnote-home');
    const environment = {
      ...process.env,
      HOME: join(base, 'user-home'),
      USERPROFILE: join(base, 'user-home'),
      THREADNOTE_HOME: home,
      THREADNOTE_AUTO_UPDATE: '0',
      NO_COLOR: '1',
    };
    const sessionStart = JSON.stringify({
      session_id: '00000000-0000-4000-8000-000000000001',
      cwd: canonicalRepo,
      hook_event_name: 'SessionStart',
      source: 'startup',
    });

    const plain = await run(['session-start-hook'], sessionStart, environment, canonicalRepo);
    expect(plain.code).toBe(0);
    const marked = await run(['session-start-hook', '--claude-payload'], sessionStart, environment, canonicalRepo);
    expect(marked.code).toBe(0);
    expect(marked.stdout).toBe(plain.stdout);
    const markers = EffectArray.filter(await listFiles(join(home, 'test-runs')), file =>
      EffectString.endsWith('/boundary.json')(file),
    );
    expect(markers).toHaveLength(1);

    const payload: unknown = JSON.parse(await readFile(join(fixtures, 'claude-post-tool-use-bash.json'), 'utf8'));
    if (!isJsonObject(payload)) throw new Error('Invalid fixture.');
    const captured = await run(
      ['test-run-hook'],
      JSON.stringify({...payload, cwd: canonicalRepo}),
      environment,
      canonicalRepo,
    );
    expect(captured).toEqual({code: 0, stdout: '', stderr: ''});
    const records = EffectArray.filter(await listFiles(join(home, 'test-runs')), file =>
      EffectString.endsWith('.run.json')(file),
    );
    expect(records).toHaveLength(1);
    expect(dirname(records[0])).toBe(dirname(markers[0]));
  } finally {
    await rm(base, {recursive: true, force: true});
  }
}, 60_000);
