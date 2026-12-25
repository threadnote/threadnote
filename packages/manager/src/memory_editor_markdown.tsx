import React from 'react';
import {Array as EffectArray} from 'effect';
import * as Effect from 'effect';
import * as EffectString from 'effect/String';
import {
  BOLD_ITALIC_STAR,
  BOLD_STAR,
  CHECK_LIST,
  HEADING,
  INLINE_CODE,
  ITALIC_STAR,
  LINK,
  ORDERED_LIST,
  QUOTE,
  UNORDERED_LIST,
  type ElementTransformer,
  type Transformer,
} from '@lexical/markdown';
import {MarkdownShortcutPlugin} from '@lexical/react/LexicalMarkdownShortcutPlugin';
import {
  $createCodeBlockNode,
  CodeBlockNode,
  addComposerChild$,
  realmPlugin,
  type MDXEditorProps,
} from '@mdxeditor/editor';

type MarkdownOptions = NonNullable<MDXEditorProps['toMarkdownOptions']>;
type Handler = NonNullable<NonNullable<MarkdownOptions['handlers']>['text']>;
type Link = Extract<Parameters<Parameters<Handler>[2]['containerPhrasing']>[0], {type: 'link'}>;

const marked =
  (mark: string): Handler =>
  (node, _parent, state, info) =>
    mark + state.containerPhrasing(node, {...info, before: mark, after: mark}) + mark;

/** Writes text as it was typed, without escapes, and keeps the bullet mark of the note. */
export function exactMarkdownOptions(markdown: string): MarkdownOptions {
  const bullet = /^\s*([*+-])\s/mu.exec(markdown)?.[1];
  return {
    bullet: bullet === '*' || bullet === '+' ? bullet : '-',
    listItemIndent: 'one',
    rule: '-',
    handlers: {
      text: (node: {value: string}, _parent, state) =>
        state.stack.includes('tableCell') ? Effect.pipe(node.value, EffectString.replaceAll('|', '\\|')) : node.value,
      emphasis: marked('*'),
      strong: marked('**'),
      link: (node: Link, _parent, state, info) => {
        const label = state.containerPhrasing(node, {...info, before: '[', after: ']'});
        const url = /[\s()<>]/u.test(node.url) ? `<${node.url}>` : node.url;
        return `[${label}](${url}${node.title ? ` "${Effect.pipe(node.title, EffectString.replaceAll('"', '\\"'))}"` : ''})`;
      },
    },
  };
}

/** A text area reports every line end as `\n`. The text before and after the edit keeps its stored line ends. */
export function withStoredLineEnds(stored: string, edited: string): string {
  // One unit for each character, with `\r\n` as one unit.
  const units = Effect.pipe(stored, EffectString.split(/(?!\n)|(?<!\r)/));
  const shown = EffectArray.map(units, unit => (unit === '\r\n' || unit === '\r' ? '\n' : unit));
  const shorter = Math.min(units.length, edited.length);
  let start = 0;
  while (start < shorter && shown[start] === edited[start]) start++;
  let end = 0;
  while (end < shorter - start && shown[units.length - 1 - end] === edited[edited.length - 1 - end]) end++;
  const lineEnd = Effect.pipe(stored, EffectString.includes('\r\n')) ? '\r\n' : '\n';
  const typed = Effect.pipe(edited, EffectString.slice(start, edited.length - end));
  return (
    EffectArray.join(units.slice(0, start), '') +
    Effect.pipe(typed, EffectString.replaceAll('\n', lineEnd)) +
    EffectArray.join(units.slice(units.length - end), '')
  );
}

const CODE_BLOCK: ElementTransformer = {
  dependencies: [CodeBlockNode],
  export: () => null,
  regExp: /^[ \t]*```(\w+)?\s/u,
  type: 'element',
  replace: (parent, _children, match) => {
    const block = $createCodeBlockNode({code: '', language: match[1] ?? '', meta: ''});
    parent.selectPrevious();
    parent.replace(block);
    setTimeout(() => block.select(), 80);
  },
};

/** Marks made of underscores are left out: agents write names such as `__init__.py`. */
const SHORTCUTS: Transformer[] = [
  HEADING,
  QUOTE,
  ORDERED_LIST,
  UNORDERED_LIST,
  CHECK_LIST,
  CODE_BLOCK,
  BOLD_ITALIC_STAR,
  BOLD_STAR,
  INLINE_CODE,
  ITALIC_STAR,
  LINK,
];

export const markdownShortcuts = realmPlugin({
  init: realm => realm.pub(addComposerChild$, () => <MarkdownShortcutPlugin transformers={SHORTCUTS} />),
});
