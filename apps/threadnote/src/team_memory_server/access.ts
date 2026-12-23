import {Array as EffectArray, Option, Predicate, Record as EffectRecord} from 'effect';
import {resourceIdIsWithin} from '@threadnote/store/resource-id';
import {cursorCloudMemoryRoot} from '../cursor/cloud.js';
import type {TeamMemoryHandoffRight, TeamMemoryPersonIdentity} from './config.js';
import {teamMemoryHandoffsRoot} from './snapshots.js';

/**
 * The access rules of one request, from its identity. A group token (`gateway`) reads every configured share and all
 * handoffs, and its `writes` flag gives all writes. A person has the configured rights. Any other value has no access.
 */

/** The identity of a verified person, or `undefined` for a group token and for a call without an identity. */
export const teamMemoryPersonOf = (identity: unknown): TeamMemoryPersonIdentity | undefined =>
  isPerson(identity) ? identity : undefined;

/** Only the server makes an identity, so the principal is enough to know its fields. */
const isPerson = (identity: unknown): identity is TeamMemoryPersonIdentity =>
  Predicate.isObject(identity) && identity.principal === 'person';

/** A group token: it can see every configured share, every handoff and every write operation. */
export const isTeamMemoryGroup = (
  identity: unknown,
): identity is {readonly allowedShares: readonly string[]; readonly writes: boolean} =>
  Predicate.isObject(identity) &&
  identity.principal === 'gateway' &&
  typeof identity.writes === 'boolean' &&
  EffectArray.isArray(identity.allowedShares);

export const teamMemoryCanReadShare = (identity: unknown, share: string): boolean =>
  (isPerson(identity) || isTeamMemoryGroup(identity)) && EffectArray.contains(identity.allowedShares, share);

/** The shares where this caller has the right to write. The share policy `remoteWrites` applies as well. */
export const teamMemoryWriteShares = (identity: unknown): readonly string[] =>
  isPerson(identity)
    ? EffectArray.filter(
        identity.allowedShares,
        share => Option.getOrUndefined(EffectRecord.get(identity.rights, share)) === 'write',
      )
    : isTeamMemoryGroup(identity) && identity.writes
      ? identity.allowedShares
      : [];

export const teamMemoryHandoffRight = (identity: unknown): TeamMemoryHandoffRight =>
  isPerson(identity) ? identity.handoffs : isTeamMemoryGroup(identity) ? (identity.writes ? 'write' : 'read') : 'none';

export const teamMemoryCanReadHandoffs = (identity: unknown): boolean => teamMemoryHandoffRight(identity) !== 'none';

/** Whether this caller can read the address: it is in a readable share, or it is a handoff and the right allows it. */
export const teamMemoryCanReadUri = (identity: unknown, user: string, uri: string): boolean => {
  if (teamMemoryCanReadHandoffs(identity) && resourceIdIsWithin(uri, teamMemoryHandoffsRoot(user))) return true;
  return (
    (isPerson(identity) || isTeamMemoryGroup(identity)) &&
    EffectArray.some(identity.allowedShares, share => resourceIdIsWithin(uri, cursorCloudMemoryRoot(user, share)))
  );
};
