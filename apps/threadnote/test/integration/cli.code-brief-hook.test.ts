import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {execFile} from '@threadnote/testing/node-child-process';
import {mkdir, mkdtemp, readdir, readFile, rm, writeFile} from '@threadnote/testing/node-fs-promises';
import {tmpdir} from '@threadnote/testing/node-os';
import {join} from '@threadnote/testing/node-path';
import {promisify} from '@threadnote/testing/node-util';
import * as EffectArray from 'effect/Array';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {expect, it} from 'vitest';

const REJECTION = 'Do not rename the key';
const SLOW_TIME_LIMITS = join(process.cwd(), 'apps', 'threadnote', 'test', 'helpers', 'slow-time-limits.ts');
const TEST_COMMAND = 'bun test src/subject.test.ts';
const execFilePromise = promisify(execFile);

it('delivers a cited action card for an existing Edit file and stays silent for new or outside files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'threadnote-code-brief-hook-'));
  const repository = join(root, 'repository');
  const home = join(root, 'home');
  const source = join(repository, 'src', 'subject.ts');
  const environment = {THREADNOTE_HOME: home, THREADNOTE_USER: 'local'};
  try {
    await mkdir(join(repository, 'src'), {recursive: true});
    await writeFile(join(repository, 'package.json'), '{"name":"code-brief-hook-fixture"}\n');
    await writeFile(source, 'export const subject = 1;\n');
    await writeFile(join(root, 'outside.ts'), 'export const outside = true;\n');
    await execFilePromise('git', ['init', '--quiet'], {cwd: repository});
    await execFilePromise('git', ['config', 'user.email', 'threadnote@example.test'], {cwd: repository});
    await execFilePromise('git', ['config', 'user.name', 'Threadnote Test'], {cwd: repository});
    await execFilePromise('git', ['add', '.'], {cwd: repository});
    await execFilePromise('git', ['commit', '--quiet', '--message', 'fixture'], {cwd: repository});
    await runCli(['graph', 'index', '--cwd', repository, '--no-vectors', '--json'], environment);
    await runCli(
      [
        'remember',
        '--project',
        'repository',
        '--topic',
        'stable-subject',
        '--code-ref',
        'src/subject.ts',
        '--require-current-code-refs',
        '--text',
        'Applies to: edits to subject.ts\nInvariant: keep the stable value\nAvoid: resetting the identity\nVerify: run the focused test',
      ],
      environment,
      repository,
    );

    const delivered = await runHook(repository, environment, {
      cwd: repository,
      tool_name: 'Edit',
      tool_input: {file_path: source, old_string: 'subject = 1', new_string: 'subject = 2'},
    });
    expect(delivered.exitCode).toBe(0);
    expect(delivered.stderr).toBe('');
    const output: unknown = JSON.parse(delivered.stdout);
    if (!isCitedPreToolUseOutput(output)) throw new Error('The hook did not return its cited PreToolUse context.');
    expect(output.hookSpecificOutput.hookEventName).toBe('PreToolUse');
    expect(output.hookSpecificOutput.additionalContext).toContain('Invariant: keep the stable value');
    expect(output.hookSpecificOutput.additionalContext).toContain('Avoid: resetting the identity');

    // A verified outcome comes before a newer note, in the hook and in the pre-finish check.
    const session = {session_id: 'session', cwd: repository};
    await runHook(repository, environment, {...session, hook_event_name: 'SessionStart'}, [
      'session-start-hook',
      '--claude-payload',
    ]);
    const run = {
      ...session,
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: {command: TEST_COMMAND},
      tool_response: {stdout: '', stderr: '', interrupted: false},
    };
    await runHook(repository, environment, run, ['test-run-hook']);
    expect(await rememberOutcome('claude-code', environment, repository, 'z-fenced-subject')).toMatchObject({
      outcome: {status: 'verified'},
    });
    // Another agent that a Claude Code shell started inherits the session id.
    expect(await rememberOutcome('codex-mcp-client', environment, repository, 'z-inherited')).toMatchObject({
      outcome: {status: 'reported'},
    });
    await runCli(
      [
        ...['remember', '--project', 'repository', '--topic', 'newer-note', '--code-ref', 'src/subject.ts'],
        ...['--require-current-code-refs', '--text', 'Applies to: edits to subject.ts\nInvariant: newer note'],
      ],
      environment,
      repository,
    );
    const ordered = await runHook(repository, environment, {
      cwd: repository,
      tool_name: 'Edit',
      tool_input: {file_path: source, old_string: 'subject = 1', new_string: 'subject = 2'},
    });
    const withOutcome: unknown = JSON.parse(ordered.stdout);
    if (!isCitedPreToolUseOutput(withOutcome)) throw new Error('The hook did not return the outcome memory.');
    const [, first, second] = EffectString.split('\n- ')(withOutcome.hookSpecificOutput.additionalContext);
    expect(first).toContain('Recorded outcome: succeeded; verified');
    expect(second).not.toContain('; verified');

    await writeFile(source, 'export const subject = 2;\n');
    const prefinish = await runCli(['context', 'prefinish', '--cwd', repository, '--json'], environment, repository);
    expect(JSON.parse(prefinish.stdout)).toMatchObject({
      memories: {
        total: 4,
        entries: [
          {uri: expect.stringContaining('z-fenced-subject'), outcome: 'verified'},
          {uri: expect.stringContaining('z-inherited'), outcome: 'reported'},
          {uri: expect.stringContaining('newer-note')},
          {uri: expect.stringContaining('stable-subject')},
        ],
      },
    });

    for (const filePath of [join(repository, 'src', 'new.ts'), join(root, 'outside.ts')]) {
      const ignored = await runHook(repository, environment, {
        cwd: repository,
        tool_name: 'Write',
        tool_input: {file_path: filePath, content: 'export const value = 2;'},
      });
      expect(ignored.exitCode).toBe(0);
      expect(ignored.stdout).toBe('');
      expect(ignored.stderr).toBe('');
    }
  } finally {
    await rm(root, {force: true, recursive: true});
  }
}, 120_000);

