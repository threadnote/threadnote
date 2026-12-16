#!/usr/bin/env bun
// Deterministic task selection (protocol section 4.4) and run order (section 5).
//
// Step 1: `sample --protocol-commit <id>` writes tasks/order.json: every pool task of each repository and category,
// in the order given by the seed.
// Step 2: `sample --protocol-commit <id> --finalize` walks that order with the qualification records that `prepare`
// writes. It writes tasks/selection.json and tasks/schedule.json, or lists the tasks that still need `prepare`.
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {cli, fail, loadPool, loadStudy, readJson, taskSlug, toolIdentity, writeJson} from './lib/common.ts';
import {quotas, runSchedule, sampledOrder, seedFromCommit} from './lib/tasks.ts';

const USAGE = `Usage: bun tools/sample.ts (--protocol-commit SHA | --seed HEX) [--finalize]
  --protocol-commit   The frozen protocol commit ID; the seed is its SHA-256 (section 4.4)
  --seed              A seed in hex, for dry runs before the freeze
  --finalize          Select tasks from tasks/order.json and tasks/qualification/, and write the run schedule`;

const {values, studyDir} = cli(
  {'protocol-commit': {type: 'string'}, seed: {type: 'string'}, finalize: {type: 'boolean'}},
  USAGE,
);
const seed = values['protocol-commit']
  ? seedFromCommit(values['protocol-commit'])
  : (values.seed ?? fail('--protocol-commit or --seed is required'));
const study = loadStudy(studyDir);
const pool = loadPool(studyDir);
const categories = ['cross-file', 'local'] as const;

/** Protocol section 4.2, rule 7: the recorded comparison of the issue with the hidden tests, made before any run. */
interface IssueMatch {
  readonly taskId: string;
  readonly decision: 'accepted' | 'rejected';
  readonly reason: string;
  /** A person, or the ID of the model that made the review. */
  readonly reviewer: string;
  /** Whether the issue names the code to change; recorded, not a reason to reject. */
  readonly namesCode: boolean;
}

function issueMatch(taskId: string): IssueMatch | null {
  const path = join(studyDir, 'tasks', 'issue-match', `${taskSlug(taskId)}.json`);
  if (!existsSync(path)) return null;
  const match = readJson<IssueMatch>(path);
  if (match.taskId !== taskId) fail(`${path}: taskId must be ${taskId}`);
  if (match.decision !== 'accepted' && match.decision !== 'rejected')
    fail(`${path}: decision must be accepted or rejected`);
  if (!match.reason || !match.reviewer || typeof match.namesCode !== 'boolean')
    fail(`${path}: reason, reviewer and namesCode are required`);
  return match;
}

interface Qualification {
  readonly taskId: string;
  readonly status: 'qualified' | 'rejected';
  readonly rule?: string;
  readonly reason?: string;
}

const orderPath = join(studyDir, 'tasks', 'order.json');
if (!values.finalize) {
  const strata = study.repositories.flatMap(repo =>
    categories.map(category => {
      const quota = quotas(study.sampling, repo.id);
      const ids = pool.tasks.filter(t => t.repository === repo.id && t.category === category).map(t => t.id);
      if (ids.length < quota[category]) {
        console.warn(`warning: ${repo.id} ${category} has ${ids.length} candidates, quota ${quota[category]}`);
      }
      return {repository: repo.id, category, quota: quota[category], order: sampledOrder(seed, ids)};
    }),
  );
  const identity = await toolIdentity(studyDir);
  writeJson(orderPath, {
    schema: 1,
    seed,
    protocolCommit: values['protocol-commit'] ?? null,
    toolCommit: identity.commit,
    toolTreeDirty: identity.dirty,
    strata,
  });
  console.log(`wrote ${orderPath}`);
  process.exit(0);
}

if (!existsSync(orderPath)) fail('missing tasks/order.json; run sample without --finalize first');
const order = readJson<{
  seed: string;
  strata: {repository: string; category: string; quota: number; order: string[]}[];
}>(orderPath);
if (order.seed !== seed) fail('the seed differs from the seed of tasks/order.json');

const selected: {taskId: string; repository: string; category: string; rank: number}[] = [];
const skipped: {taskId: string; rule?: string; reason?: string; replacement: boolean}[] = [];
const needed: string[] = [];
const unreviewed: string[] = [];
for (const stratum of order.strata) {
  let taken = 0;
  for (const [index, taskId] of stratum.order.entries()) {
    if (taken === stratum.quota) break;
    const match = issueMatch(taskId);
    if (match?.decision === 'rejected') {
      skipped.push({taskId, rule: '4.2.7', reason: match.reason, replacement: false});
      continue;
    }
    const path = join(studyDir, 'tasks', 'qualification', `${taskSlug(taskId)}.json`);
    if (!existsSync(path)) {
      // Qualify in order: the next unqualified tasks, as many as the stratum still needs.
      const open = stratum.order.slice(index).filter(id => issueMatch(id)?.decision !== 'rejected');
      needed.push(...open.slice(0, stratum.quota - taken));
      break;
    }
    const record = readJson<Qualification>(path);
    if (record.status === 'qualified' && match === null) {
      unreviewed.push(taskId);
      taken += 1;
    } else if (record.status === 'qualified') {
      selected.push({taskId, repository: stratum.repository, category: stratum.category, rank: index + 1});
      taken += 1;
    } else {
      // Section 4.4: a verifier failure on the merge commit is a recorded replacement. Other rejections fail pool
      // rules 4.2.2 or 4.2.3, which need a real test run; the task is not a pool task.
      skipped.push({taskId, rule: record.rule, reason: record.reason, replacement: record.rule === '4.4'});
    }
  }
  if (taken < stratum.quota && !needed.some(id => stratum.order.includes(id))) {
    fail(`${stratum.repository} ${stratum.category}: only ${taken} of ${stratum.quota} tasks qualify`);
  }
}
if (needed.length > 0 || unreviewed.length > 0) {
  if (needed.length > 0) console.log('Run prepare for these tasks, then run sample --finalize again:');
  for (const id of needed) console.log(`  ${id}`);
  if (unreviewed.length > 0) console.log('Record tasks/issue-match/<task>.json for these tasks (protocol rule 4.2.7):');
  for (const id of unreviewed) console.log(`  ${id}`);
  process.exit(3);
}
const schedule = runSchedule(
  seed,
  selected.map(s => s.taskId),
  study.repetitions,
  study.arms,
);
const identity = await toolIdentity(studyDir);
writeJson(join(studyDir, 'tasks', 'selection.json'), {
  schema: 1,
  seed,
  toolCommit: identity.commit,
  toolTreeDirty: identity.dirty,
  tasks: selected,
  skipped,
});
writeJson(join(studyDir, 'tasks', 'schedule.json'), {schema: 1, seed, runs: schedule});
console.log(`selected ${selected.length} tasks, skipped ${skipped.length}; scheduled ${schedule.length} runs`);
