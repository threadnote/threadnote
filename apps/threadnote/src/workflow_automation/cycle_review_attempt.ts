import {validateNativeCycleReview, type NativeCycleSnapshot} from '@threadnote/workflow-automations/cycle-review';
import {nativeCycleReviewContext, type NativeCycleRuntime} from '@threadnote/workflow-automations/cycle-runtime';
import {nativeWorkflowError} from './memory.js';

/** Validate a review against the snapshot and its accepted history; a failure carries its message. */
export const nativeCycleReviewVerdict = (
  runtime: NativeCycleRuntime,
  snapshot: NativeCycleSnapshot,
  report: unknown,
) => {
  try {
    const basis = nativeCycleReviewContext(runtime, snapshot);
    return {
      accepted: true as const,
      value: validateNativeCycleReview(snapshot, report, basis.previous, basis.findingBasis),
    };
  } catch (error) {
    return {accepted: false as const, message: nativeWorkflowError(error).message};
  }
};

/** The stored record of one review attempt. */
export const nativeCycleReviewAttempt = (
  verdict: {readonly accepted: true} | {readonly accepted: false; readonly message: string},
  fields: {
    readonly id: string;
    readonly snapshotId: string;
    readonly digest: string;
    readonly report: string;
    readonly userAuthority?: string | undefined;
  },
) => ({
  id: fields.id,
  snapshotId: fields.snapshotId,
  digest: fields.digest,
  status: verdict.accepted ? ('accepted' as const) : ('invalid' as const),
  message: verdict.accepted ? 'Complete source-bound review.' : verdict.message,
  report: fields.report,
  ...(fields.userAuthority ? {authority: fields.userAuthority} : {}),
});
