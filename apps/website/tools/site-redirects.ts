import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';
import * as EffectString from 'effect/String';
import {docsRedirects, pageRedirects} from '../src/content/docsRedirects.js';
import type {DocsArticle} from '../src/content/docsTypes.js';
import {docsArticlePath} from '../src/lib/routes.js';
import {ScriptError} from './effect/errors.js';
import {docsArticleMarkdownPath, docsArticles, escapeHtml, publicOrigin} from './site-doc-pages.js';

type ArticleReference = Pick<DocsArticle, 'id' | 'title'>;

/** Explain each redirect that has no article to open, or that hides an article with the same id. */
export function docsRedirectProblems(
  redirects: ReadonlyMap<string, string>,
  articles: readonly Pick<DocsArticle, 'id'>[],
): readonly string[] {
  const ids = new Set(EffectArray.map(articles, article => article.id));
  return EffectArray.flatMap([...redirects], ([oldId, newId]) => [
    ...(ids.has(newId) ? [] : [`${oldId}: the article ${newId} does not exist`]),
    ...(ids.has(oldId) ? [`${oldId}: an article still has this id`] : []),
  ]);
}

/** GitHub Pages cannot send an HTTP redirect, so an old address is a small page that opens the new one. */
export function renderRedirectHtml(oldPath: string, article: ArticleReference): string {
  const path = docsArticlePath(article.id);
  const depth = EffectString.split('/')(oldPath).length - 1;
  const href = `${EffectString.repeat(depth)('../')}${path}`;
  const canonicalUrl = new URL(path, publicOrigin).href;
  const title = escapeHtml(article.title);
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="robots" content="noindex" />
    <meta name="theme-color" content="#080b10" />
    <meta http-equiv="refresh" content="0; url=${href}" />
    <link rel="canonical" href="${canonicalUrl}" />
    <title>${title} — Threadnote</title>
    <style>
      body { margin: 4rem auto; max-width: 40rem; padding: 0 1.5rem; color: #e8edf2; background: #080b10; font: 18px/1.6 system-ui, sans-serif; }
      a { color: #67e8c7; }
    </style>
  </head>
  <body>
    <main>
      <h1>This page moved</h1>
      <p>Its content is now in <a href="${href}">${title}</a>.</p>
    </main>
  </body>
</html>
`;
}

function renderRedirectMarkdown(article: ArticleReference): string {
  return `# This page moved\n\nIts content is now in [${article.title}](${new URL(docsArticleMarkdownPath(article.id), publicOrigin).href}).\n`;
}

/** Write a page at each old address. Fail when an old address would open nothing or replace a current article. */
export const generateRedirectPages = Effect.fn('siteDocs.generateRedirectPages')(function* (outputRoot: string) {
  const problems = [
    ...docsRedirectProblems(docsRedirects, docsArticles),
    ...docsRedirectProblems(pageRedirects, docsArticles),
  ];
  if (problems.length > 0)
    return yield* ScriptError.make({message: `Broken website redirects:\n${EffectArray.join(problems, '\n')}`});

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const articles = new Map(EffectArray.map(docsArticles, article => [article.id, article]));
  const pages = [
    ...EffectArray.map([...docsRedirects], ([oldId, newId]) => ({oldPath: docsArticlePath(oldId), newId, isDoc: true})),
    ...EffectArray.map([...pageRedirects], ([oldPath, newId]) => ({oldPath, newId, isDoc: false})),
  ];
  yield* Effect.forEach(
    pages,
    ({isDoc, newId, oldPath}) =>
      Effect.gen(function* () {
        const article = articles.get(newId)!;
        const directory = path.join(outputRoot, oldPath);
        yield* fs.makeDirectory(directory, {recursive: true});
        yield* fs.writeFileString(path.join(directory, 'index.html'), renderRedirectHtml(oldPath, article));
        if (isDoc) yield* fs.writeFileString(path.join(directory, 'index.md'), renderRedirectMarkdown(article));
      }),
    {concurrency: 16, discard: true},
  );
});
