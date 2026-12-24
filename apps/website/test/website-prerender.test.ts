import * as BunServices from '@effect/platform-bun/BunServices';
import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';
import * as EffectRecord from 'effect/Record';
import {describe, expect, it, vi} from 'vitest';
import {docsSections} from '../src/content/docs.js';
import type {DocsBlock} from '../src/content/docsTypes.js';
import {proTips} from '../src/content/proTips.js';
import {renderPage} from '../src/prerender.js';
import {renderDocsArticleMarkdown, renderLlmsTxt} from '../tools/site-doc-markdown.js';
import {docsArticles} from '../tools/site-doc-pages.js';
import {checkSitePages} from '../tools/site-page-check.js';

vi.mock('virtual:threadnote-articles', () => ({default: []}));
vi.mock('virtual:threadnote-latest-release', () => ({default: undefined}));

function markdownFor(...body: readonly DocsBlock[]): string {
  return renderDocsArticleMarkdown({id: 'example', title: 'Example', summary: 'Summary.', body: [...body]});
}

describe('docs article Markdown', () => {
  it('makes page links absolute and leaves code alone', () => {
    const markdown = markdownFor(
      {
        type: 'paragraph',
        text: '[a](worksets/) [b](../faq/) [c](/agents/#x) [d](#worksets) [e](/docs/#worksets) [f](https://example.com/) `[g](faq/)`',
      },
      {type: 'code', language: 'md', code: '[h](worksets/)'},
    );
    expect(markdown).toContain(
      '[a](https://threadnote.io/docs/worksets/) [b](https://threadnote.io/faq/) [c](https://threadnote.io/agents/#x) ' +
        '[d](https://threadnote.io/docs/worksets/) [e](https://threadnote.io/docs/worksets/) [f](https://example.com/) `[g](faq/)`',
    );
    expect(markdown).toContain('```md\n[h](worksets/)\n```');
  });

  it('keeps dollar signs and uses a fence longer than any in the code', () => {
    const code = 'echo "$& $1"\n````\nnested\n````';
    expect(markdownFor({type: 'code', code})).toContain(`\n\`\`\`\`\`\n${code}\n\`\`\`\`\`\n`);
  });

  it('keeps each table row on one line with its cells intact', () => {
    expect(markdownFor({type: 'table', headers: ['A|B', 'C'], rows: [['x | y', 'one\ntwo']]})).toContain(
      '| A\\|B | C |\n| --- | --- |\n| x \\| y | one two |\n',
    );
  });

  it('quotes every line of a note', () => {
    expect(markdownFor({type: 'note', text: 'First.\n\nSecond.'})).toContain('> First.\n>\n> Second.\n');
  });
});

describe('llms.txt', () => {
  it('links the Markdown of every docs article', () => {
    const index = renderLlmsTxt(docsSections);
    for (const article of docsArticles) expect(index).toContain(`](https://threadnote.io/docs/${article.id}/index.md)`);
    expect(index).toContain('](https://threadnote.io/whats-new/)');
  });
});

describe('page rendering without a browser', () => {
  it('renders the requested docs article', async () => {
    expect(typeof window).toBe('undefined');
    expect(await renderPage('docs/worksets/')).toMatch(/<h1[^>]*>Cross-repository worksets<\/h1>/);
  });

  it('renders the landing page and every step of a simulation', async () => {
    expect(await renderPage('')).toMatch(/<h1>[^<]/);
    const steps = proTips[0].scenario.steps;
    expect(await renderPage('pro-tips/')).toContain(`<span>${steps.length}/${steps.length}</span>`);
  });

  it.each(['missing/', 'docs/missing/'])('rejects the unknown path %s', async path => {
    await expect(renderPage(path)).rejects.toThrow(path);
  });
});

describe('built page check', () => {
  const writeSite = Effect.fn('test.writeSite')(function* (
    pages: Readonly<Record<string, string>>,
    textFiles: readonly string[],
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-site-check-'});
    const locations = EffectArray.map(
      ['', 'empty/', 'missing/', 'docs/worksets/'],
      page => `<loc>https://threadnote.io/${page}</loc>`,
    );
    yield* fs.writeFileString(path.join(root, 'sitemap.xml'), EffectArray.join(locations, '\n'));
    yield* Effect.forEach(EffectRecord.toEntries(pages), ([page, body]) =>
      fs
        .makeDirectory(path.join(root, page), {recursive: true})
        .pipe(
          Effect.andThen(fs.writeFileString(path.join(root, page, 'index.html'), `<html><body>${body}</body></html>`)),
        ),
    );
    yield* Effect.forEach(textFiles, file => fs.writeFileString(path.join(root, file), '# Title\n'));
    return root;
  });
  const readable = '<div id="root"><main><h1>Title</h1><p>Text</p></main></div>';

  effectIt.layer(BunServices.layer)(effectIt => {
    effectIt.effect('reports every page and Markdown file that is empty or missing', () =>
      Effect.gen(function* () {
        const root = yield* writeSite(
          {
            '': readable,
            empty: '<div id="root"></div><script>"<main><h1>No</h1><p>No</p></main>"</script>',
            'docs/worksets': readable,
          },
          [],
        );
        const error = yield* Effect.flip(checkSitePages(root));
        expect(error.message).toContain('/empty/index.html');
        expect(error.message).toContain('/missing/index.html');
        expect(error.message).toContain('/docs/worksets/index.md');
        expect(error.message).toContain('/llms.txt');
        expect(error.message).toContain('4 website file(s)');
      }),
    );

    effectIt.effect('rejects a page whose main element holds only its h1', () =>
      Effect.gen(function* () {
        const onlyHeading =
          '<header>Menu</header><main><h1>Title</h1><noscript>Turn on JavaScript.</noscript></main><footer>Links</footer>';
        const root = yield* writeSite(
          {'': readable, empty: onlyHeading, missing: readable, 'docs/worksets': readable},
          ['docs/worksets/index.md', 'llms.txt'],
        );
        const error = yield* Effect.flip(checkSitePages(root));
        expect(error.message).toContain('/empty/index.html');
        expect(error.message).toContain('1 website file(s)');
      }),
    );

    effectIt.effect('accepts a site whose pages all have a heading and text', () =>
      Effect.gen(function* () {
        const root = yield* writeSite({'': readable, empty: readable, missing: readable, 'docs/worksets': readable}, [
          'docs/worksets/index.md',
          'llms.txt',
        ]);
        expect(yield* checkSitePages(root)).toBe(4);
      }),
    );
  });
});
