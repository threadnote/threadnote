import {Array as EffectArray, Effect, Option} from 'effect';
import {CliError, type CliOutput, type HelpDoc} from 'effect/cli';

/** Help for a home with the code graph off: the commands still run when a user types them, but help does not name them. */
const HIDDEN_COMMANDS: readonly string[] = ['graph', 'semantic', 'context prefinish', 'context topic dependencies'];

const HIDDEN_FLAGS: readonly string[] = [
  'setup --graph-project',
  'setup --graph-root',
  'context brief --continuation',
  'workflow-automation task-author --graph-project',
  'workflow-automation task-start --graph-project',
];

const CITED_PATH = 'Repository-relative path to cite, or path#name for one function; repeat for multiple';
const TOPIC_PROJECT = 'Configured project name or root; otherwise infer from cwd';
const CODEX_CLOUD_CWD = 'Source checkout path';

/** The text of a command, or of a flag of it, that does not name the graph. */
const TEXT: Readonly<Record<string, string>> = {
  project: 'Manage named repository projects',
  'remember --code-ref': CITED_PATH,
  'handoff --code-ref': CITED_PATH,
  'context brief': 'Compile related memories, handoffs, text matches, and the Git state for an agent task',
  'context brief --code-ref': 'Repository-relative path or path#name (no ./ or ..); repeat up to eight times',
  'context brief --mode': 'Evidence-planning mode (choices: brief, explain, resume)',
  'context brief --project': 'Configured project that limits memory recall; at most 256 UTF-8 bytes',
  'context topic preview --project': TOPIC_PROJECT,
  'context topic enroll --project': TOPIC_PROJECT,
  'cloud cursor bootstrap --cwd': 'Checkout path',
  'cloud cursor verify': 'Verify the Cursor Cloud runtime and share',
  'cloud cursor verify --cwd': 'Cursor Cloud checkout path',
  'cloud codex': 'Personal Git memory for published Codex Cloud environments',
  'cloud codex bootstrap --cwd': CODEX_CLOUD_CWD,
  'cloud codex start --cwd': CODEX_CLOUD_CWD,
  'cloud codex verify --cwd': CODEX_CLOUD_CWD,
  'cloud codex brief --code-ref': 'Repository-relative path; max 8',
  'cloud codex brief --mode': 'Context Brief mode (choices: brief, explain, resume)',
  'cloud codex brief --project': 'Configured project; omit to infer from cwd',
  'cloud codex remember --code-ref': 'Current source path; repeat for up to 8 citations',
};

function helpDocWithoutGraph(doc: HelpDoc.HelpDoc, commandPath: readonly string[]): HelpDoc.HelpDoc {
  const key = (...parts: readonly string[]) => EffectArray.join([...commandPath.slice(1), ...parts], ' ');
  const flags = EffectArray.flatMap(doc.flags, flag => {
    const name = key(`--${flag.name}`);
    if (EffectArray.contains(HIDDEN_FLAGS, name)) return [];
    const text = TEXT[name];
    return [text === undefined ? flag : {...flag, description: Option.some(text)}];
  });
  const subcommands = EffectArray.flatMap(doc.subcommands ?? [], group => {
    const commands = EffectArray.flatMap(group.commands, command => {
      const name = key(command.name);
      if (EffectArray.contains(HIDDEN_COMMANDS, name)) return [];
      const text = TEXT[name];
      return [text === undefined ? command : {...command, description: text}];
    });
    return EffectArray.isReadonlyArrayNonEmpty(commands) ? [{...group, commands}] : [];
  });
  return {
    ...doc,
    description: TEXT[key()] ?? doc.description,
    flags,
    ...(doc.subcommands === undefined ? {} : {subcommands}),
  };
}

/** A mistyped command gets no suggestion that help hides. */
const errorWithoutGraph = (error: CliError.NonShowHelpErrors): CliError.NonShowHelpErrors =>
  error._tag === 'UnknownSubcommand'
    ? CliError.UnknownSubcommand.make({
        ...error,
        suggestions: EffectArray.filter(error.suggestions, name => {
          const path = [...(error.parent ?? []).slice(1), name];
          return !EffectArray.contains(HIDDEN_COMMANDS, EffectArray.join(path, ' '));
        }),
      })
    : error;

/** Presents each help page without the graph while `graphOn` gives false. */
export const graphAwareHelpPresenter = (
  presenter: CliOutput.Presenter,
  graphOn: Effect.Effect<boolean>,
): CliOutput.Presenter => ({
  present: event =>
    event._tag === 'Version'
      ? presenter.present(event)
      : Effect.flatMap(graphOn, on => {
          if (on) return presenter.present(event);
          const helpDoc = helpDocWithoutGraph(event.helpDoc, event.commandPath);
          return presenter.present(
            event._tag === 'Help'
              ? {...event, helpDoc}
              : {...event, errors: EffectArray.map(event.errors, errorWithoutGraph), helpDoc},
          );
        }),
});