/** The graph is off by default; vitest.config.ts turns it on for the other tests. */
it('shows failed memories, then current ones, then decisions with a changed file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'threadnote-code-brief-failed-'));
  const repository = join(root, 'repository');
  const source = join(repository, 'src', 'subject.ts');
  const other = join(repository, 'src', 'other.ts');
  const environment = {THREADNOTE_CODE_GRAPH: 'off', THREADNOTE_HOME: join(root, 'home'), THREADNOTE_USER: 'local'};
  const record = (topic: string, result: 'failed' | 'succeeded' | undefined, codeRefs: readonly string[]) =>
    rememberOutcome('codex-mcp-client', environment, repository, topic, {
      codeRefs,
      result,
      text: result === 'failed' ? `${REJECTION}, because readers cache the old key.` : `The ${topic} memory fences it.`,
    });
  const context = async () => {
    const delivered = await runHook(repository, environment, {
      cwd: repository,
      tool_name: 'Edit',
      tool_input: {file_path: source, old_string: 'subject', new_string: 'subject'},
    });
    const output: unknown = JSON.parse(delivered.stdout);
    if (!isCitedPreToolUseOutput(output)) throw new Error('The hook did not return its cited PreToolUse context.');
    return output.hookSpecificOutput.additionalContext;
  };
  const note = 'This file changed since the memory was recorded.';
  const otherNote = 'Another file linked to this memory changed';
  try {
    await mkdir(join(repository, 'src'), {recursive: true});
    await writeFile(source, 'export const subject = 1;\n');
    await writeFile(other, 'export const other = 1;\n');
    await execFilePromise('git', ['init', '--quiet'], {cwd: repository});
    await execFilePromise('git', ['config', 'user.email', 'threadnote@example.test'], {cwd: repository});
    await execFilePromise('git', ['config', 'user.name', 'Threadnote Test'], {cwd: repository});
    await execFilePromise('git', ['add', '.'], {cwd: repository});
    await execFilePromise('git', ['commit', '--quiet', '--message', 'fixture'], {cwd: repository});
    // Without a failed memory, a decision stays visible with a label after a linked file changes.
    await record('two-files', undefined, ['src/subject.ts', 'src/other.ts']);
    expect(await context()).not.toContain(' changed');
    await writeFile(other, 'export const other = 2;\n');
    expect(await context()).toContain(otherNote);
    await writeFile(source, 'export const subject = 2;\n');
    const bothChanged = await context();
    expect(bothChanged).toContain(note);
    expect(bothChanged).not.toContain(otherNote);
    await writeFile(source, 'export const subject = 1;\n');
    await writeFile(other, 'export const other = 1;\n');

    await record('zz-rejected', 'failed', ['src/subject.ts', 'src/other.ts']);
    await record('old-success', 'succeeded', ['src/subject.ts']);
    await record('old-note', undefined, ['src/subject.ts']);

    await writeFile(other, 'export const other = 2;\n');
    const otherChanged = await context();
    expect(otherChanged).toContain(REJECTION);
    expect(otherChanged).not.toContain(note);

    await writeFile(other, 'export const other = 1;\n');
    await writeFile(source, 'export const subject = 2;\n');
    const changed = await context();
    expect(changed).toContain(REJECTION);
    expect(changed).toContain(note);
    const [, , changedSecond] = EffectString.split('\n- ')(changed);
    expect(changedSecond).toContain('old-success');
    expect(changedSecond).toContain(note);

    // One current note comes before the changed decisions, also before the changed one with an outcome.
    await record('current-note', undefined, ['src/subject.ts']);
    const [, , currentSecond] = EffectString.split('\n- ')(await context());
    expect(currentSecond).toContain('current-note');
    expect(currentSecond).not.toContain(note);

    for (const topic of ['current-one', 'current-two', 'current-three']) {
      await record(topic, 'succeeded', ['src/subject.ts']);
    }
    const crowded = await context();
    const [, first, second] = EffectString.split('\n- ')(crowded);
    expect(first).toContain(REJECTION);
    expect(first).toContain(note);
    expect(second).toContain('Recorded outcome: succeeded');
    expect(second).not.toContain(note);

    // A revert shows without any cited memory.
    await writeFile(join(repository, 'src', 'plain.ts'), 'export const plain = 1;\n');
    await execFilePromise('git', ['add', 'src/plain.ts'], {cwd: repository});
    await execFilePromise(
      'git',
      [
        ...['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null'],
        ...['commit', '--quiet', '--message', 'Revert "feat: plain"'],
      ],
      {cwd: repository},
    );
    const reverted = await runHook(repository, environment, {
      cwd: repository,
      tool_name: 'Edit',
      tool_input: {file_path: join(repository, 'src', 'plain.ts'), old_string: 'plain', new_string: 'plain'},
    });
    const revertOutput: unknown = JSON.parse(reverted.stdout);
    if (!isCitedPreToolUseOutput(revertOutput)) throw new Error('The hook did not return the revert.');
    expect(revertOutput.hookSpecificOutput.additionalContext).toContain('Revert "feat: plain"');
  } finally {
    await rm(root, {force: true, recursive: true});
  }
}, 180_000);

