import {Array as EffectArray, Option} from 'effect';
import * as EffectString from 'effect/String';
import type {TestRunner} from './recognizer.js';

/**
 * Reads what Vitest or Jest says about its own result in the output of a command. This guards against a misread output,
 * not against an agent that writes a false one: the agent can write to the capture store too.
 */

export type TestRunOutput = 'failed' | 'passed';

interface SummaryFormat {
  /** A complete summary line as its label and value. */
  readonly line: RegExp;
  /** The two labels that count test files and tests. */
  readonly counts: readonly [string, string];
  /** The labels of the whole summary of a passed run. Another line between them, such as `Errors`, is a failure. */
  readonly passed: RegExp;
}

const FORMATS: Partial<Record<TestRunner, SummaryFormat>> = {
  vitest: {
    line: /^ *(Test Files|Tests|Type Errors|Errors|Leaks|Start at) {2}(\S.*)$/u,
    counts: ['Test Files', 'Tests'],
    passed: /^Test Files,Tests,(?:Type Errors,)?Start at(?:,|$)/u,
  },
  jest: {
    line: /^(Test Suites|Tests|Snapshots|Time): +(\S.*)$/u,
    counts: ['Test Suites', 'Tests'],
    passed: /^Test Suites,Tests,Snapshots,Time(?:,|$)/u,
  },
};

/** `1 failed | 2 passed (3)`, or `1 skipped, 2 passed, 2 of 3 total`. */
const COUNTS = /^\d+ [a-z\d ]+(?:(?: \| |, )\d+ [a-z\d ]+)*(?: \(\d+\))?$/u;
const FAILURE = /(?:^| )[1-9]\d* (?:failed|errors?)\b/u;
const PASS = /(?:^| )[1-9]\d* passed\b/u;
// eslint-disable-next-line no-control-regex
const COLOR = /\u001b\[[0-9;]*m/gu;

/**
 * The result in the one summary of `text`, or `undefined` without a clear one. `complete` means that no filter can have
 * removed a line from the summary; without it the result is never `passed`.
 */
export function readRunnerSummary(runner: TestRunner, text: string, complete: boolean): TestRunOutput | undefined {
  const format = FORMATS[runner];
  if (format === undefined) return undefined;
  const lines = EffectArray.map(EffectString.split('\n')(EffectString.replace(COLOR, '')(text)), line => {
    const match = format.line.exec(EffectString.trimEnd(line));
    if (match === null) return undefined;
    const [, label, value] = match;
    const isCount = EffectArray.contains(format.counts, label);
    return isCount && !COUNTS.test(value) ? undefined : {label, value, isCount};
  });
  const counts = EffectArray.filter(lines, line => line?.isCount === true);
  if (EffectArray.some(format.counts, label => EffectArray.filter(counts, line => line?.label === label).length > 1))
    return undefined;
  const start = Option.getOrUndefined(EffectArray.findFirstIndex(lines, line => line?.isCount === true));
  if (start === undefined) return undefined;
  const block = EffectArray.takeWhile(lines.slice(start), line => line !== undefined);
  if (EffectArray.some([...counts, ...block], line => FAILURE.test(line?.value ?? ''))) return 'failed';
  const labels = EffectArray.join(
    EffectArray.map(block, line => line?.label ?? ''),
    ',',
  );
  return complete && format.passed.test(labels) && EffectArray.every(counts, line => PASS.test(line?.value ?? ''))
    ? 'passed'
    : undefined;
}
