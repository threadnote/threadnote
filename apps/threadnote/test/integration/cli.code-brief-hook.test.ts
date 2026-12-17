import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {execFile} from '@threadnote/testing/node-child-process';
import {mkdir, mkdtemp, rm, writeFile} from '@threadnote/testing/node-fs-promises';
import {tmpdir} from '@threadnote/testing/node-os';
import {join} from '@threadnote/testing/node-path';
import {promisify} from '@threadnote/testing/node-util';
import {codeBriefEditDelivery, renderCodeBriefEditOutput} from '@threadnote/threadnote/context_brief/edit_hook';
import {compileContextBrief} from '@threadnote/threadnote/context_brief/index';
import {getRuntimeConfig} from '@threadnote/threadnote/runtime';
import {Clock, Duration, Effect} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {expect, it} from 'vitest';
import {runEffect} from '../helpers/effect-runtime.js';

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

    // A slow host can reach the limits of the hook and of the brief. The real process must then stay silent.
    const delivered = await runHook(
      repository,
      environment,
      {
        cwd: repository,
        tool_name: 'Edit',
        tool_input: {file_path: source, old_string: 'subject = 1', new_string: 'subject = 2'},
      },
      ['code-brief-hook', '--diagnostic'],
    );
    expect(delivered.exitCode).toBe(0);
    expect(delivered.stderr).toMatch(/^threadnote code-brief-hook: (?:delivered|lookup-unavailable|timed-out)\n$/u);
    expect(delivered.stdout !== '').toBe(EffectString.includes('delivered')(delivered.stderr));
    if (delivered.stdout !== '') expect(isCitedPreToolUseOutput(JSON.parse(delivered.stdout))).toBe(true);

    const output = await editOutput(home, repository, source);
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
    const withOutcome = await editOutput(home, repository, source);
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

/** The hook result with every time limit twenty times longer, so it does not depend on the speed of the host. */
async function editOutput(home: string, repository: string, filePath: string): Promise<unknown> {
  const outcome = await runEffect(
    Effect.gen(function* () {
      const config = {...(yield* getRuntimeConfig({home})), user: 'local'};
      const clock = yield* Clock.Clock;
      const started = clock.monotonicTimeNanosUnsafe();
      const monotonicTimeNanosUnsafe = () => started + (clock.monotonicTimeNanosUnsafe() - started) / 20n;
      return yield* codeBriefEditDelivery(
        config,
        {cwd: repository, filePath, toolName: 'Edit'},
        compileContextBrief,
      ).pipe(
        Effect.provideService(Clock.Clock, {
          ...clock,
          currentTimeMillis: clock.currentTimeMillis,
          currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
          currentTimeNanos: clock.currentTimeNanos,
          currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
          monotonicTimeNanos: Effect.sync(monotonicTimeNanosUnsafe),
          monotonicTimeNanosUnsafe,
          sleep: duration => clock.sleep(Duration.times(duration, 20)),
        }),
      );
    }),
  );
  if (outcome.status !== 'delivered') throw new Error(`The hook did not deliver: ${outcome.status}.`);
  return JSON.parse(renderCodeBriefEditOutput(outcome.context));
}

/** Store an outcome through a real MCP process that has the session id in its environment. */
async function rememberOutcome(clientName: string, environment: NodeJS.ProcessEnv, repository: string, topic: string) {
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
    const result = await client.callTool({
      name: 'remember_context',
      arguments: {
        callerCwd: repository,
        codeRefs: ['src/subject.ts'],
        kind: 'durable',
        outcome: {attempted: 'Fence the subject', result: 'succeeded', verification: TEST_COMMAND},
        project: 'repository',
        text: 'Applies to: edits to subject.ts\nInvariant: fence the subject\nVerify: run the focused test',
        topic,
      },
    });
    return result.structuredContent;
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
      env: {...process.env, ...environment, NO_COLOR: '1'},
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
