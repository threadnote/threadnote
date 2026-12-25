import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import type {Effect} from 'effect';
import type {MemoryMetadata} from '@threadnote/memory/document';
import type {DeferredCodeAnchorWriteRequest} from '../../memory/deferred/code_anchor.js';
import type {ShareGitCommitReceipt} from '../../share/git.js';
import type {ServedNoteWrite} from './served_notes.js';

export interface WriteDurableMemoryParams {
  readonly bodyText: string;
  /** The checkout of the caller. It tells if an existing note belongs to another repository. */
  readonly callerCwd?: string;
  readonly deferredCodeAnchor?: DeferredCodeAnchorWriteRequest;
  /** Composite mutations refresh once from their final state after every enclosing lock is released. */
  readonly deferRecallIndexRefresh?: boolean;
  /** A caller content hash, or `absent`; checked inside the memory URI lock. */
  readonly expectedContentHash?: string;
  /** Keywords, clearKeywords or regenerateKeywords were passed; the unchanged-content shortcut must not apply. */
  readonly keywordArguments?: boolean;
  /**
   * A shared write keeps the code citations of the version that it replaces, except the ones that a share refuses. The
   * team memory server sets it: it cannot capture new ones, and without them no file search finds the memory again.
   */
  readonly keepCodeCitations?: boolean;
  /** The file name of a workflow artifact, which its journal checks. Other notes get theirs from project and topic. */
  readonly fileName?: string;
  readonly expectedReplaceContent?: string;
  readonly expectedReplaceContentHash?: string;
  readonly expectedReplaceMemoryId?: string;
  readonly expectedSourceContent?: readonly {
    readonly allowedUriScopes?: readonly string[];
    readonly content: string;
    readonly memoryId?: string;
    readonly uri: string;
  }[];
  readonly metadata: MemoryMetadata;
  /** The canonical store write has begun; callers must treat its outcome as potentially committed. */
  readonly onCanonicalWriteStarted?: () => void;
  readonly operation?: 'create' | 'replace' | 'upsert';
  readonly prepared?: PreparedPersonalMemoryWrite;
  readonly replaceUri?: string;
  /** A team memory server handoff: its active file name is unique for the exact project and topic. */
  readonly serverHandoff?: boolean;
  /**
   * Runs on the result while the memory URI locks are still held, for example the journal append of a server handoff,
   * so that a cleanup step of the same URI cannot run between the store change and the journal.
   */
  readonly inUriLocks?: (result: CallToolResult) => Effect.Effect<CallToolResult>;
  /** Refuses a replace of a note that changed after this MCP server gave it to the agent. */
  readonly servedNote?: ServedNoteWrite;
  readonly skipMemoryIdentityLock?: boolean;
  readonly sharedPublication?: {
    readonly prepared: PreparedSharedMemoryWrite;
    readonly expectedRemote: string;
    readonly expectedBranch: string;
    /** Only a persisted write-ahead intent may enable desired-postimage recovery. */
    readonly resume?: boolean;
    readonly committed?: ShareGitCommitReceipt;
    readonly onCommitted?: (receipt: ShareGitCommitReceipt) => Effect.Effect<void, unknown>;
  };
}

export interface PreparedPersonalMemoryWrite {
  readonly expectedReplaceContent?: string;
  readonly finalMetadata: MemoryMetadata;
  readonly isInPlaceUpdate: boolean;
  readonly sourceWitnesses?: readonly {readonly uri: string; readonly revision: string; readonly memoryId?: string}[];
  readonly memory: string;
  readonly memoryUri: string;
}

export interface PreparedSharedMemoryWrite {
  readonly expectedReplaceContent?: string;
  readonly finalMetadata: MemoryMetadata;
  readonly memory: string;
  readonly memoryUri: string;
}
