import {Array as EffectArray, pipe} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {plainAgentText} from './agentCatalogText.js';
import {
  agentCapabilityNames,
  agentHooks,
  agentIntegrations,
  agentsWithHooks,
  capabilityLabels,
  capabilityStatusLabels,
  cloudSetupArticles,
  platformList,
  scopeList,
  setupCommand,
  shortName,
  supportSummary,
  tierLabels,
  tierMeanings,
  type AgentCapabilityName,
  type AgentIntegration,
  type AgentIntegrationTier,
} from './agentIntegrations.js';
import type {DocsArticle, DocsBlock} from './docsTypes.js';

const indexArticleId = 'agent-integrations';

const capabilityMeanings: Readonly<Record<AgentCapabilityName, string>> = {
  mcp: 'The agent can search, read and save notes.',
  instructions: 'Tell the agent when to search and when to save.',
  skills: 'Short guides that the agent opens for work with notes.',
  hooks: 'Show notes without a request from the agent.',
};

function agentPageHref(integration: AgentIntegration): string {
  return `/docs/agent-${integration.id}/`;
}

function setupBlocks(integration: AgentIntegration): readonly DocsBlock[] {
  const command = setupCommand(integration);
  if (command !== undefined)
    return [
      {type: 'paragraph', text: 'See what changes first. This command changes nothing:'},
      {type: 'code', language: 'sh', code: command},
      {type: 'paragraph', text: 'Then make the changes:'},
      {type: 'code', language: 'sh', code: `${command} --apply`},
      {
        type: 'paragraph',
        text: 'Restart the agent.',
      },
    ];
  const guide = cloudSetupArticles.get(integration.id);
  return [
    {
      type: 'paragraph',
      text: guide
        ? `This cloud agent has a setup with several steps. Follow [its setup guide](/docs/${guide}/).`
        : 'Threadnote has no setup command for this agent. Read the official documentation below to see what the agent can connect to.',
    },
  ];
}

/**
 * How to disconnect one agent. `threadnote agents remove` refuses the agents that `threadnote setup` connects, and
 * `setup --undo` removes their hooks but keeps the connection.
 */
function disconnectBlocks(integration: AgentIntegration): readonly DocsBlock[] {
  const command = setupCommand(integration);
  if (command === undefined) return [];
  const heading: DocsBlock = {type: 'heading', text: 'Disconnect it'};
  const name = pipe(command, EffectString.replace(/ --scope project$/, ''), EffectString.replace(/^.* /, ''));
  if (pipe(command, EffectString.startsWith('threadnote agents install')))
    return [
      heading,
      {type: 'paragraph', text: 'Without `--apply`, the command only shows the changes. Your notes stay.'},
      {type: 'code', language: 'sh', code: `threadnote agents remove ${name} --apply`},
    ];
  const everything =
    'Threadnote has no command that disconnects only this agent. `threadnote uninstall` removes the `threadnote` command and disconnects all agents. Your notes stay. See [Update, check and repair](/docs/update-and-repair/).';
  if (integration.capabilities.hooks.status !== 'managed') return [heading, {type: 'paragraph', text: everything}];
  return [
    heading,
    {type: 'paragraph', text: `${everything} You can turn off only the hooks:`},
    {type: 'code', language: 'sh', code: `threadnote install-hooks ${name} --remove --apply`},
  ];
}

/** Setup steps after the first one. A generic step about the CLI repeats the text above. */
function setupNotes(integration: AgentIntegration): readonly string[] {
  if (setupCommand(integration) === undefined) return [];
  return EffectArray.map(
    EffectArray.filter(integration.setup.slice(1), step => !EffectString.startsWith('Add --apply')(step)),
    plainAgentText,
  );
}

function capabilityRows(integration: AgentIntegration): string[][] {
  return [
    ...EffectArray.map(agentCapabilityNames, capability => [
      capabilityLabels[capability],
      capabilityStatusLabels[integration.capabilities[capability].status],
      capabilityMeanings[capability],
    ]),
    [
      'Rules file in a repository',
      integration.projectGuidance.status === 'managed' ? 'If you ask for it' : 'No',
      integration.projectGuidance.status === 'managed'
        ? `Threadnote can copy decisions to \`${integration.projectGuidance.targetPath}\`.`
        : 'Threadnote cannot copy decisions to a rules file for this agent.',
    ],
    [
      'Development workflows',
      integration.devSkills.status === 'managed' ? 'If you ask for it' : 'No',
      '[Optional skills](/docs/development-workflows/) for a specification, a plan and reviews.',
    ],
  ];
}

function officialDocsLabel(url: string): string {
  const {hostname, pathname} = new URL(url);
  return pipe(`${hostname}${pathname}`, EffectString.replace(/\/$/, ''));
}

