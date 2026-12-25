import {Array as EffectArray, Option, pipe} from 'effect';
import * as EffectString from 'effect/String';
import catalog from '@threadnote/integrations/catalog.json' with {type: 'json'};
import {validateAgentCatalog, type AgentCatalogEntry} from '@threadnote/integrations/catalog';

export type AgentIntegration = AgentCatalogEntry;
export type AgentCapabilityName = keyof AgentIntegration['capabilities'];
export type AgentIntegrationTier = AgentIntegration['tier'];

/** The desktop app of Cursor has a new name. The CLI still uses `cursor`. */
const currentNames: ReadonlyMap<string, string> = new Map([
  ['cursor-desktop', 'Grok Build (Cursor)'],
  ['cursor-cloud-personal', 'Grok Build (Cursor) cloud agents'],
]);

/** The name for a text that already has the full name. */
export function shortName(integration: AgentIntegration): string {
  return pipe(integration.displayName, EffectString.replace(' (Cursor)', ''));
}

export const agentIntegrations: readonly AgentIntegration[] = EffectArray.map(
  validateAgentCatalog(catalog),
  integration => ({...integration, displayName: currentNames.get(integration.id) ?? integration.displayName}),
);

export const agentCapabilityNames: readonly AgentCapabilityName[] = ['mcp', 'instructions', 'skills', 'hooks'];

export const capabilityLabels: Readonly<Record<AgentCapabilityName, string>> = {
  mcp: 'Connection (MCP)',
  instructions: 'Instructions',
  skills: 'Skills',
  hooks: 'Hooks',
};

export const capabilityStatusLabels: Readonly<
  Record<AgentIntegration['capabilities'][AgentCapabilityName]['status'], string>
> = {managed: 'Yes', partial: 'In part', unsupported: 'No'};

export const tierLabels: Readonly<Record<AgentIntegrationTier, string>> = {
  full: 'Full',
  core: 'Core',
  project: 'Project only',
  manual: 'Manual',
  experimental: 'Experimental',
};

export const tierMeanings: Readonly<Record<AgentIntegrationTier, string>> = {
  full: 'Threadnote sets up everything: the connection, the instructions, the skills and the hooks.',
  core: 'Threadnote sets up the connection, the instructions and the skills. For Codex, it also adds hooks.',
  project: 'Threadnote sets up one project at a time, not all your projects together.',
  manual:
    'You do some or all of the setup yourself, or the agent is an old product. The page of the agent tells you what to do.',
  experimental: 'We did not check the setup in the real app. For some of these agents, there is no setup command yet.',
};

const platformNames = {darwin: 'macOS', linux: 'Linux', win32: 'Windows'} as const;

export function platformList(integration: AgentIntegration): string {
  return EffectArray.join(
    EffectArray.map(integration.platforms, platform => platformNames[platform]),
    ', ',
  );
}

const scopeNames = {
  user: 'all your projects',
  project: 'one project',
  local: 'one project, only for you',
} as const;

export function scopeList(integration: AgentIntegration): string {
  return EffectArray.join(
    EffectArray.map(integration.scopes, scope => scopeNames[scope]),
    '; ',
  );
}

export interface AgentHooks {
  readonly atStart: string;
  readonly atFile: string;
  /** One line that names each moment. */
  readonly summary: string;
}

/**
 * What the hooks show. The catalog says only that an agent has hooks. Sources: apps/threadnote/src/hooks.ts,
 * codex/hooks.ts, cursor/hooks.ts, omp_hooks.ts, and docs/memory-code-citations.md.
 */
const hooksByAgent: ReadonlyMap<string, AgentHooks> = new Map([
  [
    'claude-code',
    {
      atStart: 'Yes, up to 3 titles',
      atFile: 'Yes, together with the result',
      summary:
        'Claude Code shows up to 3 note titles when a session starts. When it works on a file with a note, it gets the note together with the result. It normally reads a file before an edit, so the note arrives before the edit.',
    },
  ],
  [
    'codex-cli',
    {
      atStart: 'At a prompt: one handoff, if it links to a file and that code did not change',
      atFile: 'Yes, together with the result',
      summary:
        'Codex can show one handoff at a prompt, if the handoff links to a file and that code did not change. When it works on a file with a note, Codex gets the note together with the result. First approve the hooks: open `/hooks` in Codex.',
    },
  ],
  [
    'cursor-desktop',
    {
      atStart: 'Up to 3 titles in the Cursor app, but not in our tests of the Grok Build app',
      atFile: 'Yes, together with the result',
      summary:
        'The Cursor app shows up to 3 note titles when a session starts. In our tests, the Grok Build app did not show them. When the desktop app works on a file with a note, it gets the note together with the result. The terminal program does not show notes at a file.',
    },
  ],
  [
    'omp-agent',
    {
      atStart: 'Yes, up to 3 titles',
      atFile: 'No',
      summary: 'OMP shows up to 3 note titles when a session starts. It does not show notes at a file.',
    },
  ],
  [
    'cursor-cloud-personal',
    {
      atStart: 'No',
      atFile: 'Only if your repository has the hook file',
      summary:
        'A cloud agent shows the notes about a file only if your repository contains the hook file. See [Choose a setup for cloud agents](/docs/cloud-agents/).',
    },
  ],
]);

export const agentsWithHooks: readonly AgentIntegration[] = EffectArray.filter(
  agentIntegrations,
  integration => integration.capabilities.hooks.status === 'managed',
);

export function agentHooks(integration: AgentIntegration): AgentHooks {
  const canSearch = integration.capabilities.mcp.status === 'managed';
  return (
    hooksByAgent.get(integration.id) ?? {
      atStart: 'No',
      atFile: 'No',
      summary: `This agent has no Threadnote hooks.${canSearch ? ' It finds notes when it searches for them.' : ''}`,
    }
  );
}

/** The command that shows the planned changes, or undefined when the agent has no setup command. */
export function setupCommand(integration: AgentIntegration): string | undefined {
  const command = /threadnote (?:setup|agents install) [a-z0-9-]+(?: --scope project)?/;
  return pipe(
    integration.setup[0] ?? '',
    EffectString.match(command),
    Option.map(match => match[0]),
    Option.getOrUndefined,
  );
}

/** Cloud agents have a setup with several steps, each in its own article. */
export const cloudSetupArticles: ReadonlyMap<string, string> = new Map([
  ['codex-cloud', 'personal-codex-cloud'],
  ['cursor-cloud-personal', 'personal-cursor-cloud'],
]);

/** What the support level means for one agent. The general text covers agents with and without a setup command. */
export function supportSummary(integration: AgentIntegration): string {
  const hasCommand = setupCommand(integration) !== undefined;
  switch (integration.tier) {
    case 'core':
      return `Threadnote sets up the connection, the instructions and the skills.${
        integration.capabilities.hooks.status === 'managed' ? ' It also adds hooks.' : ''
      }`;
    case 'experimental':
      return hasCommand
        ? 'Threadnote can set it up, but we did not check the setup in the real app.'
        : 'Threadnote cannot set it up yet.';
    case 'manual':
      if (hasCommand) return 'Threadnote can set it up, but we do not recommend it for a new installation.';
      return cloudSetupArticles.has(integration.id)
        ? 'You do a part of the setup yourself.'
        : 'Threadnote cannot set it up.';
    default:
      return tierMeanings[integration.tier];
  }
}
