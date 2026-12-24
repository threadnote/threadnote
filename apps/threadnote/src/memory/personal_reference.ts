import * as Effect2 from 'effect';
import * as EffectString from 'effect/String';
import {uriSegment} from '@threadnote/store/resource-segment';

/** Expand a compact `memories/...` pointer that Threadnote returned into the user's personal memory URI. */
export function expandPersonalMemoryReference(value: string, user: string | undefined): string {
  return user !== undefined && Effect2.pipe(value, EffectString.startsWith('memories/'))
    ? `threadnote://user/${uriSegment(user)}/${value}`
    : value;
}

/**
 * The address to read for a shared memory that has the name of another member or of the team server: each member has
 * the same memory under the own name. For reads only, because two members can use one team name for two repositories.
 */
export function ownSharedMemoryAddress(uri: string, user: string | undefined): string {
  if (user === undefined) return uri;
  return Effect2.pipe(
    uri,
    EffectString.replace(
      /^threadnote:\/\/user\/[^/]+\/(?=memories\/shared\/)/u,
      `threadnote://user/${uriSegment(user)}/`,
    ),
  );
}