it('follows a function link while the graph is off and refuses a name that is not in the file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'threadnote-function-link-'));
  const repository = join(root, 'repository');
  const home = join(root, 'home');
  const source = join(repository, 'src', 'subject.ts');
  const environment = {THREADNOTE_CODE_GRAPH: 'off', THREADNOTE_HOME: home, THREADNOTE_USER: 'local'};
  const method = 'class Subject {\n  fence(): number {\n    return 1;\n  }\n}\n';
  const other = 'export function other(): number {\n  return 2;\n}\n';
  const note = 'This file changed since the memory was recorded.';
  const context = async (file = source) => {
    const delivered = await runHook(repository, environment, {
      cwd: repository,
      tool_name: 'Edit',
      tool_input: {file_path: file, old_string: 'a', new_string: 'a'},
    });
    const output: unknown = JSON.parse(delivered.stdout);
    if (!isCitedPreToolUseOutput(output)) throw new Error('The hook did not return its cited PreToolUse context.');
    return output.hookSpecificOutput.additionalContext;
  };
  const memories = async () => {
    const files = await readdir(home, {recursive: true});
    return EffectArray.filter(files, file => /memories.*\.md$/u.test(file)).sort();
  };
  try {
    await mkdir(join(repository, 'src'), {recursive: true});
    await writeFile(source, `${method}${other}`);
    await writeFile(join(repository, 'src', 'a#b.ts'), 'export const real = 1;\n');
    await writeFile(join(repository, 'src', 'tool.py'), 'def run():\n    log()\n');
    await execFilePromise('git', ['init', '--quiet'], {cwd: repository});
    await execFilePromise('git', ['config', 'user.email', 'threadnote@example.test'], {cwd: repository});
    await execFilePromise('git', ['config', 'user.name', 'Threadnote Test'], {cwd: repository});
    await execFilePromise('git', ['add', '.'], {cwd: repository});
    await execFilePromise('git', ['commit', '--quiet', '--message', 'fixture'], {cwd: repository});

    // The default policy of a private save drops an unresolved path. It must not drop a name.
    for (const [codeGraph, name, reason] of [
      ['off', 'absent', 'the file has no such declaration'],
      ['on', 'other', 'this save can cite only whole files'],
    ]) {
      const refused = await callMcp(
        'codex-mcp-client',
        {...environment, THREADNOTE_CODE_GRAPH: codeGraph},
        repository,
        'remember_context',
        {
          callerCwd: repository,
          codeRefs: ['src/subject.ts', `src/subject.ts#${name}`],
          project: 'repository',
          text: 'A note.',
          topic: 'refused',
        },
      );
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.content)).toContain(`Cannot cite src/subject.ts#${name}: ${reason}`);
    }
    await expect(
      runCli(
        [
          ...['remember', '--project', 'repository', '--topic', 'refused-cli', '--text', 'A note.'],
          ...['--code-ref', 'src/subject.ts#absent'],
        ],
        environment,
        repository,
      ),
    ).rejects.toMatchObject({stderr: expect.stringContaining('Cite the file path src/subject.ts instead.')});
    expect(await memories()).toEqual([]);
    const pending = EffectArray.filter(await readdir(home, {recursive: true}), file => /anchor.*\.json$/u.test(file));
    expect(pending).toEqual([]);

    await rememberOutcome('codex-mcp-client', environment, repository, 'fence-method', {
      codeRefs: ['src/subject.ts#Subject.fence'],
    });
    await rememberOutcome('codex-mcp-client', environment, repository, 'python-function', {
      codeRefs: ['src/tool.py#run'],
    });
    await runCli(
      [
        ...['handoff', '--project', 'repository', '--topic', 'tool', '--task', 'Change the tool'],
        ...['--code-ref', 'src/tool.py#run'],
      ],
      environment,
      repository,
    );
    await runCli(
      [
        ...['remember', '--project', 'repository', '--topic', 'real-file', '--code-ref', 'src/a#b.ts'],
        ...['--text', 'Applies to: the file\nInvariant: keep the real file'],
      ],
      environment,
      repository,
    );
    const stored = await memories();
    expect(stored).toHaveLength(4);
    const texts = await Promise.all(EffectArray.map(stored, file => readFile(join(home, file), 'utf8')));
    expect(EffectArray.filter(texts, EffectString.includes('"kind":"symbol"'))).toHaveLength(3);
    expect(EffectArray.filter(await readdir(home, {recursive: true}), file => /graph.*\.sqlite/u.test(file))).toEqual(
      [],
    );

    const first = await context();
    expect(first).toContain('Invariant: fence the subject');
    expect(first).not.toContain(note);
    for (const edited of [
      `// Above.\n${method}${other}`,
      `${method}${other}// Below.\n`,
      `${method}${EffectString.replace('return 2', 'return 3')(other)}`,
    ]) {
      await writeFile(source, edited);
      expect(await context()).toBe(first);
    }
    await writeFile(source, `// Above.\n${EffectString.replace('return 1', 'return 4')(method)}${other}`);
    expect(await context()).toContain(note);
    // A new last line has no closing character before it.
    const tool = join(repository, 'src', 'tool.py');
    expect(await context(tool)).not.toContain(note);
    await writeFile(tool, 'def run():\n    log()\n    send()\n');
    expect(await context(tool)).toContain(note);
    expect(await context(join(repository, 'src', 'a#b.ts'))).toContain('Invariant: keep the real file');

    // A read with a name finds the memories of the file.
    const brief = async (ref: string) => {
      const {stdout} = await runCli(
        ['context', 'brief', '--cwd', repository, '--code-ref', ref, '--task', 'Read it', '--json'],
        environment,
        repository,
      );
      return EffectString.includes('fence-method')(stdout);
    };
    expect(await brief('src/subject.ts#other')).toBe(true);
    expect(await brief('src/tool.py#run')).toBe(false);
    const recalled = await callMcp('codex-mcp-client', environment, repository, 'recall_context', {
      callerCwd: repository,
      codeRefs: ['src/subject.ts#other'],
      project: 'repository',
    });
    expect(JSON.stringify(recalled)).toContain('fence-method');
  } finally {
    await rm(root, {force: true, recursive: true});
  }
}, 180_000);

