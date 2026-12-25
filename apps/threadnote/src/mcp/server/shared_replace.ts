import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {Effect, Result} from 'effect';
import {errorMessage} from '@threadnote/platform/errors';
import {captureConsole} from '../../effect/console.js';
import {replaceFollowingRemote} from '../../effect/share.js';
import {withSharedRepositoryLock} from '../../effect/share/lock.js';
import {McpServerOperationError, type RuntimeConfig} from './common.js';
import {documentCallerContentHash} from './memory_content_hash.js';
import type {ServedNoteWrite} from './served_notes.js';

/** Replaces a shared memory for an agent. When the remote has newer commits, a sync finishes the replace. */
export const replaceSharedMemory = <E, R, E2, R2>(
  config: RuntimeConfig,
  options: {
    readonly memory: string;
    /** The text in the store after the sync, which can also hold the edit of another person. */
    readonly readStored: Effect.Effect<string | undefined, E2, R2>;
    readonly servedNote: ServedNoteWrite | undefined;
    readonly uri: string;
    readonly write: Effect.Effect<CallToolResult, E, R>;
  },
) =>
  withSharedRepositoryLock(
    config,
    Effect.gen(function* () {
      const {memory, readStored, servedNote, uri, write} = options;
      // The console is the protocol stream here, so the result has the lines of the sync, also those of a failure.
      const {output, value} = yield* captureConsole(
        Effect.result(replaceFollowingRemote(config, {memory, replace: write, uri})),
      );
      if (Result.isFailure(value))
        return yield* output === ''
          ? Effect.fail(value.failure)
          : McpServerOperationError.make({message: `${output}\n${errorMessage(value.failure)}`});
      if (value.success !== undefined) return value.success;
      const stored = yield* readStored;
      if (stored !== undefined) servedNote?.stored(uri, stored);
      return {
        content: [{type: 'text', text: `Updated shared memory: ${uri}\n${output}`}],
        structuredContent: {
          memoryUri: uri,
          ...(stored === undefined ? {} : {contentHash: documentCallerContentHash(uri, stored)}),
        },
      } satisfies CallToolResult;
    }),
  );
