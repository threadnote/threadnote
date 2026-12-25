import {Context, Effect, Array as EffectArray, Option, Schema, String as EffectString} from 'effect';
import {WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import {NativeCycleDeliverySchema, type NativeCyclePlan} from '@threadnote/workflow-automations/cycle';
import {
  nativeCycleCoverage,
  nativeCycleCoverageAccepts,
  nativeCycleLatestSnapshot,
  nativeCyclePhaseOwnedPaths,
  type NativeCycleRuntime,
} from '@threadnote/workflow-automations/cycle-runtime';
import type {NativeCycleSnapshot} from '@threadnote/workflow-automations/cycle-review';
import {
  bindNativeCycleDeliveryBase,
  fetchMissingNativeMergeCommits,
  nativeCommitDescends,
  readNativeChangedPaths,
  readNativeCycleGitProof,
  verifyNativeCyclePrDelivery,
  verifyNativePrRepository,
} from './cycle_delivery.js';

const fail = (code: string, message: string) => WorkflowAutomationError.make({code, message});
/** The refusal code for a merged PR that brought more to its new base than its review covered. */
export const nativeMergedBaseUnreviewed = 'merged-base-unreviewed';
const gitObjectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

/** Set only by the task delivery route, so it alone can record the first receipt of an already merged PR. */
export const CurrentNativeFirstMergedDelivery = Context.Reference<boolean>('threadnote/NativeFirstMergedDelivery', {
  defaultValue: () => false,
});

/**
 * Select the reviewed and validated source that a merged PR head carries. A merged head cannot change, so a phase
 * reopened after the merge still delivers what was merged:
 * - the current validation, when the head has its tree;
 * - a retained validation of the same phase contract with an accepted snapshot of the head tree;
 * - the current validation of a later head, when the merged head has an accepted review and the later head descends
 *   from it with only base changes (checked against the merge commit by `requireNativePhaseChangesMerged`).
 * The newest snapshot of a tree decides its review, so a later blocking review is never bypassed by an older one.
 */
export const selectNativeFirstMergedSource = Effect.fn('workflowAutomation.cycle.selectFirstMergedSource')(function* (
  repo: string,
  runtime: NativeCycleRuntime,
  phaseId: string,
  prUrl: string,
  prHead: string,
) {
  const proof = runtime.state.phases[phaseId];
  if (!proof?.validation || !proof.head || !proof.tree || proof.delivery || proof.status !== 'validated')
    return yield* fail('not-ready', 'A merged PR delivery needs the current validation of the phase.');
  if (!gitObjectId.test(prHead)) return yield* fail('invalid-pr-receipt', 'The merged PR head is not a commit ID.');
  const {remote} = yield* verifyNativePrRepository(repo, prUrl);
  yield* fetchMissingNativeMergeCommits(repo, remote, [prHead]);
  const read = yield* readNativeCycleGitProof(repo, ['rev-parse', '--verify', '--end-of-options', `${prHead}^{tree}`]);
  const prTree = EffectString.trim(read.stdout);
  if (read.exitCode !== 0 || EffectString.trim(read.stderr) || !gitObjectId.test(prTree))
    return yield* fail(
      'merged-head-unavailable',
      `Git could not read the merged PR head ${prHead}. Fetch it from remote ${remote}, then retry.`,
    );
  const accepts = (snapshot: NativeCycleSnapshot) => nativeCycleCoverageAccepts(nativeCycleCoverage(runtime, snapshot));
  const current = nativeCycleLatestSnapshot(runtime, phaseId, proof.phaseHash);
  const currentAccepted = current?.snapshot.tree === proof.tree && accepts(current.snapshot);
  const currentSource = {head: proof.head, tree: proof.tree, validation: proof.validation};
  if (prTree === proof.tree) {
    if (!current || !currentAccepted)
      return yield* fail('review-pending', 'Retain the current reviewed validation snapshot before delivery.');
    return {prHead, prTree, ...currentSource, head: prHead, snapshot: current.snapshot, prSnapshot: current.snapshot};
  }
  const reviewed = (phaseHash: string) => {
    const snapshots = EffectArray.filter(
      runtime.snapshots,
      ({snapshot}) => snapshot.phaseId === phaseId && snapshot.phaseHash === phaseHash && snapshot.tree === prTree,
    );
    const latest = EffectArray.last(snapshots);
    const preferred = Option.orElse(
      EffectArray.findLast(snapshots, entry => entry.snapshot.head === prHead),
      () => latest,
    );
    return Option.isSome(latest) &&
      Option.isSome(preferred) &&
      accepts(latest.value.snapshot) &&
      accepts(preferred.value.snapshot)
      ? preferred.value.snapshot
      : undefined;
  };
  const retained = Option.getOrUndefined(
    EffectArray.findLast(proof.history ?? [], entry => entry.phaseHash === proof.phaseHash && entry.tree === prTree),
  );
  const retainedSnapshot = retained ? reviewed(retained.phaseHash) : undefined;
  if (retained && retainedSnapshot)
    return {
      prHead,
      prTree,
      head: prHead,
      tree: prTree,
      validation: retained.validation,
      snapshot: retainedSnapshot,
      prSnapshot: retainedSnapshot,
    };
  const prSnapshot = reviewed(proof.phaseHash);
  if (current && currentAccepted && prSnapshot && (yield* nativeCommitDescends(repo, prHead, proof.head)))
    return {prHead, prTree, ...currentSource, snapshot: current.snapshot, prSnapshot};
  return yield* fail(
    'merged-source-unreviewed',
    `The merged PR head ${prHead} has no accepted review and validation in phase ${phaseId}: its tree is not the validated tree, no retained validation has it, and the current validated head does not descend from it after an accepted review. A merged PR head cannot change: review the source that was merged and validate it or a later head that adds only base changes.`,
  );
});

/**
 * When the current validation is not of the merged head tree, it must not hold phase changes that the merged PR does
 * not carry, and it must not revert any that it does. The paths owned by the phase in the merged head snapshot or in
 * the current snapshot must match the merge commit, or the current snapshot base when that base already holds the
 * merge, so paths that only the base changed do not count.
 */
const requireNativePhaseChangesMerged = Effect.fn('workflowAutomation.cycle.requirePhaseChangesMerged')(function* (
  repo: string,
  runtime: NativeCycleRuntime,
  phaseId: string,
  prSnapshotId: string,
  mergeCommit: string,
  prUrl: string,
) {
  const proof = runtime.state.phases[phaseId];
  const merged = EffectArray.findFirst(
    runtime.snapshots,
    entry => entry.snapshot.phaseId === phaseId && entry.snapshot.snapshotId === prSnapshotId,
  );
  const latest = proof ? nativeCycleLatestSnapshot(runtime, phaseId, proof.phaseHash) : undefined;
  if (!proof?.head || !latest || latest.snapshot.tree !== proof.tree || Option.isNone(merged))
    return yield* fail('review-pending', 'Retain the reviewed snapshots of the merged and the validated source.');
  const owned = [...new Set([...nativeCyclePhaseOwnedPaths(merged.value), ...nativeCyclePhaseOwnedPaths(latest)])];
  // Without a pathspec Git would compare every path, including paths that only the base changed.
  if (owned.length === 0) return;
  const base = latest.snapshot.declaredBaseHead;
  const comparison = (yield* nativeCommitDescends(repo, mergeCommit, base)) ? base : mergeCommit;
  const diff = yield* readNativeCycleGitProof(
    repo,
    ['--literal-pathspecs', 'diff', '--name-only', '-z', '--no-renames', comparison, proof.head, '--', ...owned],
    undefined,
    64_000,
  );
  if (diff.exitCode !== 0 || EffectString.trim(diff.stderr))
    return yield* fail('merged-head-unavailable', `Git could not compare the phase source with ${comparison}.`);
  const missing = EffectArray.filter(EffectString.split(diff.stdout, '\0'), Boolean);
  if (missing.length > 0)
    return yield* fail(
      'merged-source-incomplete',
      `The current validation of phase ${phaseId} changes files that PR ${prUrl} did not merge: ${EffectArray.join(missing, ', ')}. Deliver those changes in a new PR, or remove them from the phase, then retry.`,
    );
});

/**
 * A phase can get a new base after its review. The PR then also carries the changes of the old base, unless its target
 * already had them. Every file that the PR changed must have been reviewed from the state that it had in the target.
 */
const requireMergedDiffReviewed = Effect.fn('workflowAutomation.cycle.requireMergedDiffReviewed')(function* (
  repo: string,
  runtime: NativeCycleRuntime,
  phase: NativeCyclePlan['phases'][number],
  reviewed: NativeCycleSnapshot,
  prHead: string,
  mergeCommit: string,
) {
  const baseChanged = EffectArray.some(runtime.snapshots, ({snapshot}) => {
    const base = snapshot.comparisonEvidence?.baseBranch;
    return snapshot.phaseId === phase.id && base !== undefined && base !== phase.baseBranch;
  });
  if (!baseChanged) return;
  const parent = `${mergeCommit}^1`;
  const second = yield* readNativeCycleGitProof(repo, ['rev-parse', '--verify', '--quiet', `${mergeCommit}^2`]);
  let target = parent;
  let merged = mergeCommit;
  if (second.exitCode !== 0) {
    // The parent of a rebase merge can be a commit of this PR, so only the point where the PR left the target counts.
    const fork = yield* readNativeCycleGitProof(repo, ['merge-base', parent, prHead]);
    target = EffectString.trim(fork.stdout);
    merged = prHead;
    if (fork.exitCode !== 0 || !gitObjectId.test(target))
      return yield* fail('merged-head-unavailable', `Git could not find where ${prHead} left the target of its merge.`);
  }
  const unlike = new Set(yield* readNativeChangedPaths(repo, target, reviewed.scopeBase));
  const unreviewed = EffectArray.filter(yield* readNativeChangedPaths(repo, target, merged), path => unlike.has(path));
  if (unreviewed.length > 0)
    return yield* fail(
      nativeMergedBaseUnreviewed,
      `The base of phase ${phase.id} changed, and its review did not cover all that this PR brought to ${phase.baseBranch}: ${EffectArray.join(unreviewed.slice(0, 5), ', ')}${unreviewed.length > 5 ? ', ...' : ''}. Reopen the phase and record a snapshot and a full review of it with the new base.`,
    );
});

/**
 * Verify the first receipt of a PR that the provider reports as merged. Live source and branch checks do not apply,
 * because the merge froze the PR head: the provider head must be exactly the receipt PR head, which carries reviewed
 * and validated source, and the merge commit must preserve that change on its base.
 */
export const verifyNativeFirstMergedDelivery = Effect.fn('workflowAutomation.cycle.verifyFirstMergedDelivery')(
  function* (repo: string, runtime: NativeCycleRuntime, phase: NativeCyclePlan['phases'][number], input: unknown) {
    const delivery = yield* Schema.decodeUnknownEffect(NativeCycleDeliverySchema)(input, {
      onExcessProperty: 'error',
    }).pipe(Effect.mapError(() => fail('invalid-pr-receipt', 'Invalid merged PR delivery receipt.')));
    const pr = delivery.pr;
    if (
      delivery.delivery !== 'pr' ||
      delivery.phaseId !== phase.id ||
      !pr ||
      pr.state !== 'merged' ||
      pr.baseRefBinding ||
      delivery.watch ||
      delivery.mergedSource
    )
      return yield* fail('invalid-pr-receipt', 'A first merged PR receipt names only the exact merged PR head.');
    const source = yield* selectNativeFirstMergedSource(repo, runtime, phase.id, pr.url, pr.headSha);
    if (delivery.headSha !== source.head || delivery.validatedTree !== source.tree)
      return yield* fail('pr-source-mismatch', 'The receipt must bind the validated source of the merged PR head.');
    // The provider proof concerns the frozen PR head, which a later validated head can descend from.
    const observed = yield* verifyNativeCyclePrDelivery(
      repo,
      {...delivery, headSha: pr.headSha, validatedTree: source.prTree},
      {allowMerged: true, requireEvidence: true, expectedMerge: {headSha: pr.headSha, tree: source.prTree}},
    );
    // Ancestry is not proof here: the provider must report exactly the reviewed head.
    if (observed.identity.state !== 'merged' || observed.identity.headSha !== pr.headSha || observed.retargeted)
      return yield* fail(
        'pr-source-mismatch',
        'The provider must report this PR merged at exactly the receipt head, into the same repository and base.',
      );
    const mergeCommit = observed.mergeCommit;
    if (!mergeCommit || !gitObjectId.test(mergeCommit))
      return yield* fail('pr-source-mismatch', 'GitHub did not return the exact merge commit.');
    yield* requireMergedDiffReviewed(repo, runtime, phase, source.prSnapshot, pr.headSha, mergeCommit);
    if (source.prTree !== runtime.state.phases[phase.id]?.tree)
      yield* requireNativePhaseChangesMerged(
        repo,
        runtime,
        phase.id,
        source.prSnapshot.snapshotId,
        mergeCommit,
        pr.url,
      );
    const bound = yield* bindNativeCycleDeliveryBase(repo, phase.baseBranch, delivery);
    return {
      delivery: {...bound, mergedSource: {headSha: pr.headSha, mergeCommit}},
      head: source.head,
      tree: source.tree,
      validation: source.validation,
    };
  },
);
