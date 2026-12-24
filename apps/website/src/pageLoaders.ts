import type {ComponentType} from 'react';
import type {SitePage} from './lib/routes';

type PageModule = {default: ComponentType};

export const pageLoaders: Readonly<Record<SitePage, () => Promise<PageModule>>> = {
  home: () => import('./pages/LandingPage'),
  docs: () => import('./pages/DocsPage'),
  agents: () => import('./pages/AgentsPage'),
  'whats-new': () => import('./pages/WhatsNewPage'),
  'pro-tips': () => import('./pages/ProTipsPage'),
  faq: () => import('./pages/FaqPage'),
};
