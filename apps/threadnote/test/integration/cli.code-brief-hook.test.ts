import {Database} from 'bun:sqlite';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {execFile} from '@threadnote/testing/node-child-process';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from '@threadnote/testing/node-fs-promises';
import {tmpdir} from '@threadnote/testing/node-os';
import {dirname, join} from '@threadnote/testing/node-path';
import {promisify} from '@threadnote/testing/node-util';
import * as EffectArray from 'effect/Array';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {expect, it} from 'vitest';

const REJECTION = 'Do not rename the key';
const SLOW_TIME_LIMITS = join(process.cwd(), 'apps', 'threadnote', 'test', 'helpers', 'slow-time-limits.ts');
const BLOCKED_FILE_READ = join(process.cwd(), 'apps', 'threadnote', 'test', 'helpers', 'blocked-file-read.ts');
const FIXTURES = join(process.cwd(), 'apps', 'threadnote', 'test', 'fixtures', 'edit-note-hook');
const TERMINAL_FIXTURE = join(FIXTURES, '..', 'test-run-hook', 'grok-tui-post-tool-use-documented.json');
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
    expect(second).toMatch(/^"The current-(?:one|two|three) memory/u);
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

it('shows the current rule with its text before a newer workflow report, and no superseded rule', async () => {
  const root = await mkdtemp(join(tmpdir(), 'threadnote-code-brief-current-'));
  const repository = join(root, 'repository');
  const source = join(repository, 'src', 'subject.ts');
  const other = join(repository, 'src', 'other.ts');
  const environment = {THREADNOTE_CODE_GRAPH: 'off', THREADNOTE_HOME: join(root, 'home'), THREADNOTE_USER: 'local'};
  const memories = 'user/local/memories/durable/projects/repository';
  const remember = (topic: string, text: string, ...options: readonly string[]) =>
    runCli(
      [
        ...['remember', '--project', 'repository', '--topic', topic, '--code-ref', 'src/subject.ts'],
        ...['--require-current-code-refs', '--text', text, ...options],
      ],
      environment,
      repository,
    );
  try {
    await mkdir(join(repository, 'src'), {recursive: true});
    await writeFile(source, 'export const subject = 1;\n');
    await writeFile(other, 'export const other = 1;\n');
    const git = (...args: string[]) => execFilePromise('git', args, {cwd: repository});
    await git('init', '--quiet');
    await git('config', 'user.email', 'threadnote@example.test');
    await git('config', 'user.name', 'Threadnote Test');
    await git('add', '.');
    await git('commit', '--quiet', '--message', 'fixture');
    await remember('old-rule', 'Applies to: prices\nInvariant: store floats');
    await remember(
      'current-rule',
      'Applies to: prices\nInvariant: store integer cents',
      ...['--code-ref', 'src/other.ts', '--relation', `supersedes=threadnote://${memories}/old-rule.md`],
    );
    await remember(
      'workflow-prices-architecture',
      '# Prices — Implemented architecture\n\nWhat was built.',
      ...['--source-agent-client', 'threadnote'],
    );
    // Only a workflow run writes this session.
    const report = join(environment.THREADNOTE_HOME, 'data/local', memories, 'workflow-prices-architecture.md');
    const stored = await readFile(report, 'utf8');
    await writeFile(
      report,
      EffectString.replace(
        'source_agent_client: threadnote\n',
        'source_agent_client: threadnote\nsource_session_id: native-v1-task-1\n',
      )(stored),
    );
    // The rule now has a changed file and the report has none.
    await writeFile(other, 'export const other = 2;\n');
    const delivered = await runHook(repository, environment, {
      cwd: repository,
      tool_name: 'Edit',
      tool_input: {file_path: source, old_string: 'subject', new_string: 'subject'},
    });
    const output: unknown = JSON.parse(delivered.stdout);
    if (!isCitedPreToolUseOutput(output)) throw new Error('The hook did not return its cited PreToolUse context.');
    const [, first, second, ...rest] = EffectString.split('\n- ')(output.hookSpecificOutput.additionalContext);
    expect(first).toContain('> Invariant: store integer cents');
    expect(second).toMatch(/^"Prices — Implemented architecture" — threadnote:\S+$/u);
    expect(rest).toEqual([]);

    // The old rule stays replaced when its successor is edited without a relation, and then archived.
    const currentRule = `threadnote://${memories}/current-rule.md`;
    await remember('current-rule', 'Applies to: prices\nInvariant: store cents', '--replace', currentRule);
    await runCli(['archive', currentRule], environment, repository);
    const editContext = async () => {
      const hook = await runHook(repository, environment, {
        cwd: repository,
        tool_name: 'Edit',
        tool_input: {file_path: source, old_string: 'subject', new_string: 'subject'},
      });
      return hook.stdout;
    };
    const afterArchive = await editContext();
    expect(afterArchive).toContain('Prices — Implemented architecture');
    expect(afterArchive).not.toContain('store floats');
    const recalled = await runCli(['recall', '--query', 'how do prices store floats'], environment, repository);
    expect(recalled.stdout).not.toContain('old-rule');

    // The user restores the old rule when they save it again.
    const oldRule = `threadnote://${memories}/old-rule.md`;
    await remember('old-rule', 'Applies to: prices\nInvariant: store floats', '--replace', oldRule);
    expect(await editContext()).toContain('> Invariant: store floats');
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

it('shows a note once for each agent, in each worktree of the repository and in no other repository', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'threadnote-edit-once-')));
  const repository = join(root, 'repository');
  const inside = join(repository, 'nested');
  const outside = join(root, 'linked');
  const foreign = join(root, 'foreign');
  const home = join(root, 'home');
  const log = join(root, 'started.log');
  const trace = join(root, 'git-trace.jsonl');
  const environment = {THREADNOTE_CODE_GRAPH: 'off', THREADNOTE_HOME: home, THREADNOTE_USER: 'local'};
  const git = (cwd: string, ...args: readonly string[]) =>
    execFilePromise('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {cwd});
  const program = async (name: string) => {
    const file = join(root, name);
    await writeFile(file, `#!/bin/sh\necho "$0" >> '${log}'\n`);
    await chmod(file, 0o755);
    return file;
  };
  const rule = [
    'Applies to: edits to the subject',
    `Invariant: keep the first value ${EffectString.repeat(400)('a')}`,
    `Invariant: keep the second value ${EffectString.repeat(400)('b')}`,
    'Avoid: a new key',
    'Verify: run the focused test',
  ];
  const edit = async (
    file: string,
    options: {readonly cwd?: string; readonly agent?: string; readonly env?: NodeJS.ProcessEnv} = {},
  ) => {
    const {exitCode, stderr, stdout} = await runHook(
      repository,
      {...environment, ...options.env},
      {
        cwd: options.cwd ?? repository,
        session_id: 'session',
        ...(options.agent === undefined ? {} : {agent_id: options.agent}),
        tool_name: 'Edit',
        tool_input: {file_path: file, old_string: 'a', new_string: 'a'},
      },
      ['code-brief-hook', '--diagnostic'],
    );
    expect(exitCode).toBe(0);
    const output: unknown = stdout === '' ? undefined : JSON.parse(stdout);
    return {
      status: EffectString.trim(stderr),
      text: isCitedPreToolUseOutput(output) ? output.hookSpecificOutput.additionalContext : '',
    };
  };
  const quoted = (text: string) =>
    EffectArray.map(
      EffectArray.filter(EffectString.split('\n')(text), EffectString.startsWith('> ')),
      EffectString.slice(2),
    );
  try {
    for (const directory of [repository, foreign]) {
      await mkdir(join(directory, 'src'), {recursive: true});
      await writeFile(join(directory, 'src', 'subject.ts'), 'export const subject = 1;\n');
      await writeFile(join(directory, 'src', 'other.ts'), 'export const other = 1;\n');
      await git(directory, 'init', '--quiet');
      await git(directory, 'config', 'user.email', 'threadnote@example.test');
      await git(directory, 'config', 'user.name', 'Threadnote Test');
      await git(directory, 'add', '.');
      await git(directory, 'commit', '--quiet', '--message', 'Revert "feat: subject"');
    }
    await git(repository, 'worktree', 'add', '--quiet', '-b', 'inside', inside);
    await git(repository, 'worktree', 'add', '--quiet', '-b', 'outside', outside);
    await rememberOutcome('codex-mcp-client', environment, repository, 'the-rule', {
      codeRefs: ['src/subject.ts', 'src/other.ts'],
      result: 'failed',
      text: EffectArray.join(rule, '\n'),
    });
    await rememberOutcome('codex-mcp-client', environment, repository, 'second-note', {
      text: '# Second note\n\nIts rule is not shown.',
    });

    // A lookup that cannot read the index does not count as shown.
    const [index] = EffectArray.filter(await readdir(home, {recursive: true}), file =>
      /\/active-v\d+\.sqlite$/u.test(file),
    );
    const lock = new Database(join(home, index));
    lock.run('PRAGMA locking_mode = EXCLUSIVE');
    lock.run('BEGIN EXCLUSIVE');
    const subject = join(repository, 'src', 'subject.ts');
    const locked = await edit(subject);
    lock.close();
    expect(quoted(locked.text)).toEqual([]);
    expect(locked.text).toContain('Revert "feat: subject"');

    const parallel = await Promise.all([edit(subject), edit(subject), edit(subject)]);
    const [first, ...others] = EffectArray.filter(parallel, ({text}) => text !== '');
    expect(others).toEqual([]);
    expect(first.status).toBe('threadnote code-brief-hook: delivered');
    expect(quoted(first.text)).toEqual(rule);
    expect(first.text).toContain('Recorded outcome: failed');
    // The locked edit showed it.
    expect(first.text).not.toContain('Revert "feat: subject"');
    const second = EffectArray.filter(EffectString.split('\n')(first.text), EffectString.includes('Second note'));
    expect(second).toEqual([expect.stringMatching(/^- "Second note" — threadnote:\/\/memory\/tn_\w+$/u)]);
    expect(first.text).not.toContain('Its rule is not shown.');
    const restart = (source: string) =>
      runHook(repository, environment, {cwd: outside, session_id: 'session', hook_event_name: 'SessionStart', source}, [
        'session-start-hook',
        '--claude-payload',
      ]);
    await restart('resume');
    expect(await edit(subject)).toEqual({status: 'threadnote code-brief-hook: already-shown', text: ''});

    // The worktree has its own configuration. The variables in the trace show the hooks that are off in each Git run.
    await git(repository, 'config', 'extensions.worktreeConfig', 'true');
    await git(outside, 'config', '--worktree', 'hook.probe.command', await program('configured'));
    await git(outside, 'config', '--worktree', 'hook.probe.event', 'post-index-change');
    const linked = await edit(join(outside, 'src', 'other.ts'), {
      env: {GIT_TRACE2_ENV_VARS: 'GIT_CONFIG_KEY_2,GIT_CONFIG_VALUE_2', GIT_TRACE2_EVENT: trace},
    });
    expect(quoted(linked.text)).toEqual([]);
    expect(linked.text).toMatch(/^- "Applies to: edits to the subject" — threadnote:\/\/memory\/tn_\w+$/mu);
    expect(await readFile(trace, 'utf8')).toContain('hook.probe.enabled');

    // The host moved the session to another worktree. The reset still finds its record.
    await restart('compact');
    expect(quoted((await edit(join(inside, 'src', 'subject.ts'), {cwd: outside})).text)).toEqual(rule);
    expect(quoted((await edit(subject, {agent: 'agent-1'})).text)).toEqual(rule);
    await restart('clear');
    expect(quoted((await edit(subject)).text)).toEqual(rule);

    await git(foreign, 'config', 'core.fsmonitor', await program('fsmonitor'));
    expect(await edit(join(foreign, 'src', 'subject.ts'))).toEqual({
      status: 'threadnote code-brief-hook: outside-repository',
      text: '',
    });
    expect(await readFile(log, 'utf8').catch(() => '')).toBe('');
    // The same program is live for other Git commands.
    await git(foreign, 'status', '--short');
    expect(await readFile(log, 'utf8')).toContain('fsmonitor');

    // Another repository takes the place of a registered worktree. Git and a careless reader of its `.git` file see
    // different targets: with two spaces, the path starts with a space, and Git follows a symbolic link before `..`.
    const entry = join(repository, '.git', 'worktrees', 'linked');
    expect(await readdir(entry)).toContain('gitdir');
    const forgeries = [
      {administrative: join(outside, ` ${entry}`), pointer: ` ${entry}`},
      {
        administrative: join(outside, 'repository', '.git', 'worktrees', 'linked'),
        pointer: 'link/../../repository/.git/worktrees/linked',
      },
    ];
    for (const {administrative, pointer} of forgeries) {
      await rm(outside, {force: true, recursive: true});
      await cp(foreign, outside, {recursive: true});
      await writeFile(join(outside, '.gitattributes'), '* filter=probe\n');
      await git(outside, 'config', 'filter.probe.clean', await program('clean'));
      await mkdir(join(outside, 'deep', 'er'), {recursive: true});
      await symlink(join('deep', 'er'), join(outside, 'link'));
      await mkdir(dirname(administrative), {recursive: true});
      await rename(join(outside, '.git'), administrative);
      await writeFile(join(outside, '.git'), `gitdir: ${pointer}\n`);
      await writeFile(join(outside, 'src', 'subject.ts'), 'export const subject = 2;\n');
      await writeFile(log, '');
      expect(await edit(join(outside, 'src', 'subject.ts'), {agent: 'agent-2'})).toEqual({
        status: 'threadnote code-brief-hook: outside-repository',
        text: '',
      });
      expect(await readFile(log, 'utf8')).toBe('');
      await git(outside, 'add', 'src/subject.ts');
      expect(await readFile(log, 'utf8')).toContain('clean');
    }

    const files = await readdir(home, {recursive: true});
    expect(EffectArray.filter(files, EffectString.includes('value-events'))).toEqual([]);
    for (const file of EffectArray.filter(files, EffectString.endsWith('threadnote.log')))
      expect(await readFile(join(home, file), 'utf8')).not.toContain('code-brief-hook');
  } finally {
    await rm(root, {force: true, recursive: true});
  }
}, 180_000);

it('shows notes at the first read or shell call, three files at a time, and what is new at an edit', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'threadnote-first-touch-')));
  const repository = join(root, 'repository');
  const foreign = join(root, 'foreign');
  const home = join(root, 'home');
  const log = join(root, 'started.log');
  const environment: NodeJS.ProcessEnv = {
    THREADNOTE_CODE_GRAPH: 'off',
    THREADNOTE_HOME: home,
    THREADNOTE_USER: 'local',
  };
  const git = (cwd: string, ...args: readonly string[]) =>
    execFilePromise('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {cwd});
  const pipe = join(root, 'blocked');
  const linked = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts'];
  const unlinked = ['src/v.ts', 'src/w.ts', 'src/x.ts', 'src/y.ts'];
  /** The text of a call without options, as Claude Code starts it. */
  const send = async (payload: unknown) => {
    // Each call has a file system call that never ends. The process must end in spite of it, with all of its output.
    const blocked = {...environment, THREADNOTE_TEST_BLOCKED_PIPE: pipe};
    const {exitCode, stderr, stdout} = await runHook(repository, blocked, payload);
    expect([exitCode, stderr]).toEqual([0, '']);
    if (stdout === '') return '';
    const output: unknown = JSON.parse(stdout);
    if (!isCitedPreToolUseOutput(output)) throw new Error('The hook did not return PreToolUse context.');
    // The hook never decides on the permission of a call.
    expect(EffectRecord.keys(output)).toEqual(['hookSpecificOutput']);
    expect(EffectRecord.keys(output.hookSpecificOutput).sort()).toEqual(['additionalContext', 'hookEventName']);
    return output.hookSpecificOutput.additionalContext;
  };
  const call = (tool: 'Bash' | 'Edit' | 'Read', text: string) =>
    send({
      cwd: repository,
      session_id: 'session',
      tool_name: tool,
      tool_input: tool === 'Bash' ? {command: text} : {file_path: join(repository, text)},
    });
  /** A payload with the fields that Codex 0.144.5 sends. It can have a command or patch of the test. */
  const codex = async (tool: 'bash' | 'patch', session: string, command?: string) => {
    const text = await readFile(join(FIXTURES, `codex-pre-tool-use-${tool}.json`), 'utf8');
    const payload = JSON.parse(EffectString.replaceAll('/repo', repository)(text));
    return send({
      ...payload,
      session_id: session,
      tool_input: command === undefined ? payload.tool_input : {command},
    });
  };
  /** The output for a payload with the fields that the Grok Build desktop app sends. */
  const grok = async (
    name: 'claude-pre-tool-use-read' | 'post-tool-use-read' | 'post-tool-use-shell' | 'post-tool-use-write',
    conversation: string,
    change: Record<string, unknown> = {},
  ) => {
    const text = await readFile(join(FIXTURES, `grok-${name}.json`), 'utf8');
    const {exitCode, stderr, stdout} = await runHook(root, environment, {
      ...JSON.parse(EffectString.replaceAll('"/repo', `"${repository}`)(text)),
      conversation_id: conversation,
      session_id: 'another-id',
      ...change,
    });
    expect([exitCode, stderr]).toEqual([0, '']);
    if (stdout === '') return '';
    const output = JSON.parse(stdout);
    expect(output).toEqual({additional_context: expect.any(String)});
    return String(output.additional_context);
  };
  const patch = (files: readonly string[]) =>
    EffectArray.join(
      ['*** Begin Patch', ...EffectArray.map(files, file => `*** Update File: ${file}\n@@\n-1\n+2`), '*** End Patch'],
      '\n',
    );
  const named = (text: string) =>
    EffectArray.map([...EffectString.matchAll(/^Threadnote memory for "([^"]+)"/gmu)(text)], ([, file]) => file);
  try {
    for (const directory of [repository, foreign]) {
      await mkdir(join(directory, 'src'), {recursive: true});
      for (const file of [...linked, ...unlinked, 'src/plain.ts'])
        await writeFile(join(directory, file), 'export const value = 1;\n');
      await git(directory, 'init', '--quiet');
      await git(directory, 'config', 'user.email', 'threadnote@example.test');
      await git(directory, 'config', 'user.name', 'Threadnote Test');
      await git(directory, 'add', '.');
      await git(directory, 'commit', '--quiet', '--message', 'Revert "feat: value"');
    }
    await execFilePromise('mkfifo', [pipe]);
    const all = `cat ${EffectArray.join(linked, ' ')} src/plain.ts`;
    // Without an index, no file counts as read.
    expect(await call('Bash', all)).toBe('');
    await rememberOutcome('codex-mcp-client', environment, repository, 'the-rule', {codeRefs: linked});
    const [index] = EffectArray.filter(await readdir(home, {recursive: true}), file =>
      /\/active-v\d+\.sqlite$/u.test(file),
    );
    const lock = new Database(join(home, index));
    lock.run('PRAGMA locking_mode = EXCLUSIVE');
    lock.run('BEGIN EXCLUSIVE');
    expect(await call('Bash', all)).toBe('');
    lock.close();
    expect(await send('{"tool_name": "Read", ')).toBe('');

    const first = await call('Bash', all);
    expect(named(first)).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    expect(EffectString.split('> Invariant: fence the subject')(first)).toHaveLength(2);
    expect(first).not.toContain('Revert');
    expect(named(await call('Bash', all))).toEqual(['src/d.ts', 'src/e.ts']);
    expect(await call('Bash', all)).toBe('');
    expect(await call('Read', 'src/d.ts')).toBe('');

    // The read showed the note. The edit adds only the revert, and then the file is done.
    const edited = await call('Edit', 'src/a.ts');
    expect(edited).toContain('Revert "feat: value"');
    expect(edited).not.toContain('Threadnote memory');
    expect(await call('Edit', 'src/a.ts')).toBe('');
    // A note that is new since the first call shows at the edit.
    await rememberOutcome('codex-mcp-client', environment, repository, 'new-rule', {
      codeRefs: ['src/plain.ts'],
      text: 'Applies to: the plain file\nInvariant: keep it plain',
    });
    expect(await call('Read', 'src/plain.ts')).toBe('');
    const plain = await call('Edit', 'src/plain.ts');
    expect(plain).toContain('> Invariant: keep it plain');
    expect(plain).toContain('Revert "feat: value"');

    // Codex: a shell call follows the rules of Bash, and a patch those of Edit.
    const rule = [
      '> Applies to: edits to subject.ts',
      '> Invariant: fence the subject',
      '> Verify: run the focused test',
    ];
    const shell = await codex('bash', 'codex-shell');
    expect(named(shell)).toEqual(['src/a.ts']);
    expect(shell).toContain(EffectArray.join(rule, '\n'));
    expect(await codex('bash', 'codex-shell')).toBe('');
    const patched = await codex('patch', 'codex-patch');
    expect(patched).toContain('Threadnote memory for this file');
    expect(patched).toContain(EffectArray.join(rule, '\n'));
    expect(patched).toContain('Revert "feat: value"');
    expect(await codex('patch', 'codex-patch')).toBe('');
    // One patch shows the notes and the reverts of three files each. The next one shows the other files.
    const reverts = (text: string) => EffectString.split('Revert "feat: value"')(text).length - 1;
    const large = await codex('patch', 'codex-large', patch(['src/new.ts', 'src/plain.ts', ...linked]));
    expect([named(large), reverts(large)]).toEqual([['src/plain.ts', 'src/a.ts', 'src/b.ts'], 3]);
    const rest = await codex('patch', 'codex-large', patch(linked));
    expect([named(rest), reverts(rest)]).toEqual([['src/c.ts', 'src/d.ts', 'src/e.ts'], 3]);
    expect(await codex('patch', 'codex-large', patch(linked))).toBe('');
    // Without a note, the text names the file of the reverts.
    const revertsOf = async () =>
      EffectArray.map(
        [...EffectString.matchAll(/^File "([^"]+)":$/gmu)(await codex('patch', 'codex-unlinked', patch(unlinked)))],
        ([, file]) => file,
      );
    expect(await revertsOf()).toEqual(['src/v.ts', 'src/w.ts', 'src/x.ts']);
    expect(await revertsOf()).toEqual(['src/y.ts']);
    expect(await codex('patch', 'codex-unlinked', patch(unlinked))).toBe('');

    // Grok Build: the loaded Claude Code entry runs first. It shows nothing and leaves the note to its own entry.
    expect(await grok('claude-pre-tool-use-read', 'grok-read')).toBe('');
    const grokRead = await grok('post-tool-use-read', 'grok-read');
    expect(grokRead).toContain(EffectArray.join(rule, '\n'));
    expect(grokRead).not.toContain('Revert');
    expect(await grok('post-tool-use-read', 'grok-read')).toBe('');
    expect(await grok('post-tool-use-read', 'grok-child')).toContain(EffectArray.join(rule, '\n'));
    const written = await grok('post-tool-use-write', 'grok-write');
    expect(written).toContain(EffectArray.join(rule, '\n'));
    expect(written).toContain('Revert "feat: value"');
    expect(named(await grok('post-tool-use-shell', 'grok-shell'))).toEqual(['src/a.ts']);
    expect(await grok('post-tool-use-shell', 'grok-shell')).toBe('');
    // The terminal program shows no text of a hook to the model, so its payload leaves the note open.
    const terminal = JSON.parse(await readFile(TERMINAL_FIXTURE, 'utf8'));
    const toolInput = {command: 'cat src/a.ts'};
    const inTerminal = {...terminal, cwd: repository, sessionId: 'grok-tui', toolInput, workspaceRoot: repository};
    expect(await send(inTerminal)).toBe('');
    expect(named(await grok('post-tool-use-shell', 'grok-tui'))).toEqual(['src/a.ts']);
    const inFolder = {tool_input: {command: 'cat a.ts', cwd: join(repository, 'src')}};
    expect(named(await grok('post-tool-use-shell', 'grok-folder', inFolder))).toEqual(['src/a.ts']);

    const program = join(root, 'fsmonitor');
    await writeFile(program, `#!/bin/sh\necho "$0" >> '${log}'\n`);
    await chmod(program, 0o755);
    await git(foreign, 'config', 'core.fsmonitor', program);
    expect(await call('Bash', `cat ${join(foreign, 'src', 'a.ts')}; cat ../foreign/src/b.ts`)).toBe('');
    expect(await call('Bash', `cd ${foreign} && cat src/a.ts`)).toBe('');
    // No Git command runs in the folder of a shell call, which can be in another repository.
    const trace = join(root, 'git-trace.jsonl');
    const inForeign = {
      tool_input: {command: `cat ${join(repository, 'src', 'a.ts')} src/b.ts`, cwd: foreign},
      cwd: foreign,
    };
    environment.GIT_TRACE2_EVENT = trace;
    expect(named(await grok('post-tool-use-shell', 'grok-foreign', inForeign))).toEqual(['src/a.ts']);
    expect(await readFile(trace, 'utf8')).not.toContain(foreign);
    expect(await readFile(log, 'utf8').catch(() => '')).toBe('');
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
      env: {
        ...process.env,
        ...environment,
        BUN_OPTIONS: `--preload=${SLOW_TIME_LIMITS} --preload=${BLOCKED_FILE_READ}`,
        NO_COLOR: '1',
      },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  await child.stdin.write(typeof payload === 'string' ? payload : JSON.stringify(payload));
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
