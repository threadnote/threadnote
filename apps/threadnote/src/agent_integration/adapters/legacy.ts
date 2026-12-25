import {Array as EffectArray} from 'effect';
import {Effect} from 'effect';
import {runMcpInstall} from '../../mcp/install.js';
import type {AgentClient} from '../../types.js';
import {readAgentIntegrationRegistry} from '../registry.js';
import {AgentAdapterActionError, type AgentAdapterActionOptions, type AgentAdapterDefinition} from './contract.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

export {LEGACY_ARTIFACT_TARGETS} from './legacy_targets.js';

const guidanceByAdapter: Readonly<Record<string, NonNullable<AgentAdapterDefinition['guidance']>>> = {
  'codex-cli': {importPaths: ['AGENTS.md'], projection: {relativePath: 'AGENTS.md'}},
  'claude-code': {
    importMode: 'first-existing',
    importPaths: ['CLAUDE.md', '.claude/CLAUDE.md'],
    projection: {relativePath: 'CLAUDE.md'},
  },
  'cursor-desktop': {
    importDirectories: [{extensions: ['.md', '.mdc'], relativePath: '.cursor/rules'}],
    importPaths: ['.cursor/rules/threadnote.mdc', '.cursorrules'],
    importWrappers: [
      {
        prefix:
          '---\ndescription: Route non-trivial work through installed Threadnote skills\nglobs:\nalwaysApply: true\n---\n\n',
        suffix: '',
      },
    ],
    projection: {
      relativePath: '.cursor/rules/threadnote.mdc',
      wrapper: {
        prefix: '---\ndescription: Threadnote project guidance\nalwaysApply: true\n---\n\n',
        required: true,
        suffix: '',
      },
    },
  },
  'copilot-vscode': {
    importDirectories: [{extensions: ['.instructions.md'], relativePath: '.github/instructions'}],
    importPaths: ['.github/copilot-instructions.md', '.github/instructions/threadnote.instructions.md'],
    importWrappers: [
      {
        prefix:
          '---\nname: Threadnote\ndescription: Route non-trivial work through installed Threadnote skills\napplyTo: "**"\n---\n\n',
        suffix: '',
      },
    ],
    projection: {
      relativePath: '.github/instructions/threadnote.instructions.md',
      wrapper: {prefix: '---\napplyTo: "**"\n---\n\n', required: true, suffix: ''},
    },
  },
  'omp-agent': {
    importMode: 'first-existing',
    importPaths: ['.omp/AGENTS.md', 'AGENTS.md'],
    projection: {relativePath: '.omp/AGENTS.md'},
  },
};

function defineLegacyAgentAdapter(id: string, legacyClient: AgentClient): AgentAdapterDefinition {
  const receipt = (options: AgentAdapterActionOptions) => options.registry?.hosts[legacyClient] ?? undefined;
  const repair: AgentAdapterDefinition['actions']['repair'] = (config, adapter, options) =>
    Effect.gen(function* () {
      const current = receipt(options) ?? (yield* readAgentIntegrationRegistry(config))?.hosts[legacyClient];
      if (!current)
        return yield* AgentAdapterActionError.make({
          message: `No receipt for ${adapter.catalog.id}; use agents install.`,
        });
      const selectsCore = options.devSkills === true && current.mcp.toolset === 'coding';
      yield* runMcpInstall(
        config,
        legacyClient,
        {
          apply: options.apply,
          name: current.mcp.name,
          hostRoot: current.mcp.hostRoot,
          cwd: current.mcp.cwd,
          project: current.mcp.cwd,
          scope: current.mcp.scope,
          setupLockHeld: options.setupLockHeld,
          toolset: selectsCore ? 'core' : current.mcp.toolset,
        },
        // A Codex repair does not write the toolset.
        selectsCore && legacyClient === 'codex' ? 'setup' : 'repair',
      );
    });
  return {
    actions: {
      install: (config, _adapter, options) =>
        runMcpInstall(config, legacyClient, {
          apply: options.apply,
          setupLockHeld: options.setupLockHeld,
          toolset: options.toolset,
          devSkills: options.devSkills,
        }),
      remove: (_config, _adapter, _options) =>
        AgentAdapterActionError.make({
          message: 'Compatibility surfaces use threadnote uninstall for removal; per-surface removal is not available.',
        }),
      repair,
      status: (_config, _adapter, context) => {
        const current = context.registry?.hosts[legacyClient];
        if (!current) return Effect.succeed({state: 'absent' as const, detail: 'No managed receipt.'});
        const problems = EffectArray.filter(
          [...context.legacyChecks, ...context.mcpChecks],
          check =>
            Effect2.pipe(check.name, EffectString.startsWith(`${legacyClient} `)) &&
            check.status !== 'ok' &&
            check.linkedInstructions !== true,
        );
        const isCurrent = current.status === 'current' && problems.length === 0;
        if (
          !isCurrent &&
          current.status === 'current' &&
          EffectArray.every(problems, check => check.notChecked === true)
        )
          return Effect.succeed({
            state: 'stale' as const,
            detail: 'Not checked: the agent program did not answer in time. See threadnote doctor.',
            notChecked: true,
          });
        return Effect.succeed({
          state: isCurrent ? ('current' as const) : ('stale' as const),
          detail: 'Compatibility adapter; see threadnote doctor for detailed checks.',
        });
      },
    },
    adapterVersion: 1,
    hooks: {client: legacyClient, kind: 'legacy-client'},
    guidance: guidanceByAdapter[id],
    id,
    kind: 'legacy',
    legacyClient,
  };
}

export const legacyAdapterDefinitions: readonly AgentAdapterDefinition[] = [
  defineLegacyAgentAdapter('codex-cli', 'codex'),
  defineLegacyAgentAdapter('claude-code', 'claude'),
  defineLegacyAgentAdapter('cursor-desktop', 'cursor'),
  defineLegacyAgentAdapter('copilot-vscode', 'copilot'),
  defineLegacyAgentAdapter('omp-agent', 'omp'),
];
