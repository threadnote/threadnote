import {Array as EffectArray, Option, Predicate, Record as EffectRecord} from 'effect';
import {resourceIdIsWithin} from '@threadnote/store/resource-id';
import {cursorCloudMemoryRoot, type CursorCloudMemoryScope, type CursorCloudShareScope} from '../cursor/cloud.js';
import type {
  TeamMemoryCallerIdentity,
  TeamMemoryHandoffRight,
  TeamMemoryServerConfig,
  TeamMemoryShareRight,
} from './config.js';
import {teamMemoryHandoffsRoot} from './snapshots.js';

/**
 * The access rules of one request, from its identity. A group token (`gateway`) reads every configured share and all
 * handoffs, and its `writes` value gives all writes, only proposals, or none. A person has the configured rights. Any
 * other value has no access.
 */

/**
 * The one guard of every access rule: the identity of a group token or of a verified person, or `undefined` for any
 * other value. Only the server makes an identity, so the principal is enough to know its fields.
 */
export const teamMemoryCallerOf = (identity: unknown): TeamMemoryCallerIdentity | undefined =>
  isCaller(identity) ? identity : undefined;

const isCaller = (identity: unknown): identity is TeamMemoryCallerIdentity =>
  Predicate.isObject(identity) && (identity.principal === 'gateway' || identity.principal === 'person');

/** True for a verified person, whose answers must not tell that a hidden share or memory exists. */
export const isTeamMemoryPerson = (identity: unknown): boolean => teamMemoryCallerOf(identity)?.principal === 'person';

/**
 * The right of this caller for a share, or `undefined` when the caller cannot read it. The policy of the share applies
 * to a write and to a proposal as well: see `teamMemoryDurableWrite`.
 */
export const teamMemoryShareRight = (identity: unknown, share: string): TeamMemoryShareRight | undefined => {
  const caller = teamMemoryCallerOf(identity);
  if (caller === undefined) return undefined;
  if (caller.principal === 'person') return Option.getOrUndefined(EffectRecord.get(caller.rights, share));
  if (!EffectArray.contains(caller.allowedShares, share)) return undefined;
  return caller.writes === true ? 'write' : caller.writes === 'propose' ? 'propose' : 'read';
};

/** How a durable memory of a caller reaches a share: written at once, or proposed on its own branch for a person. */
export type TeamMemoryDurableWrite = 'propose' | 'write';

/**
 * How this caller can save a durable memory in a share, or `undefined` when it cannot. A write needs the write right
 * and a share that accepts remote writes. Otherwise, a proposal needs the propose or the write right and a share that
 * accepts proposals.
 */
export const teamMemoryDurableWrite = (identity: unknown, share: string): TeamMemoryDurableWrite | undefined => {
  const right = teamMemoryShareRight(identity, share);
  const policy = Option.getOrUndefined(EffectRecord.get(teamMemoryCallerOf(identity)?.policies ?? {}, share));
  if (right === 'write' && policy?.writes === true) return 'write';
  return (right === 'write' || right === 'propose') && policy?.proposals === true ? 'propose' : undefined;
};

export const teamMemoryCanReadShare = (identity: unknown, share: string): boolean =>
  teamMemoryShareRight(identity, share) !== undefined;

/** A group token that only proposes reads the handoffs, because nobody reviews a handoff write. */
export const teamMemoryHandoffRight = (identity: unknown): TeamMemoryHandoffRight => {
  const caller = teamMemoryCallerOf(identity);
  if (caller === undefined) return 'none';
  if (caller.principal === 'person') return caller.handoffs;
  return caller.writes === true ? 'write' : 'read';
};

export const teamMemoryCanReadHandoffs = (identity: unknown): boolean => teamMemoryHandoffRight(identity) !== 'none';

/** Whether this caller can read the address: it is in a readable share, or it is a handoff and the right allows it. */
export const teamMemoryCanReadUri = (identity: unknown, user: string, uri: string): boolean =>
  (teamMemoryCanReadHandoffs(identity) && resourceIdIsWithin(uri, teamMemoryHandoffsRoot(user))) ||
  EffectArray.some(teamMemoryCallerOf(identity)?.allowedShares ?? [], share =>
    resourceIdIsWithin(uri, cursorCloudMemoryRoot(user, share)),
  );

/**
 * The shares that one request can use: the configured shares that its identity can read. A call without an identity
 * gets no share, so no path falls back to the whole config.
 */
export const teamMemoryScope = (
  config: Pick<TeamMemoryServerConfig, 'shares'>,
  user: string,
  identity: unknown,
): CursorCloudMemoryScope & {readonly shares: CursorCloudShareScope[]} => ({
  label: 'Team memory',
  mode: 'shared-read-write',
  shares: EffectArray.map(
    EffectArray.filter(config.shares, share => teamMemoryCanReadShare(identity, share.id)),
    share => ({root: cursorCloudMemoryRoot(user, share.id), team: share.id}),
  ),
});
