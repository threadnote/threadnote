import {Array as EffectArray, Console, Effect} from 'effect';
import {CliError, type CliOutput} from 'effect/cli';
import * as EffectString from 'effect/String';
import {threadnoteCliFormatter} from './help.js';

const REMEMBER = ['remember "text"'] as const;
const RECALL = ['recall "text"'] as const;
const FORGET = ['forget <address>', 'archive <address>'] as const;
const HOOKS_OFF = ['install-hooks <agent> --remove --apply', 'uninstall --dry-run'] as const;
const SETTINGS = ['setup <agent>', 'install-hooks <agent>', 'models list', 'telemetry status'] as const;

/** Commands for the words that people try first. A spelling distance does not find them. */
const COMMANDS_FOR_WORD = new Map<string, readonly string[]>([
  ['save', REMEMBER],
  ['add', REMEMBER],
  ['note', REMEMBER],
  ['search', RECALL],
  ['find', RECALL],
  ['show', ['list', 'read <address>']],
  ['status', ['doctor', 'list']],
  ['delete', FORGET],
  ['remove', FORGET],
  ['hooks', ['install-hooks <agent>', 'install-hooks <agent> --remove --apply']],
  ['disable', HOOKS_OFF],
  ['off', HOOKS_OFF],
  ['pause', HOOKS_OFF],
  ['team', ['share init <git-url>', 'share status']],
  ['clean', ['models remove <model>', 'index purge', 'compact']],
  ['prune', ['models remove <model>', 'index purge', 'compact']],
  ['upgrade', ['update']],
  ['web', ['manage']],
  ['ui', ['manage']],
  ['export', ['export-pack']],
  ['import', ['import-pack --path <file>']],
  ['config', SETTINGS],
  ['settings', SETTINGS],
]);

const withWordSuggestions = (error: CliError.UnknownSubcommand): CliError.UnknownSubcommand => {
  const commands =
    (error.parent?.length ?? 0) > 1 ? undefined : COMMANDS_FOR_WORD.get(EffectString.toLowerCase(error.subcommand));
  return commands === undefined
    ? error
    : CliError.UnknownSubcommand.make({
        ...error,
        suggestions: EffectArray.map(commands, command => `threadnote ${command}`),
      });
};

/** Presents an unknown command as one short error: the full help would push the error out of view. */
export const unknownCommandPresenter = (presenter: CliOutput.Presenter): CliOutput.Presenter => ({
  present: event => {
    if (event._tag !== 'InvalidInvocation') return presenter.present(event);
    if (!EffectArray.some(event.errors, error => error._tag === 'UnknownSubcommand')) return presenter.present(event);
    // The value of an unknown flag can also look like a command, so the other errors stay.
    const errors = EffectArray.map(event.errors, error =>
      error._tag === 'UnknownSubcommand' ? withWordSuggestions(error) : error,
    );
    return Effect.andThen(
      Console.error(threadnoteCliFormatter.formatErrors(errors)),
      Console.error(`\nRun \`${EffectArray.join(event.commandPath, ' ')} --help\` to see the commands.`),
    );
  },
});
