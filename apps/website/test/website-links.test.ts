import * as BunServices from '@effect/platform-bun/BunServices';
import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Option, Path} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {describe, expect, it} from 'vitest';
import {docsRedirects, pageRedirects} from '../src/content/docsRedirects.js';
import {movedProTips, proTips} from '../src/content/proTips.js';
import {docsHeadings} from '../src/lib/docsHeadings.js';
import {docsTargetForLocation} from '../src/lib/docsLocation.js';
import {docsArticles} from '../tools/site-doc-pages.js';
import {checkSiteLinks} from '../tools/site-link-check.js';
import {docsRedirectProblems, generateRedirectPages, renderRedirectHtml} from '../tools/site-redirects.js';

const articleIds: ReadonlySet<string> = new Set(EffectArray.map(docsArticles, article => article.id));
const target = (url: string, basePath = '/') => docsTargetForLocation(new URL(url, 'https://threadnote.io'), basePath);

/** The docs ids that Threadnote 5 published, without the pages of the agents. */
const publishedIds = [
  'threadnote-5-journey',
  'what-is-threadnote',
  'installation',
  'connect-an-agent',
  'first-workflow',
  'project-guidance',
  'agent-instructions-and-hooks',
  'cursor-marketplace-plugin',
  'upgrade-from-5',
  'upgrade-from-4',
  'upgrade-from-3',
  'context-lifecycle',
  'authority-and-storage',
  'memory-lifecycle',
  'memory-schema-v5',
  'stable-uris',
  'typed-memory-relations',
  'hybrid-recall',
  'local-ai',
  'memory-vs-code',
  'concurrent-agents',
  'context-brief-workflow',
  'knowledge-delta',
  'context-git-review',
  'continuous-context-health',
  'context-ci',
  'verified-procedures',
  'visible-value',
  'remember-and-handoff',
  'code-citations',
  'candidate-review',
  'seeding',
  'worksets',
  'memory-hygiene',
  'personal-codex-cloud',
  'personal-cursor-cloud',
  'team-memory-server-setup',
  'sharing-setup',
  'read-only-teams',
  'publish-memory',
  'share-conflicts',
  'share-history-changes',
  'shared-artifacts',
  'graph-readiness',
  'graph-operations',
  'graph-analysis',
  'graph-indexing',
  'graph-languages',
  'graph-corpus-and-exports',
  'graph-checkpoints',
  'graph-monorepos',
  'manager',
  'manager-worksets',
  'obsidian-source',
  'obsidian-projection',
  'obsidian-inbox',
  'doctor-and-repair',
  'models-and-indexes',
  'updates',
  'security-and-privacy',
  'optional-anonymous-telemetry',
  'optional-image-projection',
  'logs-and-support',
  'cli-reference',
  'mcp-reference',
  'configuration',
  'storage-layout',
  'architecture',
  'development-workflows',
  'agent-integrations',
  'agent-integration-lifecycle',
  'agent-integration-limitations',
  'contributing-agent-integrations',
];

