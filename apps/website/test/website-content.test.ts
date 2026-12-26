import {Array as EffectArray} from 'effect';

import {TestError} from './helpers/test-error.js';
import {access, mkdir, mkdtemp, readFile, rm, writeFile} from './helpers/node-fs-promises.js';
import {join} from './helpers/node-path.js';
import {tmpdir} from './helpers/node-os.js';
import fc from 'fast-check';
import {describe, expect, it} from 'vitest';
import {
  loadWebsiteArticles,
  parseWebsiteArticle,
  renderWhatsNewIndexHtml,
  renderWebsitePostHtml,
} from '../tools/site-articles.js';
import {selectWebsiteReleases} from '../tools/site-release-notes.js';
import catalog from '@threadnote/integrations/catalog.json' with {type: 'json'};
import {plainCatalogText} from '../src/content/agentCatalogText.js';
import {docsSections} from '../src/content/docs.js';
import {
  createDocsSearchIndex,
  DOCS_SEARCH_MAXIMUM_LENGTH,
  DOCS_SEARCH_MAXIMUM_TERMS,
  searchDocs,
} from '../src/lib/docsSearch.js';
import {
  docsArticleIdForPathname,
  docsArticlePath,
  commitPreparedRoute,
  createSitePageModuleCache,
  isSameDocumentNavigation,
  siteCanonicalUrlForPathname,
  sitePageForPathname,
  whatsNewArticlePath,
  whatsNewIndexViewForSearch,
  whatsNewPostForPathname,
  whatsNewReleasePath,
  type SitePage,
} from '../src/lib/routes.js';
import {docsArticles, renderDocsArticleHtml, renderDocsSitemap} from '../tools/site-doc-pages.js';
import {filterWebsiteUpdatesByKind, orderWebsiteUpdatesDescending} from '../src/content/websiteArticles.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

