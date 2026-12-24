import {Array as EffectArray} from 'effect';
import type {parseResourceId} from '@threadnote/store/resource-id';
import {MemoryOperationError} from './migrations.js';

const COLLECTION_ROOT = 'Refusing to forget a user or memory collection root. Address a narrower resource subtree.';
// Folders only: an old note can be directly in one of them, and one call can forget it.
const MANY_PROJECTS = /^[^/]+\/memories\/(?:durable|handoffs|incidents|preferences)\/[^/]+(?<!\.md)$/i;
const TEAM_FOLDERS = /^[^/]+\/memories\/shared\/[^/]+(?:(?:\/[^/]+){1,2}(?<!\.md))?$/i;

/** The guard of each surface that forgets a stored address: one call must not delete a whole collection. */
export function assertSafeForgetTarget(id: ReturnType<typeof parseResourceId>): void {
  if (id.anchor) {
    throw MemoryOperationError.make({
      message: 'Refusing to forget an anchored resource; address the containing resource URI instead.',
    });
  }
  if (id.namespace === 'resources' && id.segments.length < 2) {
    throw MemoryOperationError.make({
      message: 'Refusing to forget a resources collection root. Address a narrower resource subtree.',
    });
  }
  if (id.namespace === 'user' && (id.segments.length <= 3 || matches(MANY_PROJECTS, id))) {
    throw MemoryOperationError.make({message: COLLECTION_ROOT});
  }
}

/** The MCP tool also refuses the upper folders of a team: one call would remove each local copy until the next sync. */
export function assertSafeAgentForgetTarget(id: ReturnType<typeof parseResourceId>): void {
  assertSafeForgetTarget(id);
  if (id.namespace === 'user' && matches(TEAM_FOLDERS, id)) {
    throw MemoryOperationError.make({message: COLLECTION_ROOT});
  }
}

function matches(pattern: RegExp, {segments}: ReturnType<typeof parseResourceId>): boolean {
  return pattern.test(EffectArray.join(segments, '/'));
}
