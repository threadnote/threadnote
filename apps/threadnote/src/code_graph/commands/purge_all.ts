import {Array as EffectArray, Console, Effect, FileSystem, Path} from 'effect';
import {formatCodeGraphPurgeProgressLine} from '@threadnote/graph/cli/progress';
import {purgeAllCodeGraphIndexes} from '@threadnote/graph/maintenance';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {withProgressLine} from '../../cli_ui.js';
import {formatBytes} from '../materialization_output.js';

/** The size of all files in a directory. A file that disappears during the walk counts as zero. */
const directoryBytes = Effect.fn('codeGraph.directoryBytes')(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fs.readDirectory(directory, {recursive: true}).pipe(Effect.orElseSucceed(() => []));
  const sizes = yield* Effect.forEach(
    entries,
    entry =>
      fs.stat(path.join(directory, entry)).pipe(
        Effect.map(info => (info.type === 'File' ? Number(info.size) : 0)),
        Effect.orElseSucceed(() => 0),
      ),
    {concurrency: 8},
  );
  return EffectArray.reduce(sizes, 0, (total, size) => total + size);
});

const codeGraphDataRoot = (path: Path.Path, config: Pick<RuntimeConfig, 'agentContextHome'>) =>
  path.join(config.agentContextHome, 'indexes', 'code-graph');

/** The size of all code graph data of a home. */
export const codeGraphDataBytes = Effect.fn('codeGraph.dataBytes')(function* (
  config: Pick<RuntimeConfig, 'agentContextHome'>,
) {
  return yield* directoryBytes(codeGraphDataRoot(yield* Path.Path, config));
});

/** Show the size of all code graph data. Delete the data only when `apply` is true. */
export const purgeAllCodeGraphData = Effect.fn('codeGraph.command.purgeAll')(function* (
  config: RuntimeConfig,
  apply: boolean,
) {
  const root = codeGraphDataRoot(yield* Path.Path, config);
  const bytes = yield* codeGraphDataBytes(config);
  if (bytes === 0) return yield* Console.log(`No code graph data at ${root}.`);
  if (!apply)
    return yield* Console.log(
      `Code graph data: ${formatBytes(bytes)} at ${root}. To delete it, run: threadnote graph purge --all --apply`,
    );
  const removed = yield* withProgressLine(formatCodeGraphPurgeProgressLine({phase: 'acquiring-gates'}), update =>
    purgeAllCodeGraphIndexes(config.agentContextHome, progress => update(formatCodeGraphPurgeProgressLine(progress))),
  );
  yield* Console.log(`Removed ${formatBytes(bytes)} of code graph data: ${removed}`);
});
