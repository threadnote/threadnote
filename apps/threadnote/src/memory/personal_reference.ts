import * as Effect2 from 'effect';
import * as EffectString from 'effect/String';
import {uriSegment} from '@threadnote/store/resource-segment';

const compactPointer = /^(?:threadnote:\/\/)?(?=memories\/)/u;

/**
 * Expand a compact `memories/...` pointer that Threadnote returned into the user's personal memory URI. Agents also
 * put the scheme in front of the pointer, which names the same memory.
 */
export function expandPersonalMemoryReference(value: string, user: string | undefined): string {
  return user === undefined || !compactPointer.test(value)
    ? value
    : `threadnote://user/${uriSegment(user)}/${Effect2.pipe(value, EffectString.replace(compactPointer, ''))}`;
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
