import {nativeCycleReviewRecordingMode} from '@threadnote/workflow-automations/cycle-review';
import {nativeCycleReviewContext, type NativeCycleRuntime} from '@threadnote/workflow-automations/cycle-runtime';
import {Array as EffectArray, Predicate} from 'effect';
import * as EffectRecord from 'effect/Record';

const identityFields = ['snapshotId', 'phaseHash', 'snapshotTree', 'status'] as const;

/**
 * The semantic report that a reviewer supplies becomes the complete report of one snapshot. The snapshot decides the
 * recording mode, and a finding cannot be carried when no earlier review exists, so both are set here and `normalized`
 * tells what changed. All other content is checked, not corrected: the cycle refuses it with every problem at once.
 */
export const nativeSnapshotReviewReport = (
  runtime: NativeCycleRuntime,
  snapshot: NativeCycleRuntime['snapshots'][number]['snapshot'],
  supplied: Readonly<Record<string, unknown>>,
) => {
  // nativeCycleReviewLedger is undefined for the snapshots of strict runs, so it cannot tell a first review there.
  const {findingBasis, previous} = nativeCycleReviewContext(runtime, snapshot);
  const first = !findingBasis && !previous;
  const mode = nativeCycleReviewRecordingMode(snapshot);
  const carried = (finding: unknown): finding is Readonly<Record<string, unknown>> =>
    first && Predicate.isObject(finding) && finding.state === 'carried';
  const findings = EffectArray.isArray(supplied.findings) ? supplied.findings : undefined;
  const carriedToNew = EffectArray.filter(findings ?? [], carried);
  const normalized: Readonly<Record<string, unknown>> = {
    ...(supplied.mode !== undefined && supplied.mode !== mode ? {mode} : {}),
    ...(carriedToNew.length > 0 ? {carriedToNew: EffectArray.map(carriedToNew, finding => finding.id)} : {}),
  };
  return {
    // The snapshot reference owns the identity, so a report that names one is refused instead of overwritten.
    foreign: EffectArray.filter(identityFields, field => field in supplied),
    report: {
      snapshotId: snapshot.snapshotId,
      phaseHash: snapshot.phaseHash,
      snapshotTree: snapshot.tree,
      status: 'complete' as const,
      ...supplied,
      mode,
      ...(findings
        ? {findings: EffectArray.map(findings, finding => (carried(finding) ? {...finding, state: 'new'} : finding))}
        : {}),
      ...(supplied.lanes === undefined && EffectArray.isArray(supplied.selected)
        ? {lanes: EffectArray.map(supplied.selected, name => ({name, status: 'complete'}))}
        : {}),
    },
    normalized: EffectRecord.isEmptyRecord(normalized) ? {} : {normalized},
  };
};
