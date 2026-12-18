import {Array as EffectArray, Console, Effect} from 'effect';
import {CodeGraphQueryService} from '@threadnote/graph/query';
import {codeGraphIndexCommand, codeGraphStaleCause} from '@threadnote/graph/query/render';
import {isAmbiguousCodeGraphScope, type CodeGraphScopeRoutingError} from '@threadnote/graph/scope/routing';
import type {RuntimeConfig} from '@threadnote/workspace/config';

const SHOWN_PROJECT_LIMIT = 10;

/** One short section for each project of a directory that selects none of them. */
const renderEachScopeStatus = Effect.fn('codeGraph.command.eachScopeStatus')(function* (
  config: RuntimeConfig,
  cwd: string,
  error: CodeGraphScopeRoutingError,
) {
  const query = yield* CodeGraphQueryService;
  const projects = error.projects ?? [];
  yield* Console.log(
    `This directory selects none of the ${projects.length} graph projects. ` +
      'For the full status of one, run `threadnote graph status --project <name>`.',
  );
  for (const project of EffectArray.take(projects, SHOWN_PROJECT_LIMIT)) {
    const {readySnapshot, stale, staleReason} = yield* query.status(config.agentContextHome, cwd, {
      manifestPath: config.manifestPath,
      project: project.name,
    });
    yield* Console.log(`\n${project.name}: ${EffectArray.join(project.roots, ', ') || 'full repository'}`);
    yield* Console.log(
      readySnapshot === undefined
        ? '  Ready snapshot: none'
        : `  Ready snapshot: ${readySnapshot.id} · ${readySnapshot.fileCount} files · ${readySnapshot.symbolCount} symbols`,
    );
    if (readySnapshot !== undefined)
      yield* Console.log(stale ? `  State: stale. ${codeGraphStaleCause(staleReason)}.` : '  State: current');
    if (readySnapshot === undefined || stale) yield* Console.log(`  Run: ${codeGraphIndexCommand(project.name)}`);
  }
  if (projects.length > SHOWN_PROJECT_LIMIT)
    yield* Console.log(
      `\nand ${projects.length - SHOWN_PROJECT_LIMIT} more. Run \`threadnote project list\` for all names, then \`threadnote graph status --project <name>\`.`,
    );
});

/** The status of the selected graph, or undefined after a section for each project of a directory that selects none. */
export const readStatusOrRenderEachScope = Effect.fn('codeGraph.command.statusOrEachScope')(function* (
  config: RuntimeConfig,
  cwd: string,
  options: {readonly json?: boolean; readonly project?: string},
) {
  const query = yield* CodeGraphQueryService;
  return yield* query
    .status(config.agentContextHome, cwd, {manifestPath: config.manifestPath, project: options.project})
    .pipe(
      // The JSON schema describes one project, so JSON output keeps the error.
      Effect.catchIf(isAmbiguousCodeGraphScope, error =>
        options.json === true ? error : renderEachScopeStatus(config, cwd, error),
      ),
    );
});
