import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {Result, String as EffectString} from 'effect';
import {
  memoryCodeCitationSharingBlocker,
  memoryCodeCitationSharingBlockerMessage,
} from '@threadnote/memory/code/citation-policy';
import {assertMemoryDocumentSchemaWritable, type MemoryRecord, parseMemoryDocument} from '@threadnote/memory/document';
import {topicMaintenanceReplacementError} from '@threadnote/memory/topic-maintenance';
import {applyPublicationScrubber} from '../../share/index.js';
import {topicOfReplacement} from '../../memory/note_address.js';
import {argumentError} from './common.js';
import type {PreparedSharedMemoryWrite, WriteDurableMemoryParams} from './memory.js';

/**
 * The checks of a complete shared document before it leaves for a share: the version that it replaces exists and can be
 * written, no secret, the intended body and identity, no code citation that a share refuses, and no stale topic
 * maintenance.
 */
export const checkSharedMemoryDocument = (
  prepared: PreparedSharedMemoryWrite,
  params: Pick<WriteDurableMemoryParams, 'bodyText' | 'metadata' | 'replaceUri'>,
  existing: MemoryRecord | undefined,
): Result.Result<{readonly content: string; readonly record: MemoryRecord}, CallToolResult> => {
  if (params.replaceUri !== undefined && existing === undefined)
    return Result.fail(argumentError(`Shared memory ${prepared.memoryUri} no longer exists.`));
  const schemaError = existing === undefined ? undefined : memorySchemaRewriteError(existing.content);
  if (schemaError !== undefined) return Result.fail(argumentError(schemaError.message));
  const scrub = applyPublicationScrubber(prepared.memory, {redact: false});
  if (scrub.blocker)
    return Result.fail(
      argumentError(
        `Refusing to write shared memory ${prepared.memoryUri}: possible ${scrub.blocker}. Strip the sensitive value first.`,
      ),
    );
  const topic = topicOfReplacement(params.replaceUri === undefined ? undefined : existing, params.metadata.topic);
  const projected = parseMemoryDocument(prepared.memoryUri, scrub.cleaned);
  if (!projected || projected.metadata.topicMaintenanceError)
    return Result.fail(argumentError('Topic maintenance shared projection is malformed or stale.'));
  if (
    projected.body !== EffectString.trim(params.bodyText) ||
    projected.metadata.memoryId !== prepared.finalMetadata.memoryId ||
    projected.metadata.kind !== 'durable' ||
    projected.metadata.visibility !== 'shared' ||
    projected.metadata.project !== params.metadata.project ||
    projected.metadata.topic !== topic ||
    (existing && projected.metadata.memoryId !== existing.metadata.memoryId)
  )
    return Result.fail(argumentError('Prepared shared memory does not match its intended body or identity.'));
  const citationBlocker = memoryCodeCitationSharingBlocker(projected.metadata);
  if (citationBlocker) return Result.fail(argumentError(memoryCodeCitationSharingBlockerMessage(citationBlocker)));
  const maintenanceError = topicMaintenanceReplacementError(existing, projected);
  if (maintenanceError) return Result.fail(argumentError(maintenanceError));
  return Result.succeed({content: scrub.cleaned, record: projected});
};

/** Why the stored document must not be replaced: its schema is newer than this version can write. */
export function memorySchemaRewriteError(content: string): Error | undefined {
  try {
    assertMemoryDocumentSchemaWritable(content);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}
