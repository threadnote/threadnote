import {Array as EffectArray, Effect, FileSystem, Option, Path, pipe} from 'effect';
import * as EffectString from 'effect/String';
import {Window} from 'happy-dom';
import {docsArticleIdForPathname} from '../src/lib/routes.js';
import {ScriptError} from './effect/errors.js';
import {docsArticleMarkdownPath} from './site-doc-pages.js';

/**
 * All pages share one parser, because every happy-dom window stays in memory. Each parse returns a new document. By
 * default, happy-dom runs no scripts and loads no scripts, styles, images or frames.
 */
const htmlParser = new new Window().DOMParser();

export function parsePage(html: string) {
  return htmlParser.parseFromString(html, 'text/html');
}

function hasText(content: string): boolean {
  return EffectString.isNonEmpty(EffectString.trim(content));
}

/** Explain why a client that does not run JavaScript cannot read this page, if it cannot. */
export function pageReadabilityProblem(html: string): string | undefined {
  const page = parsePage(html);
  for (const hidden of page.querySelectorAll('script, style, template, noscript')) hidden.remove();
  const main = page.querySelector('main');
  const heading = main?.querySelector('h1');
  if (!main || !heading || !hasText(heading.textContent)) return 'has no h1 text in its main element';
  heading.remove();
  return hasText(main.textContent) ? undefined : 'has no text besides the h1 in its main element';
}

function emptyFileProblem(content: string): string | undefined {
  return hasText(content) ? undefined : 'is empty';
}

/** Fail unless every page in the built sitemap is readable without JavaScript and the Markdown files for agents exist. */
export const checkSitePages = Effect.fn('sitePages.check')(function* (outputRoot: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sitemap = yield* fs.readFileString(path.join(outputRoot, 'sitemap.xml'));
  const pathnames = EffectArray.map(
    [...pipe(sitemap, EffectString.matchAll(/<loc>([^<]+)<\/loc>/g))],
    ([, location]) => new URL(location ?? '').pathname,
  );
  if (pathnames.length === 0) return yield* ScriptError.make({message: 'The built sitemap lists no pages.'});

  const files = [
    ...EffectArray.flatMap(pathnames, pathname => {
      const docsArticleId = docsArticleIdForPathname(pathname, '/');
      return [
        {file: `${pathname}index.html`, findProblem: pageReadabilityProblem},
        ...(docsArticleId ? [{file: `/${docsArticleMarkdownPath(docsArticleId)}`, findProblem: emptyFileProblem}] : []),
      ];
    }),
    {file: '/llms.txt', findProblem: emptyFileProblem},
  ];
  const problems = yield* Effect.forEach(
    files,
    ({file, findProblem}) =>
      fs.readFileString(path.join(outputRoot, file)).pipe(
        Effect.map(findProblem),
        Effect.catchTag('PlatformError', error => Effect.succeed(`could not be read: ${error.message}`)),
        Effect.map(problem => (problem === undefined ? Option.none() : Option.some(`${file} ${problem}`))),
      ),
    {concurrency: 16},
  );
  const unreadable = EffectArray.getSomes(problems);
  if (unreadable.length > 0)
    return yield* ScriptError.make({
      message: `${unreadable.length} website file(s) are not readable without JavaScript:\n${EffectArray.join(unreadable, '\n')}`,
    });
  return pathnames.length;
});
