import {Array as EffectArray, Effect, FileSystem, Option, Path, pipe} from 'effect';
import * as EffectString from 'effect/String';
import {docsArticleIdForPathname} from '../src/lib/routes.js';
import {ScriptError} from './effect/errors.js';
import {docsArticleMarkdownPath} from './site-doc-pages.js';

function visibleText(html: string): string {
  return pipe(html, EffectString.replace(/<[^>]*>/g, ' '), EffectString.replace(/\s+/g, ' '), EffectString.trim);
}

/** Explain why a client that does not run JavaScript cannot read this page, if it cannot. */
export function pageReadabilityProblem(html: string): string | undefined {
  const body = pipe(
    /<body\b[^>]*>([\s\S]*)<\/body>/i.exec(html)?.[1] ?? '',
    EffectString.replace(/<!--[\s\S]*?-->/g, ''),
    EffectString.replace(/<(script|style|template|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, ''),
  );
  const main = /<main\b[^>]*>([\s\S]*)<\/main>/i.exec(body)?.[1] ?? '';
  const heading = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(main);
  if (!heading?.[1] || !visibleText(heading[1])) return 'has no h1 text in its main element';
  return visibleText(pipe(main, EffectString.replace(heading[0], ' ')))
    ? undefined
    : 'has no text besides the h1 in its main element';
}

function emptyFileProblem(content: string): string | undefined {
  return EffectString.isEmpty(EffectString.trim(content)) ? 'is empty' : undefined;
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