function agentPage(integration: AgentIntegration): DocsArticle {
  const name = integration.displayName;
  const notes = [...setupNotes(integration), ...EffectArray.map(integration.caveats, plainAgentText)];
  return {
    id: `agent-${integration.id}`,
    parentId: indexArticleId,
    title: name,
    summary: `How to connect ${name} to Threadnote, and what works there. Support level: ${tierLabels[integration.tier]}.`,
    keywords: [integration.agentId, integration.id, ...integration.aliases],
    body: [
      {
        type: 'paragraph',
        text: `**Support level: ${tierLabels[integration.tier]}.** ${supportSummary(integration)}`,
      },
      {type: 'paragraph', text: `**Hooks:** ${agentHooks(integration).summary}`},
      {type: 'heading', text: 'Set it up'},
      ...setupBlocks(integration),
      ...(notes.length > 0
        ? [
            {type: 'heading' as const, text: 'Good to know'},
            {type: 'list' as const, items: notes},
          ]
        : []),
      {type: 'heading', text: 'What Threadnote sets up'},
      {type: 'table', headers: ['Part', 'Set up', 'What it does'], rows: capabilityRows(integration)},
      ...disconnectBlocks(integration),
      {type: 'heading', text: 'Details'},
      {
        type: 'list',
        items: [
          `**Works on:** ${platformList(integration)}`,
          ...(integration.scopes.length > 0 ? [`**You can set it up for:** ${scopeList(integration)}`] : []),
          `**Checked on ${integration.lastVerified}:** ${plainAgentText(integration.verification)}`,
          `**Official documentation:** ${EffectArray.join(
            EffectArray.map(integration.officialDocs, url => `[${officialDocsLabel(url)}](${url})`),
            ', ',
          )}`,
        ],
      },
      {type: 'paragraph', text: 'See [all supported agents](/docs/agent-integrations/).'},
    ],
  };
}

/** One page for each app or agent in the catalog. The index article and /agents/ link to them. */
export const agentPages: DocsArticle[] = EffectArray.map(agentIntegrations, agentPage);

const tiers = EffectRecord.keys(tierLabels) satisfies readonly AgentIntegrationTier[];

function agentsInTier(tier: AgentIntegrationTier): string {
  return EffectArray.join(
    EffectArray.map(
      EffectArray.filter(agentIntegrations, integration => integration.tier === tier),
      integration => `[${shortName(integration)}](${agentPageHref(integration)})`,
    ),
    ', ',
  );
}

export const agentIntegrationsArticle: DocsArticle = {
  id: indexArticleId,
  title: 'Supported agents',
  summary: 'Find your coding agent, see what Threadnote sets up for it, and open its setup page.',
  keywords: ['agents', 'integrations', 'support level', 'compatibility', 'hooks', 'editor', 'IDE'],
  body: [
    {
      type: 'paragraph',
      text: 'Threadnote works with many coding agents, but not equally well with each one. This page helps you to choose an agent, and to see what you get with yours.',
    },
    {type: 'heading', text: 'Choose an agent'},
    {
      type: 'list',
      items: [
        '**You want notes to appear by themselves.** Use Claude Code, Codex or Grok Build (Cursor). Only these show a note at the file that it is about.',
        '**You use another agent.** It can search, read and save notes if its page has a setup command. The agent decides when to search.',
        '**You use two or more agents.** Connect each one. All of them use the same notes on your computer.',
        '**Your agent runs in the cloud.** Read [Choose a setup for cloud agents](/docs/cloud-agents/) first.',
      ],
    },
    {
      type: 'paragraph',
      text: 'To connect an agent, follow [Connect your coding agent](/docs/connect-an-agent/). This command lists the names that you can use:',
    },
    {type: 'code', language: 'sh', code: 'threadnote agents list'},
    {type: 'heading', text: 'Agents that show notes by themselves'},
    {
      type: 'paragraph',
      text: 'A hook is a small program that the agent runs at a fixed moment. With a hook, a note appears without a search.',
    },
    {
      type: 'table',
      headers: ['Agent', 'When a session starts', 'At a file'],
      rows: EffectArray.map(agentsWithHooks, integration => {
        const hooks = agentHooks(integration);
        return [`[${shortName(integration)}](${agentPageHref(integration)})`, hooks.atStart, hooks.atFile];
      }),
    },
    {
      type: 'paragraph',
      text: 'Codex asks you to approve the hooks first: open `/hooks` in Codex. All other agents have no Threadnote hooks. On Windows, Threadnote does not add hooks by itself. [What Threadnote adds to your agent](/docs/agent-files-and-hooks/) tells you how to turn them on or off. [See notes when your agent opens a file](/docs/notes-in-your-agent/) shows what the agent gets.',
    },
    {type: 'heading', text: 'Support levels'},
    {
      type: 'table',
      headers: ['Level', 'What it means', 'Agents'],
      rows: EffectArray.map(tiers, tier => [tierLabels[tier], tierMeanings[tier], agentsInTier(tier)]),
    },
    {
      type: 'paragraph',
      text: 'The page of each agent has its setup command, its limits and the date of our last check. You can also compare all agents on [one page](/agents/).',
    },
    {type: 'heading', text: 'Your agent is not in the list'},
    {
      type: 'paragraph',
      text: 'An agent can use Threadnote if it can start a local MCP server. MCP is the usual way to give tools to an agent. The command `threadnote-mcp-server` starts the server. You can also [ask for your agent on GitHub](https://github.com/threadnote/threadnote/issues/new).',
    },
  ],
};
