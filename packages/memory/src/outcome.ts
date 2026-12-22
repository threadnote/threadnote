import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import type {MemoryKind} from './types.js';

const MEMORY_OUTCOME_HEADER = 'outcome';
export const MEMORY_OUTCOME_RESULTS = ['succeeded', 'failed', 'partial'] as const;
export const MAX_MEMORY_OUTCOME_ATTEMPTED_LENGTH = 500;
export const MAX_MEMORY_OUTCOME_COMMAND_LENGTH = 1_000;
const MAX_MEMORY_OUTCOME_BYTES = 8_192;
const RUNNER = /^[a-z][a-z0-9-]{0,31}$/u;
/** Characters that can break the one header line or a rendered line. */
const CONTROL = /[\p{Cc}\u2028\u2029]/u;

export type MemoryOutcomeResult = (typeof MEMORY_OUTCOME_RESULTS)[number];

export type MemoryOutcomeStatus = 'verified' | 'reported';

/** The observed test run that decided the status. It can contradict the claimed result. */
export interface MemoryOutcomeRun {
  readonly runner: string;
  readonly exitStatus: number | 'nonzero';
  readonly observedAt: string;
}

export interface MemoryOutcome {
  readonly attempted: string;
  readonly result: MemoryOutcomeResult;
  /** `verified` means that a captured run in the author's local session matched the claim. */
  readonly verification?: {
    readonly command: string;
    readonly status: MemoryOutcomeStatus;
    readonly run?: MemoryOutcomeRun;
  };
}

export function memoryOutcomeStatus(outcome: MemoryOutcome | undefined): MemoryOutcomeStatus | undefined {
  return outcome === undefined ? undefined : (outcome.verification?.status ?? 'reported');
}

/**
 * The ranking of outcomes: verified first, then reported, then memories without an outcome. A caller that also gives
 * the result puts failed outcomes before all of these.
 */
export function memoryOutcomeRank(status: MemoryOutcomeStatus | undefined, result?: MemoryOutcomeResult): number {
  if (result === 'failed') return -1;
  return status === 'verified' ? 0 : status === 'reported' ? 1 : 2;
}

/** True when the observed exit status proves the claimed result. */
export function memoryOutcomeRunSupports(result: MemoryOutcomeResult, exitStatus: number | 'nonzero'): boolean {
  return result === 'partial' || (result === 'succeeded') === (exitStatus === 0);
}

/** One line for agents. The claim itself is the author's text, so it is left out. */
export function describeMemoryOutcome(outcome: Pick<MemoryOutcome, 'result' | 'verification'>): string {
  const run = outcome.verification?.run;
  return EffectArray.join(
    [
      outcome.result,
      outcome.verification?.status ?? 'reported',
      ...(run === undefined
        ? []
        : [
            `${run.runner} ${run.exitStatus === 'nonzero' ? 'exit nonzero' : `exit ${run.exitStatus}`} at ${run.observedAt}`,
          ]),
    ],
    '; ',
  );
}

export function formatMemoryOutcomeLine(kind: MemoryKind, outcome: MemoryOutcome | undefined): string | undefined {
  if (outcome === undefined || kind !== 'durable') return undefined;
  const valid = validMemoryOutcome(outcome);
  if (valid === undefined) throw new Error('Invalid memory outcome metadata.');
  return `${MEMORY_OUTCOME_HEADER}: ${JSON.stringify(valid)}`;
}

/** A malformed, duplicate, oversized or non-durable outcome is no outcome: never an error, never verified. */
export function parseMemoryOutcomeLines(lines: readonly string[], kind: MemoryKind): MemoryOutcome | undefined {
  const matches = EffectArray.filter(lines, line => /^\s*outcome\s*:/iu.test(line));
  const prefix = `${MEMORY_OUTCOME_HEADER}: `;
  if (kind !== 'durable' || matches.length !== 1 || !EffectString.startsWith(prefix)(matches[0])) return undefined;
  const value = EffectString.slice(prefix.length)(matches[0]);
  if (value.length > MAX_MEMORY_OUTCOME_BYTES) return undefined;
  try {
    const outcome = validMemoryOutcome(JSON.parse(value));
    return outcome !== undefined && JSON.stringify(outcome) === value ? outcome : undefined;
  } catch {
    return undefined;
  }
}

/** Returns the outcome in canonical field order, so that comparing the serialized form also rejects unknown fields. */
export function validMemoryOutcome(value: unknown): MemoryOutcome | undefined {
  if (!isRecord(value) || !boundedText(value.attempted, MAX_MEMORY_OUTCOME_ATTEMPTED_LENGTH)) return undefined;
  const result = EffectArray.findFirst(MEMORY_OUTCOME_RESULTS, candidate => candidate === value.result);
  if (result._tag === 'None') return undefined;
  const outcome: MemoryOutcome = {attempted: value.attempted, result: result.value};
  if (value.verification === undefined) return bounded(outcome);
  const verification = value.verification;
  if (
    !isRecord(verification) ||
    !boundedText(verification.command, MAX_MEMORY_OUTCOME_COMMAND_LENGTH) ||
    (verification.status !== 'verified' && verification.status !== 'reported')
  )
    return undefined;
  const run = verification.run === undefined ? undefined : validRun(verification.run);
  if (verification.run !== undefined && run === undefined) return undefined;
  if (
    verification.status === 'verified' &&
    (run === undefined || !memoryOutcomeRunSupports(result.value, run.exitStatus))
  )
    return undefined;
  return bounded({
    ...outcome,
    verification: {
      command: verification.command,
      status: verification.status,
      ...(run === undefined ? {} : {run}),
    },
  });
}

function validRun(value: unknown): MemoryOutcomeRun | undefined {
  if (!isRecord(value) || typeof value.runner !== 'string' || !RUNNER.test(value.runner)) return undefined;
  const {exitStatus, observedAt} = value;
  if (exitStatus !== 'nonzero' && !(typeof exitStatus === 'number' && Number.isSafeInteger(exitStatus)))
    return undefined;
  if (typeof observedAt !== 'string' || observedAt.length > 32) return undefined;
  const instant = new Date(observedAt);
  if (Number.isNaN(instant.getTime()) || instant.toISOString() !== observedAt) return undefined;
  return {runner: value.runner, exitStatus, observedAt};
}

function bounded(outcome: MemoryOutcome): MemoryOutcome | undefined {
  return new TextEncoder().encode(JSON.stringify(outcome)).byteLength <= MAX_MEMORY_OUTCOME_BYTES ? outcome : undefined;
}

function boundedText(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum && !CONTROL.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !EffectArray.isArray(value);
}
