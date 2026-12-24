/** Short receipts for recorded evidence, and the lookup that shows the complete record again. */
import type {NativeCycleValidation} from '@threadnote/workflow-automations/cycle';
import {NativeCycleReviewSchema, nativeCycleOpenFindingIds} from '@threadnote/workflow-automations/cycle-review';
import type {NativeWorkflowState} from '@threadnote/workflow-automations/native';
import {Array as EffectArray, Option, Schema, Struct} from 'effect';
import * as EffectString from 'effect/String';

type Cycle = NonNullable<NativeWorkflowState['cycle']>;
type ReviewAttempt = Cycle['attempts'][number];

const decodeReport = Schema.decodeUnknownOption(Schema.fromJsonString(NativeCycleReviewSchema));
const validationKeyPrefix = 'validation-';

/** The caller just sent the report, so the receipt names what was stored and not the report itself. */
export const reviewAttemptReceipt = (attempt: ReviewAttempt) => ({
  ...Struct.omit(attempt, ['report']),
  ...Option.match(decodeReport(attempt.report), {
    onNone: () => ({}),
    onSome: report => ({findingCount: report.findings.length, openFindingIds: nativeCycleOpenFindingIds(report)}),
  }),
});

/** Counts of the stored checks and acceptance items; `outputKey` shows their text in a packet task view. */
export const validationReceipt = (phaseId: string, validation: NativeCycleValidation) => ({
  ...validation,
  checks: validation.checks.length,
  acceptance: validation.acceptance.length,
  outputKey: validationKeyPrefix + phaseId,
});

/** The complete review attempt or validation that a receipt names. */
export const recordedEvidence = (cycle: Cycle | undefined, key: string) => {
  if (!cycle) return undefined;
  if (EffectString.startsWith(validationKeyPrefix)(key)) {
    const phaseId = EffectString.slice(validationKeyPrefix.length)(key);
    const validation = cycle.state.phases[phaseId]?.validation;
    return validation && {phaseId, validation};
  }
  const attempt = Option.getOrUndefined(EffectArray.findFirst(cycle.attempts, item => item.id === key));
  return (
    attempt && {
      attempt: {...attempt, report: Option.getOrElse(decodeReport(attempt.report), () => attempt.report)},
    }
  );
};
