import {Effect} from 'effect';
import {assertNoTeamArchive} from '../../share/index.js';
import {type EffectMcpServerAdapter, McpInput} from '../../effect/ai/mcp.js';
import {type RuntimeConfig, mcpErrorResult, requiredResourceUri} from './common.js';
import {archiveMemoryForCompact} from './memory.js';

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
        return yield* archiveMemoryForCompact(config, {kind, project, topic, uri: checkedUri.value});
      }).pipe(Effect.catch(error => Effect.succeed(mcpErrorResult(error))));
    },
  );
}
