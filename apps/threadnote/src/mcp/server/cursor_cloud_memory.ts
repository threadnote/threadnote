import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {Effect, Schema} from 'effect';
import {AgentResponseBudgetTooSmallError} from '@threadnote/protocol/agent-response';
import {projectRecallMcpResponse, type RecallMcpResponseProjectionOptions} from '@threadnote/recall/mcp/response';
import {recallOrderingVersion} from '@threadnote/recall/rank';
import {
  assertCursorCloudMemoryTeamsReady,
  CURSOR_CLOUD_NO_SHARES_MESSAGE,
  CursorCloudOperationError,
  resolveCursorCloudMemoryScope,
  cursorCloudScopeTeams,
  type CursorCloudMemoryScope,
} from '../../cursor/cloud.js';
import {syncSharedReposBeforeAgentRead} from '../../effect/share.js';
import {TeamMemoryServerReads} from '../../effect/share/lock.js';
import type {TeamMemoryReadConsistency} from '../../team_memory_server/read_consistency.js';
import type {TeamMemoryWriter} from '../../team_memory_server/write_pipeline.js';
import {McpServerOperationError, type RuntimeConfig} from './common.js';

export type MemoryScopeSource =
  | CursorCloudMemoryScope
  | {
      readonly label?: string;
      /**
       * The scope of one call. The team memory server derives it from the identity of the request, so it never shows a
       * share that the caller cannot read. The Cursor Cloud profile has one local user and ignores the identity.
       */
      readonly resolve: (identity: unknown) => ReturnType<typeof resolveCursorCloudMemoryScope>;
      /** The team memory writer: durable writes take the server write path and get receipts. */
      readonly writer?: TeamMemoryWriter;
      /**
       * A team memory reader: it serves the server reads from its copy. Writes never reach its tools; the
       * reader routes them to the writer.
       */
      readonly reader?: TeamMemoryServerReadSource;
    };

/** What the server read tools need from the writer or a reader: when recall includes a sequence. */
export interface TeamMemoryServerReadSource {
  readonly readConsistency: Pick<TeamMemoryReadConsistency, 'awaitSequence'>;
}

export const memoryScopeWriter = (source: MemoryScopeSource | undefined): TeamMemoryWriter | undefined =>
  source !== undefined && 'resolve' in source ? source.writer : undefined;

/** The team memory server role of the scope, writer or reader; `undefined` outside the team memory server. */
export const memoryScopeServerReads = (
  source: MemoryScopeSource | undefined,
): TeamMemoryServerReadSource | undefined =>
  source !== undefined && 'resolve' in source ? (source.writer ?? source.reader) : undefined;

/** True on a reader: it has the server tools, but its writes go to the writer and never reach its handlers. */
export const memoryScopeForwardsWrites = (source: MemoryScopeSource | undefined): boolean =>
  memoryScopeServerReads(source) !== undefined && memoryScopeWriter(source) === undefined;

const TEAM_MEMORY_NO_SHARES_MESSAGE =
  'This tool needs the right to read a team memory share, and this caller has none. A caller with the handoff right can find a handoff with recall_context, project and handoffScope. Ask the server operator for access to a share.';

/** `identity` is the identity of the request; see `resolve` of `MemoryScopeSource`. */
export const resolveMemoryScope = Effect.fn('mcp.resolveMemoryScope')(function* (
  source: MemoryScopeSource | undefined,
  identity: unknown,
  allowEmpty = false,
) {
  const scope: CursorCloudMemoryScope | undefined =
    source && 'resolve' in source ? yield* source.resolve(identity) : source;
  if (scope && scope.shares.length === 0 && !allowEmpty) {
    return yield* CursorCloudOperationError.make({
      message:
        memoryScopeServerReads(source) === undefined ? CURSOR_CLOUD_NO_SHARES_MESSAGE : TEAM_MEMORY_NO_SHARES_MESSAGE,
    });
  }
  return scope;
});

/** The answer of a server recall for a caller that can read handoffs but no share. */
export const emptyShareRecall = (options: RecallMcpResponseProjectionOptions) =>
  Effect.try({
    try: (): CallToolResult => {
      const projected = projectRecallMcpResponse(
        {
          notices: ['This caller can read no team memory share. Pass project and handoffScope to find a handoff.'],
          queryExpansions: [],
          rankerVersion: recallOrderingVersion(undefined),
          results: [],
        },
        options,
      );
      return {
        content: [{type: 'text', text: projected.text}],
        ...(projected.responseFormat === 'dual' ? {structuredContent: projected.structuredContent} : {}),
      };
    },
    catch: error =>
      Schema.is(AgentResponseBudgetTooSmallError)(error)
        ? error
        : McpServerOperationError.make({message: 'Recall response projection failed.', cause: error}),
  });

export function syncCursorCloudMemoryShares(
  config: RuntimeConfig,
  memoryScope: CursorCloudMemoryScope | undefined,
  teamSelector?: string | readonly string[],
) {
  return Effect.flatMap(TeamMemoryServerReads, serverReads =>
    serverReads
      ? Effect.succeed({syncedTeams: [] as readonly string[], warnings: [] as readonly string[]})
      : syncCursorCloudMemorySharesNow(config, memoryScope, teamSelector),
  );
}

function syncCursorCloudMemorySharesNow(
  config: RuntimeConfig,
  memoryScope: CursorCloudMemoryScope | undefined,
  teamSelector?: string | readonly string[],
) {
  if (!memoryScope) return syncSharedReposBeforeAgentRead(config);
  const teams =
    teamSelector === undefined
      ? cursorCloudScopeTeams(memoryScope)
      : typeof teamSelector === 'string'
        ? [teamSelector]
        : teamSelector;
  return assertCursorCloudMemoryTeamsReady(config, teams).pipe(
    Effect.andThen(syncSharedReposBeforeAgentRead(config, teams)),
  );
}
