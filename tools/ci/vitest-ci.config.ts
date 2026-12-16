// The root config names this setup file only as a string; the import puts it in every Bazel test closure.
import '@threadnote/testing/vitest-setup';
import rootConfig from '../../vitest.config.js';
import {Array as EffectArray} from 'effect';
import {
  ciLongRunningTestGroupNames,
  ciLongRunningTestGroups,
  ciSerializedLongRunningTestGroups,
  type CiLongRunningTestGroupName,
} from './vitest-plan.js';

const lifecycleAlphaVerbs =
  'aliases|atomically|attaches|batches|builds|changes|coalesces|collapses|counts|falls|materializes|serves|shares';
const lifecycleBetaVerbs = 'does|fails|sanitizes|streams|synchronously|treats|uses|visibly|waits';
const lifecycleBetaNested = 'full materialization fallback .* fails closed';
const lifecycleGammaVerbs = 'holds|indexes|keeps|marks|pauses|performs|preserves|prunes|publishes|purges';
const knownLifecycleVerbs = `${lifecycleAlphaVerbs}|${lifecycleBetaVerbs}|${lifecycleGammaVerbs}`;
const lifecycleTestPrefix = 'native code graph lifecycle > ';

const ciLongRunningTestPatterns: Partial<Record<string, RegExp>> = {
  'lifecycle-alpha': new RegExp(`${lifecycleTestPrefix}(?:${lifecycleAlphaVerbs})\\b`, 'u'),
  'lifecycle-beta': new RegExp(`${lifecycleTestPrefix}(?:(?:${lifecycleBetaVerbs})\\b|${lifecycleBetaNested})`, 'u'),
  'lifecycle-gamma': new RegExp(`${lifecycleTestPrefix}(?:${lifecycleGammaVerbs})\\b`, 'u'),
  // The final group is deliberately a fallback. New lifecycle tests cannot be
  // silently omitted merely because their title starts with a new verb.
  'lifecycle-delta': new RegExp(
    `${lifecycleTestPrefix}(?!(?:${knownLifecycleVerbs})\\b|${lifecycleBetaNested}).+`,
    'u',
  ),
};

const isCiLongRunningTestGroupName = (name: string): name is CiLongRunningTestGroupName =>
  EffectArray.some(ciLongRunningTestGroupNames, group => group === name);

/**
 * The root config, narrowed to one CI long-running group when `THREADNOTE_VITEST_LONG_GROUP` names it. Without a group
 * it is the root config unchanged. Object spread replaces arrays, where `mergeConfig` would concatenate them.
 */
export const createVitestConfig = (ciLongRunningGroupName = process.env.THREADNOTE_VITEST_LONG_GROUP) => {
  if (!ciLongRunningGroupName) return rootConfig;
  if (!isCiLongRunningTestGroupName(ciLongRunningGroupName)) {
    throw new Error(`Unknown CI long-running test group: ${ciLongRunningGroupName}`);
  }
  const ciLongRunningGroup = ciLongRunningTestGroups[ciLongRunningGroupName];
  const ciSerializedLongGroup = ciSerializedLongRunningTestGroups.has(ciLongRunningGroupName);

  return {
    ...rootConfig,
    test: {
      ...rootConfig.test,
      maxWorkers: ciSerializedLongGroup ? 1 : 2,
      ...(ciSerializedLongGroup ? {fileParallelism: false} : {}),
      include: [...ciLongRunningGroup],
      testNamePattern: ciLongRunningTestPatterns[ciLongRunningGroupName],
      // Long groups are independently bounded jobs; ordinary shards retain the
      // same fast timeout as local runs so new regressions fail promptly.
      testTimeout: ciLongRunningGroupName === 'load-evidence' ? 600_000 : 180_000,
    },
  };
};

export default createVitestConfig();
