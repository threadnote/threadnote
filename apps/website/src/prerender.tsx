import {Array as EffectArray} from 'effect';
import {renderToStaticMarkup} from 'react-dom/server';
import {docsSections} from './content/docs';
import {docsArticleIdForPathname, sitePageForPathname, whatsNewPostForPathname, type SitePage} from './lib/routes';
import {siteHref} from './lib/site';
import {SiteLocationContext} from './lib/siteLocation';
import {pageLoaders} from './pageLoaders';

function pageForLocation(location: URL): SitePage | undefined {
  const articleId = docsArticleIdForPathname(location.pathname, import.meta.env.BASE_URL);
  if (
    articleId &&
    !EffectArray.some(docsSections, section => EffectArray.some(section.articles, article => article.id === articleId))
  )
    return undefined;
  // tools/site-articles.ts owns the static HTML of What's New posts.
  if (whatsNewPostForPathname(location.pathname, import.meta.env.BASE_URL)) return undefined;
  return sitePageForPathname(location.pathname, import.meta.env.BASE_URL);
}

/** Render one page, named by its site-relative path such as '' or 'docs/worksets/', without a browser. */
export async function renderPage(sitePath: string): Promise<string> {
  const location = new URL(siteHref(sitePath), 'https://threadnote.io');
  const page = pageForLocation(location);
  if (!page) throw new Error(`The website has no page to prerender at "${sitePath}".`);
  const {default: Page} = await pageLoaders[page]();
  return renderToStaticMarkup(
    <SiteLocationContext value={location}>
      <Page />
    </SiteLocationContext>,
  );
}