/** Store an outcome through a real MCP process that has the session id in its environment. */
async function rememberOutcome(
  clientName: string,
  environment: NodeJS.ProcessEnv,
  repository: string,
  topic: string,
  options: {readonly codeRefs?: readonly string[]; readonly result?: 'failed' | 'succeeded'; readonly text?: string} = {
    result: 'succeeded',
  },
) {
  const result = await callMcp(clientName, environment, repository, 'remember_context', {
    callerCwd: repository,
    codeRefs: options.codeRefs ?? ['src/subject.ts'],
    kind: 'durable',
    ...(options.result === undefined
      ? {}
      : {outcome: {attempted: 'Fence the subject', result: options.result, verification: TEST_COMMAND}}),
    project: 'repository',
    text: options.text ?? 'Applies to: edits to subject.ts\nInvariant: fence the subject\nVerify: run the focused test',
    topic,
  });
  return result.structuredContent;
}

async function callMcp(
  clientName: string,
  environment: NodeJS.ProcessEnv,
  repository: string,
  name: string,
  callArguments: Record<string, unknown>,
) {
  const variables: Record<string, string | undefined> = {
    ...process.env,
    ...environment,
    CLAUDE_CODE_SESSION_ID: 'session',
    NO_COLOR: '1',
  };
  const client = new Client({name: clientName, version: '1'});
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(process.cwd(), 'apps', 'threadnote', 'src', 'standalone.ts'), 'mcp-server'],
      cwd: repository,
      env: EffectRecord.filter(variables, value => value !== undefined),
      stderr: 'ignore',
    }),
  );
  try {
    return await client.callTool({name, arguments: callArguments});
  } finally {
    await client.close();
  }
}

