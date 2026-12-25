import {DateTime, Effect} from 'effect';
import {errorMessage} from '@threadnote/platform/errors';
import {discardMemoryRelocation} from '@threadnote/memory/relocation';
import {assertMemoryRecordArchivable, memoryArchiveBody, memoryArchiveMetadata} from '@threadnote/memory/document';
import {relocateToArchive} from '../../memory/archive.js';
import {assertNoTeamArchive} from '../../share/index.js';
import {type EffectMcpServerAdapter, McpInput} from '../../effect/ai/mcp.js';
import {
  McpServerOperationError,
  type RuntimeConfig,
  argumentError,
  mcpErrorResult,
  normalizeOptionalMetadata,
  requiredResourceUri,
} from './common.js';
import {
  forgetResourceWithRetry,
  memoryUriFromWriteResult,
  readMemoryRecordsByUri,
  writeDurableMemory,
} from './memory.js';

export function registerArchiveTool(
  server: EffectMcpServerAdapter,
  config: RuntimeConfig,
  name: string,
  description: string,
): void {
  server.registerTool(
    name,
    {
      annotations: {readOnlyHint: false, destructiveHint: true},
      description: `${description} The archive is written before the original URI is removed.`,
      inputSchema: {
        kind: McpInput.literals(['durable', 'handoff', 'incident', 'preference', 'smoke']),
        project: McpInput.string('Project/repo namespace for the archived copy'),
        topic: McpInput.string('Topic for the archived copy'),
        uri: McpInput.string('Required threadnote:// or compact memories/ memory URI to archive'),
      },
    },
    ({kind, project, topic, uri}) => {
      const checkedUri = requiredResourceUri(
        uri,
        name,
        'threadnote://user/example/memories/handoffs/active/repo/topic.md',
        {personalMemoryUser: config.user},
      );
      if (!checkedUri.ok) {
        return checkedUri.error;
      }
      return Effect.gen(function* () {
        yield* assertNoTeamArchive(config, checkedUri.value);
        const [sourceRecord] = yield* readMemoryRecordsByUri(config, [checkedUri.value]);
        if (!sourceRecord) {
          return argumentError(`Could not resolve local memory content for ${checkedUri.value} before archiving.`);
        }
        const sourceContent = sourceRecord.content;
        yield* Effect.try({
          catch: error => McpServerOperationError.make({message: errorMessage(error)}),
          try: () => assertMemoryRecordArchivable(sourceRecord),
        });
        const timestamp = DateTime.formatIso(yield* DateTime.now);
        const archiveResult = yield* writeDurableMemory(config, {
          bodyText: memoryArchiveBody(sourceRecord.body),
          expectedSourceContent: [{content: sourceContent, uri: checkedUri.value}],
          metadata: memoryArchiveMetadata(sourceRecord.metadata, {
            archivedFrom: checkedUri.value,
            kind: kind ?? sourceRecord.metadata.kind ?? 'handoff',
            project: normalizeOptionalMetadata(project),
            sourceAgentClient: 'mcp',
            timestamp,
            topic: normalizeOptionalMetadata(topic),
          }),
        });
        if (archiveResult.isError === true) {
          return archiveResult;
        }
        const archiveUri = memoryUriFromWriteResult(archiveResult);
        if (archiveUri === undefined)
          return argumentError(`Archive write for ${checkedUri.value} did not report its destination URI.`);
        const warning = yield* relocateToArchive(config, {
          archiveUri,
          content: sourceContent,
          uri: checkedUri.value,
        });
        const removedOriginal = yield* forgetResourceWithRetry(config, checkedUri.value, false, sourceContent).pipe(
          Effect.tapError(() => discardMemoryRelocation(config, checkedUri.value)),
        );
        const [content] = archiveResult.content;
        const stored = content?.type === 'text' ? content.text : 'Archived memory stored.';
        const text = warning === undefined ? stored : `${stored}\n${warning}`;
        return {
          content: [
            {
              type: 'text',
              text: removedOriginal
                ? `${text}\nArchived original memory: ${checkedUri.value}`
                : `${text}\nArchive stored, but original memory is still processing. Retry later with forget: ${checkedUri.value}`,
            },
          ],
        };
      }).pipe(Effect.catch(error => Effect.succeed(mcpErrorResult(error))));
    },
  );
}