/** Files that posts, other websites and social previews link to. */
const publishedFiles = [
  'apple-touch-icon.png',
  'before-you-rewrite-it-in-rust-og.png',
  'brand/avatars/threadnote-avatar-brand-dark-1024.png',
  'brand/avatars/threadnote-avatar-brand-dark-512.png',
  'brand/avatars/threadnote-avatar-brand-light-1024.png',
  'brand/avatars/threadnote-avatar-brand-light-512.png',
  'brand/avatars/threadnote-avatar-monochrome-dark-1024.png',
  'brand/avatars/threadnote-avatar-monochrome-dark-512.png',
  'brand/avatars/threadnote-avatar-monochrome-light-1024.png',
  'brand/avatars/threadnote-avatar-monochrome-light-512.png',
  'brand/overview.png',
  'brand/png/threadnote-circle-brand-dark-1024.png',
  'brand/png/threadnote-circle-brand-light-1024.png',
  'brand/png/threadnote-circle-monochrome-dark-1024.png',
  'brand/png/threadnote-circle-monochrome-light-1024.png',
  'brand/png/threadnote-naked-brand-dark-1024.png',
  'brand/png/threadnote-naked-brand-light-1024.png',
  'brand/png/threadnote-naked-monochrome-dark-1024.png',
  'brand/png/threadnote-naked-monochrome-light-1024.png',
  'brand/png/threadnote-rounded-square-brand-dark-1024.png',
  'brand/png/threadnote-rounded-square-brand-light-1024.png',
  'brand/png/threadnote-rounded-square-monochrome-dark-1024.png',
  'brand/png/threadnote-rounded-square-monochrome-light-1024.png',
  'brand/threadnote-brand-kit.zip',
  'favicon.ico',
  'favicon.svg',
  'font-licenses.txt',
  'graphify-intellij-evidence.bd4686d2fce1fe369c73ac77ebe65604bcb3af6fb4564691d10dfb296aca61b1.json',
  'graphify-intellij-evidence.json',
  'graphmem-continuation-tokens.svg',
  'manager/manager-overview.gif',
  'manager/manager-overview.webp',
  'og.png',
  'performance-evidence.b56994fe99c3d68be80f79315b88d4420a7241a76de72c317d2fc3d84de23b39.json',
  'performance-evidence.json',
  'threadnote-logo.svg',
];

describe('old website addresses', () => {
  it('opens an existing article for every published docs address', () => {
    for (const id of publishedIds) {
      const articleId = target(`/docs/${id}/`)?.articleId;
      expect(articleId, id).toBeDefined();
      expect(articleIds.has(articleId!), `${id} -> ${articleId}`).toBe(true);
      expect(target(`/docs/#${id}`)?.articleId).toBe(articleId);
    }
  });

  it('separates a section of an article from the old address form with a fragment', () => {
    expect(target('/docs/agent-integrations/#support-levels')).toEqual({articleId: 'agent-integrations', moved: false});
    expect(target('/docs/agent-integrations/#worksets')).toEqual({articleId: 'agent-integrations', moved: false});
    expect(target('/docs/#agent-integrations')).toEqual({articleId: 'agent-integrations', moved: true});
    expect(target('/threadnote/docs/worksets/', '/threadnote/')).toEqual({articleId: 'code-graph', moved: true});
    expect(target('/docs/#unknown')).toBeUndefined();
    expect(target('/docs/#%')).toBeUndefined();
    expect(target('/faq/#agent-integrations')).toBeUndefined();
  });

  it('opens a tip or an existing section for every tip that moved', () => {
    const tipIds = new Set(EffectArray.map(proTips, tip => tip.id));
    for (const [oldId, moved] of movedProTips) {
      expect(tipIds.has(oldId), oldId).toBe(false);
      if ('tipId' in moved) {
        expect(tipIds.has(moved.tipId), oldId).toBe(true);
        continue;
      }
      const article = Option.getOrThrow(EffectArray.findFirst(docsArticles, ({id}) => id === moved.docsArticleId));
      const sections = EffectArray.map([...docsHeadings(article.body).values()], heading => heading.id);
      if (moved.section !== undefined) expect(sections, oldId).toContain(moved.section);
    }
  });

  it('explains a redirect without a target and a redirect that hides an article', () => {
    const redirects = new Map([
      ['old', 'new'],
      ['lost', 'missing'],
      ['new', 'other'],
    ]);
    expect(docsRedirectProblems(redirects, [{id: 'new'}, {id: 'other'}])).toEqual([
      'lost: the article missing does not exist',
      'new: an article still has this id',
    ]);
  });

  it('writes relative targets, so a redirect works in a project directory', () => {
    const article = {id: 'new', title: 'A & B'};
    expect(renderRedirectHtml('docs/old/', article)).toContain('content="0; url=../../docs/new/"');
    expect(renderRedirectHtml('performance/', article)).toContain('content="0; url=../docs/new/"');
    expect(renderRedirectHtml('performance/', article)).toContain('>A &amp; B</a>');
  });
});