const root = process.cwd();
describe('Threadnote website content', () => {
  it('keeps every release from 5.0.0 on, ordered, unique, and non-mutating', () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.nat({max: 8}), fc.nat({max: 20}), fc.nat({max: 40})), {
          maxLength: 80,
          minLength: 1,
        }),
        versions => {
          const releases = EffectArray.map(versions, ([major, minor, patch], index) => ({
            major,
            minor,
            patch,
            publishedAt: `2026-01-${Effect.pipe(String((index % 28) + 1), EffectString.padStart(2, '0'))}T00:00:00Z`,
            version: `v${major}.${minor}.${patch}`,
          }));
          const before = structuredClone(releases);
          const selected = selectWebsiteReleases(releases);
          const expected = EffectArray.filter(releases, release => release.major >= 5);

          expect(releases).toEqual(before);
          expect(new Set(EffectArray.map(selected, release => release.version))).toEqual(
            new Set(EffectArray.map(expected, release => release.version)),
          );
          expect(new Set(EffectArray.map(selected, release => release.version)).size).toBe(selected.length);
          for (let index = 1; index < selected.length; index += 1) {
            const previous = selected[index - 1];
            const current = selected[index];
            expect(
              previous.major > current.major ||
                (previous.major === current.major &&
                  (previous.minor > current.minor ||
                    (previous.minor === current.minor && previous.patch > current.patch))),
            ).toBe(true);
          }
        },
      ),
    );
  });

  it('validates authored Markdown articles and loads them newest first', async () => {
    const repository = await mkdtemp(join(tmpdir(), 'threadnote-website-articles-'));
    const article = (publishedAt: string, slug: string, title: string) => `---
author: Denys Kashkovskyi
publishedAt: ${publishedAt}
slug: ${slug}
summary: ${title} has a standalone summary for readers and social previews.
title: ${title}
---

An external-facing introduction.

## Evidence first

The body remains ordinary **Markdown**.
`;
    try {
      await mkdir(join(repository, 'apps', 'website', 'articles'), {recursive: true});
      await writeFile(
        join(repository, 'apps', 'website', 'articles', '2026-08-25T09-00-00Z--earlier-story.md'),
        article('2026-08-25T09:00:00Z', 'earlier-story', 'Earlier story'),
      );
      await writeFile(
        join(repository, 'apps', 'website', 'articles', '2026-08-26T14-30-00Z--evidence-before-rewrites.md'),
        article('2026-08-26T14:30:00Z', 'evidence-before-rewrites', 'Evidence before rewrites'),
      );

      const loaded = await loadWebsiteArticles(repository);
      expect(EffectArray.map(loaded, entry => entry.slug)).toEqual(['evidence-before-rewrites', 'earlier-story']);
      expect(loaded[0]).toMatchObject({
        author: 'Denys Kashkovskyi',
        highlights: ['Evidence first'],
        kind: 'article',
        publishedAt: '2026-08-26T14:30:00Z',
      });
      expect(() =>
        parseWebsiteArticle(
          '2026-08-26T14-30-00Z--wrong-slug.md',
          article('2026-08-26T14:30:00Z', 'evidence-before-rewrites', 'Evidence before rewrites'),
        ),
      ).toThrow('filename timestamp and slug must exactly match');
      expect(() =>
        parseWebsiteArticle(
          '2026-08-26T14-30-00Z--evidence-before-rewrites.md',
          Effect.pipe(
            article('2026-08-26T14:30:00Z', 'evidence-before-rewrites', 'Evidence before rewrites'),
            EffectString.replace(
              'title: Evidence before rewrites',
              'category: engineering\ntitle: Evidence before rewrites',
            ),
          ),
        ),
      ).toThrow('unknown frontmatter field');
      expect(() =>
        parseWebsiteArticle(
          '2026-08-26T14-30-00Z--evidence-before-rewrites.md',
          Effect.pipe(
            article('2026-08-26T14:30:00Z', 'evidence-before-rewrites', 'Evidence before rewrites'),
            EffectString.replace('summary:', 'socialImage: evidence-before-rewrites-og.png\nsummary:'),
          ),
        ),
      ).toThrow('socialImage and socialImageAlt must be provided together');
      expect(() =>
        parseWebsiteArticle(
          '2026-08-26T14-30-00Z--evidence-before-rewrites.md',
          Effect.pipe(
            article('2026-08-26T14:30:00Z', 'evidence-before-rewrites', 'Evidence before rewrites'),
            EffectString.replace(
              'summary:',
              'socialImage: ../evidence-before-rewrites.png\n' +
                'socialImageAlt: Evidence before rewrites social card.\nsummary:',
            ),
          ),
        ),
      ).toThrow('socialImage must be a root-level lowercase PNG filename');
      expect(() =>
        parseWebsiteArticle(
          '2026-08-26T14-30-00Z--evidence-before-rewrites.md',
          Effect.pipe(
            article('2026-08-26T14:30:00Z', 'evidence-before-rewrites', 'Evidence before rewrites'),
            EffectString.replace(
              'An external-facing introduction.',
              'Publication placeholder: replace this before shipping.',
            ),
          ),
        ),
      ).toThrow('publication placeholders are forbidden');
      expect(() =>
        parseWebsiteArticle(
          '2026-02-31T14-30-00Z--evidence-before-rewrites.md',
          article('2026-02-31T14:30:00Z', 'evidence-before-rewrites', 'Evidence before rewrites'),
        ),
      ).toThrow('publishedAt must be an exact UTC timestamp');

      const socialArticleFile = '2026-08-27T10-00-00Z--social-story.md';
      await writeFile(
        join(repository, 'apps', 'website', 'articles', socialArticleFile),
        Effect.pipe(
          article('2026-08-27T10:00:00Z', 'social-story', 'Social story'),
          EffectString.replace(
            'summary:',
            'socialImage: social-story-og.png\n' + 'socialImageAlt: Social story article card.\nsummary:',
          ),
        ),
      );
      await expect(loadWebsiteArticles(repository)).rejects.toThrow(
        'socialImage does not exist in apps/website/public: social-story-og.png',
      );

      await mkdir(join(repository, 'apps', 'website', 'public'), {recursive: true});
      await writeFile(
        join(repository, 'apps', 'website', 'public', 'social-story-og.png'),
        Uint8Array.from([
          0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1,
        ]),
      );
      await expect(loadWebsiteArticles(repository)).rejects.toThrow('socialImage must be 1200x630, received 1x1');
    } finally {
      await rm(repository, {force: true, recursive: true});
    }
  });

  it('orders release and article updates deterministically without mutating the input', () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({second: fc.integer({min: 0, max: 59}), stableId: fc.uuid()}), {maxLength: 80}),
        updates => {
          const input = EffectArray.map(updates, ({second, stableId}) => ({
            publishedAt: `2026-08-26T14:30:${Effect.pipe(String(second), EffectString.padStart(2, '0'))}Z`,
            stableId,
          }));
          const before = structuredClone(input);
          const ordered = orderWebsiteUpdatesDescending(input);

          expect(input).toEqual(before);
          expect(ordered).toHaveLength(input.length);
          for (let index = 1; index < ordered.length; index += 1) {
            const previous = ordered[index - 1];
            const current = ordered[index];
            expect(
              Date.parse(previous.publishedAt) > Date.parse(current.publishedAt) ||
                (previous.publishedAt === current.publishedAt && previous.stableId <= current.stableId),
            ).toBe(true);
          }
        },
      ),
      {numRuns: 100},
    );
  });

  it('filters update views without reordering or mutating the timeline', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            id: fc.uuid(),
            kind: fc.constantFrom<'article' | 'release'>('article', 'release'),
          }),
          {maxLength: 80},
        ),
        fc.constantFrom<'article' | 'release'>('article', 'release'),
        (updates, kind) => {
          const before = structuredClone(updates);
          const selected = filterWebsiteUpdatesByKind(updates, kind);

          expect(updates).toEqual(before);
          expect(selected.length).toBe(
            EffectArray.reduce(updates, 0, (count, update) => count + Number(update.kind === kind)),
          );
          const positions = EffectArray.map(selected, update => updates.indexOf(update));
          expect(
            EffectArray.every(
              positions,
              (position, index) => position >= 0 && (index === 0 || position > positions[index - 1]),
            ),
          ).toBe(true);
          expect(filterWebsiteUpdatesByKind(selected, kind)).toEqual(selected);
          expect(EffectArray.every(selected, update => update.kind === kind)).toBe(true);
        },
      ),
      {numRuns: 100},
    );
  });

  it('gives every docs article its own id and a parent that exists', () => {
    const ids = EffectArray.map(docsArticles, article => article.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const {parentId} of docsArticles) if (parentId !== undefined) expect(ids).toContain(parentId);
  });

  it('has plain wording only for texts that are in the agent catalog', () => {
    const catalogJson = JSON.stringify(catalog);
    const unknownTexts = EffectArray.filter(
      [...plainCatalogText.keys()],
      text => !EffectString.includes(JSON.stringify(text))(catalogJson),
    );
    expect(unknownTexts).toEqual([]);
  });

  it('finds the article for common questions, headings, typos and command names', () => {
    const index = createDocsSearchIndex(docsSections);
    const firstResults: Readonly<Record<string, string>> = {
      install: 'installation',
      'supported agents': 'agent-integrations',
      'share notes git': 'share-with-git',
      'sync problems': 'sync-problems',
      'team memory server': 'team-memory-server',
      privacy: 'privacy',
      zed: 'agent-zed-native',
      freebuf: 'agent-freebuff',
      codex: 'agent-codex-cli',
      'codex cloud': 'personal-codex-cloud',
      'code graph': 'code-graph',
      upgrade: 'upgrade',
    };
    expect(EffectRecord.map(firstResults, (_, query) => searchDocs(index, query)[0]?.article.id)).toEqual(firstResults);
  });

  it('ranks a guide before the page of one agent with the same words', () => {
    const page = {title: 'Hooks', summary: 'About hooks.', body: []};
    const section = {id: 'example', title: 'Example'};
    const articles = [
      {...page, id: 'agent-example', parentId: 'agents'},
      {...page, id: 'guide'},
    ];
    const results = searchDocs(createDocsSearchIndex([{...section, articles}]), 'hooks');
    expect(EffectArray.map(results, result => result.article.id)).toEqual(['guide', 'agent-example']);
  });

  it('bounds adversarial query length and term count before fuzzy matching', () => {
    const index = createDocsSearchIndex(docsSections);
    const query = EffectArray.join(
      Array.from({length: 10_000}, (_, term) => `searchterm${term}`),
      ' ',
    );
    const boundedQuery = Effect.pipe(query, EffectString.slice(0, DOCS_SEARCH_MAXIMUM_LENGTH));
    const result = searchDocs(index, query);

    expect(result).toEqual(searchDocs(index, boundedQuery));
    expect(EffectArray.every(result, candidate => candidate.matchedTerms.length <= DOCS_SEARCH_MAXIMUM_TERMS)).toBe(
      true,
    );
  });

  it('bounds, deduplicates, and orders docs searches independently of preceding queries', () => {
    const index = createDocsSearchIndex(docsSections);

    fc.assert(
      fc.property(
        fc.string({maxLength: 80}),
        fc.oneof(fc.string({maxLength: 80}), fc.constantFrom('graph', 'memory', 'memroy', 'retrieval', 'scope')),
        (query, interveningQuery) => {
          const first = searchDocs(index, query, 7);
          searchDocs(index, interveningQuery, 7);
          const second = searchDocs(index, query, 7);
          expect(first).toEqual(second);
          expect(first.length).toBeLessThanOrEqual(7);
          expect(new Set(EffectArray.map(first, result => result.article.id)).size).toBe(first.length);
          for (let index = 1; index < first.length; index += 1) {
            expect(first[index - 1].score).toBeGreaterThanOrEqual(first[index].score);
          }
        },
      ),
      {numRuns: 100},
    );
  });

  it('shows only examples that a reader can copy', () => {
    for (const article of docsArticles) {
      for (const block of article.body) {
        if (block.type === 'code' && block.language === 'json')
          expect(() => JSON.parse(block.code), `${article.id}: ${block.code}`).not.toThrow();
      }
    }
  });

  it('maps every public page under root and project-directory deployments', () => {
    const routes = [
      ['', 'home'],
      ['docs', 'docs'],
      ['agents', 'agents'],
      ['whats-new', 'whats-new'],
      ['pro-tips', 'pro-tips'],
      ['faq', 'faq'],
    ] as const;

    for (const [path, page] of routes) {
      expect(sitePageForPathname(`/${path}${path ? '/' : ''}`, '/')).toBe(page);
      expect(sitePageForPathname(`/threadnote/${path}${path ? '/' : ''}`, '/threadnote/')).toBe(page);
    }
    expect(sitePageForPathname('/threadnote', '/threadnote/')).toBe('home');
    expect(sitePageForPathname('/threadnote/docs/notes/', '/threadnote/')).toBe('docs');
    expect(docsArticleIdForPathname('/threadnote/docs/notes/', '/threadnote/')).toBe('notes');
    expect(sitePageForPathname('/threadnote/whats-new/articles/evidence-before-rewrites/', '/threadnote/')).toBe(
      'whats-new',
    );
    expect(whatsNewPostForPathname('/threadnote/whats-new/articles/evidence-before-rewrites/', '/threadnote/')).toEqual(
      {kind: 'article', slug: 'evidence-before-rewrites'},
    );
    expect(whatsNewPostForPathname('/threadnote/whats-new/releases/v4.3.8/', '/threadnote/')).toEqual({
      kind: 'release',
      version: 'v4.3.8',
    });
    expect(whatsNewIndexViewForSearch('')).toBe('articles');
    expect(whatsNewIndexViewForSearch('?view=articles')).toBe('articles');
    expect(whatsNewIndexViewForSearch('?view=releases')).toBe('releases');
    expect(whatsNewIndexViewForSearch('?view=unknown')).toBe('articles');
    expect(sitePageForPathname('/threadnote/docs/nested/extra/', '/threadnote/')).toBeUndefined();
    expect(sitePageForPathname('/other/docs/', '/threadnote/')).toBeUndefined();
    // The old performance addresses are static redirect pages, so the browser must load them.
    expect(sitePageForPathname('/performance/graphify/', '/')).toBeUndefined();
    expect(siteCanonicalUrlForPathname('/threadnote/docs/', '/threadnote/')).toBe('https://threadnote.io/docs/');
    expect(siteCanonicalUrlForPathname('/threadnote/docs/notes/', '/threadnote/')).toBe(
      'https://threadnote.io/docs/notes/',
    );
    expect(
      siteCanonicalUrlForPathname('/threadnote/whats-new/articles/evidence-before-rewrites/', '/threadnote/'),
    ).toBe('https://threadnote.io/whats-new/articles/evidence-before-rewrites/');
    expect(siteCanonicalUrlForPathname('/threadnote/whats-new/releases/v4.3.8/', '/threadnote/')).toBe(
      'https://threadnote.io/whats-new/releases/v4.3.8/',
    );
    expect(
      isSameDocumentNavigation(
        new URL('https://threadnote.io/docs/'),
        new URL('https://threadnote.io/docs/#installation'),
      ),
    ).toBe(true);
    expect(
      isSameDocumentNavigation(new URL('https://threadnote.io/docs/'), new URL('https://threadnote.io/faq/')),
    ).toBe(false);
  });

  it('round-trips URL-safe documentation article paths under every supported site base', () => {
    const slug = fc
      .array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789-'), {minLength: 1, maxLength: 48})
      .map(parts => EffectArray.join(parts, ''))
      .filter(value => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value));

    fc.assert(
      fc.property(slug, fc.constantFrom('/', '/threadnote/'), (articleId, basePath) => {
        const pathname = Effect.pipe(`${basePath}${docsArticlePath(articleId)}`, EffectString.replace(/\/+/g, '/'));
        expect(sitePageForPathname(pathname, basePath)).toBe('docs');
        expect(docsArticleIdForPathname(pathname, basePath)).toBe(articleId);
        expect(siteCanonicalUrlForPathname(pathname, basePath)).toBe(
          `https://threadnote.io/${docsArticlePath(articleId)}`,
        );
      }),
      {numRuns: 100},
    );
  });

  it('round-trips stable article and release post paths under every supported site base', () => {
    const slug = fc
      .array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789-'), {minLength: 1, maxLength: 48})
      .map(parts => EffectArray.join(parts, ''))
      .filter(value => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value));

    fc.assert(
      fc.property(slug, fc.constantFrom('/', '/threadnote/'), (articleSlug, basePath) => {
        const articlePathname = Effect.pipe(
          `${basePath}${whatsNewArticlePath(articleSlug)}`,
          EffectString.replace(/\/+/g, '/'),
        );
        const releasePathname = Effect.pipe(
          `${basePath}${whatsNewReleasePath('v4.3.8')}`,
          EffectString.replace(/\/+/g, '/'),
        );
        expect(sitePageForPathname(articlePathname, basePath)).toBe('whats-new');
        expect(whatsNewPostForPathname(articlePathname, basePath)).toEqual({kind: 'article', slug: articleSlug});
        expect(siteCanonicalUrlForPathname(articlePathname, basePath)).toBe(
          `https://threadnote.io/${whatsNewArticlePath(articleSlug)}`,
        );
        expect(whatsNewPostForPathname(releasePathname, basePath)).toEqual({kind: 'release', version: 'v4.3.8'});
        expect(siteCanonicalUrlForPathname(releasePathname, basePath)).toBe(
          `https://threadnote.io/${whatsNewReleasePath('v4.3.8')}`,
        );
      }),
      {numRuns: 100},
    );
  });

  it('renders crawler-visible metadata and sitemap entries for exact documentation articles', async () => {
    const article = {id: 'example', title: 'An example', summary: 'About an example.', body: []};
    const [template, sitemap] = await Promise.all([
      readFile(join(root, 'apps', 'website', 'docs', 'index.html'), 'utf8'),
      readFile(join(root, 'apps', 'website', 'public', 'sitemap.xml'), 'utf8'),
    ]);
    const rendered = renderDocsArticleHtml(template, article, '<h1>Costs $& and $1</h1>');
    const renderedSitemap = renderDocsSitemap(sitemap, [article]);

    expect(rendered).toContain('<title>An example · Docs — Threadnote</title>');
    expect(rendered).toContain('<link rel="canonical" href="https://threadnote.io/docs/example/" />');
    expect(rendered).toContain('<link rel="icon" href="../../favicon.svg"');
    expect(rendered).toContain('<meta property="og:title" content="An example · Docs — Threadnote" />');
    expect(rendered).toContain('<meta property="og:type" content="article" />');
    expect(rendered).toContain('<meta property="og:url" content="https://threadnote.io/docs/example/" />');
    expect(rendered).toContain(
      '<link rel="alternate" type="text/markdown" href="https://threadnote.io/docs/example/index.md" />',
    );
    expect(rendered).toContain('<div id="root"><h1>Costs $& and $1</h1></div>');
    expect(rendered).toContain(`content="${article.summary}"`);
    expect(renderedSitemap).toContain('<loc>https://threadnote.io/docs/example/</loc>');
    expect(renderDocsSitemap(renderedSitemap, [article])).toBe(renderedSitemap);
  });

  it("keeps the What's New root image aligned with the newest post for arbitrary timelines", async () => {
    const template = await readFile(join(root, 'apps', 'website', 'whats-new', 'index.html'), 'utf8');
    const publicationOffsets = fc.uniqueArray(fc.integer({min: 0, max: 31_536_000}), {
      maxLength: 8,
      minLength: 1,
    });

    fc.assert(
      fc.property(publicationOffsets, offsets => {
        const posts = EffectArray.map(offsets, offset => ({
          author: 'Threadnote',
          body: 'A generated article body.',
          highlights: ['A generated highlight'],
          kind: 'article' as const,
          publishedAt: new Date(Date.UTC(2026, 0, 1) + offset * 1_000).toISOString(),
          slug: `generated-${offset}`,
          socialImage: `generated-${offset}.png`,
          socialImageAlt: `Generated article ${offset}`,
          summary: `Generated summary ${offset}.`,
          title: `Generated article ${offset}`,
        }));
        const latestOffset = Math.max(...offsets);
        const latestImageUrl = `https://threadnote.io/generated-${latestOffset}.png`;
        const rendered = renderWhatsNewIndexHtml(template, posts);

        expect(rendered).toContain(`<meta property="og:image" content="${latestImageUrl}" />`);
        expect(rendered).toContain(`<meta name="twitter:image" content="${latestImageUrl}" />`);
        expect(rendered).toContain(`"image":"${latestImageUrl}"`);
        for (const olderOffset of EffectArray.filter(
          offsets,
          (offset, __effectArrayIndex) => __effectArrayIndex in offsets && offset !== latestOffset,
        )) {
          expect(rendered).not.toContain(`https://threadnote.io/generated-${olderOffset}.png`);
        }
      }),
      {numRuns: 100},
    );
  });

  it('maps every valid authored article image to exact crawler metadata', async () => {
    const template = await readFile(join(root, 'apps', 'website', 'whats-new', 'index.html'), 'utf8');
    const article = parseWebsiteArticle(
      '2026-08-26T14-30-00Z--evidence-before-rewrites.md',
      `---
author: Denys Kashkovskyi
publishedAt: 2026-08-26T14:30:00Z
slug: evidence-before-rewrites
summary: An evidence-led engineering story.
title: Evidence before rewrites
---

Measure the system before changing its implementation language.
`,
    );
    const imageStem = fc
      .array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789'), {minLength: 1, maxLength: 24})
      .map(characters => EffectArray.join(characters, ''));

    fc.assert(
      fc.property(imageStem, stem => {
        const socialImage = `${stem}-article-card.png`;
        const socialImageAlt = `Evidence card ${stem}`;
        const rendered = renderWebsitePostHtml(template, {...article, socialImage, socialImageAlt});

        expect(rendered).toContain(`<meta property="og:image" content="https://threadnote.io/${socialImage}" />`);
        expect(rendered).toContain(`<meta name="twitter:image" content="https://threadnote.io/${socialImage}" />`);
        expect(rendered).toContain(`<meta property="og:image:alt" content="${socialImageAlt}" />`);
        expect(rendered).toContain(`"image":"https://threadnote.io/${socialImage}"`);
        expect(rendered).not.toContain('whats-new-og.png');
      }),
      {numRuns: 100},
    );
  });

  it('keeps the current route until a page chunk is ready and retries failed prefetches', async () => {
    let resolveDocs: ((value: string) => void) | undefined;
    const deferredDocs = new Promise<string>(resolve => {
      resolveDocs = resolve;
    });
    const loaders = EffectRecord.fromEntries(
      EffectArray.map(['home', 'docs', 'agents', 'whats-new', 'pro-tips', 'faq'] as const, page => [
        page,
        page === 'docs' ? () => deferredDocs : async () => page,
      ]),
    ) as Record<SitePage, () => Promise<string>>;
    const cache = createSitePageModuleCache(loaders);
    let currentRoute = 'home';
    const navigation = commitPreparedRoute(
      () => cache.load('docs'),
      () => true,
      prepared => {
        currentRoute = prepared;
      },
    );

    expect(currentRoute).toBe('home');
    resolveDocs?.('docs');
    await expect(navigation).resolves.toBe(true);
    expect(currentRoute).toBe('docs');

    let faqAttempts = 0;
    const retryingCache = createSitePageModuleCache({
      ...loaders,
      faq: async () => {
        faqAttempts += 1;
        if (faqAttempts === 1) throw TestError.make({message: 'transient chunk failure'});
        return 'faq';
      },
    });
    await expect(retryingCache.prefetch('faq')).resolves.toBeUndefined();
    await expect(retryingCache.load('faq')).resolves.toBe('faq');
    expect(faqAttempts).toBe(2);
  });

  it('keeps site text at least 16px and docs prose at 18px', async () => {
    const [styles, homeStyles] = await Promise.all([
      readFile(join(root, 'apps', 'website', 'src', 'styles.css'), 'utf8'),
      readFile(join(root, 'apps', 'website', 'src', 'home.css'), 'utf8'),
    ]);
    const explicitPixelSizes = EffectArray.map(
      [...Effect.pipe(`${styles}${homeStyles}`, EffectString.matchAll(/(?:font-size:\s*|font:\s*)(\d+(?:\.\d+)?)px/g))],
      match => Number(match[1]),
    );

    expect(styles).toContain('--font-size-min: 16px;');
    expect(styles).toMatch(/\.docs-prose\s*{[^}]*font-size: 18px;/s);
    expect(EffectArray.filter(explicitPixelSizes, size => size < 16)).toEqual([]);
  });

  it('includes a project-bound social card and Pages marker', async () => {
    await Promise.all([
      access(join(root, 'apps', 'website', 'public', 'og.png')),
      access(join(root, 'apps', 'website', 'public', '.nojekyll')),
    ]);
  });
});
