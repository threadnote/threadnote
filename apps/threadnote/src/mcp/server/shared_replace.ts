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
    /** The text in the store. */
    readonly readStored: Effect.Effect<string | undefined, E2, R2>;
    readonly servedNote: ServedNoteWrite | undefined;
    readonly uri: string;
    readonly write: Effect.Effect<CallToolResult, E, R>;
  },
) =>
  withSharedRepositoryLock(
    config,
    Effect.gen(function* () {
      const {readStored, servedNote, uri, write} = options;
      // The console is the protocol stream here, so the result has the lines of the sync, also those of a failure.
      const {output, value} = yield* captureConsole(
        Effect.result(replaceFollowingRemote(config, {replace: write, uri})),
      );
      if (Result.isFailure(value))
        return yield* output === ''
          ? Effect.fail(value.failure)
          : McpServerOperationError.make({message: `${output}\n${errorMessage(value.failure)}`});
      if ('value' in value.success) return value.success.value;
      // The agent did not read a merged edit of the team, so it gets no hash that lets it replace this edit.
      const stored = value.success.merged ? undefined : yield* readStored;
      if (stored !== undefined) servedNote?.stored(uri, stored);
      return {
        content: [{type: 'text', text: output}],
        structuredContent: {
          memoryUri: uri,
          ...(stored === undefined ? {} : {contentHash: documentCallerContentHash(uri, stored)}),
        },
      } satisfies CallToolResult;
    }),
  );
