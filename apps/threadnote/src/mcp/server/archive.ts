import {Effect} from 'effect';
import {assertNoTeamArchive} from '../../share/index.js';
import {type EffectMcpServerAdapter, McpInput} from '../../effect/ai/mcp.js';
import {
  type RuntimeConfig,
  argumentError,
  mcpErrorResult,
  normalizeOptionalMetadata,
  requiredResourceUri,
} from './common.js';
import {archiveMemoryForCompact, readMemoryRecordsByUri} from './memory.js';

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
        return yield* archiveMemoryForCompact(config, {
          expectedContent: sourceRecord.content,
          kind: kind ?? sourceRecord.metadata.kind,
          project: normalizeOptionalMetadata(project),
          topic: normalizeOptionalMetadata(topic),
          uri: checkedUri.value,
        });
      }).pipe(Effect.catch(error => Effect.succeed(mcpErrorResult(error))));
    },
  );
}
