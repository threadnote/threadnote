// @vitest-environment jsdom
import {Array as EffectArray, Option} from 'effect';
import * as EffectString from 'effect/String';
import {act} from 'react';
import {afterEach, beforeAll, beforeEach, expect, it, vi} from 'vitest';
import {docsArticles} from '../tools/site-doc-pages.js';

vi.mock('virtual:threadnote-articles', () => ({default: []}));
vi.mock('virtual:threadnote-latest-release', () => ({default: undefined}));

const heading = () => document.querySelector('h1')?.textContent;
const titleOf = (articleId: string) =>
  Option.getOrThrow(EffectArray.findFirst(docsArticles, ({id}) => id === articleId)).title;
const scrollIntoView = vi.fn();

const settled = (title: string | undefined, pathname: string) =>
  vi.waitFor(
    async () => {
      await act(async () => {});
      expect(heading()).toBe(title);
      expect(window.location.pathname).toBe(pathname);
    },
    {timeout: 10_000},
  );

const open = (href: string) =>
  act(async () => {
    window.history.pushState({}, '', href);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });

const click = (selector: string) => act(async () => document.querySelector<HTMLAnchorElement>(selector)?.click());

function stubBrowser() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('scrollTo', vi.fn());
  vi.stubGlobal('matchMedia', () => ({matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn()}));
}

beforeAll(async () => {
  stubBrowser();
  Element.prototype.scrollIntoView = scrollIntoView;
  window.history.replaceState({}, '', '/docs/');
  document.body.innerHTML = '<div id="root"></div>';
  await import('../src/main.js');
  await settled(titleOf('what-is-threadnote'), '/docs/');
}, 30_000);

beforeEach(stubBrowser);

afterEach(() => {
  scrollIntoView.mockClear();
  vi.unstubAllGlobals();
});

it('opens the loaded docs article again after the sidebar has changed the article', async () => {
  await click('#docs-sidebar a[href="/docs/installation/"]');
  await settled(titleOf('installation'), '/docs/installation/');

  await click('.docs-breadcrumbs a');
  await settled(titleOf('what-is-threadnote'), '/docs/');
});

it.each(['/docs/worksets/', '/docs/#worksets'])('replaces the old address %s with the new one', async href => {
  await open(href);
  await settled(titleOf('code-graph'), '/docs/code-graph/');
  expect(window.location.hash).toBe('');
});

it('scrolls to a section and keeps its address', async () => {
  await open('/docs/agent-integrations/');
  await settled(titleOf('agent-integrations'), '/docs/agent-integrations/');
  const section = document.querySelector<HTMLAnchorElement>('.docs-outline > a:nth-of-type(3)')!;
  const id = EffectString.slice(1)(section.hash);

  await click(`.docs-outline > a[href$="#${id}"]`);
  await settled(titleOf('agent-integrations'), '/docs/agent-integrations/');
  expect(window.location.hash).toBe(`#${id}`);

  await open('/faq/');
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(document.querySelector('.docs-shell')).toBeNull();
  });
  await open(`/docs/agent-integrations/#${id}`);
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(document.getElementById(id));
  });
  expect(document.getElementById(id)?.tagName).toBe('H2');
});

it('shows the parent of an agent page and does not list the page in the sidebar', async () => {
  await open('/docs/agent-aider/');
  await settled(titleOf('agent-aider'), '/docs/agent-aider/');
  expect(document.querySelector('#docs-sidebar a[href="/docs/agent-aider/"]')).toBeNull();
  expect(document.querySelector('#docs-sidebar a[aria-current]')?.getAttribute('href')).toBe(
    '/docs/agent-integrations/',
  );
  expect(document.querySelector('.docs-breadcrumbs a[href="/docs/agent-integrations/"]')).not.toBeNull();
});
