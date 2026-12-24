import {Array as EffectArray, pipe} from 'effect';
import * as EffectString from 'effect/String';
import {docsSections} from '../content/docs.js';
import {docsRedirects} from '../content/docsRedirects.js';
import {decodeOrRaw, docsArticleIdForPathname, sitePageForPathname} from './routes.js';

export interface DocsTarget {
  readonly articleId: string;
  /** The address is an old one, so the browser must show the address of the article instead. */
  readonly moved: boolean;
}

const articleIds: ReadonlySet<string> = new Set(
  EffectArray.flatMap(docsSections, section => EffectArray.map(section.articles, article => article.id)),
);

/**
 * The article that a docs address names. In /docs/<id>/#<section>, the fragment is a section of that article. Without
 * an id in the path, /docs/#<id> is the address form of earlier versions, and its fragment names the article.
 */
export function docsTargetForLocation(
  location: Pick<URL, 'hash' | 'pathname'>,
  basePath: string,
): DocsTarget | undefined {
  if (sitePageForPathname(location.pathname, basePath) !== 'docs') return undefined;
  const pathId = docsArticleIdForPathname(location.pathname, basePath);
  const requestedId = pathId ?? decodeOrRaw(pipe(location.hash, EffectString.slice(1)));
  if (articleIds.has(requestedId)) return {articleId: requestedId, moved: pathId === undefined};
  const articleId = docsRedirects.get(requestedId);
  return articleId === undefined ? undefined : {articleId, moved: true};
}