describe('docs heading ids', () => {
  it('makes ids from the text and keeps repeated headings apart', () => {
    const heading = (text: string) => ({type: 'heading' as const, text});
    const headings = docsHeadings([
      heading("If you don't see `notes`"),
      {type: 'paragraph', text: 'Text.'},
      heading('Limits'),
      heading('Limits'),
      heading('?'),
    ]);
    expect([...headings]).toEqual([
      [0, {id: 'if-you-dont-see-notes', text: "If you don't see `notes`"}],
      [2, {id: 'limits', text: 'Limits'}],
      [3, {id: 'limits-2', text: 'Limits'}],
      [4, {id: 'section', text: '?'}],
    ]);
  });
});

describe('built links', () => {
  const writeSite = Effect.fn('test.writeSite')(function* (files: Readonly<Record<string, string>>) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-site-links-'});
    yield* Effect.forEach(EffectRecord.toEntries(files), ([file, content]) =>
      fs
        .makeDirectory(path.dirname(path.join(root, file)), {recursive: true})
        .pipe(Effect.andThen(fs.writeFileString(path.join(root, file), content))),
    );
    return root;
  });

  effectIt.layer(BunServices.layer)(effectIt => {
    effectIt.effect('accepts pages, files, sections, old docs fragments and other websites', () =>
      Effect.gen(function* () {
        const root = yield* writeSite({
          'index.html':
            '<a href="docs/a/#first">a</a><a href="/docs/#worksets">b</a><a href="https://threadnote.io/a%20b.txt">c</a>' +
            '<a href="https://example.com/missing/">d</a><a href="mailto:a@example.com">e</a><a href="#main">f</a><p id="main"></p>',
          'docs/index.html': '<a href="..">home</a><a href="./a">a</a>',
          'docs/a/index.html': '<h2 id="first">First</h2><img src="../../a%20b.txt">',
          'a b.txt': 'text',
        });
        expect(yield* checkSiteLinks(root)).toBe(3);
      }),
    );

    effectIt.effect('reports each missing page, file and section with the page that links to it', () =>
      Effect.gen(function* () {
        const root = yield* writeSite({
          'index.html': '<a href="missing/">a</a><a href="docs/a/#second">b</a><img src="/no.png">',
          'docs/a/index.html': '<h2 id="first">First</h2><a href="#third">c</a>',
          'old/index.html': '<meta http-equiv="refresh" content="0; url=../gone/">',
        });
        const {message} = yield* Effect.flip(checkSiteLinks(root));
        expect(EffectString.split('\n')(message).slice(1)).toEqual([
          '/docs/a/#second (no such section) in /',
          '/docs/a/#third (no such section) in /docs/a/',
          '/gone/ (no such page or file) in /old/',
          '/missing/ (no such page or file) in /',
          '/no.png (no such page or file) in /',
        ]);
      }),
    );

    effectIt.effect('checks only links inside the project directory of the website', () =>
      Effect.gen(function* () {
        const root = yield* writeSite({'index.html': '<a href="/other/">a</a><a href="/threadnote/missing/">b</a>'});
        const {message} = yield* Effect.flip(checkSiteLinks(root, '/threadnote/'));
        expect(message).toContain('1 broken website link(s)');
        expect(message).toContain('/threadnote/missing/');
      }),
    );

    effectIt.effect('writes a page at every old address, and keeps the public files', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* writeSite({});
        yield* generateRedirectPages(root);
        const expected = [
          ...EffectArray.flatMap([...docsRedirects.keys()], id => [`docs/${id}/index.html`, `docs/${id}/index.md`]),
          ...EffectArray.map([...pageRedirects.keys()], page => `${page}index.html`),
        ];
        for (const file of expected) expect(yield* fs.exists(path.join(root, file)), file).toBe(true);
        for (const file of publishedFiles)
          expect(yield* fs.exists(path.join(process.cwd(), 'apps/website/public', file)), file).toBe(true);
      }),
    );
  });
});
