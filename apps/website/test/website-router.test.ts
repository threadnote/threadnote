// @vitest-environment jsdom
import {act} from 'react';
import {afterEach, expect, it, vi} from 'vitest';
import {docsArticles} from '../tools/site-doc-pages.js';

vi.mock('virtual:threadnote-articles', () => ({default: []}));
vi.mock('virtual:threadnote-latest-release', () => ({default: undefined}));

afterEach(() => {
  vi.unstubAllGlobals();
});

it('opens the loaded docs article again after the sidebar has changed the article', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('scrollTo', vi.fn());
  vi.stubGlobal('matchMedia', () => ({matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn()}));
  window.history.replaceState({}, '', '/docs/');
  document.body.innerHTML = '<div id="root"></div>';
  const heading = () => document.querySelector('h1')?.textContent;
  const click = (selector: string) => act(async () => document.querySelector<HTMLAnchorElement>(selector)?.click());
  const firstTitle = docsArticles[0]?.title;

  const settled = (title: string | undefined) =>
    vi.waitFor(
      async () => {
        await act(async () => {});
        expect(heading()).toBe(title);
      },
      {timeout: 10_000},
    );

  await import('../src/main.js');
  await settled(firstTitle);

  await click('#docs-sidebar a[href="/docs/installation/"]');
  expect(window.location.pathname).toBe('/docs/installation/');
  expect(heading()).not.toBe(firstTitle);

  await click('.docs-breadcrumbs a');
  await settled(firstTitle);
  expect(window.location.pathname).toBe('/docs/');
}, 30_000);