function runCli(args: readonly string[], environment: NodeJS.ProcessEnv, cwd = process.cwd()) {
  return execFilePromise(
    process.execPath,
    [join(process.cwd(), 'apps', 'threadnote', 'src', 'standalone.ts'), ...args],
    {
      cwd,
      env: {...process.env, ...environment, NO_COLOR: '1'},
    },
  );
}

async function runHook(
  repository: string,
  environment: NodeJS.ProcessEnv,
  payload: unknown,
  command: readonly string[] = ['code-brief-hook'],
) {
  const child = Bun.spawn(
    [process.execPath, join(process.cwd(), 'apps', 'threadnote', 'src', 'standalone.ts'), ...command],
    {
      cwd: repository,
      // Each time limit takes much longer, also in the read workers, so the speed of the host does not matter.
      env: {...process.env, ...environment, BUN_OPTIONS: `--preload=${SLOW_TIME_LIMITS}`, NO_COLOR: '1'},
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  await child.stdin.write(JSON.stringify(payload));
  await child.stdin.end();
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return {exitCode, stdout, stderr};
}

function isCitedPreToolUseOutput(
  value: unknown,
): value is {readonly hookSpecificOutput: {readonly hookEventName: string; readonly additionalContext: string}} {
  return (
    typeof value === 'object' &&
    value !== null &&
    'hookSpecificOutput' in value &&
    typeof value.hookSpecificOutput === 'object' &&
    value.hookSpecificOutput !== null &&
    'hookEventName' in value.hookSpecificOutput &&
    value.hookSpecificOutput.hookEventName === 'PreToolUse' &&
    'additionalContext' in value.hookSpecificOutput &&
    typeof value.hookSpecificOutput.additionalContext === 'string'
  );
}
