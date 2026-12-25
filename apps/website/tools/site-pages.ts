import * as BunRuntime from '@effect/platform-bun/BunRuntime';
import * as BunServices from '@effect/platform-bun/BunServices';
import {Array as EffectArray, Console, Effect, FileSystem, Path} from 'effect';
import * as EffectRecord from 'effect/Record';
import {build} from 'vite';
import {docsSections} from '../src/content/docs.js';
import {sitePagePaths} from '../src/lib/routes.js';
import {provideScriptLayer, scriptError} from './effect/errors.js';
import {generateWebsitePostPages} from './site-articles.js';
import {renderDocsArticleMarkdown, renderLlmsTxt} from './site-doc-markdown.js';
import {docsArticleMarkdownPath, docsArticles, generateDocsArticlePages, insertPageMarkup} from './site-doc-pages.js';
import {checkSiteLinks} from './site-link-check.js';
import {checkSitePages} from './site-page-check.js';
import {loadPreparedWebsiteMetadataFromEnvironment, type PreparedWebsiteMetadata} from './site-prepared-metadata.js';
import {generateRedirectPages} from './site-redirects.js';

type Prerenderer = typeof import('../src/prerender.js');

/** Bundle the page renderer into a temporary directory. Its page chunks load on demand, so keep the scope open. */
const loadPageRenderer = Effect.fn('sitePages.loadPageRenderer')(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-site-prerender-'});
  const prerenderer = yield* Effect.tryPromise({
    try: async (): Promise<Prerenderer> => {
      await build({
        configFile: path.resolve('apps/website/vite.config.ts'),
        logLevel: 'warn',
        ssr: {noExternal: true},
        build: {
          copyPublicDir: false,
          outDir: directory,
          rollupOptions: {output: {entryFileNames: 'prerender.mjs'}},
          ssr: 'src/prerender.tsx',
        },
      });
      return import(path.join(directory, 'prerender.mjs'));
    },
    catch: cause => scriptError(cause, 'Could not build the website page renderer.'),
  });
  return (sitePath: string) =>
    Effect.tryPromise({
      try: () => prerenderer.renderPage(sitePath),
      catch: cause => scriptError(cause, `Could not render website page /${sitePath}`),
    });
});

/** Turn a finished Vite build into pages that are readable without JavaScript. */
export const buildSitePages = Effect.fn('sitePages.build')(function* (
  outputRoot: string,
  prepared: PreparedWebsiteMetadata | undefined,
  siteBase: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const renderPage = yield* loadPageRenderer();

  // Docs and post pages use docs/index.html and whats-new/index.html as empty templates, so they come first.
  yield* generateDocsArticlePages(outputRoot, renderPage);
  yield* generateWebsitePostPages(outputRoot, prepared);
  yield* generateRedirectPages(outputRoot);

  yield* Effect.forEach(
    EffectArray.filter(EffectRecord.toEntries(sitePagePaths), ([page]) => page !== 'whats-new'),
    ([, route]) =>
      Effect.gen(function* () {
        const outputPath = path.join(outputRoot, route, 'index.html');
        const markup = yield* renderPage(route && `${route}/`);
        yield* fs.writeFileString(outputPath, insertPageMarkup(yield* fs.readFileString(outputPath), markup));
      }),
    {concurrency: 1},
  );

  yield* Effect.forEach(
    docsArticles,
    article =>
      fs.writeFileString(
        path.join(outputRoot, docsArticleMarkdownPath(article.id)),
        renderDocsArticleMarkdown(article),
      ),
    {concurrency: 16, discard: true},
  );
  yield* fs.writeFileString(path.join(outputRoot, 'llms.txt'), renderLlmsTxt(docsSections));

  const pageCount = yield* checkSitePages(outputRoot);
  yield* checkSiteLinks(outputRoot, siteBase);
  yield* Console.log(`Generated ${pageCount} website pages that are readable without JavaScript.`);
}, Effect.scoped);

if (import.meta.main) {
  const siteBase = process.env.THREADNOTE_SITE_BASE ?? '/';
  const prepared = await loadPreparedWebsiteMetadataFromEnvironment(siteBase);
  BunRuntime.runMain(
    provideScriptLayer(buildSitePages(`${process.cwd()}/site-dist`, prepared, siteBase), BunServices.layer),
  );
}
