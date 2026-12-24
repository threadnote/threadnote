import {Array as EffectArray, pipe} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import type {DocsArticle, DocsBlock, DocsSection} from '../src/content/docsTypes.js';
import {docsTargetForLocation} from '../src/lib/docsLocation.js';
import {docsArticlePath, sitePagePaths, type SitePage} from '../src/lib/routes.js';
import {docsArticleMarkdownPath, publicOrigin} from './site-doc-pages.js';

/** The docs have their own llms.txt sections. */
const otherPageTitles: Readonly<Record<Exclude<SitePage, 'docs'>, string>> = {
  home: 'Threadnote',
  agents: 'Supported agents',
  'whats-new': "What's new",
  'pro-tips': 'Pro tips',
  faq: 'FAQ',
};

function publicUrl(path: string): string {
  return new URL(path, publicOrigin).href;
}

function absoluteHref(href: string, articleUrl: string): string {
  const url = new URL(href, articleUrl);
  const isPublic = pipe(url.href, EffectString.startsWith(publicOrigin));
  const target = isPublic ? docsTargetForLocation(url, '/') : undefined;
  return target?.moved ? publicUrl(docsArticlePath(target.articleId)) : url.href;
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

function articleList(title: string, articles: readonly DocsArticle[]): string {
  return EffectArray.join(
    [
      `## ${title}`,
      '',
      ...EffectArray.map(
        articles,
        article => `- [${article.title}](${publicUrl(docsArticleMarkdownPath(article.id))}): ${article.summary}`,
      ),
    ],
    '\n',
  );
}

/** Render the https://llmstxt.org index of every docs article and site page. */
export function renderLlmsTxt(sections: readonly DocsSection[]): string {
  return `${EffectArray.join(
    [
      '# Threadnote',
      '> Threadnote is shared memory for coding agents and teams. Agents save what they did, what they decided and what is left to do. The next session or another agent continues from there.',
      ...EffectArray.map(sections, section =>
        articleList(
          section.title,
          EffectArray.filter(section.articles, article => article.parentId === undefined),
        ),
      ),
      articleList(
        'Setup page for each agent',
        EffectArray.flatMap(sections, section =>
          EffectArray.filter(section.articles, article => article.parentId !== undefined),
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
