import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {isAmbiguousCodeGraphScope} from '@threadnote/graph/scope/routing';
import {formatShellCommand} from '@threadnote/platform/command';

/** Shown commands when one is needed for each of many projects. */
export const PROJECT_COMMAND_LIMIT = 5;

/**
 * The failed `graph` or `context` invocation again, once for each project that can answer it, and a count of those
 * that are not shown. Empty for other errors and for an invocation that names a project. `candidates` of the error
 * limits the list to the projects that the request touched.
 */
export function codeGraphProjectRetryCommands(error: unknown, arguments_: readonly string[]): readonly string[] {
  if (!isAmbiguousCodeGraphScope(error)) return [];
  const separator = arguments_.indexOf('--');
  const end = separator < 0 ? arguments_.length : separator;
  const options = arguments_.slice(0, end);
  if (EffectArray.some(options, option => option === '--project' || EffectString.startsWith('--project=')(option)))
    return [];
  const projects = error.candidates ?? EffectArray.map(error.projects ?? [], project => project.name);
  const more = projects.length - PROJECT_COMMAND_LIMIT;
  return [
    ...EffectArray.map(EffectArray.take(projects, PROJECT_COMMAND_LIMIT), project =>
      formatShellCommand('threadnote', [...options, '--project', project, ...arguments_.slice(end)]),
    ),
    ...(more > 0 ? [`and ${more} more; give another name from the list above to --project`] : []),
  ];
}
