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
