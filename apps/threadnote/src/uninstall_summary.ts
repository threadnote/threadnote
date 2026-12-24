import {Array as EffectArray, Console, Effect, Option, Path} from 'effect';
import {SystemInfo} from '@threadnote/platform/system';
import * as EffectString from 'effect/String';
import {hasStandaloneExecutable, standaloneExecutablePath} from './command-shim.js';
import {CONNECT_AGENT_STEP} from './constants.js';
import {activeInstalledRelease} from './installations.js';
import {shellQuote} from './utils.js';

/** The last text of an uninstall: what is gone, what stays, and the way back. The `threadnote` launcher is gone too. */
export const printUninstallSummary = Effect.fn('lifecycle.uninstallSummary')(function* (options: {
  readonly dryRun: boolean;
  readonly erased: boolean;
  readonly home: string;
}) {
  if (options.dryRun) {
    yield* Console.log(
      `Dry run: nothing was removed. ${
        options.erased
          ? `\`threadnote uninstall --erase-memories\` also deletes your notes and models: ${options.home}`
          : `\`threadnote uninstall\` removes the items above at once and keeps your notes: ${options.home}`
      }`,
    );
    return;
  }
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  const release = Option.getOrUndefined(yield* activeInstalledRelease().pipe(Effect.option));
  const executable =
    release !== undefined && (yield* hasStandaloneExecutable(release.releaseRoot))
      ? yield* standaloneExecutablePath(release.releaseRoot)
      : undefined;
  const restore =
    executable === undefined
      ? 'install Threadnote again'
      : system.platform === 'win32'
        ? `run in PowerShell: & '${EffectString.replaceAll("'", "''")(executable)}' install`
        : `run: ${shellQuote(executable)} install`;
  yield* Console.log(
    EffectArray.join(
      [
        'Uninstall complete.',
        `Removed: the agent integrations (MCP entries, hooks, instructions, skills) and the \`threadnote\` command${
          options.erased ? `, and your notes and models: ${options.home}` : ''
        }. The list above shows each item; an item with a warning stays.`,
        ...(options.erased
          ? []
          : [`Kept: your notes, settings and models: ${options.home}. Delete this folder to erase them.`]),
        ...(release === undefined ? [] : [`Kept: the program files: ${path.dirname(release.releaseRoot)}`]),
        ...(system.platform === 'win32'
          ? []
          : ['If your shell profile has lines between the "threadnote command path" marks, you can delete them.']),
        `To set up again, ${restore}`,
        `Then, ${CONNECT_AGENT_STEP}`,
        'Restart your agents.',
      ],
      '\n',
    ),
  );
});
