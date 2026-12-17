#!/usr/bin/env bun
// Asks the agent of the run that is still in the slot for a note to the next session. Start it right after run.ts.
//   bun memory/write-note.ts --run DIR --out FILE --credentials-file PATH
import {readFileSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {
  agentArguments,
  agentEnvironment,
  invokeAgent,
  readCredentials,
  redactDirectory,
  slotPaths,
} from '../tools/lib/agent.ts';
import {cli, fail, loadStudy, readJson, repository, workspaceDir} from '../tools/lib/common.ts';

const {values} = cli(
  {run: {type: 'string'}, out: {type: 'string'}, 'credentials-file': {type: 'string'}},
  'Usage: bun memory/write-note.ts --run DIR --out FILE --credentials-file PATH',
);
const studyDir = import.meta.dir;
const study = loadStudy(studyDir);
const runDir = resolve(values.run ?? fail('--run is required'));
const out = resolve(values.out ?? fail('--out is required'));
const record = readJson<{repository: string; model: string; stream: {sessionId: string}}>(join(runDir, 'run.json'));
const workspace = workspaceDir(undefined, studyDir);
const slot = slotPaths(workspace);
const credentials = readCredentials(values['credentials-file']);
const prompt = readFileSync(join(studyDir, 'note-prompt.md'), 'utf8');
const noteDir = join(runDir, 'note');
const invocation = await invokeAgent({
  claude: 'claude',
  args: ['--resume', record.stream.sessionId, ...agentArguments(study, slot, prompt, 5, record.model)],
  cwd: slot.repo,
  env: {...agentEnvironment(study, repository(study, record.repository), slot, workspace), ...credentials},
  outDir: noteDir,
  tokenBudget: 2_000_000,
  wallBudgetMs: 5 * 60_000,
});
redactDirectory(noteDir, slot, credentials);
if (invocation.termination !== 'completed') fail(`the note run ended with ${invocation.termination}`);
const result = readFileSync(join(noteDir, 'stream.jsonl'), 'utf8')
  .split('\n')
  .filter(line => line.includes('"type":"result"'))
  .map(line => (JSON.parse(line) as {result: string}).result)
  .at(-1);
writeFileSync(out, `${(result ?? fail('the note run has no result')).trim()}\n`);
console.log(`wrote ${out}`);
