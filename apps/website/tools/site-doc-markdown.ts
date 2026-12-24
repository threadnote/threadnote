import {Array as EffectArray, pipe} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {managerOperationsVisualCaptions} from '../src/components/ManagerOperationsVisual.js';
import type {DocsArticle, DocsBlock, DocsSection} from '../src/content/docsTypes.js';
import {docsArticlePath, sitePagePaths, type SitePage} from '../src/lib/routes.js';
import {docsArticleMarkdownPath, docsArticles} from './site-doc-pages.js';

const publicOrigin = 'https://threadnote.io/';
const docsUrl = new URL('docs/', publicOrigin).href;
const docsArticleIds: ReadonlySet<string> = new Set(EffectArray.map(docsArticles, article => article.id));

/** The docs have their own llms.txt sections. */
const otherPageTitles: Readonly<Record<Exclude<SitePage, 'docs'>, string>> = {
  home: 'Threadnote',
  performance: 'Performance',
  'performance-graphify': 'Threadnote and Graphify',
  agents: 'Supported agents',
  'whats-new': "What's new",
  'pro-tips': 'Pro tips',
  faq: 'FAQ',
};

function publicUrl(path: string): string {
  return new URL(path, publicOrigin).href;
}

function absoluteHref(href: string, articleUrl: string): string {
  const isFragment = pipe(href, EffectString.startsWith('#'));
  const url = new URL(href, isFragment ? articleUrl : docsUrl);
  const fragment = pipe(url.hash, EffectString.slice(1));
  const isLegacyArticleLink = isFragment || `${url.origin}${url.pathname}` === docsUrl;
  return isLegacyArticleLink && docsArticleIds.has(fragment) ? publicUrl(docsArticlePath(fragment)) : url.href;
}

/** Make link targets absolute. The first alternative consumes code spans, whose text must not change. */
function absoluteLinks(markdown: string, articleUrl: string): string {
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- Native replacement callbacks receive capture groups; Effect String accepts replacement strings only.
  return markdown.replace(
    /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|\]\(([^()\s]+)/g,
    (match: string, _ticks: string | undefined, href: string | undefined) =>
      href === undefined ? match : `](${absoluteHref(href, articleUrl)}`,
  );
}

function prefixLines(text: string, prefix: string): string {
  return pipe(
    text,
    EffectString.split('\n'),
    EffectArray.map(line => pipe(`${prefix}${line}`, EffectString.trimEnd)),
    EffectArray.join('\n'),
  );
}

function callout(label: string, text: string): string {
  return prefixLines(`**${label}**\n\n${text}`, '> ');
}

function codeFence(code: string, language = ''): string {
  const longestRun = EffectArray.reduce([...pipe(code, EffectString.matchAll(/`+/g))], 0, (longest, [run]) =>
    Math.max(longest, run.length),
  );
  const fence = EffectString.repeat(Math.max(3, longestRun + 1))('`');
  return `${fence}${language}\n${code}\n${fence}`;
}

function tableRow(cells: readonly string[]): string {
  const escaped = EffectArray.map(cells, cell =>
    pipe(cell, EffectString.replace(/\s*\n\s*/g, ' '), EffectString.replaceAll('|', '\\|')),
  );
  return `| ${EffectArray.join(escaped, ' | ')} |`;
}

function renderBlock(block: DocsBlock, articleUrl: string): string {
  switch (block.type) {
    case 'paragraph':
      return absoluteLinks(block.text, articleUrl);
    case 'note':
      return callout('Note', absoluteLinks(block.text, articleUrl));
    case 'warning':
      return callout('Watch out', absoluteLinks(block.text, articleUrl));
    case 'heading':
      return `## ${block.text}`;
    case 'code':
      return codeFence(block.code, block.language);
    case 'list':
      return pipe(
        block.items,
        EffectArray.map(
          item => `- ${pipe(prefixLines(absoluteLinks(item, articleUrl), '  '), EffectString.trimStart)}`,
        ),
        EffectArray.join('\n'),
      );
    case 'table':
      return EffectArray.join(
        [
          tableRow(block.headers),
          tableRow(EffectArray.map(block.headers, () => '---')),
          ...EffectArray.map(block.rows, row =>
            tableRow(EffectArray.map(row, cell => absoluteLinks(cell, articleUrl))),
          ),
        ],
        '\n',
      );
    case 'visual': {
      const caption = managerOperationsVisualCaptions[block.visual];
      return `**${caption.eyebrow}: ${caption.title}.** ${caption.description}`;
    }
    default: {
      const unhandled: never = block;
      return unhandled;
    }
  }
}

export function renderDocsArticleMarkdown(article: DocsArticle): string {
  const articleUrl = publicUrl(docsArticlePath(article.id));
  return `${EffectArray.join(
    [
      `# ${article.title}`,
      article.summary,
      `Canonical page: ${articleUrl} · Documentation index: ${publicUrl('llms.txt')}`,
      ...EffectArray.map(article.body, block => renderBlock(block, articleUrl)),
    ],
    '\n\n',
  )}\n`;
}

/** Render the https://llmstxt.org index of every docs article and site page. */
export function renderLlmsTxt(sections: readonly DocsSection[]): string {
  return `${EffectArray.join(
    [
      '# Threadnote',
      '> Threadnote gives coding agents local, Git-backed memory: cited context for the next task and reviewed knowledge that a team can share.',
      ...EffectArray.map(sections, section =>
        EffectArray.join(
          [
            `## ${section.title}`,
            '',
            ...EffectArray.map(
              section.articles,
              article => `- [${article.title}](${publicUrl(docsArticleMarkdownPath(article.id))}): ${article.summary}`,
            ),
          ],
          '\n',
        ),
      ),
      EffectArray.join(
        [
          '## Other pages',
          '',
          ...EffectArray.map(EffectRecord.toEntries(otherPageTitles), ([page, title]) => {
            const path = sitePagePaths[page];
            return `- [${title}](${publicUrl(path && `${path}/`)})`;
          }),
        ],
        '\n',
      ),
    ],
    '\n\n',
  )}\n`;
}
