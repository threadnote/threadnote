import {Array as EffectArray, Context, Effect as EffectApi, Option} from 'effect';
import {CliError, CliOutput, Command, type HelpDoc} from 'effect/cli';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

class DefaultActionSubcommand extends Context.Service<DefaultActionSubcommand, true>()(
  '@threadnote/threadnote/effect/cli/help/DefaultActionSubcommand',
) {}

export function optionalSubcommandHelpDoc(doc: HelpDoc.HelpDoc): HelpDoc.HelpDoc {
  return Option.isSome(Context.getOption(doc.annotations, DefaultActionSubcommand))
    ? {...doc, usage: Effect.pipe(doc.usage, EffectString.replace(' <subcommand>', ' [<subcommand>]'))}
    : doc;
}

const defaultFormatter = CliOutput.defaultFormatter();

export const threadnoteCliFormatter = {
  ...defaultFormatter,
  formatHelpDoc: (doc: HelpDoc.HelpDoc) => defaultFormatter.formatHelpDoc(optionalSubcommandHelpDoc(doc)),
};

export const threadnoteCliFormatterLayer = CliOutput.layer(threadnoteCliFormatter);

export const withDefaultActionSubcommand = Command.annotate(DefaultActionSubcommand, true);

/**
 * The library runs a requested `--help` before it reports parse errors, so a word that is not a subcommand, followed
 * by `--help`, prints the parent help. This finds that word from the raw arguments. A flag before the word makes its
 * position ambiguous (it can be a flag value), so such an invocation keeps the plain help.
 */
export function unknownSubcommandForRequestedHelp(
  arguments_: readonly string[],
  event: CliOutput.Presenter.Help,
): CliError.UnknownSubcommand | undefined {
  const depth = event.commandPath.length - 1;
  const operands = arguments_.slice(0, depth + 1);
  const operand = operands[depth];
  if (
    event.reason !== 'Requested' ||
    operand === undefined ||
    EffectArray.some(operands, argument => EffectString.startsWith('-')(argument)) ||
    (event.helpDoc.subcommands?.length ?? 0) === 0 ||
    (event.helpDoc.args?.length ?? 0) > 0
  ) {
    return undefined;
  }
  return CliError.UnknownSubcommand.make({parent: event.commandPath, subcommand: operand, suggestions: []});
}

/** Presents an unknown subcommand with `--help` as an invalid invocation, then runs `onUnknownSubcommand`. */
export function unknownSubcommandHelpPresenter(
  arguments_: readonly string[],
  presenter: CliOutput.Presenter,
  onUnknownSubcommand: EffectApi.Effect<void>,
): CliOutput.Presenter {
  return {
    present: event => {
      const error = event._tag === 'Help' ? unknownSubcommandForRequestedHelp(arguments_, event) : undefined;
      return event._tag === 'Help' && error !== undefined
        ? EffectApi.flatMap(
            presenter.present({
              _tag: 'InvalidInvocation',
              commandPath: event.commandPath,
              errors: [error],
              helpDoc: event.helpDoc,
            }),
            () => onUnknownSubcommand,
          )
        : presenter.present(event);
    },
  };
}
