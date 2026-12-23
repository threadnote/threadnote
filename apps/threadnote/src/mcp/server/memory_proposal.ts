import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {Effect, Result, String as EffectString} from 'effect';
import {memoryRecordCallerContentHash} from '@threadnote/memory/content-hash';
import {parseMemoryDocument} from '@threadnote/memory/document';
import type {CursorCloudShareScope} from '../../cursor/cloud.js';
import {resourceUriToWorktreeRelative} from '../../share/core.js';
import {OWNED_MEMORY_PATH} from '../../team_memory_server/lane.js';
import {argumentError, mcpErrorResult, McpServerOperationError, type RuntimeConfig} from './common.js';
import {prepareCursorCloudSharedMemory, type WriteDurableMemoryParams} from './memory.js';
import {expectedContentHashOutcome} from './memory_content_hash.js';
import {checkSharedMemoryDocument, memorySchemaRewriteError} from './shared_memory_document.js';

/** One complete memory file that a remote agent proposes for a share. */
export interface SharedMemoryProposalDocument {
  readonly _tag: 'document';
  readonly content: string;
  readonly contentHash: string;
  readonly memoryUri: string;
  readonly relativePath: string;
  /** The caller content hash of the version that the proposal replaces. */
  readonly replaces?: string;
}

/** The document to propose, or the final answer: a refusal, or `unchanged` when the share has the content already. */
export type PreparedSharedMemoryProposal =
  SharedMemoryProposalDocument | {readonly _tag: 'answer'; readonly result: CallToolResult};

const CONTENT_HASH_CHARACTERS = 12;

/**
 * Makes the document of a proposal with the rules of a direct shared write, but against the remote share head that
 * `readHead` reads, and without a change of the store. A proposal that replaces a memory must name the current
 * version, so without `expectedContentHash` it is refused when the memory exists. A memory without a topic gets a file
 * name from its content instead of the time, so the same proposal has the same path each time.
 */
export const prepareSharedMemoryProposal = Effect.fn('mcpServer.prepareSharedMemoryProposal')(
  function* (
    config: RuntimeConfig,
    scope: CursorCloudShareScope,
    params: Pick<
      WriteDurableMemoryParams,
      'bodyText' | 'expectedContentHash' | 'expectedSourceContent' | 'keywordArguments' | 'metadata' | 'replaceUri'
    >,
    readHead: (relativePath: string) => Effect.Effect<string | undefined, unknown>,
  ) {
    const answer = (result: CallToolResult): PreparedSharedMemoryProposal => ({_tag: 'answer', result});
    if (params.replaceUri === undefined && params.metadata.status !== 'active')
      return answer(argumentError('A new shared memory must have the status active.'));
    const relativePathOf = (uri: string) =>
      Effect.try({
        catch: () => McpServerOperationError.make({message: `${uri} is no memory address of share ${scope.team}.`}),
        try: () => resourceUriToWorktreeRelative(config, uri, scope.team),
      });
    const readRecord = Effect.fnUntraced(function* (uri: string) {
      const content = yield* readHead(yield* relativePathOf(uri));
      if (content === undefined) return undefined;
      const record = parseMemoryDocument(uri, content);
      return record ?? (yield* McpServerOperationError.make({message: `Git holds no valid memory at ${uri}.`}));
    });
    const drafted = yield* prepareCursorCloudSharedMemory(config, scope, params, readRecord);
    const drawn = parseMemoryDocument(drafted.memoryUri, drafted.memory);
    if (drawn === undefined) return answer(argumentError('The proposed memory is no valid memory document.'));
    const contentHash = memoryRecordCallerContentHash(drawn);
    const memoryUri =
      params.replaceUri !== undefined || params.metadata.topic !== undefined
        ? drafted.memoryUri
        : EffectString.replace(
            /[^/]+$/u,
            `threadnote-${EffectString.slice(0, CONTENT_HASH_CHARACTERS)(contentHash)}.md`,
          )(drafted.memoryUri);
    const prepared = {...drafted, memoryUri};
    const relativePath = yield* relativePathOf(memoryUri);
    if (!OWNED_MEMORY_PATH.test(relativePath))
      return answer(argumentError(`A proposal must be a memory file under durable/projects, not ${relativePath}.`));
    const existing = yield* readRecord(memoryUri);
    const settled = yield* expectedContentHashOutcome(
      config,
      params.expectedContentHash ?? 'absent',
      {memory: prepared.memory, metadata: prepared.finalMetadata, targetUri: memoryUri, uri: memoryUri},
      existing,
      {inactiveDirectoryUris: () => [], keywordArguments: params.keywordArguments === true},
    );
    if (settled !== undefined) return answer(settled);
    if (existing === undefined && params.replaceUri !== undefined)
      return answer(argumentError(`Shared memory ${memoryUri} no longer exists.`));
    const schemaError = existing === undefined ? undefined : memorySchemaRewriteError(existing.content);
    if (schemaError !== undefined) return answer(argumentError(schemaError.message));
    const checked = checkSharedMemoryDocument(prepared, params, existing);
    if (Result.isFailure(checked)) return answer(checked.failure);
    return {
      _tag: 'document',
      content: checked.success.content,
      contentHash: memoryRecordCallerContentHash(checked.success.record),
      memoryUri,
      relativePath,
      ...(existing === undefined ? {} : {replaces: memoryRecordCallerContentHash(existing)}),
    } satisfies PreparedSharedMemoryProposal;
  },
  Effect.catch(error => Effect.succeed<PreparedSharedMemoryProposal>({_tag: 'answer', result: mcpErrorResult(error)})),
);
