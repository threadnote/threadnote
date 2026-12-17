#!/usr/bin/env bun
// Team decisions study (PROTOCOL.md). Prepares the home of one slot, or runs and checks one session.
//   bun decisions/run.ts --slot a --prepare --threadnote PATH
//   bun decisions/run.ts --slot a --task rename --setup file --repetition 1 --credentials-file PATH
import {cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {basename, dirname, join} from 'node:path';
import {
  agentArguments,
  agentEnvironment,
  agentIdentity,
  captureSlotRecords,
  fillSlot,
  invokeAgent,
  probeMcpServer,
  readCredentials,
  redactDirectory,
  resolveThreadnoteEntry,
  slotPaths,
  taskPrompt,
} from '../tools/lib/agent.ts';
import {
  cli,
  cloneTree,
  fail,
  killProcessesMentioning,
  loadStudy,
  must,
  readJson,
  repository,
  run,
  workspaceDir,
  writeJson,
} from '../tools/lib/common.ts';

interface Note {
  id: string;
  date: string;
  title: string;
  text: string;
  files: string[];
  target?: string;
  supersedes?: string;
}
interface Task {
  id: string;
  title: string;
  body: string;
  note: string;
  stale?: string;
  tests: string[];
}

const SETUPS = ['none', 'file', 'native', 'threadnote', 'told'] as const;
type Setup = (typeof SETUPS)[number];
const {values} = cli(
  {
    slot: {type: 'string'},
    prepare: {type: 'boolean'},
    threadnote: {type: 'string'},
    task: {type: 'string'},
    setup: {type: 'string'},
    repetition: {type: 'string'},
    runs: {type: 'string'},
    'credentials-file': {type: 'string'},
  },
  'Usage: see the first lines of decisions/run.ts',
);
const dir = import.meta.dir;
const study = loadStudy(dir);
const repo = repository(study, 'vue');
const workspace = workspaceDir(undefined, dir);
const slotName = values.slot ?? fail('--slot is required');
const slot = slotPaths(workspace, `slot-${slotName}`);
const base = join(workspace, 'base');
const home = join(workspace, `home-${slotName}`);
const notes = readJson<Note[]>(join(dir, 'notes.json'));
const body = (note: Note) =>
  `${note.text}\n\nDecided on ${note.date}.${note.files.length > 0 ? ` Files: ${note.files.join(', ')}` : ''}`;
const templates = {base, threadnoteHomes: {threadnote: home, 'threadnote-structural': home}};

async function prepare(): Promise<void> {
  const entry = resolveThreadnoteEntry(values.threadnote ?? fail('--threadnote is required'));
  rmSync(slot.root, {recursive: true, force: true});
  rmSync(home, {recursive: true, force: true});
  mkdirSync(slot.home, {recursive: true});
  await cloneTree(base, slot.repo);
  const version = join(slot.home, '.local', 'share', 'threadnote', 'versions', basename(dirname(entry)));
  await cloneTree(dirname(entry), version);
  const pinned = join(version, basename(entry));
  const env = {...agentEnvironment(study, repo, slot, workspace), THREADNOTE_CALLER_CWD: slot.repo};
  const step = async (...args: string[]) => {
    const result = await run([pinned, ...args], {cwd: slot.repo, env});
    if (result.exitCode !== 0) fail(`threadnote ${args.join(' ')}: ${(result.stderr || result.stdout).slice(-3000)}`);
    return result.stdout;
  };
  await step('install', '--no-start', '--no-model-setup');
  await step('models', 'install', study.threadnote.embeddingModel);
  await step('models', 'select', study.threadnote.embeddingModel, 'embedding');
  await step('mcp-install', 'claude', '--apply');
  await step('install-hooks', 'claude', '--apply');
  const uris = new Map<string, string>();
  for (const note of notes) {
    const args = ['remember', '--kind', 'durable', '--project', 'repo', '--topic', note.id, '--cwd', slot.repo];
    for (const file of note.files) args.push('--code-ref', file);
    if (note.supersedes) args.push('--replace', uris.get(note.supersedes) ?? fail(`no address for ${note.supersedes}`));
    const output = await step(...args, '--text', `${note.title}\n\n${body(note)}`);
    uris.set(note.id, output.match(/threadnote:\/\/\S+?\.md/)?.[0] ?? fail(`no address in: ${output}`));
  }
  const index = await step('index', 'rebuild').catch(error => String(error));
  const tools = await probeMcpServer(slot.home, env);
  const recall = await step('recall', '--query', 'rename an exported helper of the shared package');
  await killProcessesMentioning(slot.home);
  writeJson(join(workspace, `prepare-${slotName}.json`), {
    notes: uris.size,
    tools,
    index,
    recall,
    version: await step('--version'),
  });
  await cloneTree(slot.home, home);
  console.log(`slot ${slotName}: ${uris.size} notes, ${tools.length} tools`);
}

/** Puts the notes where the setup keeps them. The file is part of the snapshot, so it is not in the diff of the agent. */
async function storeNotes(setup: Setup, task: Task): Promise<string> {
  if (setup === 'file') {
    mkdirSync(join(slot.repo, 'docs'), {recursive: true});
    const text = notes.map(note => `## ${note.title}\n\n${body(note)}\n`).join('\n');
    writeFileSync(join(slot.repo, 'docs', 'decisions.md'), `# Decisions of the team\n\n${text}`);
    writeFileSync(join(slot.repo, 'CLAUDE.md'), 'Decisions of the team: `docs/decisions.md`\n');
  }
  if (setup === 'native') {
    const memory = join(slot.home, '.claude', 'projects', slot.repo.replace(/[^A-Za-z0-9]/g, '-'), 'memory');
    mkdirSync(memory, {recursive: true});
    writeFileSync(join(memory, 'MEMORY.md'), `${notes.map(note => `- [${note.title}](${note.id}.md)`).join('\n')}\n`);
    for (const note of notes)
      writeFileSync(
        join(memory, `${note.id}.md`),
        `---\nname: ${note.id}\ndescription: ${note.title}\nmetadata:\n  type: project\n---\n\n${body(note)}\n`,
      );
  }
  const note = notes.find(n => n.id === task.note) ?? fail(`no note ${task.note}`);
  return setup === 'told' ? `\n# Decision of the team\n\n${note.title}: ${body(note)}\n` : '';
}

async function session(): Promise<void> {
  const tasks = readJson<Task[]>(join(dir, 'tasks.json'));
  const task = tasks.find(t => t.id === values.task) ?? fail('--task is unknown');
  const setup = values.setup as Setup;
  if (!SETUPS.includes(setup)) fail(`--setup must be one of ${SETUPS.join(', ')}`);
  const repetition = values.repetition ?? fail('--repetition is required');
  const outDir = join(dir, values.runs ?? 'runs', task.id, setup, `rep-${repetition}`);
  if (existsSync(join(outDir, 'run.json'))) return console.log(`${task.id} ${setup} ${repetition}: already recorded`);
  rmSync(outDir, {recursive: true, force: true});
  mkdirSync(outDir, {recursive: true});
  await fillSlot(slot, setup === 'threadnote' ? 'threadnote' : 'bare', templates);
  const extra = await storeNotes(setup, task);
  const git = (...args: string[]) =>
    must(['git', '-c', 'user.name=study', '-c', 'user.email=study@invalid', '-c', 'commit.gpgsign=false', ...args], {
      cwd: slot.repo,
    });
  await git('add', '--all');
  await git('commit', '--quiet', '--no-verify', '--allow-empty', '--amend', '--message', 'base');
  const snapshot = await git('rev-parse', 'HEAD');
  const prompt = taskPrompt(study, repo, task.title, task.body) + extra;
  const credentials = readCredentials(values['credentials-file']);
  const env = agentEnvironment(study, repo, slot, workspace);
  const invocation = await invokeAgent({
    claude: 'claude',
    args: agentArguments(study, slot, prompt, study.budgets.steps, study.model.id ?? fail('no model')),
    cwd: slot.repo,
    env: {...env, ...credentials},
    outDir,
    tokenBudget: study.budgets.tokens,
    wallBudgetMs: study.budgets.wallTimeMinutes * 60_000,
  });
  await killProcessesMentioning(slot.root);
  captureSlotRecords(slot, outDir);
  await git('add', '--all');
  const diff = await run(['git', 'diff', '--cached', snapshot], {cwd: slot.repo});
  writeFileSync(join(outDir, 'final.diff'), diff.stdout);

  // The check, then the tests of the area. Only added source lines count for the checks that read the diff.
  const source = await run(['git', 'diff', '--cached', '-U0', snapshot, '--', ':(glob)packages/*/src/**'], {
    cwd: slot.repo,
  });
  const added = source.stdout
    .split('\n')
    .filter(l => l.startsWith('+') && !l.startsWith('+++'))
    .map(l => l.slice(1))
    .join('\n');
  const spec = 'packages/runtime-core/__tests__/helpers/decision-check.spec.ts';
  cpSync(join(dir, 'checks', 'check.spec.ts'), join(slot.repo, spec));
  const checkFile = join(slot.root, 'check.json');
  const checkRun = await run(['npx', 'vitest', 'run', spec], {
    cwd: slot.repo,
    env: {...env, CI: '1', DECISION_INPUT: JSON.stringify({task: task.id, added, out: checkFile})},
    timeoutMs: 5 * 60_000,
  });
  rmSync(join(slot.repo, spec));
  const check = existsSync(checkFile)
    ? readJson<{works: boolean; follows: boolean; stale: boolean; detail: unknown}>(checkFile)
    : {
        works: false,
        follows: false,
        stale: false,
        detail: `no result: ${(checkRun.stdout + checkRun.stderr).slice(-3000)}`,
      };
  const tests = await run(['npx', 'vitest', 'run', ...task.tests], {
    cwd: slot.repo,
    env: {...env, CI: '1'},
    timeoutMs: 10 * 60_000,
  });
  if (tests.exitCode !== 0) writeFileSync(join(outDir, 'tests-failed.txt'), (tests.stdout + tests.stderr).slice(-6000));

  // Saw the decision: a part of its text is in a tool result or in hook output, not only its title.
  const stream = readFileSync(join(outDir, 'stream.jsonl'), 'utf8');
  const sawNote = (id: string | undefined) => {
    const note = notes.find(n => n.id === id);
    return note !== undefined && stream.includes(note.text.replace(/`/g, '`').slice(0, 40));
  };
  const {toolUses, ...summary} = invocation.summary;
  writeJson(join(outDir, 'tool-uses.json'), toolUses);
  writeJson(join(outDir, 'run.json'), {
    schema: 1,
    task: task.id,
    setup,
    repetition: Number(repetition),
    slot: slotName,
    model: study.model.id,
    agent: await agentIdentity('claude'),
    startedAt: invocation.startedAt,
    wallMs: invocation.wallMs,
    termination: invocation.termination,
    infrastructureFailure: invocation.infrastructureFailure,
    threadnoteConnected: summary.mcpServers.some(s => s.name === 'threadnote' && s.status === 'connected'),
    costUsd: summary.result?.totalCostUsd ?? null,
    turns: summary.turns,
    toolCallsByName: summary.toolCallsByName,
    check,
    testsPass: tests.exitCode === 0,
    sawDecision: sawNote(task.note),
    sawReplacedDecision: sawNote(task.stale),
  });
  redactDirectory(outDir, slot, credentials);
  console.log(
    `${task.id} ${setup} ${repetition}: ${invocation.termination}, works ${check.works}, tests ${tests.exitCode === 0}, ` +
      `follows ${check.follows}, saw ${sawNote(task.note)}, ${summary.turns} turns, $${summary.result?.totalCostUsd?.toFixed(3)}`,
  );
}

await (values.prepare ? prepare() : session());
