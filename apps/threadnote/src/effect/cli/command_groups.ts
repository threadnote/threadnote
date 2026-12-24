import {Array as EffectArray} from 'effect';
import {Command} from 'effect/cli';

/** The groups of `threadnote --help`, and the commands of each group, in the order that help prints. */
const COMMAND_GROUPS = [
  {
    group: 'Every day',
    names: ['remember', 'recall', 'read', 'list', 'handoff', 'context', 'archive', 'forget', 'manage'],
  },
  {
    group: 'Setup',
    names: [
      'setup',
      'agents',
      'mcp-install',
      'install-hooks',
      'dev-skills',
      'doctor',
      'version',
      'update',
      'uninstall',
    ],
  },
  {group: 'Share', names: ['share', 'serve', 'export-pack', 'import-pack']},
  {
    group: 'Maintenance',
    names: [
      'repair',
      'models',
      'index',
      'compact',
      'retire-handoffs',
      'enrich-memories',
      'processes',
      'logs',
      'telemetry',
      'report-issue',
    ],
  },
  {
    group: 'Advanced',
    names: [
      'activate',
      'install',
      'project',
      'workset',
      'guidance',
      'procedure',
      'closeout',
      'recall-feedback',
      'value',
      'seed',
      'init-manifest',
      'seed-skills',
      'source',
      'projection',
      'open',
      'inbox',
      'memory-preview',
      'image-projection',
      'cloud',
      'graph',
      'semantic',
    ],
  },
] as const;

/** Deprecated, one-time and internal commands. They run as before, but help, completions and suggestions skip them. */
const UNLISTED_COMMANDS = [
  'start',
  'stop',
  'local-ai',
  'migrate',
  'migrate-memories',
  'migrate-lifecycle',
  'migrate-workflow-records',
  'migrate-projects',
  'migrate-project-names',
  'finalize-code-refs',
  'memory-archive',
  'workflow-memory',
  'workflow-automation',
  'auto-update-worker',
  'post-update',
  'development-install-repair',
  'pre-compact-hook',
  'cursor-hook',
  'session-start-hook',
  'code-brief-hook',
  'codex-resume-hook',
  'prefinish-hook',
  'test-run-hook',
] as const;

/** A new top-level command must have a place above. */
export type TopLevelCommandName = (typeof COMMAND_GROUPS)[number]['names'][number] | (typeof UNLISTED_COMMANDS)[number];

/** Subcommand entries in help order. */
export function groupTopLevelCommands<
  R extends {readonly canonicalName: TopLevelCommandName; readonly command: Command.Command.Any},
>(registrations: readonly R[]) {
  const commands = (names: readonly TopLevelCommandName[]): readonly R['command'][] =>
    EffectArray.flatMap(names, name =>
      EffectArray.map(
        EffectArray.filter(registrations, registration => registration.canonicalName === name),
        registration => registration.command,
      ),
    );
  return [
    ...EffectArray.map(COMMAND_GROUPS, ({group, names}) => ({group, commands: commands(names)})),
    // `unlisted` keeps the type of its command, which a union hides from inference.
    ...EffectArray.map(commands(UNLISTED_COMMANDS), command => Command.unlisted(command) as R['command']),
  ];
}
