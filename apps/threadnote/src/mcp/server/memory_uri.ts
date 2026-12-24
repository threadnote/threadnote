import {Array as EffectArray, Effect} from 'effect';
import type {MemoryMetadata} from '@threadnote/memory/document';
import {serverHandoffFileName} from '../../team_memory_server/handoffs.js';
import {memoryDirectoryUri} from '../../memory/migrations.js';
import {memoryUriFor as storedMemoryUriFor, shouldUseStableMemoryUri} from '../../memory/note_address.js';
import type {RuntimeConfig} from './common.js';

/** The address of a saved memory. A team memory server handoff has its own file name. */
export const memoryUriFor = Effect.fn('mcpServer.memoryUriFor')(function* (
  config: RuntimeConfig,
  memory: string,
  metadata: MemoryMetadata,
  options: {readonly fileName?: string; readonly replaceUri?: string; readonly serverHandoff?: boolean} = {},
) {
  const isServerHandoff =
    options.serverHandoff === true && metadata.kind === 'handoff' && shouldUseStableMemoryUri(metadata);
  const fileName = isServerHandoff ? serverHandoffFileName(metadata.project, metadata.topic!) : options.fileName;
  return fileName === undefined
    ? yield* storedMemoryUriFor(config, memory, metadata, options.replaceUri)
    : `${memoryDirectoryUri(config, metadata)}/${fileName}`;
});

export function inactiveMemoryDirectoryUris(
  config: Pick<RuntimeConfig, 'user'>,
  metadata: MemoryMetadata,
): readonly string[] {
  return EffectArray.map(['archived', 'expired', 'superseded'] as const, status =>
    memoryDirectoryUri(config, {...metadata, status}),
  );
}
