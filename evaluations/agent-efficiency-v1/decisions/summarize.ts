#!/usr/bin/env bun
// Prints the result of the comparison from the run records: bun decisions/summarize.ts [RUNS_DIR]
import {Glob} from 'bun';
import {join} from 'node:path';

interface Run {
  task: string;
  setup: string;
  costUsd: number | null;
  turns: number;
  wallMs: number;
  testsPass: boolean;
  sawDecision: boolean;
  check: {works: boolean; follows: boolean; stale: boolean};
}
const dir = join(import.meta.dir, process.argv[2] ?? 'runs');
const runs: Run[] = [];
for (const path of new Glob('*/*/rep-*/run.json').scanSync(dir)) runs.push(await Bun.file(join(dir, path)).json());
const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const good = (run: Run) => run.check.works && run.testsPass && run.check.follows;
const tasks = [...new Set(runs.map(run => run.task))].sort();
console.log(
  `| Setup | Runs | Follow the decision | Replaced decision | Saw the text | Mean cost USD | Mean turns | Mean s | ${tasks.join(' | ')} |`,
);
console.log(`| --- | ${'---: | '.repeat(7 + tasks.length)}`);
for (const setup of ['none', 'file', 'native', 'threadnote']) {
  const own = runs.filter(run => run.setup === setup);
  if (own.length === 0) continue;
  const cells = [
    own.length,
    own.filter(good).length,
    own.filter(run => run.check.stale).length,
    own.filter(run => run.sawDecision).length,
    mean(own.map(run => run.costUsd ?? 0)).toFixed(3),
    mean(own.map(run => run.turns)).toFixed(1),
    mean(own.map(run => run.wallMs / 1000)).toFixed(0),
    ...tasks.map(task => own.filter(run => run.task === task && good(run)).length),
  ];
  console.log(`| \`${setup}\` | ${cells.join(' | ')} |`);
}
