import {Array as EffectArray, Effect, FileSystem, Option, Path, pipe} from 'effect';
import * as EffectString from 'effect/String';
import {ScriptError} from './effect/errors.js';

function visibleText(html: string): string {
  return pipe(html, EffectString.replace(/<[^>]*>/g, ' '), EffectString.replace(/\s+/g, ' '), EffectString.trim);
}

/** Explain why a client that does not run JavaScript cannot read this page, if it cannot. */
export function pageReadabilityProblem(html: string): string | undefined {
  const body = pipe(
    /<body\b[^>]*>([\s\S]*)<\/body>/i.exec(html)?.[1] ?? '',
    EffectString.replace(/<!--[\s\S]*?-->/g, ''),
    EffectString.replace(/<(script|style|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ''),
  );
  const heading = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(body);
  if (!heading?.[1] || !visibleText(heading[1])) return 'has no h1 text';
  return visibleText(pipe(body, EffectString.replace(heading[0], ' '))) ? undefined : 'has no text besides its h1';
}

/** Fail unless every page in the built sitemap is readable without JavaScript. */
export const checkSitePages = Effect.fn('sitePages.check')(function* (outputRoot: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sitemap = yield* fs.readFileString(path.join(outputRoot, 'sitemap.xml'));
  const pathnames = EffectArray.map(
    [...pipe(sitemap, EffectString.matchAll(/<loc>([^<]+)<\/loc>/g))],
    ([, location]) => new URL(location ?? '').pathname,
  );
  if (pathnames.length === 0) return yield* ScriptError.make({message: 'The built sitemap lists no pages.'});

  const problems = yield* Effect.forEach(
    pathnames,
    pathname =>
      fs.readFileString(path.join(outputRoot, pathname, 'index.html')).pipe(
        Effect.map(pageReadabilityProblem),
        Effect.catchTag('PlatformError', error => Effect.succeed(`could not be read: ${error.message}`)),
        Effect.map(problem => (problem === undefined ? Option.none() : Option.some(`${pathname} ${problem}`))),
      ),
    {concurrency: 16},
  );
  const unreadable = EffectArray.getSomes(problems);
  if (unreadable.length > 0)
    return yield* ScriptError.make({
      message: `${unreadable.length} website page(s) are not readable without JavaScript:\n${EffectArray.join(unreadable, '\n')}`,
    });
  return pathnames.length;
});
