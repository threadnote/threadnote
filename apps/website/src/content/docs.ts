import {cloudArticles} from './articles/cloud.js';
import {controlArticles} from './articles/control.js';
import {everydayArticles} from './articles/everyday.js';
import {referenceArticles} from './articles/reference.js';
import {startArticles} from './articles/start.js';
import {teamArticles} from './articles/team.js';
import {agentIntegrationsArticle, agentPages} from './docsAgentIntegrations.js';
import type {DocsSection} from './docsTypes.js';

export type {DocsArticle, DocsBlock, DocsSection} from './docsTypes.js';

/** The article that /docs/ shows. */
export const defaultDocId = 'what-is-threadnote';

export const docsSections: readonly DocsSection[] = [
  {id: 'start', title: 'Start here', articles: startArticles},
  {id: 'everyday', title: 'Everyday use', articles: everydayArticles},
  {id: 'team', title: 'Share with a team', articles: teamArticles},
  {id: 'cloud', title: 'Cloud agents and other sources', articles: cloudArticles},
  {id: 'control', title: 'Control and privacy', articles: controlArticles},
  {id: 'reference', title: 'Reference', articles: [agentIntegrationsArticle, ...referenceArticles, ...agentPages]},
];
