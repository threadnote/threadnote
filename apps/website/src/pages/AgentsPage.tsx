import {Array as EffectArray, pipe} from 'effect';
import * as EffectString from 'effect/String';
import {useEffect, useState} from 'react';
import {SiteShell} from '../components/SiteShell';
import {
  agentCapabilityNames,
  agentHooks,
  agentIntegrations,
  capabilityLabels,
  capabilityStatusLabels,
  platformList,
  setupCommand,
  tierLabels,
  type AgentIntegration,
} from '../content/agentIntegrations';
import {docsArticleHref, setDocumentMeta} from '../lib/site';

function matches(integration: AgentIntegration, query: string): boolean {
  const names = EffectArray.join([integration.displayName, integration.id, ...integration.aliases], ' ');
  return pipe(
    names,
    EffectString.toLowerCase,
    EffectString.includes(pipe(query, EffectString.trim, EffectString.toLowerCase)),
  );
}

function AgentCard({integration}: {integration: AgentIntegration}) {
  const command = setupCommand(integration);
  return (
    <article className="agent-card" data-agent-id={integration.id}>
      <header className="agent-card__header">
        <h2>
          <a href={docsArticleHref(`agent-${integration.id}`)}>{integration.displayName}</a>
        </h2>
        <span className={`agent-tier agent-tier--${integration.tier}`}>{tierLabels[integration.tier]}</span>
      </header>
      <ul className="agent-card__capabilities" aria-label={`What Threadnote sets up for ${integration.displayName}`}>
        {EffectArray.map(agentCapabilityNames, capability => {
          const {status} = integration.capabilities[capability];
          return (
            <li key={capability}>
              <span>{capabilityLabels[capability]}</span>
              <strong data-status={status}>{capabilityStatusLabels[status]}</strong>
            </li>
          );
        })}
      </ul>
      <dl className="agent-card__facts">
        <div>
          <dt>Notes at a file</dt>
          <dd>{agentHooks(integration).atFile}</dd>
        </div>
        <div>
          <dt>Works on</dt>
          <dd>{platformList(integration)}</dd>
        </div>
        <div>
          <dt>Setup command</dt>
          <dd>{command ? <code>{command}</code> : 'None. See the setup page.'}</dd>
        </div>
      </dl>
      <footer className="agent-card__footer">
        <a href={docsArticleHref(`agent-${integration.id}`)}>Setup and limits</a>
        <span>Checked on {integration.lastVerified}</span>
      </footer>
    </article>
  );
}

export default function AgentsPage() {
  const [query, setQuery] = useState('');
  const visible = EffectArray.filter(agentIntegrations, integration => matches(integration, query));

  useEffect(() => {
    setDocumentMeta(
      'Supported agents',
      'The coding agents that work with Threadnote, what Threadnote sets up for each one, and how to connect it.',
    );
  }, []);

  return (
    <SiteShell page="agents" fullBleed>
      <section className="subpage-hero agents-hero">
        <div>
          <h1>Supported agents</h1>
          <p>
            Find your coding agent, and see what Threadnote sets up for it. Claude Code, Codex and Grok Build (Cursor)
            show notes by themselves. Other agents find notes when they search.
          </p>
          <p>
            <a href={docsArticleHref('agent-integrations')}>What the support levels mean</a>
          </p>
        </div>
      </section>

      <section className="content-section agents-grid-section" aria-label="List of agents">
        <div className="agents-filter">
          <label htmlFor="agents-filter-input">Find an agent</label>
          <input
            id="agents-filter-input"
            type="search"
            value={query}
            onChange={event => setQuery(event.target.value)}
            autoComplete="off"
          />
          <span aria-live="polite">
            {visible.length} of {agentIntegrations.length}
          </span>
        </div>
        <div className="agents-grid">
          {EffectArray.map(visible, integration => (
            <AgentCard integration={integration} key={integration.id} />
          ))}
        </div>
        {visible.length === 0 && (
          <p>
            No agent has this name. An agent that can start a local MCP server can still use Threadnote. See{' '}
            <a href={docsArticleHref('agent-integrations')}>Supported agents</a>.
          </p>
        )}
      </section>
    </SiteShell>
  );
}
