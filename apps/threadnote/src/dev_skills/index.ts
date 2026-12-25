import {Array as EffectArray, Option as EffectOption} from 'effect';
import {Effect} from 'effect';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {realHomePath} from '../setup/lock.js';
import {listDevSkillsTargets} from '../agent_integration/skill_targets.js';
import type {DevSkillsAction, DevSkillsPlan, DevSkillsResult, DevSkillsSelector, DevSkillsStatus} from './contract.js';
import {applyCapturedDevSkills} from './mutation.js';
import {loadDevSkillsBundle} from './manifest.js';
import {planMutation} from './plan.js';
import {
  consumerId,
  enrollmentContext,
  hasDevSkillsHomeState,
  isAbsentHome,
  readReceipt,
  withoutFormerNames,
  workflowPaths,
} from './registry.js';
import {withDevSkillsMutationLease, type DevSkillsMutationLease} from './lease.js';
import {devSkillsReadiness} from './readiness.js';
import {readDevSkillsRefresh as readRefresh} from './refresh_state.js';
import {installedSummary} from './capabilities.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

export {readDevSkillsRuntimeCapabilities} from './capabilities.js';

export {withDevSkillsMutationLease};
export {withDevSkillsRemovalLease} from './lease.js';
export type {DevSkillsMutationLease};
export * from './contract.js';
export const listDevSkills = Effect.fn('devSkills.list')(function* (_config: RuntimeConfig) {
  const bundle = yield* loadDevSkillsBundle();
  return {schemaVersion: 1 as const, bundle: bundle.manifest, surfaces: listDevSkillsTargets()};
});
export const previewDevSkills = Effect.fn('devSkills.preview')(function* (
  config: RuntimeConfig,
  action: DevSkillsAction,
  selector: DevSkillsSelector,
  options: {readonly reinstallMissingStore?: boolean} = {},
) {
  const bundle = yield* loadDevSkillsBundle();
  const mutation = yield* planMutation(config, bundle, action, selector, options);
  const receipt = (yield* readReceipt(mutation.plan.target)).receipt;
  return {
    ...mutation.plan,
    readiness: yield* devSkillsReadiness(
      config,
      mutation.plan.target,
      receipt && EffectRecord.keys(receipt.consumers).length ? receipt.manifest : undefined,
    ),
  } satisfies DevSkillsPlan;
});
export const statusDevSkills = Effect.fn('devSkills.status')(function* (
  config: RuntimeConfig,
  selector?: DevSkillsSelector,
) {
  const bundle = yield* loadDevSkillsBundle();
  const context = yield* enrollmentContext(config);
  const selectors: DevSkillsSelector[] = selector
    ? [selector]
    : EffectArray.map(EffectRecord.values(context.homeIndex.targets), entry => ({
        agent: entry.target.surfaceId,
        profile: entry.target.profile,
        scope: entry.target.scope,
        cwd: entry.target.cwd,
      }));
  const refresh = yield* readRefresh(config).pipe(Effect.result);
  const targets: DevSkillsStatus[] = [];
  for (const selected of selectors) {
    const mutation = yield* planMutation(config, bundle, 'install', selected);
    const receipt = (yield* readReceipt(mutation.plan.target)).receipt;
    targets.push({
      target: mutation.plan.target,
      consumerId: mutation.plan.consumerId,
      installationState: mutation.plan.installationState,
      enrolled: context.homeIndex.targets[mutation.plan.consumerId]?.state === 'enrolled',
      enrollmentState: context.homeIndex.targets[mutation.plan.consumerId]?.state ?? 'unregistered',
      enabled: context.homeIndex.targets[mutation.plan.consumerId]?.enabled ?? false,
      ...(receipt?.consumers[mutation.plan.consumerId] &&
      !EffectArray.some(mutation.plan.issues, issue =>
        ['generation-conflict', 'historical-ownership-conflict', 'incomplete'].includes(issue.code),
      )
        ? {installed: installedSummary(receipt.manifest)}
        : {}),
      ...(receipt && EffectRecord.keys(receipt.consumers).length ? {installedDigest: receipt.manifest.digest} : {}),
      ...(refresh._tag === 'Success' &&
      refresh.success !== undefined &&
      EffectOption.getOrUndefined(
        EffectOption.map(EffectOption.fromNullishOr(refresh.success?.targets), __effectOptionalTargets =>
          EffectOption.getOrUndefined(
            EffectArray.findFirst(__effectOptionalTargets, item => item.consumerId === mutation.plan.consumerId),
          ),
        ),
      )
        ? {
            lastRefresh: EffectOption.getOrUndefined(
              EffectArray.findFirst(refresh.success.targets, item => item.consumerId === mutation.plan.consumerId),
            )!.outcome,
          }
        : {}),
      issues: [
        ...EffectArray.filter(mutation.plan.issues, issue => issue.code !== 'explicit-update-required'),
        ...(refresh._tag === 'Failure'
          ? [
              {
                code: 'refresh-state-invalid',
                message: 'Installation refresh status could not be read; no success is inferred.',
              },
            ]
          : []),
      ],
      consumers: mutation.plan.consumers,
      readiness: yield* devSkillsReadiness(
        config,
        mutation.plan.target,
        receipt && EffectRecord.keys(receipt.consumers).length ? receipt.manifest : undefined,
      ),
    });
  }
  return {schemaVersion: 1 as const, bundle: bundle.manifest, targets};
});
export const applyDevSkills = Effect.fn('devSkills.apply')(function* (
  config: RuntimeConfig,
  action: DevSkillsAction,
  selector: DevSkillsSelector,
  options: {
    readonly expectedDigest?: string;
    readonly lease?: DevSkillsMutationLease;
    readonly reinstallMissingStore?: boolean;
  } = {},
) {
  const bundle = yield* loadDevSkillsBundle();
  return yield* applyCapturedDevSkills(config, bundle, action, selector, {...options, readiness: true});
});
export const removeOwnedDevSkills = Effect.fn('devSkills.removeOwned')(function* (
  config: RuntimeConfig,
  options: {readonly dryRun: boolean; readonly lease?: DevSkillsMutationLease},
) {
  if (!(yield* hasDevSkillsHomeState(config))) return [];
  const context = yield* enrollmentContext(config);
  const entries = EffectArray.filter(
    EffectRecord.values(context.homeIndex.targets),
    entry => entry.state === 'enrolled',
  ).sort((a, b) => Effect2.pipe(a.target.skillRoot, EffectString.localeCompare(b.target.skillRoot)));
  const results: (DevSkillsPlan | DevSkillsResult)[] = [];
  for (const entry of entries) {
    const selector = {
      agent: entry.target.surfaceId,
      scope: entry.target.scope,
      profile: entry.target.profile,
      cwd: entry.target.cwd,
    };
    results.push(
      options.dryRun
        ? yield* previewDevSkills(config, 'remove', selector)
        : yield* applyDevSkills(config, 'remove', selector, {lease: options.lease}),
    );
  }
  return results;
});
/** The skill files that stay after an uninstall, because other homes use them. An absent home counts as a user. */
export const keptDevSkillsText = Effect.fn('devSkills.keptText')(function* (
  config: RuntimeConfig,
  workflows: readonly DevSkillsPlan[],
  dryRun: boolean,
) {
  const home = yield* realHomePath(config.agentContextHome);
  const lines = new Set<string>();
  for (const {consumers, target} of workflows) {
    const entries = EffectRecord.fromEntries(EffectArray.map(consumers, entry => [consumerId(entry), entry] as const));
    const users = EffectRecord.values(yield* withoutFormerNames(entries, home));
    const homes = EffectArray.filter([...new Set(EffectArray.map(users, user => user.home))], user => user !== home);
    if (homes.length === 0) continue;
    const {receipt} = yield* readReceipt(target);
    const names = EffectArray.join(homes, ', ');
    lines.add(`${dryRun ? 'Would keep' : 'Kept'} the workflow files that other homes use: ${names}`);
    if (
      receipt &&
      (yield* Effect.filter(homes, user => Effect.map(isAbsentHome(user), absent => !absent))).length === 0
    )
      lines.add(
        `Threadnote cannot find ${names}. If ${homes.length === 1 ? 'this home is' : 'these homes are'} gone for good, ` +
          `you can delete these folders by hand: ${EffectArray.join(yield* workflowPaths(target.skillRoot, receipt), ', ')}`,
      );
  }
  return [...lines];
});
export {ensureDevSkills, undoDevSkillsEnsure} from './composition.js';
export {
  previewDevSkillsRefresh,
  prepareDevSkillsRefresh,
  runDevSkillsRefresh,
  readDevSkillsRefresh,
} from './refresh.js';
export type {DevSkillsRefreshCandidate} from './refresh.js';
