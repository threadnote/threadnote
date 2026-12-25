import {Array as EffectArray, Effect, FileSystem, Option, Path, pipe} from 'effect';
import * as EffectString from 'effect/String';
import {docsTargetForLocation} from '../src/lib/docsLocation.js';
import {decodeOrRaw} from '../src/lib/routes.js';
import {ScriptError} from './effect/errors.js';
import {publicOrigin} from './site-doc-pages.js';
import {parsePage} from './site-page-check.js';

interface PageLinks {
  readonly sections: ReadonlySet<string>;
  readonly targets: readonly string[];
}

function pageLinks(html: string): PageLinks {
  const page = parsePage(html);
  const attributes = (selector: string, name: string) =>
    EffectArray.map([...page.querySelectorAll(selector)], element => element.getAttribute(name) ?? '');
  const refresh = EffectArray.map(attributes('meta[http-equiv="refresh"]', 'content'), content =>
    pipe(content, EffectString.replace(/^\s*\d+\s*;\s*url=/i, '')),
  );
  return {
    sections: new Set(attributes('[id]', 'id')),
    targets: [
      ...new Set([
        ...attributes('a[href], link[href]', 'href'),
        ...attributes('img[src], script[src]', 'src'),
        ...refresh,
      ]),
    ],
  };
}

/** Fail when a page in the built site links to a page, a file or a section of a page that the site does not have. */
export const checkSiteLinks = Effect.fn('siteLinks.check')(function* (outputRoot: string, siteBase = '/') {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fs.readDirectory(outputRoot, {recursive: true});
  const directories = new Set(EffectArray.map(entries, entry => path.dirname(entry)));
  const files: ReadonlySet<string> = new Set(
    EffectArray.map(
      EffectArray.filter(entries, entry => !directories.has(entry)),
      EffectString.replaceAll(path.sep, '/'),
    ),
  );
  const pages = new Map(
    yield* Effect.forEach(
      EffectArray.filter([...files], EffectString.endsWith('.html')),
      file => fs.readFileString(path.join(outputRoot, file)).pipe(Effect.map(html => [file, pageLinks(html)] as const)),
      {concurrency: 16},
    ),
  );
  const rootUrl = new URL(siteBase, publicOrigin);

  /** Explain what is missing, or return undefined for a target that exists or is on another website. */
  const targetProblem = (url: URL): string | undefined => {
    if (url.origin !== rootUrl.origin || !pipe(url.pathname, EffectString.startsWith(rootUrl.pathname)))
      return undefined;
    const relative = decodeOrRaw(pipe(url.pathname, EffectString.slice(rootUrl.pathname.length)));
    const candidates =
      relative === '' || pipe(relative, EffectString.endsWith('/'))
        ? [`${relative}index.html`]
        : [relative, `${relative}/index.html`];
    const file = EffectArray.findFirst(candidates, candidate => files.has(candidate));
    if (Option.isNone(file)) return 'no such page or file';
    const section = decodeOrRaw(pipe(url.hash, EffectString.slice(1)));
    const page = pages.get(file.value);
    if (section === '' || page === undefined || page.sections.has(section)) return undefined;
    // In /docs/#<id>, the fragment names an article and the browser opens it.
    return docsTargetForLocation(url, siteBase)?.moved ? undefined : 'no such section';
  };

  const sources = new Map<string, string[]>();
  for (const [file, {targets}] of pages) {
    const pageUrl = new URL(pipe(file, EffectString.replace(/index\.html$/, '')), rootUrl);
    for (const target of targets) {
      const url = URL.canParse(target, pageUrl) ? new URL(target, pageUrl) : undefined;
      const problem = url === undefined ? 'not an address' : targetProblem(url);
      if (problem === undefined) continue;
      const key = `${url === undefined ? target : `${url.pathname}${url.hash}`} (${problem})`;
      sources.set(key, [...(sources.get(key) ?? []), pageUrl.pathname]);
    }
  }
  if (sources.size > 0) {
    const lines = EffectArray.map(
      [...sources].sort(([left], [right]) => (left < right ? -1 : 1)),
      ([target, from]) => {
        const rest = from.length > 3 ? ` and ${from.length - 3} more` : '';
        return `${target} in ${EffectArray.join(from.slice(0, 3), ', ')}${rest}`;
      },
    );
    return yield* ScriptError.make({
      message: `${lines.length} broken website link(s):\n${EffectArray.join(lines, '\n')}`,
    });
  }
  return pages.size;
});
