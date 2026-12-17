#!/usr/bin/env bun
// Runs one task in one arm with Claude Code headless (protocol sections 3 and 5) and records the stream, the final
// diff and the timing. An infrastructure failure runs again one time.
import {existsSync, mkdirSync, readdirSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {loadavg} from 'node:os';
import {
  agentArguments,
  agentEnvironment,
  credentialKind,
  readCredentials,
  captureSlotRecords,
  redactDirectory,
  agentIdentity,
  fillSlot,
  slotPaths,
  taskPrompt,
  invokeAgent,
  type Invocation,
} from './lib/agent.ts';
import {parseStream} from './lib/stream.ts';
import {
  cli,
  workspaceDir,
  fail,
  isThreadnoteArm,
  killProcessesMentioning,
  loadPool,
  loadStudy,
  must,
  poolTask,
  readJson,
  repository,
  run as runCommand,
  setTaskMaterialLock,
  sha256Hex,
  taskSlug,
  toolIdentity,
  writeJson,
  type Arm,
} from './lib/common.ts';
import {sanitizeIssueText} from './lib/tasks.ts';
import {NOTE_STORES, promptWithNote, storeNote, type NoteStore} from './lib/note.ts';
import {taskPaths} from './lib/workspace.ts';

const USAGE = `Usage: bun tools/run.ts --task ID --arm ARM --repetition N [options]
  --arm ARM          One of the arms of study.json
  --workspace DIR    Work directory of prepare (default: see workspaceDir in lib/common.ts)
  --runs DIR         Run records directory (default: runs/ in the study directory)
  --claude PATH      Claude Code executable (default: claude on PATH)
  --model ID         Override the model of study.json (for smoke tests only)
  --token-budget N  A lower token budget than study.json (for a spend cap)
  --note FILE        A note of an earlier session to put into the home before the run (memory study)
  --note-store NAME  Where the note goes: ${NOTE_STORES.join(' or ')}
  --note-paths LIST  The files that the earlier session changed, with commas between them
  --credentials-file PATH  A file with ANTHROPIC_API_KEY=... or CLAUDE_CODE_OAUTH_TOKEN=... for the agent`;

const {values, studyDir} = cli(
  {
    task: {type: 'string'},
    arm: {type: 'string'},
    repetition: {type: 'string'},
    workspace: {type: 'string'},
    runs: {type: 'string'},
    claude: {type: 'string', default: 'claude'},
    model: {type: 'string'},
    'credentials-file': {type: 'string'},
    'token-budget': {type: 'string'},
    note: {type: 'string'},
    'note-store': {type: 'string'},
    'note-paths': {type: 'string'},
  },
  USAGE,
);
const study = loadStudy(studyDir);
const task = poolTask(loadPool(studyDir), values.task ?? fail('--task is required'));
const arm = (values.arm ?? fail('--arm is required')) as Arm;
if (!study.arms.includes(arm)) fail(`--arm must be one of ${study.arms.join(', ')}`);
const repetition = Number(values.repetition ?? fail('--repetition is required'));
if (!Number.isInteger(repetition) || repetition < 1 || repetition > study.repetitions) fail('bad --repetition');
const model = values.model ?? study.model.id ?? fail('study.json pins no model; pass --model for a smoke test');
const repo = repository(study, task.repository);
const workspace = workspaceDir(values.workspace, studyDir);
const slug = taskSlug(task.id);
const paths = taskPaths(workspace, slug);
if (!existsSync(paths.prepareRecord)) fail(`task ${task.id} is not prepared; run prepare first`);
const prepared = readJson<{snapshotCommit: string; setup: unknown[]}>(paths.prepareRecord);
if (prepared.setup.length === 0 && repo.verifier.setup.length > 0)
  fail(`task ${task.id} was prepared without its repository setup; run prepare without --skip-setup`);
const runDir = join(resolve(values.runs ?? join(studyDir, 'runs')), slug, arm, `rep-${repetition}`);

// A counted record already exists unless every earlier attempt was an infrastructure failure.
const earlier = existsSync(runDir)
  ? readdirSync(runDir)
      .filter(name => name.startsWith('attempt-'))
      .sort()
      .map(name => readJson<{infrastructureFailure: boolean}>(join(runDir, name, 'run.json')))
  : [];
if (earlier.some(r => !r.infrastructureFailure)) {
  console.log(`${task.id} ${arm} rep ${repetition}: already recorded`);
  process.exit(0);
}
if (earlier.length >= 2) {
  console.log(`${task.id} ${arm} rep ${repetition}: two infrastructure failures recorded; the run counts as failed`);
  process.exit(0);
}

const basePrompt = taskPrompt(study, repo, sanitizeIssueText(task.issue.title), sanitizeIssueText(task.issue.body));
const agent = await agentIdentity(values.claude);
const identity = await toolIdentity(studyDir);
const slot = slotPaths(workspace);
const credentials = readCredentials(values['credentials-file']);
const noteStore = values['note-store'] as NoteStore | undefined;
if ((values.note === undefined) !== (noteStore === undefined)) fail('--note and --note-store belong together');
if (noteStore !== undefined && !NOTE_STORES.includes(noteStore)) fail(`--note-store: ${NOTE_STORES.join(' or ')}`);
if (noteStore === 'threadnote' && !isThreadnoteArm(arm)) fail('the bare arm has no Threadnote store');
const prompt =
  noteStore === 'prompt' && values.note !== undefined ? promptWithNote(basePrompt, resolve(values.note)) : basePrompt;
const tokenBudget = Math.min(study.budgets.tokens, Number(values['token-budget'] ?? study.budgets.tokens));

for (let attempt = earlier.length + 1; attempt <= 2; attempt += 1) {
  const outDir = join(runDir, `attempt-${attempt}`);
  mkdirSync(outDir, {recursive: true});
  writeFileSync(join(outDir, 'input.md'), prompt);
  await fillSlot(slot, arm, paths);
  const env = {...agentEnvironment(study, repo, slot, workspace), ...credentials};
  if (values.note !== undefined && noteStore !== undefined && noteStore !== 'prompt')
    await storeNote(
      noteStore,
      resolve(values.note),
      (values['note-paths'] ?? '').split(',').filter(Boolean),
      slot,
      env,
    );
  const args = agentArguments(study, slot, prompt, study.budgets.steps, model);
  console.error(`${task.id} ${arm} rep ${repetition} attempt ${attempt}: running`);
  // Host load (1, 5 and 15 minute averages): other work on the machine can slow the run.
  const loadAtStart = loadavg();
  let invocation: Invocation;
  setTaskMaterialLock(workspace, true);
  try {
    invocation = await invokeAgent({
      claude: values.claude,
      args,
      cwd: slot.repo,
      env,
      outDir,
      tokenBudget,
      wallBudgetMs: study.budgets.wallTimeMinutes * 60_000,
    });
  } catch (error) {
    // A harness crash is an infrastructure failure (protocol section 5).
    const now = new Date().toISOString();
    invocation = {
      startedAt: now,
      endedAt: now,
      wallMs: 0,
      exitCode: null,
      signal: null,
      termination: 'infrastructure',
      infrastructureFailure: true,
      summary: parseStream(''),
    };
    writeFileSync(join(outDir, 'harness-error.txt'), String(error instanceof Error ? error.stack : error));
  } finally {
    setTaskMaterialLock(workspace, false);
  }
  // The bare arm must have no MCP server; otherwise the harness did not run the arm. A Threadnote server that does not
  // connect is a product failure: the run counts, and the record shows it (protocol section 5).
  const servers = invocation.summary.mcpServers;
  const threadnoteConnected = servers.some(s => s.name === 'threadnote' && s.status === 'connected');
  if (!isThreadnoteArm(arm) && servers.length > 0 && invocation.termination !== 'infrastructure') {
    writeFileSync(join(outDir, 'harness-error.txt'), `The bare arm has MCP servers: ${JSON.stringify(servers)}\n`);
    invocation = {...invocation, termination: 'infrastructure', infrastructureFailure: true};
  }
  const strayProcesses = await killProcessesMentioning(slot.root);
  captureSlotRecords(slot, outDir);

  // The final diff: everything the agent changed that git does not ignore, against the snapshot commit.
  await must(['git', 'add', '--all'], {cwd: slot.repo});
  const diff = await runCommand(['git', 'diff', '--cached', '--binary', prepared.snapshotCommit], {cwd: slot.repo});
  writeFileSync(join(outDir, 'final.diff'), diff.stdout);

  const {toolUses, ...summary} = invocation.summary;
  writeJson(join(outDir, 'tool-uses.json'), toolUses);
  writeJson(join(outDir, 'run.json'), {
    schema: 1,
    taskId: task.id,
    repository: repo.id,
    category: task.category,
    arm,
    repetition,
    attempt,
    ...(values.note === undefined
      ? {}
      : {note: {store: noteStore, sha256: sha256Hex(new Uint8Array(await Bun.file(values.note).arrayBuffer()))}}),
    model,
    agent,
    credential: credentialKind(credentials),
    snapshotCommit: prepared.snapshotCommit,
    budgets: {...study.budgets, tokens: tokenBudget},
    startedAt: invocation.startedAt,
    endedAt: invocation.endedAt,
    wallMs: invocation.wallMs,
    loadAverage: {start: loadAtStart, end: loadavg()},
    exitCode: invocation.exitCode,
    signal: invocation.signal,
    termination: invocation.termination,
    infrastructureFailure: invocation.infrastructureFailure,
    threadnoteConnected,
    strayProcessesEnded: strayProcesses,
    diffBytes: Buffer.byteLength(diff.stdout),
    diffSha256: sha256Hex(diff.stdout),
    stream: summary,
    toolCommit: identity.commit,
    toolTreeDirty: identity.dirty,
  });
  redactDirectory(outDir, slot, credentials);
  console.log(
    `${task.id} ${arm} rep ${repetition} attempt ${attempt}: ${invocation.termination}, ` +
      `${invocation.summary.turns} turns, ${Math.round(invocation.wallMs / 1000)} s`,
  );
  if (!invocation.infrastructureFailure) break;
}
