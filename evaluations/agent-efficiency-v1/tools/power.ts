#!/usr/bin/env bun
// Simulated power of H1 and H4 (protocol section 4.4): the chance that the 95% interval of the completion-rate
// difference is above 0 (or above the margin of H4), for a number of tasks and repetitions. It uses no study data.
import {cli, fail} from './lib/common.ts';
import {generator} from './lib/stats.ts';

const USAGE = `Usage: bun tools/power.ts [options]

  --bare RATE        Mean completion rate of the bare arm (default 0.5)
  --margin RATE      Non-inferiority margin: pass when the lower bound is above -RATE (default 0, as in H1)
  --effect POINTS    Mean difference between the arms, as a rate (default 0.15)
  --task-sd SD       Standard deviation of task difficulty, in logits (default 1.5)
  --effect-sd SD     Standard deviation of the effect between tasks, in logits (default 0.5)
  --tasks LIST       Task counts (default 12,24,36,48,72,96)
  --repetitions LIST Repetitions (default 2,3)
  --simulations N    Simulated studies for each cell (default 4000)`;

const {values} = cli(
  {
    bare: {type: 'string', default: '0.5'},
    effect: {type: 'string', default: '0.15'},
    margin: {type: 'string', default: '0'},
    'task-sd': {type: 'string', default: '1.5'},
    'effect-sd': {type: 'string', default: '0.5'},
    tasks: {type: 'string', default: '12,24,36,48,72,96'},
    repetitions: {type: 'string', default: '2,3'},
    simulations: {type: 'string', default: '4000'},
  },
  USAGE,
);
const number = (name: string, text: string) => {
  const value = Number(text);
  return text.trim() !== '' && Number.isFinite(value) ? value : fail(`--${name} must be a number`);
};
const list = (name: string, text: string) => text.split(',').map(part => number(name, part));
const bare = number('bare', values.bare);
const effect = number('effect', values.effect);
const margin = number('margin', values.margin);
if (bare <= 0 || bare + effect >= 1 || bare + effect <= 0) fail('--bare and --bare + --effect must be between 0 and 1');
const taskSd = number('task-sd', values['task-sd']);
const effectSd = number('effect-sd', values['effect-sd']);
const simulations = number('simulations', values.simulations);

const random = generator('agent-efficiency-power');
const normal = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
const logistic = (x: number) => 1 / (1 + Math.exp(-x));

/** The logit whose mean rate over tasks with this spread is `rate` (bisection over a fixed sample of tasks). */
function centerFor(rate: number, sd: number): number {
  const draws = Array.from({length: 20_000}, normal);
  let [low, high] = [-12, 12];
  for (let i = 0; i < 50; i += 1) {
    const middle = (low + high) / 2;
    const mean = draws.reduce((sum, z) => sum + logistic(middle + sd * z), 0) / draws.length;
    if (mean < rate) low = middle;
    else high = middle;
  }
  return (low + high) / 2;
}

const bareCenter = centerFor(bare, taskSd);
const shift = centerFor(bare + effect, Math.hypot(taskSd, effectSd)) - bareCenter;

function power(tasks: number, repetitions: number): number {
  let passes = 0;
  for (let s = 0; s < simulations; s += 1) {
    let sum = 0;
    let squares = 0;
    for (let t = 0; t < tasks; t += 1) {
      const difficulty = bareCenter + taskSd * normal();
      const treated = logistic(difficulty + shift + effectSd * normal());
      const control = logistic(difficulty);
      let difference = 0;
      for (let r = 0; r < repetitions; r += 1) {
        difference += (random() < treated ? 1 : 0) - (random() < control ? 1 : 0);
      }
      difference /= repetitions;
      sum += difference;
      squares += difference * difference;
    }
    const mean = sum / tasks;
    // The normal interval over tasks stands in for the task-clustered bootstrap, which has the same spread.
    const standardError = Math.sqrt(Math.max(0, squares / tasks - mean * mean) / tasks);
    if (mean - 1.96 * standardError > -margin) passes += 1;
  }
  return passes / simulations;
}

console.log(
  `bare ${bare}, effect ${effect}, margin ${margin}, task SD ${taskSd}, effect SD ${effectSd}, ${simulations} simulations`,
);
const repetitions = list('repetitions', values.repetitions);
console.log(`| Tasks | ${repetitions.map(r => `${r} repetitions`).join(' | ')} |`);
console.log(`| ---: | ${repetitions.map(() => '---:').join(' | ')} |`);
for (const tasks of list('tasks', values.tasks)) {
  console.log(`| ${tasks} | ${repetitions.map(r => power(tasks, r).toFixed(2)).join(' | ')} |`);
}
